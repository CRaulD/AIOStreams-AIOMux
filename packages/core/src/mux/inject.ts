import type { Addon, ParsedStream, UserData } from '../db/schemas.js';
import { createLogger } from '../utils/index.js';
import {
  bestMuxVideo,
  muxRegistry,
  selectMuxPairAsync,
  type MuxPair,
  type StreamMergePoolOptions,
} from './index.js';

const logger = createLogger('mux');
const STREAM_MERGE_SELECTION_TIMEOUT_MS = 45_000;

const MUX_ADDON = {
  instanceId: 'streammux',
  preset: { id: 'streammux', type: 'mux', options: {} },
  manifestUrl: 'https://aiostreams.example/mux/manifest.json',
  enabled: true,
  name: 'MUX',
  timeout: 60,
  formatPassthrough: true,
} as const;

export function shouldInjectLegacyMux(
  userData: UserData,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return !(
    env.STREAM_MERGE_ENABLED === '1' &&
    env.MUX_ENABLED === '1' &&
    userData.streamMerge?.enabled === true
  );
}

export async function injectMuxStreams(
  streams: ParsedStream[],
  baseUrl: string
): Promise<ParsedStream[]> {
  const pair = await selectMuxPairAsync(
    streams.filter((stream) => stream.addon.preset.type !== 'streammerge')
  );
  if (!pair) return streams;

  const sessionId = muxRegistry.create(
    pair.video.url!,
    pair.audio.url!,
    pair.video.requestHeaders ?? pair.video.responseHeaders,
    pair.audio.requestHeaders ?? pair.audio.responseHeaders,
    pair.audioTrackIndex
  );

  logger.info(
    {
      sessionId,
      videoFilename: pair.video.filename,
      audioFilename: pair.audio.filename,
      audioTrackIndex: pair.audioTrackIndex,
    },
    'injecting MUX stream: video + PT audio'
  );

  const muxStream = {
    id: `mux-${sessionId}`,
    type: 'http',
    indexer: 'streammux',
    url: `${baseUrl}/mux/${sessionId}`,
    filename: pair.video.filename ?? 'MUX PT-BR',
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...pair.video.parsedFile,
      languages: ['Portuguese'],
    },
    addon: MUX_ADDON,
    originalName: 'MUX PT-BR',
    originalDescription: `Video: ${pair.video.filename ?? 'best'} + Audio PT-BR: ${pair.audio.filename ?? 'PT-BR'}`,
  } as unknown as ParsedStream;

  return [...streams, muxStream];
}

const STREAM_MERGE_ADDON: Addon = {
  instanceId: 'streammerge',
  preset: { id: 'streammerge', type: 'streammerge', options: {} },
  manifestUrl: 'https://aiostreams.example/stream-merge/manifest.json',
  enabled: true,
  name: 'Stream Merge',
  timeout: 60,
  formatPassthrough: true,
};

type StreamMergeLanguage = NonNullable<UserData['preferredLanguages']>[number];

function describeOrigin(stream: ParsedStream): string {
  const service = stream.service ? ` / ${stream.service.id}` : '';
  return `${stream.addon.name}${service}: ${stream.filename ?? 'unknown'}`;
}

export function buildClientMergeStream(
  pair: MuxPair,
  label: string,
  pinToTop = false
): ParsedStream {
  const { video, audio } = pair;
  const audioHeaders = pair.audio.requestHeaders ?? pair.audio.responseHeaders;
  return {
    // Preserve every video-derived sort/SEL field, including precomputed scores.
    ...video,
    id: `stream-merge-client-${video.id}`,
    type: 'http',
    indexer: 'streammerge',
    url: video.url!,
    filename: video.filename ?? `Stream Merge ${label}`,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...video.parsedFile,
      languages: [
        ...new Set([...(video.parsedFile?.languages ?? []), label]),
      ],
    },
    addon: pinToTop
      ? { ...STREAM_MERGE_ADDON, pinPosition: 'top' as const }
      : STREAM_MERGE_ADDON,
    originalName: 'Stream Merge (client)',
    originalDescription: `Video [${describeOrigin(video)}] + Audio ${label} [${describeOrigin(audio)}]. The player must support behaviorHints.audioUrl.`,
    otherBehaviorHints: {
      ...video.otherBehaviorHints,
      audioUrl: audio.url!,
      ...(audioHeaders && Object.keys(audioHeaders).length > 0
        ? { audioHeaders }
        : {}),
    },
    // The client fetches the video directly; do not leak donor alternatives.
    failoverVariants: undefined,
    passthrough: undefined,
    preloading: undefined,
    nzbUrl: undefined,
    infoUrl: undefined,
    releaseKey: undefined,
    servers: undefined,
    rarUrls: undefined,
    zipUrls: undefined,
    '7zipUrls': undefined,
    tgzUrls: undefined,
    tarUrls: undefined,
    ytId: undefined,
    externalUrl: undefined,
    message: undefined,
    error: undefined,
  };
}

/** Merge-scoped options on top of the positional arguments kept for callers. */
export interface StreamMergeInjectionOptions extends StreamMergePoolOptions {
  /** Expose only the injected merge stream, not the donor candidates. */
  onlyMerged?: boolean;
}

