import type { StreamMergeHlsConfig, StreamMergePreset } from '../db/schemas.js';
import {
  STREAM_MERGE_HLS_FOLLOW_WINDOW_SECONDS,
  STREAM_MERGE_HLS_IDLE_CLOSE_DEFAULT_MS,
  STREAM_MERGE_HLS_SYNC_WAIT_DEFAULT_MS,
  STREAM_MERGE_HLS_SYNC_WAIT_MAX_MS,
  muxHlsBackgroundReadRate,
  muxHlsCacheMaxBytes,
  muxHlsIdleCloseMs,
  muxHlsPrefetch,
  muxHlsPrefetchAhead,
  muxHlsSyncWaitMs,
} from './env.js';
import {
  STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
  STREAM_MERGE_HLS_CUSTOM_LIMITS,
  STREAM_MERGE_HLS_PROFILE_PRESETS,
  type StreamMergeHlsProfile,
} from '../utils/stream-merge-hls.js';
import type { CapacityQualityTier } from '../utils/capacity-model.js';

export {
  STREAM_MERGE_HLS_FOLLOW_WINDOW_SECONDS,
  STREAM_MERGE_HLS_IDLE_CLOSE_DEFAULT_MS,
  STREAM_MERGE_HLS_SYNC_WAIT_DEFAULT_MS,
  STREAM_MERGE_HLS_SYNC_WAIT_MAX_MS,
};

/** Server-wide env settings a preset profile can inherit or fall back to. */
export interface StreamMergeHlsServerDefaults {
  syncWaitMs: number | undefined;
  prefetch: boolean;
  prefetchAhead: number;
  backgroundSeconds: number;
  backgroundReadRate: number;
  idleCloseMs: number;
  cacheMaxBytes: number;
}

/** Fully resolved HLS options stored on the session and read by the route. */
export interface ResolvedStreamMergeHlsConfig {
  profile: StreamMergeHlsProfile;
  /** Undefined keeps the HLS session default wait; 0 waits zero milliseconds. */
  syncWaitMs?: number;
  prefetch: boolean;
  prefetchAhead: number;
  background: boolean;
  backgroundSeconds: number;
  backgroundReadRate: number;
  idleCloseMs: number;
  cacheMaxBytes: number;
}

export interface StreamMergeCardSnapshot {
  presetId: string;
  presetName: string;
  /** Position in streamMerge.presets, used to order cards after the sorter. */
  presetIndex: number;
}

