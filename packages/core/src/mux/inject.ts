import type { ParsedStream } from '../db/schemas.js';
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
