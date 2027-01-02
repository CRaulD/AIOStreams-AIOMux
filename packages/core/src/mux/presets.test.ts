import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import '../index.js';
import {
  resolveStreamMergeHlsConfig,
  streamMergeCardName,
  streamMergeHlsServerDefaults,
} from './presets.js';
import {
  STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
  STREAM_MERGE_HLS_CUSTOM_LIMITS,
} from '../utils/stream-merge-hls.js';
import {
  DEFAULT_HLS_CACHE_MAX_BYTES,
  muxHlsBackgroundReadRate,
  muxHlsPrefetchAhead,
  muxHlsSyncWaitMs,
  muxMaxProbeCandidates,
} from './index.js';

const MB = 1024 * 1024;
const GIB = 1024 * MB;

describe('streamMergeHlsServerDefaults', () => {
  it('keeps legacy defaults with the flag off', () => {
    for (const flag of ['0', 'false', ' FALSE ']) {
      const defaults = streamMergeHlsServerDefaults({
        STREAM_MERGE_BEST_OF_BOTH: flag,
      });
      assert.equal(defaults.syncWaitMs, undefined);
      assert.equal(defaults.prefetch, false);
      assert.equal(defaults.prefetchAhead, 1);
      assert.equal(defaults.backgroundSeconds, 180);
      assert.equal(defaults.backgroundReadRate, 1.5);
      assert.equal(defaults.idleCloseMs, 20_000);
      assert.equal(defaults.cacheMaxBytes, DEFAULT_HLS_CACHE_MAX_BYTES);
    }
  });

  it('uses best-of-both sync and read-rate defaults when unset or enabled', () => {
    for (const env of [
      {},
      { STREAM_MERGE_BEST_OF_BOTH: '' },
      { STREAM_MERGE_BEST_OF_BOTH: '1' },
      { STREAM_MERGE_BEST_OF_BOTH: 'true' },
    ]) {
      const defaults = streamMergeHlsServerDefaults(env);
      assert.equal(defaults.syncWaitMs, 14_000);
      assert.equal(defaults.backgroundReadRate, 4);
    }
  });

  it('caps the sync wait at 14s and treats 0 as the session default', () => {
    assert.equal(
      streamMergeHlsServerDefaults({
        STREAM_MERGE_BEST_OF_BOTH: '1',
        MUX_HLS_SYNC_WAIT_MS: '99999',
      }).syncWaitMs,
      14_000
    );
    assert.equal(
      streamMergeHlsServerDefaults({
        STREAM_MERGE_BEST_OF_BOTH: '1',
        MUX_HLS_SYNC_WAIT_MS: '4000',
      }).syncWaitMs,
      4_000
    );
    assert.equal(
      streamMergeHlsServerDefaults({
        STREAM_MERGE_BEST_OF_BOTH: '1',
        MUX_HLS_SYNC_WAIT_MS: '0',
      }).syncWaitMs,
      undefined
    );
    assert.equal(
      streamMergeHlsServerDefaults({
        STREAM_MERGE_BEST_OF_BOTH: '1',
        MUX_HLS_SYNC_WAIT_MS: 'soon',
      }).syncWaitMs,
      14_000
    );
  });

  it('reads the other HLS environment knobs with the current fallbacks', () => {
    const defaults = streamMergeHlsServerDefaults({
      STREAM_MERGE_BEST_OF_BOTH: '1',
      MUX_HLS_PREFETCH: '1',
      MUX_HLS_PREFETCH_AHEAD: '3',
      MUX_HLS_BACKGROUND_READRATE: '2.5',
      MUX_HLS_IDLE_CLOSE_MS: '45000',
      MUX_HLS_CACHE_MAX_BYTES: String(2 * GIB),
    });
    assert.equal(defaults.prefetch, true);
    assert.equal(defaults.prefetchAhead, 3);
    assert.equal(defaults.backgroundReadRate, 2.5);
    assert.equal(defaults.idleCloseMs, 45_000);
    assert.equal(defaults.cacheMaxBytes, 2 * GIB);
  });

  it('ignores invalid env values and keeps the fallbacks', () => {
    const defaults = streamMergeHlsServerDefaults({
      STREAM_MERGE_BEST_OF_BOTH: '1',
      MUX_HLS_PREFETCH_AHEAD: '9',
      MUX_HLS_BACKGROUND_READRATE: '9',
      MUX_HLS_IDLE_CLOSE_MS: '0',
      MUX_HLS_CACHE_MAX_BYTES: '-1',
    });
    assert.equal(defaults.prefetchAhead, 1);
    assert.equal(defaults.backgroundReadRate, 4);
    assert.equal(defaults.idleCloseMs, 20_000);
    assert.equal(defaults.cacheMaxBytes, DEFAULT_HLS_CACHE_MAX_BYTES);
  });
});