export async function injectStreamMergeStreams(
  streams: ParsedStream[],
  baseUrl: string,
  language?: StreamMergeLanguage,
  languages?: string[],
  pinToTop = false,
  trustedAudioAddons?: string[],
  refreshStreams?: () => Promise<ParsedStream[]>,
  mode: 'server' | 'client' | 'hls' = 'server',
  options: StreamMergeInjectionOptions = {}
): Promise<ParsedStream[]> {
  const preferred = language
    ? [language]
    : languages?.filter(Boolean) ?? [];
  const isDonor = (stream: ParsedStream): boolean =>
    !['streammerge', 'streammux'].includes(stream.addon.preset.type) &&
    !['streammerge', 'streammux'].includes(stream.indexer ?? '');
  const poolOptions: StreamMergePoolOptions = {
    minResolution: options.minResolution,
    maxResolution: options.maxResolution,
    videoAddons: options.videoAddons,
    audioAddons: options.audioAddons,
    streamTypes: options.streamTypes,
    filters: options.filters,
  };
  const selectionOptions = {
    language,
    languages: preferred.length > 0 ? preferred : undefined,
    trustedAudioAddons,
    ...poolOptions,
  };
  const candidates = streams.filter(isDonor);
  const video = bestMuxVideo(candidates, poolOptions);
  if (!video) {
    if (options.onlyMerged) {
      logger.warn(
        { mode },
        'onlyMerged is on but no eligible video donor was found; returning the full stream list'
      );
    }
    return streams;
  }
  const label = language ?? preferred[0] ?? 'Portuguese';

  if (mode === 'client') {
    try {
      const refreshed = refreshStreams ? await refreshStreams() : streams;
      const refreshedCandidates = refreshed.filter(isDonor);
      const pair = await selectMuxPairAsync(refreshedCandidates, {
        ...selectionOptions,
        timeoutMs: 15_000,
      });
      if (!pair) {
        logger.warn(
          { language: label },
          'client Stream Merge selection found no pair, skipping injection'
        );
        return streams;
      }
      logger.info(
        {
          language: label,
          videoFilename: pair.video.filename,
          audioFilename: pair.audio.filename,
        },
        'injecting client Stream Merge stream'
      );
      const mergeStream = buildClientMergeStream(pair, label, pinToTop);
      return options.onlyMerged ? [mergeStream] : [...streams, mergeStream];
    } catch (error) {
      logger.warn(
        {
          err: error instanceof Error ? error.message : String(error),
          language: label,
        },
        'client Stream Merge selection failed, skipping injection'
      );
      return streams;
    }
  }

  const sessionId = muxRegistry.createPending(async () => {
    const refreshed = refreshStreams ? await refreshStreams() : streams;
    const refreshedCandidates = refreshed.filter(isDonor);
    return selectMuxPairAsync(refreshedCandidates, {
      ...selectionOptions,
      timeoutMs: STREAM_MERGE_SELECTION_TIMEOUT_MS,
    });
  }, mode === 'hls');

  logger.info(
    {
      sessionId,
      language: label,
      languages: preferred,
      videoFilename: video.filename,
    },
    'injecting pending Stream Merge stream'
  );

  const mergeStream: ParsedStream = {
    // Preserve every video-derived sort/SEL field, including precomputed scores.
    ...video,
    id: `stream-merge-${sessionId}`,
    type: 'http',
    indexer: 'streammerge',
    url:
      mode === 'hls'
        ? `${baseUrl}/mux/${sessionId}/index.m3u8`
        : `${baseUrl}/mux/${sessionId}`,
    filename: video.filename ?? `Stream Merge ${label}`,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...video.parsedFile,
      languages: [
        ...new Set([...(video.parsedFile?.languages ?? []), label]),
      ],
    },
    addon: pinToTop
      ? { ...STREAM_MERGE_ADDON, pinPosition: 'top' as const }
      : STREAM_MERGE_ADDON,
    originalName: 'Stream Merge',
    originalDescription: `Stream Merge pending: Video [${describeOrigin(video)}]. Audio ${label} will be strictly validated when playback starts; no pair is confirmed yet.`,
    // The session owns source headers/playback; do not leak donor alternatives.
    service: undefined,
    proxied: undefined,
    requestHeaders: undefined,
    responseHeaders: undefined,
    nzbUrl: undefined,
    infoUrl: undefined,
    releaseKey: undefined,
    servers: undefined,
    rarUrls: undefined,
    zipUrls: undefined,
    '7zipUrls': undefined,
    tgzUrls: undefined,
    tarUrls: undefined,
    ytId: undefined,
    externalUrl: undefined,
    failoverVariants: undefined,
    passthrough: undefined,
    preloading: undefined,
    otherBehaviorHints: mode === 'hls' ? { notWebReady: true } : undefined,
    notWebReady: mode === 'hls' ? true : video.notWebReady,
    message: undefined,
    error: undefined,
    // Filters/sort/limit see video-only metadata; /mux does the real A/V processing.
    size: video.size,
    duration: video.duration,
    bitrate: video.bitrate,
  };

  return options.onlyMerged ? [mergeStream] : [...streams, mergeStream];
}
