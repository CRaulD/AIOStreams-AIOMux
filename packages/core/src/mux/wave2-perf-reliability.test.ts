import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  MuxRegistry,
  muxProbe,
  resetMuxProbeState,
  selectMuxPairAsync,
} from './index.js';
import { HlsSegmentCache, generateHlsSegment } from './hls.js';
import {
  capacityGuard,
  resetCapacityGuardForTesting,
} from './capacity-guard.js';
import {
  probeCapacityHardwareSync,
  resetCapacityProbeState,
  type CapacityHardwareProbe,
} from './capacity-probe.js';
import { CAPACITY_STARTUP_WINDOW_MS } from '../utils/capacity-model.js';
import { closeDb, initDb } from '../db/db.js';
import {
  LOCAL_ORIGIN,
  MediaInfoRepository,
} from '../db/repositories/media-info.js';
import {
  mediaInfoIdentity,
  trustedProbeMediaInfoBatch,
} from '../media-info/lookup.js';
import { MEDIA_INFO_VERSION } from '../media-info/record.js';
import type { ParsedStream } from '../db/schemas.js';

let root = '';

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'mux-wave2-'));
  await initDb(`sqlite://${join(root, 'db.sqlite')}`);
});

after(async () => {
  await closeDb();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  resetMuxProbeState();
  resetCapacityProbeState();
  resetCapacityGuardForTesting();
});

function makeStream(overrides: Partial<ParsedStream>): ParsedStream {
  return {
    id: Math.random().toString(36).slice(2),
    type: 'http',
    url: 'https://cdn.example.test/video.mkv',
    filename: 'Show.S01E01.1080p.mkv',
    size: 2_000_000_000,
    addon: {
      instanceId: 'test',
      preset: { id: 'test', type: 'test', options: {} },
      name: 'Test',
      enabled: true,
      manifestUrl: 'https://test.example.test/manifest.json',
      timeout: 5000,
    },
    parsedFile: {
      title: 'Show',
      seasons: [1],
      episodes: [1],
      resolution: '1080p',
      languages: ['Portuguese', 'English'],
      visualTags: [],
      audioTags: [],
      audioChannels: ['5.1'],
    },
    ...overrides,
  } as ParsedStream;
}

function mockWave2Open(t: TestContext, url: string): void {
  t.mock.method(muxProbe, 'open', async () => ({
    file: {
      size: 2_000_000_000,
      hlsUrl: url,
      resolvedUrl: url,
      open: async () => Readable.from([]),
    },
    sequential: false,
  }));
}

