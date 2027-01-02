import path from 'node:path';
import { createLogger } from '../utils/index.js';

const logger = createLogger('mux');

export const DEFAULT_HLS_CACHE_MAX_BYTES = 5 * 1024 ** 3;
export const STREAM_MERGE_HLS_SYNC_WAIT_DEFAULT_MS = 14_000;
export const STREAM_MERGE_HLS_SYNC_WAIT_MAX_MS = 14_000;
export const STREAM_MERGE_HLS_FOLLOW_WINDOW_SECONDS = 180;
export const STREAM_MERGE_HLS_IDLE_CLOSE_DEFAULT_MS = 20_000;
export const STREAM_MERGE_HLS_BACKGROUND_READRATE_DEFAULT = 1.5;
export const STREAM_MERGE_HLS_BACKGROUND_READRATE_BEST_OF_BOTH = 4;
export const AIOMUX_MAX_PROBE_CANDIDATES_DEFAULT = 9;
const AIOMUX_MAX_PROBE_CANDIDATES_MIN = 1;
const AIOMUX_MAX_PROBE_CANDIDATES_MAX = 12;
export const AIOMUX_PROBE_CONCURRENCY_DEFAULT = 1;
export const AIOMUX_LISTING_PROBE_CONCURRENCY_DEFAULT = 2;
const AIOMUX_PROBE_CONCURRENCY_MIN = 1;
export const AIOMUX_PROBE_CONCURRENCY_MAX = 3;

export function envPositiveMs(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * Selector for the best confirmed video + best confirmed audio (independent
 * roles, strict filters first and per-role fallback). Enabled by default; set
 * `STREAM_MERGE_BEST_OF_BOTH=0` or `false` to opt out and restore legacy mode.
 */
export function streamMergeBestOfBothEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env.STREAM_MERGE_BEST_OF_BOTH?.trim().toLowerCase();
  return value !== '0' && value !== 'false';
}

/** Opt-in switch for the HLS session manager (`./hls-session.js`). */
export function muxHlsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MUX_HLS_ENABLED === '1';
}

/**
 * When enabled (`AIOMUX_CLIENT_ONLY=1` or `true`), forces all AIOMux presets
 * to Direct (Client) mode and blocks server-side HLS routes (`/mux/*`).
 */
export function aiomuxClientOnly(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env.AIOMUX_CLIENT_ONLY?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

/**
 * Maximum number of user configurations allowed on this instance
 * (`AIOMUX_MAX_USERS`). Returns `null` when unset or invalid (unlimited).
 */
export function getAiomuxMaxUsers(
  env: NodeJS.ProcessEnv = process.env
): number | null {
  const raw = env.AIOMUX_MAX_USERS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * When enabled (`AIOMUX_ONE_CONFIG_PER_ACCOUNT=1` or `true`), limits each
 * authenticated account (keyed by HMAC-SHA256 of username/sub) to one config.
 */
export function isAiomuxOneConfigPerAccount(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env.AIOMUX_ONE_CONFIG_PER_ACCOUNT?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function muxHlsPrefetch(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MUX_HLS_PREFETCH === '1';
}

export function muxHlsCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(
    env.MUX_HLS_CACHE_DIR || path.join(process.cwd(), 'data', 'mux-hls-cache')
  );
}

export function muxHlsCacheMaxBytes(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.MUX_HLS_CACHE_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_HLS_CACHE_MAX_BYTES;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    logger.warn(
      { value: '<invalid>' },
      'invalid MUX_HLS_CACHE_MAX_BYTES; using default'
    );
    return DEFAULT_HLS_CACHE_MAX_BYTES;
  }
  return value;
}

export function muxHlsPrefetchAhead(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.MUX_HLS_PREFETCH_AHEAD?.trim();
  if (!raw) return 1;
  if (/^[1-4]$/.test(raw)) return Number(raw);
  logger.warn(
    { value: '<invalid>' },
    'invalid MUX_HLS_PREFETCH_AHEAD; using default'
  );
  return 1;
}

/**
 * First-open sync budget for best-of-both sessions. Legacy/off keeps the
 * session default 2s critical wait. MUX_HLS_SYNC_WAIT_MS=0 restores that
 * fallback; values are capped so index + detection stay under the player's
 * ~20s startup watchdog.
 */
export function muxHlsSyncWaitMs(
  env: NodeJS.ProcessEnv = process.env
): number | undefined {
  if (!streamMergeBestOfBothEnabled(env)) return undefined;
  const raw = env.MUX_HLS_SYNC_WAIT_MS?.trim();
  if (!raw) return STREAM_MERGE_HLS_SYNC_WAIT_DEFAULT_MS;
  if (!/^\d+$/.test(raw)) {
    logger.warn(
      { value: '<invalid>' },
      'invalid MUX_HLS_SYNC_WAIT_MS; using default'
    );
    return STREAM_MERGE_HLS_SYNC_WAIT_DEFAULT_MS;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return STREAM_MERGE_HLS_SYNC_WAIT_DEFAULT_MS;
  }
  if (value === 0) return undefined;
  return Math.min(value, STREAM_MERGE_HLS_SYNC_WAIT_MAX_MS);
}

export function muxHlsIdleCloseMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  return envPositiveMs(
    'MUX_HLS_IDLE_CLOSE_MS',
    STREAM_MERGE_HLS_IDLE_CLOSE_DEFAULT_MS,
    env
  );
}