describe('resolveStreamMergeHlsConfig', () => {
  const server = {
    syncWaitMs: 7_000 as number | undefined,
    prefetch: true,
    prefetchAhead: 3,
    backgroundSeconds: 180,
    backgroundReadRate: 2.5,
    idleCloseMs: 15_000,
    cacheMaxBytes: 300 * MB,
  };

  it('server default inherits every server HLS value', () => {
    const resolved = resolveStreamMergeHlsConfig(
      { profile: 'default', custom: STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
      server
    );
    assert.deepEqual(resolved, {
      profile: 'default',
      syncWaitMs: 7_000,
      prefetch: true,
      prefetchAhead: 3,
      background: true,
      backgroundSeconds: 180,
      backgroundReadRate: 2.5,
      idleCloseMs: 15_000,
      cacheMaxBytes: 300 * MB,
    });
  });

  it('server default keeps an undefined sync wait and ignores cache requests', () => {
    const resolved = resolveStreamMergeHlsConfig(
      {
        profile: 'default',
        custom: { ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS, cacheMb: 1024 },
      },
      { ...server, syncWaitMs: undefined, cacheMaxBytes: 5 * GIB }
    );
    assert.equal(resolved.syncWaitMs, undefined);
    assert.equal(resolved.cacheMaxBytes, 5 * GIB);
  });

  it('Balanced, Fast and Eco resolve to their profile values', () => {
    const balanced = resolveStreamMergeHlsConfig(
      { profile: 'balanced', custom: STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
      server
    );
    assert.equal(balanced.syncWaitMs, 12_000);
    assert.equal(balanced.prefetch, true);
    assert.equal(balanced.prefetchAhead, 2);
    assert.equal(balanced.background, true);
    assert.equal(balanced.backgroundSeconds, 120);
    assert.equal(balanced.backgroundReadRate, 2);
    assert.equal(balanced.idleCloseMs, 30_000);
    // Server cap of 300 MB still wins over the profile's 512 MB request.
    assert.equal(balanced.cacheMaxBytes, 300 * MB);
    assert.equal(
      resolveStreamMergeHlsConfig(
        { profile: 'balanced', custom: STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
        { ...server, cacheMaxBytes: 2 * GIB }
      ).cacheMaxBytes,
      512 * MB
    );

    const fast = resolveStreamMergeHlsConfig(
      { profile: 'fast', custom: STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
      server
    );
    assert.equal(fast.syncWaitMs, 14_000);
    assert.equal(fast.prefetchAhead, 2);
    assert.equal(fast.backgroundSeconds, 240);
    assert.equal(fast.backgroundReadRate, 4);
    assert.equal(fast.idleCloseMs, 60_000);
    // Server cap of 300 MB still wins over the profile's 1024 MB request.
    assert.equal(fast.cacheMaxBytes, 300 * MB);
    assert.equal(
      resolveStreamMergeHlsConfig(
        { profile: 'fast', custom: STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
        { ...server, cacheMaxBytes: 2 * GIB }
      ).cacheMaxBytes,
      1024 * MB
    );

    const eco = resolveStreamMergeHlsConfig(
      { profile: 'eco', custom: STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
      server
    );
    assert.equal(eco.syncWaitMs, 6_000);
    assert.equal(eco.prefetch, false);
    assert.equal(eco.prefetchAhead, 2);
    assert.equal(eco.background, true);
    assert.equal(eco.backgroundSeconds, 60);
    assert.equal(eco.backgroundReadRate, 1);
    assert.equal(eco.idleCloseMs, 15_000);
    assert.equal(eco.cacheMaxBytes, 256 * MB);
  });

  it('custom uses the entered values and fills missing ones with defaults', () => {
    const values = {
      ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
      syncWaitSec: 9,
      prefetch: false,
      prefetchAhead: 4,
      background: false,
      backgroundSeconds: 120,
      backgroundReadRate: 1.5,
      idleCloseSec: 45,
      cacheMb: 1024,
    };
    const resolved = resolveStreamMergeHlsConfig(
      { profile: 'custom', custom: values },
      { ...server, cacheMaxBytes: 2 * GIB }
    );
    assert.deepEqual(resolved, {
      profile: 'custom',
      syncWaitMs: 9_000,
      prefetch: false,
      prefetchAhead: 4,
      background: false,
      backgroundSeconds: 120,
      backgroundReadRate: 1.5,
      idleCloseMs: 45_000,
      cacheMaxBytes: 1024 * MB,
    });

    const partial = resolveStreamMergeHlsConfig(
      {
        profile: 'custom',
        custom: {
          ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
          syncWaitSec: 0,
        },
      },
      server
    );
    assert.equal(partial.syncWaitMs, 0);
    assert.equal(partial.prefetchAhead, 2);
    assert.equal(partial.backgroundReadRate, 2);
  });

  it('custom clamps every value and the cache ceiling defensively', () => {
    const resolved = resolveStreamMergeHlsConfig(
      {
        profile: 'custom',
        custom: {
          syncWaitSec: 99,
          prefetch: true,
          prefetchAhead: 99,
          background: true,
          backgroundSeconds: 1,
          backgroundReadRate: 99,
          idleCloseSec: 999,
          cacheMb: 99_999,
        },
      },
      { ...server, cacheMaxBytes: 700 * MB }
    );
    const limits = STREAM_MERGE_HLS_CUSTOM_LIMITS;
    assert.equal(resolved.syncWaitMs, limits.syncWaitSec.max * 1000);
    assert.equal(resolved.prefetchAhead, limits.prefetchAhead.max);
    assert.equal(resolved.backgroundSeconds, limits.backgroundSeconds.min);
    assert.equal(resolved.backgroundReadRate, limits.backgroundReadRate.max);
    assert.equal(resolved.idleCloseMs, limits.idleCloseSec.max * 1000);
    assert.equal(resolved.cacheMaxBytes, 700 * MB);

    const lower = resolveStreamMergeHlsConfig(
      {
        profile: 'custom',
        custom: {
          ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
          syncWaitSec: -5,
          prefetchAhead: -1,
          backgroundSeconds: -1,
          backgroundReadRate: 0,
          idleCloseSec: -1,
          cacheMb: 1,
        },
      },
      { ...server, cacheMaxBytes: 10 * GIB }
    );
    assert.equal(lower.syncWaitMs, 0);
    assert.equal(lower.prefetchAhead, limits.prefetchAhead.min);
    assert.equal(lower.backgroundSeconds, limits.backgroundSeconds.min);
    assert.equal(lower.backgroundReadRate, limits.backgroundReadRate.min);
    assert.equal(lower.idleCloseMs, limits.idleCloseSec.min * 1000);
    assert.equal(lower.cacheMaxBytes, limits.cacheMb.min * MB);
  });

  it('formats card titles with the AIOMux prefix', () => {
    assert.equal(streamMergeCardName('Full HD'), 'AIOMux · Full HD');
    assert.equal(streamMergeCardName('4K'), 'AIOMux · 4K');
  });
});

describe('mux env helpers (single source of truth)', () => {
  it('clamps AIOMUX_MAX_PROBE_CANDIDATES to [1, 12] with default 9', () => {
    assert.equal(muxMaxProbeCandidates({}), 9);
    assert.equal(muxMaxProbeCandidates({ AIOMUX_MAX_PROBE_CANDIDATES: '0' }), 1);
    assert.equal(muxMaxProbeCandidates({ AIOMUX_MAX_PROBE_CANDIDATES: '-5' }), 1);
    assert.equal(muxMaxProbeCandidates({ AIOMUX_MAX_PROBE_CANDIDATES: '1' }), 1);
    assert.equal(muxMaxProbeCandidates({ AIOMUX_MAX_PROBE_CANDIDATES: '12' }), 12);
    assert.equal(muxMaxProbeCandidates({ AIOMUX_MAX_PROBE_CANDIDATES: '99' }), 12);
    assert.equal(muxMaxProbeCandidates({ AIOMUX_MAX_PROBE_CANDIDATES: 'abc' }), 9);
    assert.equal(muxMaxProbeCandidates({ AIOMUX_MAX_PROBE_CANDIDATES: '1.5' }), 9);
  });

  it('keeps sync wait, read rate, and prefetch ahead consistent with presets', () => {
    const env = {
      STREAM_MERGE_BEST_OF_BOTH: '1',
      MUX_HLS_SYNC_WAIT_MS: '8500',
      MUX_HLS_BACKGROUND_READRATE: '3',
      MUX_HLS_PREFETCH_AHEAD: '4',
    };
    const defaults = streamMergeHlsServerDefaults(env);
    assert.equal(defaults.syncWaitMs, muxHlsSyncWaitMs(env));
    assert.equal(defaults.backgroundReadRate, muxHlsBackgroundReadRate(env));
    assert.equal(defaults.prefetchAhead, muxHlsPrefetchAhead(env));
  });
});
