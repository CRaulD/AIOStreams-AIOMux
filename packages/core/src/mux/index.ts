import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ParsedStream } from '../db/schemas.js';
import {
  createLogger,
  makeUrlLogSafe,
  normaliseLanguage,
} from '../utils/index.js';
import { httpReader, httpSequentialReader } from '../media-info/readers.js';
import { withLoopbackUrl } from '../media-info/loopback.js';
import { probeMediaInfo } from '../media-info/ffprobe.js';
import {
  hlsAudioCodec,
  hlsHeaders,
  setHlsAudioCodec,
} from '../media-info/hls.js';

const logger = createLogger('mux');

const MUX_TTL_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 8_000;
/** Opening only learns size/range; it must not eat the probe's budget. */
const OPEN_TIMEOUT_MS = 60_000;
const PROBE_CANDIDATES = 3;
const MAX_PROBE_CANDIDATES = 9;

class AudioTrackProbeError extends Error {
  readonly reason = 'probe_failed' as const;

  constructor(readonly cause?: unknown) {
    super('Audio track probe failed');
    this.name = 'AudioTrackProbeError';
  }
}

const QUALITY_ORDER = [
  'Remux',
  'BluRay',
  'WEB-DL',
  'WEBRip',
  'HDRip',
  'DVDRip',
  'HDTV',
  'CAM',
  'TS',
  'SCR',
];

const ENCODE_ORDER = [
  'AV1',
  'HEVC',
  'H.265',
  'x265',
  'H.264',
  'x264',
  'MPEG-4',
  'XviD',
  'DivX',
];

function rankOf(value: string | undefined, order: string[]): number {
  if (!value) return order.length;
  const idx = order.findIndex(
    (entry) => entry.toLowerCase() === value.toLowerCase()
  );
  return idx === -1 ? order.length : idx;
}

function resolutionValue(resolution: string | undefined): number {
  if (!resolution) return 0;
  const uhd = resolution.match(/^([48])k$/i);
  if (uhd) return uhd[1] === '8' ? 4320 : 2160;
  const match = resolution.match(/(\d{3,4})/);
  return match ? Number(match[1]) : 0;
}

/** Fallback when parsedFile.resolution is empty: read the raw filename. */
function resolutionFromFilename(filename: string | undefined): number {
  if (!filename) return 0;
  if (/\b(2160p|4k|uhd)\b/i.test(filename)) return 2160;
  const match = filename.match(/\b(\d{3,4})p\b/i);
  return match ? Number(match[1]) : 0;
}

function isPortuguese(stream: ParsedStream): boolean {
  const languages = stream.parsedFile?.languages ?? [];
  // covers both "Portuguese" and "Portuguese (Brazil)"
  if (languages.some((l) => l.toLowerCase().includes('portuguese'))) return true;
  const tracks = stream.parsedFile?.audioTracks ?? [];
  return tracks.some((t) => {
    const lang = (t.lang ?? '').toLowerCase();
    return lang === 'por' || lang === 'pt' || lang === 'pt-br';
  });
}

function hasTargetLanguage(
  stream: ParsedStream,
  targetLanguage: string
): boolean {
  if (targetLanguage === 'Portuguese') return isPortuguese(stream);
  const target = normaliseLanguage(targetLanguage);
  if (!target) return false;
  return [
    ...(stream.parsedFile?.languages ?? []),
    ...(stream.parsedFile?.audioTracks ?? []).map((track) => track.lang ?? ''),
  ].some((language) => normaliseLanguage(language) === target);
}

