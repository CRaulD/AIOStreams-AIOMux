import { beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import '../index.js';
import {
  clearStreamMergeSelectionCache,
  injectStreamMergePresetStreams,
  injectStreamMergeStreams,
  isStrictClientCrossFileConsensus,
  orderStreamMergeCards,
  resolveClientAudioDelayMs,
} from './inject.js';
import { muxProbe, muxRegistry, type MuxPair } from './index.js';
import { capacityGuard } from './capacity-guard.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { setLogLevel } from '../logging/logger.js';
import {
  StreamMergeSchema,
  type ParsedStream,
  type StreamMergePreset,
} from '../db/schemas.js';

function makeStream(overrides: Partial<ParsedStream> = {}): ParsedStream {
  return {
    id: Math.random().toString(),
    type: 'http',
    url: 'http://127.0.0.1:1/video.mkv',
    filename: 'Movie.1080p.WEB-DL.mkv',
    size: 1_000,
    addon: {
      instanceId: 'video',
      preset: { id: 'video', type: 'test', options: {} },
      manifestUrl: 'https://example.com/video/manifest.json',
      enabled: true,
      name: 'Video Addon',
      timeout: 60,
      formatPassthrough: true,
    },
    parsedFile: {
      resolution: '1080p',
      quality: 'WEB-DL',
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: ['English'],
    },
    ...overrides,
  };
}

function parsedFile(
  overrides: Partial<NonNullable<ParsedStream['parsedFile']>> = {}
): NonNullable<ParsedStream['parsedFile']> {
  return {
    audioChannels: [],
    visualTags: [],
    audioTags: [],
    languages: ['English'],
    ...overrides,
  };
}

function audioStream(
  url: string,
  language: string,
  code: string
): ParsedStream {
  return makeStream({
    url,
    filename: `Movie.${code}.mkv`,
    addon: {
      instanceId: 'audio',
      preset: { id: 'audio', type: 'test', options: {} },
      manifestUrl: 'https://example.com/audio/manifest.json',
      enabled: true,
      name: 'Audio Addon',
      timeout: 60,
      formatPassthrough: true,
    },
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: [language],
      audioTracks: [{ lang: code, channels: '2.0' }],
    },
  });
}

function hlsFile(url: string) {
  return {
    file: {
      size: 1_048_576,
      hlsUrl: url,
      open: async () => Readable.from([]),
    },
    sequential: false,
  };
}

const AUDIO_LANGUAGES: Record<string, string> = {
  'audio-pt.mkv': 'por',
  'audio-en.mkv': 'eng',
  'audio-es.mkv': 'spa',
};

function mockProbe(t: TestContext) {
  const opened: string[] = [];
  t.mock.method(muxProbe, 'open', async (url: string) => {
    opened.push(url);
    return hlsFile(url);
  });
  t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
    const file = new URL(url).pathname.split('/').pop() ?? '';
    if (file === 'audio.mkv') {
      return {
        chapters: false,
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'aac',
            channels: 2,
          },
        ],
      };
    }
    const lang = AUDIO_LANGUAGES[file];
    if (lang) {
      return {
        chapters: false,
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: lang,
            codec: 'aac',
            channels: 2,
          },
        ],
      };
    }
    return {
      chapters: false,
      duration: 100,
      tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
    };
  });
  return opened;
}

function preset(raw: Record<string, unknown>): StreamMergePreset {
  const config = StreamMergeSchema.parse({
    presets: [
      {
        id: 'p',
        name: 'P',
        enabled: true,
        mode: 'hls',
        filters: {},
        hls: { profile: 'default' },
        ...raw,
      },
    ],
  });
  assert.ok(config);
  return config.presets[0]!;
}

function sessionIds(): string[] {
  return [
    ...(
      muxRegistry as unknown as { sessions: Map<string, unknown> }
    ).sessions.keys(),
  ];
}

function sessionIdOf(card: ParsedStream): string {
  assert.ok(card.id.startsWith('stream-merge-'));
  return card.id.slice('stream-merge-'.length);
}

