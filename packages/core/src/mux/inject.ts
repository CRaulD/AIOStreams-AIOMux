import type { ParsedStream } from '../db/schemas.js';
import { muxRegistry, selectMuxPair } from './index.js';

const MUX_ADDON = {
  instanceId: 'streammux',
  preset: { id: 'streammux', type: 'mux', options: {} },
  manifestUrl: 'https://aiostreams.example/mux/manifest.json',
  enabled: true,
  name: 'MUX',
  timeout: 60,
  formatPassthrough: true,
} as const;

export function injectMuxStreams(
  streams: ParsedStream[],
  baseUrl: string
): ParsedStream[] {
  const pair = selectMuxPair(streams);
  if (!pair) return streams;

  const sessionId = muxRegistry.create(pair.video.url!, pair.audio.url!);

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
