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
  const pair = await selectMuxPairAsync(streams);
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
  language: StreamMergeLanguage
): Promise<ParsedStream[]> {
  const pair = await selectMuxPairAsync(streams, {
    language,
    requireLanguageTrack: true,
  });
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
      language,
      videoFilename: pair.video.filename,
      audioFilename: pair.audio.filename,
      audioTrackIndex: pair.audioTrackIndex,
    },
    'injecting Stream Merge stream'
  );

  const mergeStream: ParsedStream = {
    id: `stream-merge-${sessionId}`,
    type: 'http',
    indexer: 'streammerge',
    url: `${baseUrl}/mux/${sessionId}`,
    filename: pair.video.filename ?? `Stream Merge ${language}`,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...pair.video.parsedFile,
      languages: pair.video.parsedFile?.languages ?? [],
    },
    // Filters/sort/limit see video-only metadata; /mux does the real A/V processing.
    size: pair.video.size,
    duration: pair.video.duration,
    bitrate: pair.video.bitrate,
    addon: STREAM_MERGE_ADDON,
    originalName: 'Stream Merge',
    originalDescription: `Video [${describeOrigin(pair.video)}] + Audio ${language} [${describeOrigin(pair.audio)}]`,
  };

  return [...streams, mergeStream];
}