function cardsOf(streams: ParsedStream[]): ParsedStream[] {
  return streams.filter((stream) => stream.indexer === 'streammerge');
}

beforeEach(() => {
  clearStreamMergeSelectionCache();
});

describe('injectStreamMergePresetStreams', () => {
  it('leaves the stream list untouched when no preset is visible', async (t) => {
    const opened = mockProbe(t);
    const video = makeStream({ url: 'https://none.test/video.mkv' });
    const streams = [video];
    const result = await injectStreamMergePresetStreams(
      streams,
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'hidden',
              name: 'Hidden',
              enabled: false,
              language: 'Portuguese',
            }),
            index: 0,
          },
        ],
        waitBudgetMs: 500,
        pinToTop: true,
        onlyMerged: true,
      }
    );
    assert.equal(result, streams, 'returns the very same list');
    assert.deepEqual(opened, []);
  });

  it('creates one card per visible preset with its own language, snapshot and HLS profile', async (t) => {
    mockProbe(t);
    const base = 'https://preset-card.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
    const enAudio = audioStream(`${base}/audio-en.mkv`, 'English', 'eng');
    const presets = [
      {
        preset: preset({
          id: 'hidden',
          name: 'Hidden',
          enabled: false,
          language: 'Portuguese',
        }),
        index: 0,
      },
      {
        preset: preset({
          id: 'pt',
          name: 'Full HD',
          language: 'Portuguese',
          hls: { profile: 'balanced' },
        }),
        index: 1,
      },
      {
        preset: preset({
          id: 'en',
          name: 'English',
          language: 'English',
          hls: { profile: 'eco' },
        }),
        index: 2,
      },
    ];
    const result = await injectStreamMergePresetStreams(
      [video, ptAudio, enAudio],
      'http://127.0.0.1:9',
      {
        presets,
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );

    const cards = cardsOf(result);
    assert.equal(cards.length, 2);
    assert.equal(result.length, 5, 'three originals plus two cards');
    assert.deepEqual(
      cards.map((card) => card.streamMergeOrigin?.presetId),
      ['pt', 'en'],
      'cards follow preset order'
    );
    assert.deepEqual(
      cards.map((card) => card.streamMergeOrigin?.presetIndex),
      [1, 2],
      'hidden presets keep their slot in the preset order'
    );
    assert.deepEqual(
      cards.map((card) => card.originalName),
      ['AIOMux · Full HD', 'AIOMux · English']
    );
    assert.equal(cards[0]!.addon.name, 'AIOMux · Full HD');
    assert.equal(cards[1]!.addon.name, 'AIOMux · English');

    const ptId = sessionIdOf(cards[0]!);
    const enId = sessionIdOf(cards[1]!);
    assert.notEqual(ptId, enId);
    const ptSession = muxRegistry.peek(ptId);
    const enSession = muxRegistry.peek(enId);
    assert.ok(ptSession?.streamMerge);
    assert.ok(enSession?.streamMerge);
    assert.equal(ptSession.streamMerge.presetId, 'pt');
    assert.equal(ptSession.streamMerge.presetName, 'Full HD');
    assert.equal(ptSession.streamMerge.presetIndex, 1);
    assert.equal(ptSession.streamMerge.addonName, 'AIOMux · Full HD');
    assert.equal(ptSession.streamMerge.preset.language, 'Portuguese');
    assert.equal(ptSession.streamMerge.hls.profile, 'balanced');
    assert.equal(ptSession.streamMerge.hls.syncWaitMs, 12_000);
    assert.equal(ptSession.streamMerge.hls.prefetchAhead, 2);
    assert.equal(enSession.streamMerge.presetId, 'en');
    assert.equal(enSession.streamMerge.preset.language, 'English');
    assert.equal(enSession.streamMerge.hls.profile, 'eco');
    assert.equal(enSession.streamMerge.hls.syncWaitMs, 6_000);
    assert.equal(enSession.streamMerge.hls.prefetch, false);

    const ptReady = await muxRegistry.resolve(ptId);
    const enReady = await muxRegistry.resolve(enId);
    assert.equal(ptReady?.audioUrl, ptAudio.url);
    assert.equal(enReady?.audioUrl, enAudio.url);
  });

  it('reuses nothing across presets with the same selectors but different HLS profiles', async (t) => {
    mockProbe(t);
    const base = 'https://preset-hls-key.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const audio = audioStream(`${base}/audio.mkv`, 'Portuguese', 'por');
    const result = await injectStreamMergePresetStreams(
      [video, audio],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'balanced',
              name: 'Balanced',
              language: 'Portuguese',
              hls: { profile: 'balanced' },
            }),
            index: 0,
          },
          {
            preset: preset({
              id: 'fast',
              name: 'Fast',
              language: 'Portuguese',
              hls: { profile: 'fast' },
            }),
            index: 1,
          },
        ],
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    const cards = cardsOf(result);
    assert.equal(cards.length, 2);
    const ids = cards.map(sessionIdOf);
    assert.equal(new Set(ids).size, 2, 'each preset gets its own session');
    assert.equal(
      muxRegistry.peek(ids[0]!)?.streamMerge?.hls.profile,
      'balanced'
    );
    assert.equal(muxRegistry.peek(ids[1]!)?.streamMerge?.hls.profile, 'fast');
    assert.equal(
      muxRegistry.peek(ids[1]!)?.streamMerge?.hls.syncWaitMs,
      14_000
    );
  });

  it('shares one list wait deadline across all presets and keeps selections running', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockProbe(t);
    t.mock.method(muxProbe, 'open', async (url: string) => {
      await gate;
      return hlsFile(url);
    });
    const base = 'https://preset-budget.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
    const enAudio = audioStream(`${base}/audio-en.mkv`, 'English', 'eng');
    const before = new Set(sessionIds());
    const started = Date.now();
    let result: ParsedStream[] = [];
    try {
      result = await injectStreamMergePresetStreams(
        [video, ptAudio, enAudio],
        'http://127.0.0.1:9',
        {
          presets: [
            {
              preset: preset({
                id: 'pt',
                name: 'PT',
                language: 'Portuguese',
              }),
              index: 0,
            },
            {
              preset: preset({
                id: 'en',
                name: 'EN',
                language: 'English',
              }),
              index: 1,
            },
          ],
          waitBudgetMs: 100,
          preserveVideoOrder: true,
          selectionTimeoutMs: 5_000,
        }
      );
    } finally {
      release();
    }
    const elapsed = Date.now() - started;
    assert.ok(
      elapsed < 1_500,
      `two presets share one 100ms budget (${elapsed}ms)`
    );
    assert.deepEqual(cardsOf(result), []);
    assert.equal(
      result.length,
      3,
      'originals are returned without unconfirmed cards'
    );
    const created = sessionIds().filter((id) => !before.has(id));
    assert.equal(created.length, 2);
    const resolved = await Promise.all(
      created.map((id) => muxRegistry.resolve(id))
    );
    assert.ok(resolved.every((session) => session !== null));
    const audioUrls = resolved.map((session) => session?.audioUrl).sort();
    assert.deepEqual(audioUrls, [ptAudio.url, enAudio.url].sort());
  });

  it('skips presets with no eligible audio while keeping the other cards', async (t) => {
    mockProbe(t);
    const base = 'https://preset-missing.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
    const result = await injectStreamMergePresetStreams(
      [video, ptAudio],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'es',
              name: 'Spanish',
              language: 'Spanish',
            }),
            index: 0,
          },
          {
            preset: preset({
              id: 'pt',
              name: 'Portuguese',
              language: 'Portuguese',
            }),
            index: 1,
          },
        ],
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    const cards = cardsOf(result);
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.streamMergeOrigin?.presetId, 'pt');
    assert.equal(cards[0]!.streamMergeOrigin?.presetIndex, 1);
    assert.equal(result.length, 3);
  });

  it('returns only the confirmed cards in preset order when onlyMerged is on', async (t) => {
    mockProbe(t);
    const base = 'https://preset-only-merged.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
    const enAudio = audioStream(`${base}/audio-en.mkv`, 'English', 'eng');
    const result = await injectStreamMergePresetStreams(
      [video, ptAudio, enAudio],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'pt',
              name: 'Portuguese',
              language: 'Portuguese',
            }),
            index: 0,
          },
          {
            preset: preset({
              id: 'es',
              name: 'Spanish',
              language: 'Spanish',
            }),
            index: 1,
          },
          {
            preset: preset({
              id: 'en',
              name: 'English',
              language: 'English',
            }),
            index: 2,
          },
        ],
        onlyMerged: true,
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    assert.equal(result.length, 2);
    assert.ok(result.every((stream) => stream.indexer === 'streammerge'));
    assert.deepEqual(
      result.map((card) => card.streamMergeOrigin?.presetId),
      ['pt', 'en']
    );
  });

  it('creates a card even when the winning video already has the target audio', async (t) => {
    t.mock.method(muxProbe, 'open', async (url: string) => hlsFile(url));
    const base = 'https://preset-native.test';
    const native = makeStream({
      url: `${base}/video.mkv`,
      filename: 'Movie.2160p.PT.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        languages: ['Portuguese'],
        audioTracks: [{ lang: 'por', channels: '2.0' }],
      }),
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      if (url.endsWith('/video.mkv')) {
        return {
          chapters: false,
          duration: 100,
          tracks: [
            { type: 'video', index: 0, width: 3840, height: 2160 },
            {
              type: 'audio',
              index: 1,
              language: 'por',
              codec: 'aac',
              channels: 2,
              channelLayout: 'stereo',
              bitrate: 192000,
            },
          ],
        };
      }
      return { chapters: false, duration: 100, tracks: [] };
    });
    const presets = [
      {
        preset: preset({
          id: 'pt',
          name: 'Portuguese',
          language: 'Portuguese',
        }),
        index: 0,
      },
    ];
    const pinned = await injectStreamMergePresetStreams(
      [native],
      'http://127.0.0.1:9',
      {
        presets,
        pinToTop: true,
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    const pinnedCards = cardsOf(pinned);
    assert.equal(pinnedCards.length, 1);
    const pinnedCard = pinnedCards[0]!;
    assert.equal(pinned.length, 2, 'native stream plus the preset card');
    assert.equal(pinnedCard.streamMergeOrigin?.presetId, 'pt');
    assert.equal(pinnedCard.streamMergeOrigin?.presetName, 'Portuguese');
    assert.equal(pinnedCard.streamMergeOrigin?.presetIndex, 0);
    assert.equal(pinnedCard.streamMergeOrigin?.mode, 'confirmed');
    assert.equal(pinnedCard.originalName, 'AIOMux · Portuguese');
    assert.equal(pinnedCard.addon.name, 'AIOMux · Portuguese');
    assert.equal(pinnedCard.addon.pinPosition, 'top');
    assert.equal(
      pinnedCard.url,
      'http://127.0.0.1:9/mux/' + sessionIdOf(pinnedCard) + '/index.m3u8'
    );
    assert.equal(
      native.addon.pinPosition,
      undefined,
      'shared addon is untouched'
    );

    const unpinned = await injectStreamMergePresetStreams(
      [native],
      'http://127.0.0.1:9',
      {
        presets,
        pinToTop: false,
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    const unpinnedCards = cardsOf(unpinned);
    assert.equal(unpinnedCards.length, 1);
    assert.equal(unpinned.length, 2);
    assert.equal(unpinnedCards[0]!.addon.pinPosition, undefined);
    assert.notEqual(
      sessionIdOf(unpinnedCards[0]!),
      sessionIdOf(pinnedCard),
      'each request gets its own preset session'
    );
  });

  it('emits one direct AIOMux card per file when self audio wins and direct delivery is on', async (t) => {
    t.mock.method(muxProbe, 'open', async (url: string) => hlsFile(url));
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(''));
    const base = 'https://preset-direct.test';
    const sessionsBefore = new Set(sessionIds());
    const native = makeStream({
      url: `${base}/video.mkv`,
      filename: 'Movie.2160p.PT.mkv',
      requestHeaders: { authorization: 'Bearer direct-secret' },
      parsedFile: parsedFile({
        resolution: '2160p',
        languages: ['Portuguese'],
        audioTracks: [{ lang: 'por', channels: '2.0' }],
      }),
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      if (url.endsWith('/video.mkv')) {
        return {
          chapters: false,
          duration: 100,
          tracks: [
            { type: 'video', index: 0, width: 3840, height: 2160 },
            {
              type: 'audio',
              index: 1,
              language: 'por',
              codec: 'aac',
              channels: 2,
              channelLayout: 'stereo',
              bitrate: 192000,
            },
          ],
        };
      }
      return { chapters: false, duration: 100, tracks: [] };
    });
    const direct = await injectStreamMergePresetStreams(
      [native],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'pt',
              name: 'Portuguese',
              language: 'Portuguese',
            }),
            index: 0,
          },
          {
            preset: preset({
              id: 'pt-2',
              name: 'Portuguese 2',
              language: 'Portuguese',
            }),
            index: 1,
          },
        ],
        selfAudioDelivery: 'direct',
        pinToTop: true,
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    const directCards = cardsOf(direct);
    assert.equal(directCards.length, 1, 'deduplicated to one card per file');
    assert.equal(fetchMock.mock.callCount(), 0, 'direct mode never warms HLS');
    assert.deepEqual(
      sessionIds().filter((id) => !sessionsBefore.has(id)),
      [],
      'direct mode leaves no HLS selection session behind'
    );
    const card = directCards[0]!;
    assert.equal(card.url, native.url);
    assert.equal(card.id, `stream-merge-direct-pt-${native.id}`);
    assert.equal(card.indexer, 'streammerge');
    assert.equal(card.streamMergeOrigin?.mode, 'confirmed');
    assert.equal(card.streamMergeOrigin?.presetId, 'pt');
    assert.equal(card.streamMergeOrigin?.presetName, 'Portuguese');
    assert.equal(card.addon.name, 'AIOMux · Portuguese');
    assert.equal(card.addon.pinPosition, 'top');
    assert.deepEqual(card.requestHeaders, {
      authorization: 'Bearer direct-secret',
    });
    assert.doesNotMatch(String(card.url), /\/mux\//);
    assert.equal(direct.length, 2, 'native stream remains alongside the card');
    assert.equal(direct[0], native);
  });

  it('keeps building HLS when external audio wins even if direct self-audio delivery is on', async (t) => {
    mockProbe(t);
    const video = makeStream({
      url: 'https://preset-direct-external.test/video.mkv',
      filename: 'Movie.1080p.mkv',
    });
    const ptAudio = audioStream(
      'https://preset-direct-external.test/audio.mkv',
      'Portuguese',
      'por'
    );
    const result = await injectStreamMergePresetStreams(
      [video, ptAudio],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'pt',
              name: 'Portuguese',
              language: 'Portuguese',
            }),
            index: 0,
          },
        ],
        selfAudioDelivery: 'direct',
        onlyMerged: true,
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    assert.equal(result.length, 1);
    assert.match(
      result[0]!.url!,
      /^http:\/\/127\.0\.0\.1:9\/mux\/.+\/index\.m3u8$/
    );
  });

  it('returns only the deduplicated direct card when onlyMerged is on', async (t) => {
    t.mock.method(muxProbe, 'open', async (url: string) => hlsFile(url));
    const base = 'https://preset-direct-only.test';
    const native = makeStream({
      url: `${base}/video.mkv`,
      filename: 'Movie.2160p.PT.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        languages: ['Portuguese'],
        audioTracks: [{ lang: 'por', channels: '2.0' }],
      }),
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      if (url.endsWith('/video.mkv')) {
        return {
          chapters: false,
          duration: 100,
          tracks: [
            { type: 'video', index: 0, width: 3840, height: 2160 },
            {
              type: 'audio',
              index: 1,
              language: 'por',
              codec: 'aac',
              channels: 2,
            },
          ],
        };
      }
      return { chapters: false, duration: 100, tracks: [] };
    });
    const result = await injectStreamMergePresetStreams(
      [native],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'pt',
              name: 'Portuguese',
              language: 'Portuguese',
            }),
            index: 0,
          },
          {
            preset: preset({
              id: 'pt-2',
              name: 'Portuguese 2',
              language: 'Portuguese',
            }),
            index: 1,
          },
        ],
        selfAudioDelivery: 'direct',
        onlyMerged: true,
        waitBudgetMs: 5_000,
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
      }
    );
    assert.equal(result.length, 1);
    assert.equal(result[0]!.url, native.url);
    assert.equal(result[0]!.streamMergeOrigin?.presetId, 'pt');
  });

  it('runs one shared refresh per list request for every preset', async (t) => {
    mockProbe(t);
    const base = 'https://preset-refresh.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
    const enAudio = audioStream(`${base}/audio-en.mkv`, 'English', 'eng');
    let refreshes = 0;
    const before = new Set(sessionIds());
    await injectStreamMergePresetStreams(
      [video, ptAudio, enAudio],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'pt',
              name: 'Portuguese',
              language: 'Portuguese',
            }),
            index: 0,
          },
          {
            preset: preset({
              id: 'en',
              name: 'English',
              language: 'English',
            }),
            index: 1,
          },
        ],
        preserveVideoOrder: true,
        selectionTimeoutMs: 5_000,
        refreshStreams: async () => {
          refreshes += 1;
          return [video, ptAudio, enAudio];
        },
      }
    );
    const created = sessionIds().filter((id) => !before.has(id));
    assert.equal(created.length, 2);
    const resolved = await Promise.all(
      created.map((id) => muxRegistry.resolve(id))
    );
    assert.ok(resolved.every((session) => session !== null));
    assert.equal(refreshes, 1, 'refresh is shared across visible presets');
  });

  it('defers single-card probes until playback when AIOMUX_LAZY_PROBE=1', async (t) => {
    const prev = process.env.AIOMUX_LAZY_PROBE;
    process.env.AIOMUX_LAZY_PROBE = '1';
    t.after(() => {
      if (prev === undefined) delete process.env.AIOMUX_LAZY_PROBE;
      else process.env.AIOMUX_LAZY_PROBE = prev;
    });
    const opened = mockProbe(t);
    const base = 'https://lazy-single.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
    const before = new Set(sessionIds());

    const result = await injectStreamMergeStreams(
      [video, ptAudio],
      'http://127.0.0.1:9',
      'Portuguese',
      undefined,
      false,
      undefined,
      undefined,
      'hls',
      { waitBudgetMs: 1_000, selectionTimeoutMs: 5_000 }
    );

    const created = sessionIds().filter((id) => !before.has(id));
    assert.equal(created.length, 1);
    const card = result.find((s) => s.id === `stream-merge-${created[0]}`);
    assert.ok(card);
    assert.equal(card.streamMergeOrigin?.mode, 'pending');
    assert.deepEqual(opened, [], 'listing must not open any candidate URL');

    const resolved = await muxRegistry.resolve(created[0]!);
    assert.ok(resolved);
    assert.equal(resolved.videoUrl, video.url);
    assert.equal(resolved.audioUrl, ptAudio.url);
    assert.ok(opened.includes(video.url!));
    assert.ok(opened.includes(ptAudio.url!));
  });

  it('defers preset probes and capacity lease until playback when AIOMUX_LAZY_PROBE=1', async (t) => {
    const prev = process.env.AIOMUX_LAZY_PROBE;
    process.env.AIOMUX_LAZY_PROBE = '1';
    t.after(() => {
      if (prev === undefined) delete process.env.AIOMUX_LAZY_PROBE;
      else process.env.AIOMUX_LAZY_PROBE = prev;
    });
    const opened = mockProbe(t);
    const base = 'https://lazy-preset.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
    const before = new Set(sessionIds());
    const leasesBefore = capacityGuard.snapshot().activeSelections;

    const result = await injectStreamMergePresetStreams(
      [video, ptAudio],
      'http://127.0.0.1:9',
      {
        presets: [
          {
            preset: preset({
              id: 'pt',
              name: 'Portuguese',
              language: 'Portuguese',
            }),
            index: 0,
          },
        ],
        preserveVideoOrder: true,
        waitBudgetMs: 1_000,
        selectionTimeoutMs: 5_000,
      }
    );

    const created = sessionIds().filter((id) => !before.has(id));
    assert.equal(created.length, 1);
    const card = result.find((s) => s.id === `stream-merge-${created[0]}`);
    assert.ok(card);
    assert.equal(card.streamMergeOrigin?.mode, 'pending');
    assert.equal(card.streamMergeOrigin?.presetId, 'pt');
    assert.deepEqual(opened, [], 'listing must not open any candidate URL');
    assert.equal(
      capacityGuard.snapshot().activeSelections,
      leasesBefore,
      'lazy listing must not hold a capacityGuard selection lease'
    );

    const resolved = await muxRegistry.resolve(created[0]!);
    assert.ok(resolved);
    assert.equal(resolved.videoUrl, video.url);
    assert.equal(resolved.audioUrl, ptAudio.url);
    assert.ok(opened.includes(video.url!));
    assert.ok(opened.includes(ptAudio.url!));
    assert.equal(
      capacityGuard.snapshot().activeSelections,
      leasesBefore,
      'selection lease must be released after lazy resolve completes'
    );
  });
});

