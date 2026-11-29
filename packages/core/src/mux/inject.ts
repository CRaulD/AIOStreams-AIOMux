import type { Addon, ParsedStream, UserData } from '../db/schemas.js';
import { createLogger } from '../utils/index.js';
import { muxRegistry, selectMuxPairAsync } from './index.js';

const logger = createLogger('mux');

const MUX_ADDON = {
  instanceId: 'streammux',
  preset: { id: 'streammux', type: 'mux', options: {} },
  manifestUrl: 'https://aiostreams.example/mux/manifest.json',
  enabled: true,
  name: 'MUX',
  timeout: 60,
  formatPassthrough: true,
} as const;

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

export async function injectStreamMergeStreams(
  streams: ParsedStream[],
  baseUrl: string,
  language?: StreamMergeLanguage,
  languages?: string[],
  pinToTop = false
): Promise<ParsedStream[]> {
  const preferred = language
    ? [language]
    : languages?.filter(Boolean) ?? [];
  const pair = await selectMuxPairAsync(streams, {
    language,
    languages: preferred.length > 0 ? preferred : undefined,
  });
  if (!pair) return streams;
  const label = pair.audioLanguage;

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
      language: label,
      languages: preferred,
      videoFilename: pair.video.filename,
      audioFilename: pair.audio.filename,
      audioTrackIndex: pair.audioTrackIndex,
    },
    'injecting Stream Merge stream'
  );

  const mergeStream: ParsedStream = {
    // Preserve every video-derived sort/SEL field, including precomputed scores.
    ...pair.video,
    id: `stream-merge-${sessionId}`,
    type: 'http',
    indexer: 'streammerge',
    url: `${baseUrl}/mux/${sessionId}`,
    filename: pair.video.filename ?? `Stream Merge ${label}`,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...pair.video.parsedFile,
      languages: [
        ...new Set([...(pair.video.parsedFile?.languages ?? []), label]),
      ],
    },
    addon: pinToTop
      ? { ...STREAM_MERGE_ADDON, pinPosition: 'top' as const }
      : STREAM_MERGE_ADDON,
    originalName: 'Stream Merge',
    originalDescription: `Video [${describeOrigin(pair.video)}] + Audio ${label} [${describeOrigin(pair.audio)}]`,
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
    otherBehaviorHints: undefined,
    message: undefined,
    error: undefined,
    // Filters/sort/limit see video-only metadata; /mux does the real A/V processing.
    size: pair.video.size,
    duration: pair.video.duration,
    bitrate: pair.video.bitrate,
  };

  return [...streams, mergeStream];
}
