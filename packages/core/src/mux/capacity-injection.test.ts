import {
  afterEach,
  beforeEach,
  describe,
  it,
  type TestContext,
} from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import '../index.js';
import {
  applyStreamMergeDeferredCards,
  clearStreamMergeSelectionCache,
  createStreamMergeDeferredCards,
  injectStreamMergePresetStreams,
} from './inject.js';
import { muxProbe, muxRegistry } from './index.js';
import { resolveStreamMergeHlsConfig } from './presets.js';
import { formatStreamForDisplay } from './merge-card.js';
import {
  capacityGuard,
  resetCapacityGuardForTesting,
} from './capacity-guard.js';
import type { CapacityHardwareProbe } from './capacity-probe.js';
import {
  StreamMergeSchema,
  type ParsedStream,
  type StreamMergePreset,
} from '../db/schemas.js';

function fakeProbe(
  overrides: Partial<CapacityHardwareProbe> = {}
): CapacityHardwareProbe {
  return {
    ts: 1_000_000,
    source: 'cgroup-v1',
    cpuCores: 2,
    cpuUsageCores: 0,
    memoryTotalBytes: 12 * 1024 ** 3,
    memoryUsedBytes: 1 * 1024 ** 3,
    memoryCacheBytes: 512 * 1024 ** 2,
    memoryAvailableBytes: 11 * 1024 ** 3,
    memoryBaselineBytes: 300 * 1024 ** 2,
    diskTotalBytes: 97 * 1024 ** 3,
    diskFreeBytes: 56 * 1024 ** 3,
    bandwidthMbps: null,
    ffmpegAvailable: true,
    oomKillCount: 0,
    recentOom: false,
    oomCounterStatus: 'available',
    oomDetectedAt: null,
    oomCooldownMs: 10 * 60 * 1000,
    ...overrides,
  };
}

function makeVideo(url: string): ParsedStream {
  return {
    id: Math.random().toString(),
    type: 'http',
    url,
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
  };
}