describe('orderStreamMergeCards', () => {
  function card(index: number, name: string): ParsedStream {
    return makeStream({
      id: `card-${index}`,
      indexer: 'streammerge',
      streamMergeOrigin: {
        presetId: name,
        presetName: name,
        presetIndex: index,
      },
    });
  }
  function plain(id: string): ParsedStream {
    return makeStream({ id });
  }

  it('returns only cards in preset order when onlyMerged is on', () => {
    const b = card(2, 'B');
    const a = card(0, 'A');
    const c = card(1, 'C');
    const result = orderStreamMergeCards([plain('x'), b, plain('y'), a, c], {
      onlyMerged: true,
    });
    assert.deepEqual(
      result.map((stream) => stream.id),
      [a.id, c.id, b.id]
    );
  });

  it('moves cards to the top in preset order when pinToTop is on', () => {
    const b = card(2, 'B');
    const a = card(0, 'A');
    const c = card(1, 'C');
    const result = orderStreamMergeCards([plain('x'), b, plain('y'), a, c], {
      pinToTop: true,
    });
    assert.deepEqual(
      result.map((stream) => stream.id),
      [a.id, c.id, b.id, 'x', 'y']
    );
  });

  it('refills the sorter card positions in preset order when pinToTop is off', () => {
    const a = card(0, 'A');
    const c = card(2, 'C');
    const result = orderStreamMergeCards([plain('x'), c, plain('y'), a], {
      pinToTop: false,
    });
    assert.deepEqual(
      result.map((stream) => stream.id),
      ['x', a.id, 'y', c.id]
    );
  });

  it('leaves lists without preset cards untouched', () => {
    const streams = [
      makeStream({ id: 'legacy-card', indexer: 'streammerge' }),
      plain('x'),
    ];
    assert.equal(orderStreamMergeCards(streams, { onlyMerged: true }), streams);
  });
});