export function muxHlsBackgroundReadRate(
  env: NodeJS.ProcessEnv = process.env
): number {
  const fallback = streamMergeBestOfBothEnabled(env)
    ? STREAM_MERGE_HLS_BACKGROUND_READRATE_BEST_OF_BOTH
    : STREAM_MERGE_HLS_BACKGROUND_READRATE_DEFAULT;
  const raw = env.MUX_HLS_BACKGROUND_READRATE?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 1 && value <= 4) return value;
  logger.warn(
    { value: '<invalid>' },
    'invalid MUX_HLS_BACKGROUND_READRATE; using default'
  );
  return fallback;
}

/**
 * Bounded per-role probe candidate cap. Optional server-side env knob
 * (`AIOMUX_MAX_PROBE_CANDIDATES`), clamped to `[1, 12]` with default `9`.
 */
export function muxMaxProbeCandidates(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.AIOMUX_MAX_PROBE_CANDIDATES?.trim();
  if (!raw) return AIOMUX_MAX_PROBE_CANDIDATES_DEFAULT;
  if (!/^-?\d+$/.test(raw)) {
    logger.warn(
      { value: '<invalid>' },
      'invalid AIOMUX_MAX_PROBE_CANDIDATES; using default'
    );
    return AIOMUX_MAX_PROBE_CANDIDATES_DEFAULT;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    logger.warn(
      { value: '<invalid>' },
      'invalid AIOMUX_MAX_PROBE_CANDIDATES; using default'
    );
    return AIOMUX_MAX_PROBE_CANDIDATES_DEFAULT;
  }
  return Math.min(
    AIOMUX_MAX_PROBE_CANDIDATES_MAX,
    Math.max(AIOMUX_MAX_PROBE_CANDIDATES_MIN, value)
  );
}

function parseClampedConcurrency(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^-?\d+$/.test(raw)) {
    logger.warn({ value: '<invalid>' }, `invalid ${name}; using default`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    logger.warn({ value: '<invalid>' }, `invalid ${name}; using default`);
    return fallback;
  }
  return Math.min(
    AIOMUX_PROBE_CONCURRENCY_MAX,
    Math.max(AIOMUX_PROBE_CONCURRENCY_MIN, value)
  );
}

/**
 * Per-role probe concurrency (`AIOMUX_PROBE_CONCURRENCY`), clamped to `[1, 3]`
 * with default `1` (sequential probing to avoid flooding debrid accounts).
 */
export function muxProbeConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  return parseClampedConcurrency(
    'AIOMUX_PROBE_CONCURRENCY',
    AIOMUX_PROBE_CONCURRENCY_DEFAULT,
    env
  );
}

/**
 * Listing-time probe concurrency (`AIOMUX_LISTING_PROBE_CONCURRENCY`), clamped
 * to `[1, 3]` with default `2`. Only listing-time selections use this; lazy
 * playback ignores it and other flows keep `AIOMUX_PROBE_CONCURRENCY`.
 */
export function muxListingProbeConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  return parseClampedConcurrency(
    'AIOMUX_LISTING_PROBE_CONCURRENCY',
    AIOMUX_LISTING_PROBE_CONCURRENCY_DEFAULT,
    env
  );
}

/**
 * Opt-in parallel audio prewarm (`AIOMUX_AUDIO_PREWARM=1` or `true`).
 * Disabled by default to avoid opening extra audio donors on debrid accounts;
 * when enabled it still requires effective probe concurrency above 1 and is
 * bounded by `AIOMUX_MAX_PROBE_CANDIDATES`.
 */
export function muxAudioPrewarmEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env.AIOMUX_AUDIO_PREWARM?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

/**
 * Skip opening a cached torrent URL on listing when a trusted local ffprobe
 * MediaInfo record already exists (`AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO`).
 * Enabled by default; set to `0` or `false` to always revalidate via open().
 */
export function muxSkipOpenOnCachedMediaInfo(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO?.trim().toLowerCase();
  return value !== '0' && value !== 'false';
}

/**
 * Opt-in lazy/on-click probing (`AIOMUX_LAZY_PROBE=1` or `true`).
 * Emits pending AIOMux cards with zero listing-time probes and runs selection
 * only when playback is requested. Disabled by default.
 */
export function muxLazyProbeEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env.AIOMUX_LAZY_PROBE?.trim().toLowerCase();
  return value === '1' || value === 'true';
}
