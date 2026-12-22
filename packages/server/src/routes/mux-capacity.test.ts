import {
  after,
  before,
  beforeEach,
  describe,
  it,
  type TestContext,
} from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type {
  CapacityHardwareProbe,
  MuxPair,
  StreamMergePreset,
  StreamMergeSessionSnapshot,
} from '@aiostreams/core';

process.env.NODE_ENV ??= 'test';
process.env.SECRET_KEY ??= '0'.repeat(64);
process.env.BASE_URL = 'http://localhost:3000';
process.env.LOG_LEVEL ??= 'error';

let root: string;
let cacheDir: string;
let source: string;
let server: Server;
let baseUrl: string;
let apiBaseUrl: string;
let muxRegistry: typeof import('@aiostreams/core').muxRegistry;
let capacityGuard: typeof import('@aiostreams/core').capacityGuard;
let resetCapacityGuardForTesting: typeof import('@aiostreams/core').resetCapacityGuardForTesting;
let CAPACITY_DIAGNOSTIC_MESSAGES: typeof import('@aiostreams/core').CAPACITY_DIAGNOSTIC_MESSAGES;
let StreamMergeSchema: typeof import('@aiostreams/core').StreamMergeSchema;
let resolveStreamMergeHlsConfig: typeof import('@aiostreams/core').resolveStreamMergeHlsConfig;
let closeAllHlsSessions: typeof import('./mux.js').closeAllHlsSessions;
let activeHlsFollowSessionCount: typeof import('./mux.js').activeHlsFollowSessionCount;
let activeHlsFollowOpeningCount: typeof import('./mux.js').activeHlsFollowOpeningCount;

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

function balancedPreset(): StreamMergePreset {
  const config = StreamMergeSchema.parse({
    presets: [
      {
        id: 'p',
        name: 'Balanced',
        enabled: true,
        mode: 'hls',
        filters: {},
        hls: { profile: 'balanced' },
      },
    ],
  });
  assert.ok(config);
  return config.presets[0]!;
}

function balancedSnapshot(
  preset: StreamMergePreset
): StreamMergeSessionSnapshot {
  return {
    presetId: preset.id,
    presetName: preset.name,
    presetIndex: 0,
    addonName: 'AIOMux · Balanced',
    onlyMerged: true,
    pinToTop: true,
    preset,
    hls: resolveStreamMergeHlsConfig(preset.hls),
  };
}

function createSession(snapshot?: StreamMergeSessionSnapshot): string {
  const pair = {
    video: { url: source, filename: 'synthetic.mkv' },
    audio: { url: source, filename: 'synthetic.mkv' },
    audioTrackIndex: 0,
  } as MuxPair;
  return muxRegistry.createPending(Promise.resolve(pair), true, snapshot);
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'aiomux-capacity-route-test-'));
  cacheDir = join(root, 'cache');
  process.env.MUX_HLS_CACHE_DIR = cacheDir;
  const core = await import('@aiostreams/core');
  muxRegistry = core.muxRegistry;
  capacityGuard = core.capacityGuard;
  resetCapacityGuardForTesting = core.resetCapacityGuardForTesting;
  CAPACITY_DIAGNOSTIC_MESSAGES = core.CAPACITY_DIAGNOSTIC_MESSAGES;
  StreamMergeSchema = core.StreamMergeSchema;
  resolveStreamMergeHlsConfig = core.resolveStreamMergeHlsConfig;
  const mux = await import('./mux.js');
  closeAllHlsSessions = mux.closeAllHlsSessions;
  activeHlsFollowSessionCount = mux.activeHlsFollowSessionCount;
  activeHlsFollowOpeningCount = mux.activeHlsFollowOpeningCount;
  const { default: aiomuxApi } = await import('./api/aiomux.js');

  source = join(root, 'synthetic.mkv');
  execFileSync('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x120:rate=24:duration=8',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1000:sample_rate=48000:duration=8',
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '48',
    '-keyint_min',
    '48',
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-shortest',
    source,
  ]);

  const app = express();
  app.use('/mux', mux.default);
  app.use('/api/v1/aiomux', aiomuxApi);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}/mux`;
  apiBaseUrl = `http://127.0.0.1:${port}/api/v1/aiomux`;
});