describe('client Stream Merge sync gating', () => {
  it('rejects intra-donor results unless they are strict cross-file consensus', () => {
    const base = {
      offsetSec: 0.35,
      confidence: 0.35,
      agreeingWindows: 3,
      spreadSec: 0.03,
    };
    assert.equal(isStrictClientCrossFileConsensus(base), false);
    assert.equal(
      isStrictClientCrossFileConsensus({ ...base, crossFile: false }),
      false
    );
    assert.equal(
      isStrictClientCrossFileConsensus({ ...base, crossFile: true }),
      true
    );
    assert.equal(
      isStrictClientCrossFileConsensus({
        ...base,
        crossFile: true,
        confidence: 0.349,
      }),
      false
    );
  });

  it('skips suspicious pairs before cache/probe and emits the Direct card without audioDelayMs', async (t) => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(500, { 'content-type': 'text/plain' }).end('no');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      const video = makeStream({ url: `${base}/video.mkv` });
      const audio = audioStream(`${base}/audio-pt.mkv`, 'Portuguese', 'por');
      const suspicious: MuxPair = {
        video,
        audio,
        audioTrackIndex: 0,
        audioLanguage: 'por',
        videoDurationSec: 100,
        audioDurationSec: 101,
        requireSyncConfirm: true,
      };
      const previousLevel = process.env.LOG_LEVEL;
      setLogLevel('info');
      const lines: Record<string, unknown>[] = [];
      const onLine = ({ line }: { line: string }) => {
        try {
          lines.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // ignore non-JSON lines
        }
      };
      logRingBuffer.bus.on('line', onLine);
      let suspiciousResult: number | undefined;
      try {
        suspiciousResult = await resolveClientAudioDelayMs(suspicious);
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        logRingBuffer.bus.removeListener('line', onLine);
        setLogLevel(previousLevel ?? 'error');
      }
      assert.equal(suspiciousResult, undefined);
      const skipLog = lines.find(
        (line) => line.msg === 'client Stream Merge audio sync skipped'
      );
      assert.ok(skipLog, 'expected the suspicious skip log');
      assert.equal(skipLog.reason, 'suspicious-gap');
      assert.equal(skipLog.requireSyncConfirm, true);
      assert.equal(requests, 0, 'suspicious pair must not run the ffprobe/ffmpeg probe');
      assert.equal(
        await resolveClientAudioDelayMs({ ...suspicious, requireSyncConfirm: undefined }),
        undefined
      );
      assert.ok(
        requests > 0,
        'suspicious skip must not have cached a zero delay for later non-confirm opens'
      );

      // End-to-end client card: a >15s gap marks the pair suspicious, yet the
      // Direct card is still emitted (fail-open) without audioDelayMs.
      t.mock.method(muxProbe, 'open', async (url: string) => hlsFile(url));
      t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
        url.endsWith('/video.mkv')
          ? {
              chapters: false,
              duration: 100,
              tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
            }
          : {
              chapters: false,
              duration: 120,
              tracks: [
                {
                  type: 'audio',
                  index: 0,
                  language: 'por',
                  codec: 'aac',
                  channels: 2,
                },
              ],
            }
      );
      clearStreamMergeSelectionCache();
      const cardBase = 'https://suspicious-direct.test';
      const cardVideo = makeStream({ url: `${cardBase}/video.mkv` });
      const cardAudio = audioStream(`${cardBase}/audio-pt.mkv`, 'Portuguese', 'por');
      const before = Date.now();
      const result = await injectStreamMergeStreams(
        [cardVideo, cardAudio],
        'http://127.0.0.1:9',
        'Portuguese',
        undefined,
        false,
        undefined,
        undefined,
        'client',
        { waitBudgetMs: 2_000, selectionTimeoutMs: 5_000 }
      );
      assert.ok(
        Date.now() - before < 2_000,
        'suspicious client selection must skip the probe and settle quickly'
      );
      const card = result.find((stream) => stream.indexer === 'streammerge');
      assert.ok(card, 'Direct card must still be emitted');
      assert.equal(card.otherBehaviorHints?.audioDelayMs, undefined);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