function audioChannelsRank(stream: ParsedStream): number {
  const channels = stream.parsedFile?.audioChannels ?? [];
  const tracks = stream.parsedFile?.audioTracks ?? [];
  const values = [
    ...channels,
    ...tracks.map((t) => t.channels).filter((c): c is string => !!c),
  ];
  const score = values.reduce((max, c) => {
    const n = parseFloat(c);
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);
  return score;
}

function namedResolution(stream: ParsedStream): number {
  return (
    resolutionValue(stream.parsedFile?.resolution) ||
    resolutionFromFilename(stream.filename)
  );
}

function videoScore(stream: ParsedStream): number[] {
  return [
    namedResolution(stream),
    -rankOf(stream.parsedFile?.quality, QUALITY_ORDER),
    -rankOf(stream.parsedFile?.encode, ENCODE_ORDER),
    stream.torrent?.seeders ?? 0,
  ];
}

function compareScores(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const probeResolutionCache = new Map<string, number>();

export async function openProbedInput(
  url: string,
  signal: AbortSignal,
  headers?: Record<string, string>,
  readCap?: number
) {
  try {
    return {
      file: await httpReader(url, signal, headers, { readCap }),
      sequential: false,
    };
  } catch (err) {
    if (!String(err).includes('no ranged reads')) throw err;
    return {
      file: await httpSequentialReader(url, signal, headers),
      sequential: true,
    };
  }
}

/**
 * Real vertical resolution via a partial ffprobe over Range requests. Only a
 * positive probed height confirms a video; failures are never cached.
 */
async function probeRealResolution(
  stream: ParsedStream
): Promise<number | null> {
  const url = stream.url!;
  const headers = stream.requestHeaders ?? stream.responseHeaders;
  const cached = probeResolutionCache.get(url);
  if (cached !== undefined && cached > 0) return cached;
  const controller = new AbortController();
  // A cold CDN spent the old shared 8s opening the file, so ffprobe started
  // already aborted; only the probe is on that clock now.
  const openTimeout = setTimeout(() => controller.abort(), OPEN_TIMEOUT_MS);
  const input = await openProbedInput(url, controller.signal, headers).finally(
    () => clearTimeout(openTimeout)
  );
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  let result: number | null = null;
  try {
    result = await withLoopbackUrl(
      input.file,
      (loopUrl) =>
        probeMediaInfo(
          'ffprobe',
          loopUrl,
          controller.signal,
          input.file.hlsUrl ? headers : undefined
        ),
      input.sequential
    ).then((info) => {
      if (!info) return null;
      const videos = info.tracks.filter(
        (t): t is Extract<NonNullable<typeof info>['tracks'][number], { type: 'video' }> =>
          t.type === 'video'
      );
      const best = videos.reduce(
        (max, t) => Math.max(max, (t.width ?? 0) * (t.height ?? 0)),
        0
      );
      const track = videos.find(
        (t) => (t.width ?? 0) * (t.height ?? 0) === best
      );
      return videos.length === 0 ? 0 : track?.height || null;
    });
  } catch (error) {
    logger.debug(
      { url: makeUrlLogSafe(url), reason: 'probe_failed' },
      'selectMuxPair: video probe failed, candidate rejected'
    );
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  // Cache only confirmed resolutions; failures must be re-probed next time.
  if (result !== null && result > 0) probeResolutionCache.set(url, result);
  return result;
}

async function selectVideoWithProbe(
  ranked: ParsedStream[]
): Promise<{
  video: ParsedStream | undefined;
  attempted: number;
  failures: CandidateFailure[];
}> {
  const pool = ranked.filter((s) => !!s.url).slice(0, MAX_PROBE_CANDIDATES);
  let attempted = 0;
  const failures: CandidateFailure[] = [];
  for (let offset = 0; offset < pool.length; offset += PROBE_CANDIDATES) {
    const batch = pool.slice(offset, offset + PROBE_CANDIDATES);
    attempted += batch.length;
    const probed = await Promise.allSettled(
      batch.map(async (s) => ({ stream: s, real: await probeRealResolution(s) }))
    );
    const candidates = batch.map((s, i) => {
      const settled = probed[i];
      const real =
        settled.status === 'fulfilled' ? settled.value.real : null;
      const reason =
        real !== null && real > 0
          ? null
          : settled.status === 'rejected' || real === null
            ? 'probe_failed'
            : 'no_video_track';
      if (reason) {
        failures.push({
          filename: s.filename,
          url: makeUrlLogSafe(s.url!),
          reason,
        });
      }
      logger.debug(
        {
          filename: s.filename,
          url: makeUrlLogSafe(s.url!),
          namedResolution: namedResolution(s),
          probedResolution: real,
          size: s.size,
          reason,
        },
        reason
          ? 'selectMuxPair: video candidate rejected'
          : 'selectMuxPair: video candidate confirmed'
      );
      // Only a confirmed ffprobe resolution accepts the candidate; the
      // filename is never proof of a playable video track.
      return {
        stream: s,
        real: real ?? 0,
        hasVideo: reason === null,
      };
    }).filter((candidate) => candidate.hasVideo);
    candidates.sort((a, b) => {
      if (b.real !== a.real) return b.real - a.real;
      const sizeA = a.stream.size ?? 0;
      const sizeB = b.stream.size ?? 0;
      if (sizeB !== sizeA) return sizeB - sizeA;
      return (b.stream.torrent?.seeders ?? 0) - (a.stream.torrent?.seeders ?? 0);
    });
    const winner = candidates[0]?.stream;
    if (winner) {
      logger.debug(
        {
          filename: winner.filename,
          url: makeUrlLogSafe(winner.url!),
          probedResolution: candidates[0].real,
        },
        'selectMuxPair: video winner after probe'
      );
      return { video: winner, attempted, failures };
    }
  }
  return { video: undefined, attempted, failures };
}

interface AudioTrackProbe {
  index: number | null;
  language: string | null;
  languages: string[];
  hasAudio: boolean;
}

const probeAudioTrackCache = new Map<string, AudioTrackProbe>();

function isPortugueseLanguage(lang: string | undefined): boolean {
  const l = (lang ?? '').toLowerCase();
  return l === 'por' || l === 'pt' || l === 'pt-br';
}

function languageMatches(lang: string | undefined, language: string): boolean {
  if (language === 'Portuguese' && isPortugueseLanguage(lang)) return true;
  const trackLanguage = normaliseLanguage(lang ?? '');
  const preferredLanguage = normaliseLanguage(language);
  return (
    trackLanguage === preferredLanguage ||
    (preferredLanguage === 'Portuguese' &&
      trackLanguage === 'Portuguese (Brazil)')
  );
}

function preferredLanguagesOf(
  languages: string[] | undefined,
  language: string | undefined
): string[] {
  if (language) return [language];
  const list = (languages ?? []).filter(Boolean);
  return list.length > 0 ? list : ['Portuguese'];
}

/**
 * Probes the audio file and returns the relative index (among the audio
 * tracks, as used by `-map 1:a:N`) of the first audio track whose language
 * matches one of the preferred languages (in order). The audio "file" is
 * often a whole release (video + several audio tracks), and `-map 1:a:0`
 * would grab the first one, which may be another language. Throws on probe
 * failure; returns a probe with hasAudio=false/index=null when the file has
 * no matching track. Only successful probes are cached, per URL + languages.
 */
async function probeAudioTrackIndex(
  stream: ParsedStream,
  languages?: string[],
  language?: string
): Promise<AudioTrackProbe> {
  const preferred = preferredLanguagesOf(languages, language);
  const url = stream.url!;
  const headers = stream.requestHeaders ?? stream.responseHeaders;
  const cacheKey = JSON.stringify([preferred, url]);
  const cached = probeAudioTrackCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const controller = new AbortController();
  const openTimeout = setTimeout(() => controller.abort(), OPEN_TIMEOUT_MS);
  const input = await openProbedInput(url, controller.signal, headers)
    .catch((error) => {
      throw new AudioTrackProbeError(error);
    })
    .finally(() => clearTimeout(openTimeout));
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    return await withLoopbackUrl(
      input.file,
      (loopUrl) =>
        probeMediaInfo(
          'ffprobe',
          loopUrl,
          controller.signal,
          input.file.hlsUrl ? headers : undefined
        ),
      input.sequential
    ).then((info) => {
      const audios = (info?.tracks ?? []).filter(
        (t): t is Extract<NonNullable<typeof info>['tracks'][number], { type: 'audio' }> =>
          t.type === 'audio'
      );
      const languages = audios.map((t) => t.language ?? '');
      const language =
        preferred.find((lang) =>
          audios.some((track) => languageMatches(track.language, lang))
        ) ?? null;
      const target = language
        ? audios.find((track) => languageMatches(track.language, language))
        : undefined;
      const selectedCodec = target?.codec;
      if (input.file.hlsUrl && selectedCodec) {
        setHlsAudioCodec(input.file.hlsUrl, selectedCodec);
      }
      logger.info(
        {
          url: makeUrlLogSafe(url),
          audioTracks: audios.map((t) => ({
            index: t.index,
            language: t.language ?? null,
            channels: t.channels ?? null,
            codec: t.codec ?? null,
          })),
          selectedTrackIndex: target?.index ?? null,
        },
        'audio tracks probed'
      );
      // `-map 1:a:N` expects the index among audio tracks, not the absolute
      // ffprobe stream index (which counts video/subtitle streams too).
      const result: AudioTrackProbe = {
        index: target ? audios.findIndex((t) => t === target) : null,
        language,
        languages,
        hasAudio: audios.length > 0,
      };
      // Cache only confirmed results; failures are re-probed next time.
      if (result.hasAudio && result.index !== null) {
        probeAudioTrackCache.set(cacheKey, result);
      }
      return result;
    });
  } catch (error) {
    throw new AudioTrackProbeError(error);
  } finally {
    clearTimeout(timeout);
  }
}

function audioCandidates(
  videoPool: ParsedStream[],
  video: ParsedStream,
  targetLanguage = 'Portuguese'
): ParsedStream[] {
  return videoPool
    .filter(
      (s) => s !== video && !!s.url && hasTargetLanguage(s, targetLanguage)
    )
    .sort((a, b) => audioChannelsRank(b) - audioChannelsRank(a));
}

function pickAudio(
  videoPool: ParsedStream[],
  video: ParsedStream
): ParsedStream | null {
  const audio = audioCandidates(videoPool, video)[0];
  if (!audio) {
    logger.debug(
      { videoUrl: video.url },
      'selectMuxPair: no Portuguese audio stream with url, no mux pair'
    );
    return null;
  }
  return audio;
}

export function selectMuxPair(
  streams: ParsedStream[]
): { video: ParsedStream; audio: ParsedStream } | null {
  const withUrl = streams.filter((s) => !!s.url);
  const ptStreams = withUrl.filter(isPortuguese);
  logger.debug(
    {
      totalStreams: streams.length,
      withUrl: withUrl.length,
      portuguese: ptStreams.length,
    },
    'selectMuxPair: stream pool summary'
  );

  const videoPool = streams.filter((s) => s.url || s.torrent?.infoHash);
  if (videoPool.length === 0) {
    logger.debug('selectMuxPair: no streams with url or torrent, no mux pair');
    return null;
  }

  // Only streams with a URL can be muxed by ffmpeg.
  const ranked = [...videoPool].sort((a, b) =>
    compareScores(videoScore(a), videoScore(b))
  );
  const video = ranked.find((s) => !!s.url);
  if (!video) {
    logger.debug('selectMuxPair: no video stream with url, no mux pair');
    return null;
  }

  const audio = pickAudio(videoPool, video);
  if (!audio) return null;

  logger.debug(
    {
      videoUrl: video.url,
      videoFilename: video.filename,
      audioUrl: audio.url,
      audioFilename: audio.filename,
    },
    'selectMuxPair: mux pair selected: video + PT audio'
  );
  return { video, audio };
}

interface CandidateFailure {
  filename: string | undefined;
  url: string;
  reason: string;
}

/**
 * Like {@link selectMuxPair}, but probes the top candidates (video and audio
 * share one global score ranking) with ffprobe and only accepts files whose
 * tracks are actually confirmed: video needs a real probed resolution, audio
 * needs a probed track in one of the preferred languages.
 */
export async function selectMuxPairAsync(
  streams: ParsedStream[],
  options: {
    languages?: string[];
    language?: string;
    requireLanguageTrack?: boolean;
  } = {}
): Promise<{
  video: ParsedStream;
  audio: ParsedStream;
  audioTrackIndex: number;
  audioLanguage: string;
} | null> {
  const preferred = preferredLanguagesOf(options.languages, options.language);
  const withUrl = streams.filter((s) => !!s.url);
  const ptStreams = withUrl.filter(isPortuguese);
  logger.debug(
    {
      totalStreams: streams.length,
      withUrl: withUrl.length,
      portuguese: ptStreams.length,
    },
    'selectMuxPairAsync: stream pool summary'
  );

  const videoPool = streams.filter((s) => s.url || s.torrent?.infoHash);
  if (withUrl.length === 0) {
    logger.warn(
      {
        reason: 'no_streams',
        preferred,
        videoCandidatesAttempted: 0,
        audioCandidatesAttempted: 0,
        videoFailures: [],
        audioFailures: [],
      },
      'selectMuxPairAsync: no mux pair'
    );
    return null;
  }

  const ranked = [...videoPool].sort((a, b) =>
    compareScores(videoScore(a), videoScore(b))
  );
  const {
    video,
    attempted: videoCandidatesAttempted,
    failures: videoFailures,
  } = await selectVideoWithProbe(ranked);
  if (!video) {
    logger.warn(
      {
        reason:
          videoFailures.length > 0 &&
          videoFailures.every((failure) => failure.reason === 'no_video_track')
            ? 'no_video_track'
            : 'all_candidates_failed',
        preferred,
        videoCandidatesAttempted,
        audioCandidatesAttempted: 0,
        videoFailures,
        audioFailures: [],
      },
      'selectMuxPairAsync: no mux pair'
    );
    return null;
  }

  // Audio candidates follow the same global ranking as video: the next best
  // unselected file comes first regardless of which source the video used.
  const audioPool = ranked
    .filter((s) => s !== video && !!s.url)
    .slice(0, MAX_PROBE_CANDIDATES);
  let audioCandidatesAttempted = 0;
  const audioFailures: CandidateFailure[] = [];
  for (let offset = 0; offset < audioPool.length; offset += PROBE_CANDIDATES) {
    const batch = audioPool.slice(offset, offset + PROBE_CANDIDATES);
    audioCandidatesAttempted += batch.length;
    const probed = await Promise.allSettled(
      batch.map((audio) => probeAudioTrackIndex(audio, preferred))
    );
    for (let i = 0; i < batch.length; i++) {
      const audio = batch[i];
      const settled = probed[i];
      if (settled.status === 'rejected') {
        const reason =
          settled.reason instanceof AudioTrackProbeError
            ? settled.reason.reason
            : 'probe_failed';
        audioFailures.push({
          filename: audio.filename,
          url: makeUrlLogSafe(audio.url!),
          reason,
        });
        logger.warn(
          { filename: audio.filename, url: makeUrlLogSafe(audio.url!), reason },
          'selectMuxPairAsync: audio candidate rejected'
        );
        continue;
      }
      const audioTrack = settled.value;
      if (!audioTrack.hasAudio) {
        audioFailures.push({
          filename: audio.filename,
          url: makeUrlLogSafe(audio.url!),
          reason: 'no_audio_track',
        });
        logger.warn(
          {
            filename: audio.filename,
            url: makeUrlLogSafe(audio.url!),
            reason: 'no_audio_track',
          },
          'selectMuxPairAsync: audio candidate rejected'
        );
        continue;
      }
      if (audioTrack.index === null || audioTrack.language === null) {
        audioFailures.push({
          filename: audio.filename,
          url: makeUrlLogSafe(audio.url!),
          reason: 'no_matching_language',
        });
        logger.warn(
          {
            filename: audio.filename,
            url: makeUrlLogSafe(audio.url!),
            preferred,
            reason: 'no_matching_language',
          },
          'selectMuxPairAsync: audio candidate rejected'
        );
        continue;
      }
      logger.debug(
        {
          videoUrl: makeUrlLogSafe(video.url!),
          videoFilename: video.filename,
          audioUrl: makeUrlLogSafe(audio.url!),
          audioFilename: audio.filename,
          audioTrackIndex: audioTrack.index,
          audioLanguage: audioTrack.language,
          audioTrackLanguages: audioTrack.languages,
        },
        'selectMuxPairAsync: mux pair selected: video + confirmed audio track'
      );
      return {
        video,
        audio,
        audioTrackIndex: audioTrack.index,
        audioLanguage: audioTrack.language,
      };
    }
  }
  const reason =
    audioFailures.length === 0
      ? 'no_audio_track'
      : audioFailures.some((failure) => failure.reason === 'probe_failed')
        ? 'all_candidates_failed'
        : audioFailures.some(
              (failure) => failure.reason === 'no_matching_language'
            )
          ? 'no_matching_language'
          : 'no_audio_track';
  logger.warn(
    {
      reason,
      preferred,
      videoCandidatesAttempted,
      audioCandidatesAttempted,
      videoFailures,
      audioFailures,
    },
    'selectMuxPairAsync: no mux pair'
  );
  return null;
}

interface MuxSession {
  videoUrl: string;
  audioUrl: string;
  audioTrackIndex: number | null;
  videoHeaders?: Record<string, string>;
  audioHeaders?: Record<string, string>;
  createdAt: number;
}

export class MuxRegistry {
  private sessions = new Map<string, MuxSession>();

  create(
    videoUrl: string,
    audioUrl: string,
    videoHeaders?: Record<string, string>,
    audioHeaders?: Record<string, string>,
    audioTrackIndex: number | null = null
  ): string {
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      videoUrl,
      audioUrl,
      audioTrackIndex,
      videoHeaders,
      audioHeaders,
      createdAt: Date.now(),
    });
    return sessionId;
  }

  get(sessionId: string): MuxSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (Date.now() - session.createdAt > MUX_TTL_MS) {
      this.sessions.delete(sessionId);
      return null;
    }
    return session;
  }
}