after(async () => {
  await closeAllHlsSessions().catch(() => undefined);
  resetCapacityGuardForTesting();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

const ENV_KEYS = [
  'AIOMUX_GUARD_ENABLED',
  'AIOMUX_CAPACITY_ENABLED',
  'AIOMUX_CAPACITY_RESERVE_PERCENT',
  'AIOMUX_GUARD_MAX_PLAYBACKS',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
for (const key of ENV_KEYS) {
  if (process.env[key] !== undefined) savedEnv[key] = process.env[key];
}

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

beforeEach(async () => {
  await closeAllHlsSessions().catch(() => undefined);
  resetCapacityGuardForTesting();
  restoreEnv();
});

describe('AIOMux capacity API route', () => {
  it('is a 404 while AIOMUX_CAPACITY_ENABLED is off and a sanitized snapshot when on', async (t: TestContext) => {
    t.after(restoreEnv);
    capacityGuard.setProbeForTesting(fakeProbe());
    delete process.env.AIOMUX_CAPACITY_ENABLED;
    const off = await fetch(`${apiBaseUrl}/capacity`);
    assert.equal(off.status, 404);
    const offBody = (await off.json()) as { success?: boolean };
    assert.equal(offBody.success, false);

    process.env.AIOMUX_CAPACITY_ENABLED = '1';
    process.env.AIOMUX_GUARD_ENABLED = '1';
    const on = await fetch(`${apiBaseUrl}/capacity`);
    assert.equal(on.status, 200);
    assert.match(on.headers.get('cache-control') ?? '', /no-store/);
    const body = (await on.json()) as {
      success: boolean;
      data: {
        capacityEnabled: boolean;
        guardEnabled: boolean;
        reserve: number;
        effectiveReserve: number;
        guardMaxPlaybacks: number;
        bandwidthConfigured: boolean;
        budget: {
          rawSessions: number;
          safeSessions: number;
          bottleneck: string;
          resources: {
            cpu: { rawPool: number; rawSessions: number };
          };
        };
        effectiveSafeSessions: number;
        hardware: { source: string; cpuCores: number };
        live: {
          playbackSessions: number;
          selectionCount: number;
          projectedLoad: { cpu: number };
          projectedEquivalent: number;
        };
      };
    };
    assert.equal(body.success, true);
    assert.equal(body.data.capacityEnabled, true);
    assert.equal(body.data.guardEnabled, true);
    assert.equal(body.data.reserve, 0.25);
    assert.equal(body.data.effectiveReserve, 0.25);
    assert.equal(body.data.guardMaxPlaybacks, 0);
    assert.equal(body.data.budget.rawSessions, 4);
    assert.equal(body.data.budget.safeSessions, 3);
    assert.equal(body.data.budget.bottleneck, 'cpu');
    assert.equal(body.data.budget.resources.cpu.rawPool, 2);
    assert.equal(body.data.budget.resources.cpu.rawSessions, 4);
    assert.equal(body.data.effectiveSafeSessions, 3);
    assert.equal(body.data.bandwidthConfigured, false);
    assert.equal(body.data.hardware.source, 'cgroup-v1');
    assert.equal(body.data.hardware.cpuCores, 2);
    assert.equal(body.data.live.playbackSessions, 0);
    assert.equal(body.data.live.selectionCount, 0);
    assert.equal(body.data.live.projectedLoad.cpu, 0);
    assert.ok(body.data.live.projectedEquivalent >= 0);
    const serialized = JSON.stringify(body);
    assert.doesNotMatch(serialized, /\/sys\//);
    assert.doesNotMatch(serialized, /\/home\//);
    assert.doesNotMatch(serialized, /https?:\/\//);
  });
});

describe('AIOMux HLS playback guard', () => {
  it('returns a safe 503 when projected CPU is over target, then admits after load drops', async (t: TestContext) => {
    t.after(restoreEnv);
    process.env.AIOMUX_GUARD_ENABLED = '1';
    capacityGuard.setNowForTesting(5_000_000);
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.4 }));
    const preset = balancedPreset();
    const snapshot = balancedSnapshot(preset);

    const blockedId = createSession(snapshot);
    const blocked = await fetch(`${baseUrl}/${blockedId}/index.m3u8`);
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get('retry-after'), '2');
    assert.match(blocked.headers.get('cache-control') ?? '', /no-store/);
    const blockedBody = (await blocked.json()) as {
      error?: string;
      code?: string;
      retryable?: boolean;
    };
    assert.deepEqual(blockedBody, {
      error: CAPACITY_DIAGNOSTIC_MESSAGES.server_cpu.description,
      code: 'server_cpu',
      retryable: true,
    });
    assert.doesNotMatch(
      JSON.stringify(blockedBody),
      /https?:\/\/|synthetic|source/i
    );
    assert.equal(activeHlsFollowSessionCount(), 0);
    assert.equal(activeHlsFollowOpeningCount(), 0);
    // The denied request never reserved a slot.
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);

    // A direct segment request for another session is also denied up front.
    const segmentBlockedId = createSession(snapshot);
    const segmentBlocked = await fetch(
      `${baseUrl}/${segmentBlockedId}/segment/0.ts`
    );
    assert.equal(segmentBlocked.status, 503);
    assert.equal(
      ((await segmentBlocked.json()) as { code?: string }).code,
      'server_cpu'
    );

    // With more measured headroom the same session is admitted.
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.2 }));
    const admitted = await fetch(`${baseUrl}/${blockedId}/index.m3u8`);
    assert.equal(admitted.status, 200);
    assert.match(
      admitted.headers.get('content-type') ?? '',
      /mpegurl|octet-stream|text\/plain/
    );
    const during = capacityGuard.snapshot();
    assert.equal(during.live.playbackSessions, 1);
    assert.equal(during.live.playbackEquivalent, 1);
    assert.ok(Math.abs(during.live.projectedLoad.cpu - 1.42) < 1e-6);

    // Closing the follow-seek session releases its playback lease.
    await closeAllHlsSessions();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);
  });

  it('charges HLS playback by the actual video quality stored on the session', async (t: TestContext) => {
    t.after(restoreEnv);
    process.env.AIOMUX_GUARD_ENABLED = '1';
    capacityGuard.setNowForTesting(5_000_000);
    capacityGuard.setProbeForTesting(fakeProbe());
    const config = StreamMergeSchema.parse({
      presets: [
        {
          id: 'flex',
          name: 'Default',
          enabled: true,
          mode: 'hls',
          filters: {},
          hls: { profile: 'default' },
          minResolution: '1080p',
          maxResolution: '2160p',
        },
      ],
    });
    assert.ok(config);
    const preset = config.presets[0]!;
    const fastPreset = {
      ...preset,
      id: 'fast-flex',
      name: 'Fast',
      hls: { ...preset.hls, profile: 'fast' as const },
    };

    // A single 4K Default stream fits idle headroom and is charged 2.376x.
    const defaultUhdId = createSession({
      ...balancedSnapshot(preset),
      playbackQualityTier: '2160p',
    });
    const singleHeavy = await fetch(`${baseUrl}/${defaultUhdId}/index.m3u8`);
    assert.equal(singleHeavy.status, 200);
    const oneHeavy = capacityGuard.snapshot();
    assert.equal(oneHeavy.live.playbackSessions, 1);
    assert.ok(Math.abs(oneHeavy.live.playbackEquivalent - 2.376) < 1e-9);
    await closeAllHlsSessions();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);

    // Two 4K Default playbacks fit at idle; a third is held by startup reserve.
    const firstUhd = createSession({
      ...balancedSnapshot(preset),
      playbackQualityTier: '2160p',
    });
    const secondUhd = createSession({
      ...balancedSnapshot(preset),
      playbackQualityTier: '2160p',
    });
    const thirdUhd = createSession({
      ...balancedSnapshot(preset),
      playbackQualityTier: '2160p',
    });
    assert.equal(
      (await fetch(`${baseUrl}/${firstUhd}/index.m3u8`)).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/${secondUhd}/index.m3u8`)).status,
      200
    );
    const third = await fetch(`${baseUrl}/${thirdUhd}/index.m3u8`);
    assert.equal(third.status, 503);
    assert.equal(
      ((await third.json()) as { code?: string }).code,
      'server_cpu'
    );
    const twoHeavy = capacityGuard.snapshot();
    assert.equal(twoHeavy.live.playbackSessions, 2);
    assert.ok(Math.abs(twoHeavy.live.playbackEquivalent - 4.752) < 1e-9);
    assert.ok(twoHeavy.live.projectedEquivalent < twoHeavy.budget.safeSessions);
    await closeAllHlsSessions();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);

    // Fast 4K weighs more than Fast 1080p; both are metered by actual quality.
    const fastUhdId = createSession({
      ...balancedSnapshot(fastPreset),
      playbackQualityTier: '2160p',
    });
    assert.equal(
      (await fetch(`${baseUrl}/${fastUhdId}/index.m3u8`)).status,
      200
    );
    const fastUhd = capacityGuard.snapshot();
    assert.ok(Math.abs(fastUhd.live.playbackEquivalent - 2.64) < 1e-9);
    await closeAllHlsSessions();

    const fastHdId = createSession({
      ...balancedSnapshot(fastPreset),
      playbackQualityTier: '1080p',
    });
    assert.equal(
      (await fetch(`${baseUrl}/${fastHdId}/index.m3u8`)).status,
      200
    );
    const fastHd = capacityGuard.snapshot();
    assert.ok(Math.abs(fastHd.live.playbackEquivalent - 1.2) < 1e-9);
    await closeAllHlsSessions();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);
  });

  it('honors AIOMUX_GUARD_MAX_PLAYBACKS as an optional hard count cap', async (t: TestContext) => {
    t.after(restoreEnv);
    process.env.AIOMUX_GUARD_ENABLED = '1';
    process.env.AIOMUX_GUARD_MAX_PLAYBACKS = '1';
    capacityGuard.setNowForTesting(5_000_000);
    capacityGuard.setProbeForTesting(fakeProbe());
    const preset = balancedPreset();
    const snapshot = balancedSnapshot(preset);
    const firstId = createSession(snapshot);
    const secondId = createSession(snapshot);
    assert.equal((await fetch(`${baseUrl}/${firstId}/index.m3u8`)).status, 200);
    const capped = await fetch(`${baseUrl}/${secondId}/index.m3u8`);
    assert.equal(capped.status, 503);
    const body = (await capped.json()) as { code?: string };
    assert.equal(body.code, 'session_limit');
    assert.equal(capacityGuard.snapshot().guardMaxPlaybacks, 1);
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 1);
    await closeAllHlsSessions();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);
  });

  it('tightens CPU and memory headroom after a recent OOM and returns server_memory', async (t: TestContext) => {
    t.after(restoreEnv);
    process.env.AIOMUX_GUARD_ENABLED = '1';
    capacityGuard.setNowForTesting(5_000_000);
    capacityGuard.setProbeForTesting(
      fakeProbe({
        ts: 1_000_000,
        recentOom: true,
        oomDetectedAt: 990_000,
        oomCooldownMs: 600_000,
      })
    );
    const preset = balancedPreset();
    const first = capacityGuard.acquirePlayback(preset, { kind: 'session' });
    assert.equal(first.ok, true);
    const id = createSession(balancedSnapshot(preset));
    const blocked = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(blocked.status, 503);
    const body = (await blocked.json()) as {
      code?: string;
      retryable?: boolean;
    };
    assert.equal(body.code, 'server_memory');
    assert.equal(body.retryable, true);
    assert.equal(activeHlsFollowSessionCount(), 0);
    if (first.ok) first.lease.release();
  });

  it('keeps legacy playback when AIOMUX_GUARD_ENABLED is off, while still metering active plays', async (t: TestContext) => {
    t.after(restoreEnv);
    delete process.env.AIOMUX_GUARD_ENABLED;
    capacityGuard.setNowForTesting(5_000_000);
    capacityGuard.setProbeForTesting(
      fakeProbe({
        ffmpegAvailable: false,
        diskFreeBytes: 4 * 1024 ** 3,
        memoryAvailableBytes: 1024,
        cpuUsageCores: 2,
      })
    );
    const id = createSession();
    const response = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(response.status, 200);
    assert.equal(capacityGuard.enforcementEnabled(), false);
    const during = capacityGuard.snapshot();
    assert.equal(during.guardEnabled, false);
    assert.equal(during.live.playbackSessions, 1);
    await closeAllHlsSessions();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);
  });
});
