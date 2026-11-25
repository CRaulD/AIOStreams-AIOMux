import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ParsedStream } from '../db/schemas.js';
import { createLogger } from '../utils/index.js';

const logger = createLogger('mux');

const MUX_TTL_MS = 10 * 60 * 1000;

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

function videoScore(stream: ParsedStream): number[] {
  return [
    resolutionValue(stream.parsedFile?.resolution),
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

  const audioPool = videoPool.filter(
    (s) => s !== video && !!s.url && isPortuguese(s)
  );
  if (audioPool.length === 0) {
    logger.debug(
      { videoUrl: video.url },
      'selectMuxPair: no Portuguese audio stream with url, no mux pair'
    );
    return null;
  }

  const audio = [...audioPool].sort(
    (a, b) => audioChannelsRank(b) - audioChannelsRank(a)
  )[0];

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

interface MuxSession {
  videoUrl: string;
  audioUrl: string;
  createdAt: number;
}

export class MuxRegistry {
  private sessions = new Map<string, MuxSession>();

  create(videoUrl: string, audioUrl: string): string {
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      videoUrl,
      audioUrl,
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

export function spawnFfmpegMux(
  videoUrl: string,
  audioUrl: string | null
): ChildProcess {
  const args =
    audioUrl !== null
      ? [
          '-y',
          '-i',
          videoUrl,
          '-i',
          audioUrl,
          '-map',
          '0:v',
          '-map',
          '1:a:0',
          '-c',
          'copy',
          '-f',
          'mp4',
          '-movflags',
          'frag_keyframe+empty_moov',
          'pipe:1',
        ]
      : [
          '-y',
          '-i',
          videoUrl,
          '-map',
          '0',
          '-c',
          'copy',
          '-f',
          'mp4',
          '-movflags',
          'frag_keyframe+empty_moov',
          'pipe:1',
        ];
  return spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);
}