export const muxRegistry = new MuxRegistry();

/**
 * Headers for ffmpeg input: addon headers first (they win), then a browser UA
 * and the url origin as Referer when the addon did not supply them.
 */
export function inputHeaders(
  url: string,
  extra?: Record<string, string>
): string[] {
  if (!/^https?:\/\//i.test(url)) return [];
  const detectedHls = hlsHeaders(url);
  extra ??= detectedHls;
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const [key, value] of Object.entries(extra ?? {})) {
    const lower = key.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    lines.push(`${key}: ${value}`);
  }
  if (!seen.has('user-agent')) {
    lines.push(
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );
  }
  if (!seen.has('referer')) {
    let origin = '';
    try {
      origin = new URL(url).origin;
    } catch {
      // leave Referer empty when the url has no parseable origin
    }
    if (origin) lines.push(`Referer: ${origin}/`);
  }
  return [
    // Body-sniffed playlists can have neither a .m3u8 path nor an HLS MIME.
    ...(detectedHls ? ['-f', 'hls'] : []),
    '-headers',
    lines.map((line) => `${line}\r\n`).join(''),
  ];
}

export function spawnFfmpegMux(
  videoUrl: string,
  audioUrl: string | null,
  videoHeaders?: Record<string, string>,
  audioHeaders?: Record<string, string>,
  audioTrackIndex: number | null = null
): ChildProcess {
  // Never guess an audio map: without an ffprobe-confirmed index the pair is
  // invalid and ffmpeg would hang on an unconfirmed track.
  if (audioUrl !== null && audioTrackIndex === null) {
    throw new Error('mux: audio track index not confirmed by ffprobe');
  }
  const audioMap = `1:a:${audioTrackIndex}`;
  const reencodeAac =
    audioUrl !== null && hlsAudioCodec(audioUrl) === 'aac';
  const args =
    audioUrl !== null
      ? [
          '-y',
          ...inputHeaders(videoUrl, videoHeaders),
          '-i',
          videoUrl,
          ...inputHeaders(audioUrl, audioHeaders),
          '-i',
          audioUrl,
          '-map',
          '0:v:0',
          '-map',
          audioMap,
          '-map_chapters',
          '-1',
          // MPEG-TS AAC gets its extradata from packets, but non-seekable
          // Matroska writes codec parameters before those packets arrive.
          ...(reencodeAac
            ? ['-c:v', 'copy', '-c:a', 'aac']
            : ['-c', 'copy']),
          '-bitexact',
          '-f',
          'matroska',
          'pipe:1',
        ]
      : [
          '-y',
          ...inputHeaders(videoUrl, videoHeaders),
          '-i',
          videoUrl,
          '-map',
          '0',
          '-c',
          'copy',
          '-bitexact',
          '-f',
          'matroska',
          'pipe:1',
        ];
  logger.info(
    { maps: audioUrl !== null ? ['0:v:0', audioMap] : ['0'] },
    'ffmpeg mux map args'
  );
  return spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);
}