describe('Wave 2 perf, capacity & cache regressions', () => {
  it('#5 coalesces concurrent identical probe opens across parallel selections', async (t: TestContext) => {
    const dual = makeStream({
      url: 'https://singleflight.test/Show.S01E01.DUAL.mkv',
      filename: 'Show.S01E01.DUAL.mkv',
    });

    let openCalls = 0;
    t.mock.method(muxProbe, 'open', async (url: string) => {
      openCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        file: {
          size: 2_000_000_000,
          hlsUrl: url,
          resolvedUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(muxProbe, 'mediaInfo', async () => ({
      reportedBy: 'ffprobe',
      duration: 3000,
      chapters: false,
      tracks: [
        { type: 'video', index: 0, codec: 'h264', width: 1920, height: 1080 },
        { type: 'audio', index: 1, codec: 'eac3', language: 'por', channels: 6 },
      ],
    }));

    const [a, b, c] = await Promise.all([
      selectMuxPairAsync([dual], { language: 'Portuguese' }),
      selectMuxPairAsync([dual], { language: 'Portuguese' }),
      selectMuxPairAsync([dual], { language: 'Portuguese' }),
    ]);

    assert.ok(a && b && c, 'all three concurrent selections succeed');
    assert.equal(
      openCalls,
      1,
      'three concurrent presets share a single in-flight open'
    );
  });

  it('#5 batches local trusted MediaInfo lookups across multiple streams', async () => {
    const streams = [1, 2].map((n) => {
      const key =
        'wd1:' +
        createHash('sha1').update(`wave2-batch-${n}`).digest('hex').slice(0, 32);
      return makeStream({
        type: 'usenet',
        releaseKey: key,
        url: `https://batch.test/file-${n}.mkv`,
        filename: `Batch.${n}.1080p.mkv`,
      });
    });

    for (const s of streams) {
      const id = mediaInfoIdentity(s)!;
      await MediaInfoRepository.upsert([
        {
          releaseKey: id.releaseKeys[0]!,
          file: s.filename!,
          origin: LOCAL_ORIGIN,
          releaseFiles: 1,
          size: 1_000_000_000,
          info: {
            reportedBy: 'ffprobe',
            duration: 1800,
            chapters: false,
            tracks: [
              { type: 'video', index: 0, codec: 'h264', width: 1920, height: 1080 },
              { type: 'audio', index: 1, codec: 'aac', language: 'por', channels: 2 },
            ],
          },
          version: MEDIA_INFO_VERSION,
          title: 'Batch',
        },
      ]);
    }

    const found = await trustedProbeMediaInfoBatch(streams);
    assert.equal(found.size, 2);
    assert.equal(found.get(streams[0]!.url!)?.duration, 1800);
    assert.equal(found.get(streams[1]!.url!)?.duration, 1800);
  });

  it('#5 reuses the batched media_info miss across probe paths without per-candidate queries', async (t: TestContext) => {
    const key =
      'wd1:' +
      createHash('sha1').update('wave2-batch-miss').digest('hex').slice(0, 32);
    const stream = makeStream({
      type: 'usenet',
      releaseKey: key,
      url: 'https://batch-miss.test/Show.S01E01.DUAL.mkv',
      filename: 'Show.S01E01.DUAL.mkv',
    });
    let lookupQueries = 0;
    t.mock.method(MediaInfoRepository, 'getFilesByKeys', async () => {
      lookupQueries += 1;
      return [];
    });
    mockWave2Open(t, stream.url!);
    t.mock.method(muxProbe, 'mediaInfo', async () => ({
      reportedBy: 'ffprobe',
      duration: 3000,
      chapters: false,
      tracks: [
        { type: 'video', index: 0, codec: 'h264', width: 1920, height: 1080 },
        { type: 'audio', index: 1, codec: 'eac3', language: 'por', channels: 6 },
      ],
    }));

    const pair = await selectMuxPairAsync([stream], { language: 'Portuguese' });
    assert.ok(pair);
    assert.equal(
      lookupQueries,
      1,
      'one batch lookup only; prefetched misses skip per-candidate DB lookups'
    );
  });

  it('#6 ignores sub-250ms burst CPU samples without overwriting baseline or distorting EWMA', () => {
    const cg = join(root, 'cgroup-v2-burst');
    mkdirSync(cg, { recursive: true });
    writeFileSync(join(cg, 'cgroup.controllers'), 'cpu memory\n');
    writeFileSync(join(cg, 'cpu.max'), '200000 100000\n');
    writeFileSync(join(cg, 'cpu.stat'), 'usage_usec 1000000\n');
    writeFileSync(join(cg, 'memory.max'), String(4 * 1024 ** 3));
    writeFileSync(join(cg, 'memory.current'), String(512 * 1024 ** 2));

    const opts = { cgroupRoot: cg, cacheDir: root, ffmpegAvailable: true };
    const first = probeCapacityHardwareSync({ ...opts, now: 10_000 });
    assert.equal(first.cpuUsageCores, 0);

    // 10ms later (burst call): must NOT overwrite baseline or spike EWMA.
    writeFileSync(join(cg, 'cpu.stat'), 'usage_usec 1020000\n');
    const burst = probeCapacityHardwareSync({ ...opts, now: 10_010 });
    assert.equal(burst.cpuUsageCores, 0);

    // 1000ms after first baseline: delta is (1.5s - 1.0s) / 1.0s = 0.5 cores.
    writeFileSync(join(cg, 'cpu.stat'), 'usage_usec 1500000\n');
    const settled = probeCapacityHardwareSync({ ...opts, now: 11_000 });
    assert.ok(
      Math.abs(settled.cpuUsageCores - 0.5) < 1e-6,
      `expected ~0.5 cores from preserved baseline, got ${settled.cpuUsageCores}`
    );
  });

  it('#6 stops double-counting steady RAM/cache after startup window settles', () => {
    let clock = 100_000;
    const probe: CapacityHardwareProbe = {
      ts: clock,
      source: 'cgroup-v2',
      cpuCores: 4,
      cpuUsageCores: 0.5,
      memoryTotalBytes: 2 * 1024 ** 3,
      memoryUsedBytes: 1 * 1024 ** 3,
      memoryCacheBytes: 128 * 1024 ** 2,
      memoryAvailableBytes: 1152 * 1024 ** 2,
      memoryBaselineBytes: 200 * 1024 ** 2,
      diskTotalBytes: 10 * 1024 ** 3,
      diskFreeBytes: 4 * 1024 ** 3,
      bandwidthMbps: null,
      ffmpegAvailable: true,
      oomKillCount: 0,
      recentOom: false,
      oomCounterStatus: 'available',
      oomDetectedAt: null,
      oomCooldownMs: 600_000,
    };
    capacityGuard.setConfigForTesting({
      guardEnabled: true,
      reservePercent: 25,
      maxPlaybacks: 0,
    });
    capacityGuard.setNowForTesting(clock);
    capacityGuard.setProbeForTesting({ ...probe, ts: clock });

    const admission = capacityGuard.acquirePlayback(undefined, {
      sessionId: 's1',
      qualityTier: '2160p',
    });
    assert.equal(admission.ok, true);

    const youngSnap = capacityGuard.snapshot();
    // Advance past startup settling window: live OS probes now reflect RSS/disk.
    clock += CAPACITY_STARTUP_WINDOW_MS + 1_000;
    capacityGuard.setNowForTesting(clock);
    capacityGuard.setProbeForTesting({ ...probe, ts: clock });
    const settledSnap = capacityGuard.snapshot();

    assert.ok(
      settledSnap.live.projectedLoad.memory < youngSnap.live.projectedLoad.memory,
      'settled lease no longer double-counts steady memory on top of OS probe'
    );
    assert.equal(
      settledSnap.live.projectedLoad.cache,
      0,
      'settled lease no longer double-counts steady cache on top of disk probe'
    );
    if (admission.ok) capacityGuard.release(admission.lease);
  });

  it('#7 keeps HlsSegmentCache retainedBytes non-negative and isolates shared pending aborts', async () => {
    const cacheDir = join(root, 'hls-cache-wave2');
    const cache = new HlsSegmentCache(cacheDir, 1024 * 1024);

    // Pre-aborted generateHlsSegment bails before spawning ffmpeg.
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await assert.rejects(
      () =>
        generateHlsSegment({
          video: { url: 'nonexistent' },
          audioTrackIndex: null,
          segment: { index: 0, startMs: 0, durationMs: 2000 },
          outputPath: join(cacheDir, 'never.ts'),
          signal: alreadyAborted.signal,
        }),
      /aborted/i
    );

    // Caller 1 aborting must not abort Caller 2 awaiting the same pending segment.
    const c1 = new AbortController();
    const c2 = new AbortController();
    let generatorAborted = false;
    const p1 = cache.get(
      'sess-shared',
      0,
      async (tmp, sig) => {
        sig.addEventListener('abort', () => {
          generatorAborted = true;
        });
        await new Promise((r) => setTimeout(r, 40));
        writeFileSync(tmp, Buffer.from('segment-bytes'));
      },
      c1.signal
    );
    const p2 = cache.get(
      'sess-shared',
      0,
      async () => {
        throw new Error('should reuse pending');
      },
      c2.signal
    );
    c1.abort();
    await assert.rejects(p1, /aborted/i);
    const buf = await p2;
    assert.equal(buf.toString(), 'segment-bytes');
    assert.equal(generatorAborted, false);

    // Deleting cached file and hitting concurrent misses must never drive bytes < 0.
    rmSync(join(cacheDir, 'sess-shared', 'segment-0.ts'), { force: true });
    await cache.get('sess-shared', 0, async (tmp) => {
      writeFileSync(tmp, Buffer.from('rebuilt'));
    });
    assert.ok(cache.bytes >= 0);

    // MuxRegistry.create() schedules expiry and stays bounded.
    const reg = new MuxRegistry();
    const id = reg.create('https://a.test/v.mkv', 'https://a.test/a.mkv');
    assert.ok(reg.peek(id)?.expiry, 'MuxRegistry.create() schedules an expiry timer');
    reg.discard(id);
  });
});