export interface StreamMergeSessionSnapshot extends StreamMergeCardSnapshot {
  addonName: string;
  onlyMerged: boolean;
  pinToTop: boolean;
  preset: StreamMergePreset;
  hls: ResolvedStreamMergeHlsConfig;
  /** Quality of the video the selection actually resolved, once known. */
  playbackQualityTier?: CapacityQualityTier;
  /** True when the winning audio track uses fallback audio-only transcode. */
  audioTranscode?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * The same values the route has always used for legacy sessions. `default`
 * presets inherit these; per-preset profiles override only what a player owns.
 */
export function streamMergeHlsServerDefaults(
  env: NodeJS.ProcessEnv = process.env
): StreamMergeHlsServerDefaults {
  return {
    syncWaitMs: muxHlsSyncWaitMs(env),
    prefetch: muxHlsPrefetch(env),
    prefetchAhead: muxHlsPrefetchAhead(env),
    backgroundSeconds: STREAM_MERGE_HLS_FOLLOW_WINDOW_SECONDS,
    backgroundReadRate: muxHlsBackgroundReadRate(env),
    idleCloseMs: muxHlsIdleCloseMs(env),
    cacheMaxBytes: muxHlsCacheMaxBytes(env),
  };
}

function cacheBytesFromMb(
  cacheMb: number,
  server: StreamMergeHlsServerDefaults
): number {
  const requested = Math.round(cacheMb) * 1024 * 1024;
  return Math.max(1, Math.min(requested, server.cacheMaxBytes));
}

/**
 * Turn a preset's HLS profile into concrete session options. The server cap
 * always wins over the requested per-session cache, and every custom value is
 * clamped again defensively even though the schema already validates it.
 */
export function resolveStreamMergeHlsConfig(
  config: StreamMergeHlsConfig | undefined,
  server: StreamMergeHlsServerDefaults = streamMergeHlsServerDefaults()
): ResolvedStreamMergeHlsConfig {
  const base: ResolvedStreamMergeHlsConfig = {
    profile: 'default',
    ...(server.syncWaitMs !== undefined
      ? { syncWaitMs: server.syncWaitMs }
      : {}),
    prefetch: server.prefetch,
    prefetchAhead: clamp(Math.round(server.prefetchAhead), 1, 4),
    background: true,
    backgroundSeconds: clamp(Math.round(server.backgroundSeconds), 30, 600),
    backgroundReadRate: clamp(server.backgroundReadRate, 1, 4),
    idleCloseMs: Math.max(1, Math.round(server.idleCloseMs)),
    cacheMaxBytes: Math.max(1, Math.round(server.cacheMaxBytes)),
  };

  const profile = config?.profile ?? 'default';
  if (profile === 'default') return base;

  if (profile === 'custom') {
    const limits = STREAM_MERGE_HLS_CUSTOM_LIMITS;
    const custom = config?.custom;
    const d = STREAM_MERGE_HLS_CUSTOM_DEFAULTS;
    const syncWaitSec = clamp(
      Math.round(finiteOr(custom?.syncWaitSec, d.syncWaitSec)),
      limits.syncWaitSec.min,
      limits.syncWaitSec.max
    );
    const prefetchAhead = clamp(
      Math.round(finiteOr(custom?.prefetchAhead, d.prefetchAhead)),
      limits.prefetchAhead.min,
      limits.prefetchAhead.max
    );
    const backgroundSeconds = clamp(
      Math.round(finiteOr(custom?.backgroundSeconds, d.backgroundSeconds)),
      limits.backgroundSeconds.min,
      limits.backgroundSeconds.max
    );
    const backgroundReadRate = clamp(
      finiteOr(custom?.backgroundReadRate, d.backgroundReadRate),
      limits.backgroundReadRate.min,
      limits.backgroundReadRate.max
    );
    const idleCloseSec = clamp(
      Math.round(finiteOr(custom?.idleCloseSec, d.idleCloseSec)),
      limits.idleCloseSec.min,
      limits.idleCloseSec.max
    );
    const cacheMb = clamp(
      Math.round(finiteOr(custom?.cacheMb, d.cacheMb)),
      limits.cacheMb.min,
      limits.cacheMb.max
    );
    return {
      profile: 'custom',
      syncWaitMs: syncWaitSec * 1000,
      prefetch: custom?.prefetch ?? d.prefetch,
      prefetchAhead,
      background: custom?.background ?? d.background,
      backgroundSeconds,
      backgroundReadRate,
      idleCloseMs: idleCloseSec * 1000,
      cacheMaxBytes: cacheBytesFromMb(cacheMb, server),
    };
  }

  const preset = STREAM_MERGE_HLS_PROFILE_PRESETS.find(
    (entry) => entry.key === profile
  );
  if (!preset) return base;
  const values = preset.values;
  return {
    profile,
    syncWaitMs: values.syncWaitSec * 1000,
    prefetch: values.prefetch,
    prefetchAhead: clamp(values.prefetchAhead, 1, 4),
    background: values.background,
    backgroundSeconds: clamp(values.backgroundSeconds, 30, 600),
    backgroundReadRate: clamp(values.backgroundReadRate, 1, 4),
    idleCloseMs: clamp(values.idleCloseSec, 10, 120) * 1000,
    cacheMaxBytes: cacheBytesFromMb(values.cacheMb, server),
  };
}

/** Card title for a preset, e.g. "AIOMux · Full HD". */
export function streamMergeCardName(presetName: string): string {
  return `AIOMux · ${presetName}`;
}

/** Deep enough snapshot that later edits in memory cannot alter a live session. */
export function snapshotStreamMergePreset(
  preset: StreamMergePreset
): StreamMergePreset {
  return structuredClone(preset);
}