function preset(raw: Record<string, unknown> = {}): StreamMergePreset {
  const config = StreamMergeSchema.parse({
    presets: [
      {
        id: 'p',
        name: 'Balanced',
        enabled: true,
        mode: 'hls',
        language: 'Portuguese',
        filters: {},
        hls: { profile: 'balanced' },
        ...raw,
      },
    ],
  });
  assert.ok(config);
  return config.presets[0]!;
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

function sessionCount(): number {
  return (muxRegistry as unknown as { sessions: Map<string, unknown> }).sessions
    .size;
}

const originalGuard = process.env.AIOMUX_GUARD_ENABLED;
const originalBestOfBoth = process.env.STREAM_MERGE_BEST_OF_BOTH;
const originalPrefetch = process.env.MUX_HLS_PREFETCH;

beforeEach(() => {
  clearStreamMergeSelectionCache();
  resetCapacityGuardForTesting();
  process.env.AIOMUX_GUARD_ENABLED = '1';
  process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
  process.env.MUX_HLS_PREFETCH = '0';
});

afterEach(() => {
  resetCapacityGuardForTesting();
  if (originalGuard === undefined) delete process.env.AIOMUX_GUARD_ENABLED;
  else process.env.AIOMUX_GUARD_ENABLED = originalGuard;
  if (originalBestOfBoth === undefined)
    delete process.env.STREAM_MERGE_BEST_OF_BOTH;
  else process.env.STREAM_MERGE_BEST_OF_BOTH = originalBestOfBoth;
  if (originalPrefetch === undefined) delete process.env.MUX_HLS_PREFETCH;
  else process.env.MUX_HLS_PREFETCH = originalPrefetch;
});

describe('AIOMux capacity diagnostics in preset injection', () => {
  it('emits a non-playable diagnostic card before probing when ffmpeg is missing', async (t: TestContext) => {
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    capacityGuard.setProbeForTesting(fakeProbe({ ffmpegAvailable: false }));
    const before = sessionCount();
    const video = makeVideo('https://guard.test/video.mkv');
    const result = await injectStreamMergePresetStreams(
      [video],
      'http://127.0.0.1:9',
      {
        presets: [{ preset: preset(), index: 2 }],
        waitBudgetMs: 200,
        onlyMerged: true,
      }
    );
    assert.equal(opened.length, 0, 'no probe should start when blocked');
    assert.equal(sessionCount(), before, 'no mux session should be created');
    assert.equal(result.length, 1);
    const card = result[0]!;
    assert.equal(card.indexer, 'streammerge');
    assert.equal(card.url, undefined);
    assert.equal(card.originalName, 'AIOMux · Balanced');
    assert.ok(card.originalDescription?.includes('ffmpeg_unavailable'));
    assert.ok(card.originalDescription?.includes('Playback unavailable'));
    assert.equal(card.externalUrl, undefined);
    assert.equal(card.failoverVariants, undefined);
    assert.equal(card.requestHeaders, undefined);
    assert.equal(card.streamMergeOrigin?.mode, 'diagnostic');
    assert.equal(card.streamMergeOrigin?.presetIndex, 2);
    assert.equal(
      card.streamMergeOrigin?.diagnostic?.code,
      'ffmpeg_unavailable'
    );
    assert.equal(card.streamMergeOrigin?.diagnostic?.retryable, false);

    // The fixed diagnostic copy reaches the formatter untouched (no origin lines).
    const formatted = await formatStreamForDisplay(card, {
      format: async () => {
        throw new Error('passthrough formatter must not be called');
      },
    });
    assert.equal(formatted.name, card.originalName);
    assert.equal(formatted.description, card.originalDescription);
    assert.ok(formatted.description?.startsWith('⚠️ Playback unavailable'));
    assert.ok(!formatted.description?.includes('Vídeo'));
    assert.ok(!formatted.description?.includes('Áudio'));
  });

  it('emits server_cpu without probing when the server is already busy', async (t: TestContext) => {
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.95 }));
    const video = makeVideo('https://guard.test/video.mkv');
    const result = await injectStreamMergePresetStreams(
      [video],
      'http://127.0.0.1:9',
      {
        presets: [{ preset: preset(), index: 0 }],
        waitBudgetMs: 200,
        onlyMerged: true,
      }
    );
    assert.equal(opened.length, 0);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.url, undefined);
    assert.equal(result[0]!.streamMergeOrigin?.diagnostic?.code, 'server_cpu');
    assert.equal(capacityGuard.snapshot().live.selectionCount, 0);
  });

  it('emits server_cpu without probing when all selection slots are reserved', async (t: TestContext) => {
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    capacityGuard.setProbeForTesting(fakeProbe());
    // 2 vCPU -> 4 concurrent probing slots; fill them all with other cards.
    const leases = [0, 1, 2, 3].map(() =>
      capacityGuard.acquireSelection(preset(), { presetId: 'other' })
    );
    assert.ok(leases.every((entry) => entry.ok));
    const video = makeVideo('https://guard.test/video.mkv');
    const result = await injectStreamMergePresetStreams(
      [video],
      'http://127.0.0.1:9',
      {
        presets: [{ preset: preset(), index: 0 }],
        waitBudgetMs: 200,
        onlyMerged: true,
      }
    );
    assert.equal(opened.length, 0);
    assert.equal(result.length, 1);
    assert.equal(result[0]!.url, undefined);
    assert.equal(result[0]!.streamMergeOrigin?.diagnostic?.code, 'server_cpu');
    for (const entry of leases) if (entry.ok) entry.lease.release();
    assert.equal(capacityGuard.snapshot().live.selectionCount, 0);
  });

  it('turns an unfinished list wait into selection_timeout while selection keeps its reservation', async (t: TestContext) => {
    t.mock.method(muxProbe, 'open', () => new Promise<never>(() => undefined));
    t.mock.method(
      muxProbe,
      'mediaInfo',
      () => new Promise<never>(() => undefined)
    );
    capacityGuard.setProbeForTesting(fakeProbe());
    const video = makeVideo('https://timeout.test/video.mkv');
    const started = Date.now();
    const result = await injectStreamMergePresetStreams(
      [video],
      'http://127.0.0.1:9',
      {
        presets: [{ preset: preset(), index: 0 }],
        waitBudgetMs: 20,
        selectionTimeoutMs: 120,
        onlyMerged: true,
      }
    );
    assert.ok(Date.now() - started < 110, 'returns at the list wait budget');
    assert.equal(result.length, 1);
    const card = result[0]!;
    assert.equal(card.url, undefined);
    assert.equal(card.streamMergeOrigin?.diagnostic?.code, 'selection_timeout');
    assert.equal(card.streamMergeOrigin?.diagnostic?.retryable, true);
    // The background selection still holds a separate probing reservation.
    const during = capacityGuard.snapshot();
    assert.equal(during.live.selectionCount, 1);
    assert.equal(during.live.playbackSessions, 0);

    await new Promise((resolve) => setTimeout(resolve, 160));
    const after = capacityGuard.snapshot();
    assert.equal(after.live.selectionCount, 0);
  });

  it('replaces a selection_timeout diagnostic when the pair confirms during response assembly', async (t: TestContext) => {
    const video = makeVideo('https://second-chance.test/video.mkv');
    const audio = makeVideo('https://second-chance.test/audio-pt.mkv');
    audio.filename = 'Movie.pt.mkv';
    audio.parsedFile = {
      ...audio.parsedFile!,
      languages: ['Portuguese'],
      audioTracks: [{ lang: 'por', channels: '2.0' }],
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.mock.method(muxProbe, 'open', async (url: string) => {
      await gate;
      return hlsFile(url);
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
          }
        : {
            chapters: false,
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
    capacityGuard.setProbeForTesting(fakeProbe());
    const deferred = createStreamMergeDeferredCards();
    const sessions = (
      muxRegistry as unknown as { sessions: Map<string, unknown> }
    ).sessions;
    const beforeKeys = new Set(sessions.keys());
    const result = await injectStreamMergePresetStreams(
      [video, audio],
      'http://127.0.0.1:9',
      {
        presets: [{ preset: preset(), index: 0 }],
        waitBudgetMs: 20,
        selectionTimeoutMs: 5_000,
        onlyMerged: true,
        deferredCards: deferred,
      }
    );
    assert.equal(result.length, 1);
    assert.equal(
      result[0]!.streamMergeOrigin?.diagnostic?.code,
      'selection_timeout'
    );
    assert.equal(sessionCount(), beforeKeys.size + 1);
    const newSessionId = [...sessions.keys()].find(
      (id) => !beforeKeys.has(id)
    );
    assert.ok(newSessionId);
    release();
    const resolved = await muxRegistry.resolve(newSessionId);
    assert.ok(resolved);
    assert.equal(resolved.videoUrl, video.url);
    assert.equal(resolved.audioUrl, audio.url);

    const upgraded = applyStreamMergeDeferredCards(result, deferred);
    assert.equal(upgraded.length, 1);
    const card = upgraded[0]!;
    assert.equal(card.id, `stream-merge-${newSessionId}`);
    assert.equal(
      card.url,
      `http://127.0.0.1:9/mux/${newSessionId}/index.m3u8`
    );
    assert.equal(card.streamMergeOrigin?.mode, 'confirmed');
    assert.equal(card.streamMergeOrigin?.diagnostic, undefined);
    assert.equal(card.streamMergeOrigin?.presetId, 'p');
    assert.equal(card.indexer, 'streammerge');
    // Applying again is idempotent and never duplicates the card.
    const again = applyStreamMergeDeferredCards(upgraded, deferred);
    assert.equal(again.length, 1);
    assert.equal(again[0]!.id, card.id);
    const after = capacityGuard.snapshot();
    assert.equal(after.live.selectionCount, 0);
  });

  it('records the selected video quality tier on the mux session', async () => {
    const presetConfig = preset({
      minResolution: '1080p',
      maxResolution: '2160p',
    });
    const id = muxRegistry.createPending(
      Promise.resolve({
        video: makeVideo('https://quality.test/video.mkv'),
        audio: makeVideo('https://quality.test/audio.mkv'),
        audioTrackIndex: 0,
        audioLanguage: 'Portuguese',
        videoHeight: 2160,
      }),
      true,
      {
        presetId: presetConfig.id,
        presetName: presetConfig.name,
        presetIndex: 0,
        addonName: 'AIOMux · Balanced',
        onlyMerged: true,
        pinToTop: true,
        preset: presetConfig,
        hls: resolveStreamMergeHlsConfig(presetConfig.hls),
      }
    );
    const session = await muxRegistry.resolve(id);
    assert.equal(session?.streamMerge?.playbackQualityTier, '2160p');
  });

  it('keeps legacy behavior when the guard flag is off', async (t: TestContext) => {
    delete process.env.AIOMUX_GUARD_ENABLED;
    t.mock.method(muxProbe, 'open', () => new Promise<never>(() => undefined));
    t.mock.method(
      muxProbe,
      'mediaInfo',
      () => new Promise<never>(() => undefined)
    );
    capacityGuard.setProbeForTesting(fakeProbe({ ffmpegAvailable: false }));
    const video = makeVideo('https://legacy.test/video.mkv');
    const result = await injectStreamMergePresetStreams(
      [video],
      'http://127.0.0.1:9',
      {
        presets: [{ preset: preset(), index: 0 }],
        waitBudgetMs: 20,
        selectionTimeoutMs: 80,
        onlyMerged: true,
      }
    );
    assert.equal(result.length, 0, 'legacy timeout still emits no card');
  });
});
