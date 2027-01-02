import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  ParsedStream,
  SortCriterion,
  StreamMergeSortMode,
  UserData,
} from '../db/schemas.js';
import StreamSorter from '../streams/sorter.js';
import { capacityQualityTierForHeight } from '../utils/capacity-model.js';
import type { StreamMergeSessionSnapshot } from './presets.js';
import {
  pairingConflictReason,
  pendingDownloadReason,
  streamTitleConflictsWithMetadata,
  unplayableVideoReason,
} from './pair-guards.js';
import { SUSPICIOUS_SYNC_GAP_S, maxSyncGapSec } from './sync-limits.js';
import {
  probeSnapshotFromMediaInfo,
  type SyncProbeSnapshot,
} from './audio-sync.js';
import {
  constants,
  createLogger,
  makeUrlLogSafe,
  normaliseLanguage,
  QUALITIES,
} from '../utils/index.js';
import {
  finalHeaders,
  httpReader,
  httpSequentialReader,
  NoRangedReadsError,
} from '../media-info/readers.js';
import { withLoopbackUrl } from '../media-info/loopback.js';
import { withBlockCache } from '../media-info/block-cache.js';
import { probeMediaInfo } from '../media-info/ffprobe.js';
import { fastProbeMedia } from './fast-probe.js';
import {
  mediaInfoIdentity,
  storeProbeMediaInfo,
  trustedProbeMediaInfoBatch,
  trustedProbeMediaInfoFor,
} from '../media-info/lookup.js';
import type { MediaInfoRecord } from '../media-info/record.js';
import {
  hlsAudioCodec,
  hlsHeaders,
  setHlsAudioCodec,
} from '../media-info/hls.js';
import {
  extractHlsVideoIndex,
  withHlsVideoProxy,
  type HlsVideoIndexResult,
} from './hls-video-index.js';

const logger = createLogger('mux');

import {
  AIOMUX_LISTING_PROBE_CONCURRENCY_DEFAULT,
  AIOMUX_MAX_PROBE_CANDIDATES_DEFAULT,
  AIOMUX_PROBE_CONCURRENCY_DEFAULT,
  AIOMUX_PROBE_CONCURRENCY_MAX,
  DEFAULT_HLS_CACHE_MAX_BYTES,
  aiomuxClientOnly,
  envPositiveMs,
  getAiomuxMaxUsers,
  isAiomuxOneConfigPerAccount,
  muxAudioPrewarmEnabled,
  muxHlsBackgroundReadRate,
  muxHlsCacheDir,
  muxHlsCacheMaxBytes,
  muxHlsEnabled,
  muxHlsIdleCloseMs,
  muxHlsPrefetch,
  muxHlsPrefetchAhead,
  muxHlsSyncWaitMs,
  muxLazyProbeEnabled,
  muxListingProbeConcurrency,
  muxMaxProbeCandidates,
  muxProbeConcurrency,
  muxSkipOpenOnCachedMediaInfo,
  streamMergeBestOfBothEnabled,
} from './env.js';

export {
  AIOMUX_LISTING_PROBE_CONCURRENCY_DEFAULT,
  AIOMUX_MAX_PROBE_CANDIDATES_DEFAULT,
  AIOMUX_PROBE_CONCURRENCY_DEFAULT,
  AIOMUX_PROBE_CONCURRENCY_MAX,
  DEFAULT_HLS_CACHE_MAX_BYTES,
  aiomuxClientOnly,
  envPositiveMs,
  getAiomuxMaxUsers,
  isAiomuxOneConfigPerAccount,
  muxAudioPrewarmEnabled,
  muxHlsBackgroundReadRate,
  muxHlsCacheDir,
  muxHlsCacheMaxBytes,
  muxHlsEnabled,
  muxHlsIdleCloseMs,
  muxHlsPrefetch,
  muxHlsPrefetchAhead,
  muxHlsSyncWaitMs,
  muxLazyProbeEnabled,
  muxListingProbeConcurrency,
  muxMaxProbeCandidates,
  muxProbeConcurrency,
  muxSkipOpenOnCachedMediaInfo,
  streamMergeBestOfBothEnabled,
};

const MUX_TTL_MS = 10 * 60 * 1000;
const HLS_MUX_TTL_MS = 6 * 60 * 60 * 1000;

// Player startup watchdog is ~20s: slow origins must fail inside the ~15s
// global selection work deadline so the next batch/candidate can still confirm.
// Defaults keep measured legitimate successes (open ~3.5s, probe ~3.5s).
const AUDIO_PROBE_TIMEOUT_MS = envPositiveMs('MUX_AUDIO_PROBE_TIMEOUT_MS', 5_000);
/** Opening only learns size/range; it must not eat the probe's budget. */
const OPEN_TIMEOUT_MS = envPositiveMs('MUX_OPEN_TIMEOUT_MS', 4_000);
/** First video batch must finish well inside the ~15s selection deadline so Batch 2 can still confirm. */
const FIRST_VIDEO_OPEN_TIMEOUT_MS = envPositiveMs('MUX_OPEN_TIMEOUT_MS', 4_000);
const MAX_AUDIO_INFLIGHT_PER_ORIGIN = 2;
const VIDEO_PROBE_TIMEOUT_MS = envPositiveMs('MUX_VIDEO_PROBE_TIMEOUT_MS', 4_000);
/** Grace for a better-ranked video candidate before a faster SDR sibling wins. */
const VIDEO_PREFERENCE_GRACE_MS = 1_200;
const DURATION_MATCH_TOLERANCE_S = 2;
/** Wait for a duration-matching sibling before accepting a confirmed mismatch. */
const AUDIO_DURATION_GRACE_MS = 1_200;
// Open (<=4s) and audio ffprobe (<=5s) run in sequence; cap combined candidate
// wait at 9s so stalled donors free their origin slot quickly for healthy backups.
const AUDIO_CANDIDATE_TIMEOUT_MS = envPositiveMs('MUX_AUDIO_CANDIDATE_TIMEOUT_MS', 9_000);
/** Below this remaining selection deadline, local probe timers clamp so failures settle before it. */
const ADAPTIVE_BUDGET_MIN_MS = 1_000;
/** Headroom before the global deadline for diagnostics and abort cleanup. */
const DEADLINE_RESERVE_MS = 150;

function clampTimeoutToDeadline(
  baseMs: number,
  deadlineAt: number | undefined
): number {
  if (deadlineAt === undefined) return baseMs;
  const remaining = deadlineAt - Date.now();
  // Very short deadlines (tests/caller caps) stay owned by the global abort.
  if (remaining < ADAPTIVE_BUDGET_MIN_MS) return baseMs;
  return Math.max(250, Math.min(baseMs, remaining - DEADLINE_RESERVE_MS));
}
const AUDIO_QUALITY_GRACE_MS = 1_000;
const MAX_UNLABELLED_AUDIO_DURATION_DIFF_S = 15;
const SAME_RES_VIDEO_FALLBACK_LIMIT = 2;
/** Pair attempts across videos when the chosen video has no compatible audio. */
const MAX_VIDEO_PAIR_ATTEMPTS = 4;
/** Best-of-both only: bounded wait for a better audio track already in flight. */
const AUDIO_BEST_OF_BOTH_GRACE_MS = envPositiveMs(
  'MUX_AUDIO_BEST_OF_BOTH_GRACE_MS',
  800
);
/** Best-of-both only: wait for the rest of a video batch after the first confirmation. */
const VIDEO_BEST_OF_BOTH_BATCH_WAIT_MS = envPositiveMs(
  'MUX_VIDEO_BEST_OF_BOTH_BATCH_WAIT_MS',
  2_500
);

/** The candidate's terminal state in a selection summary; naming it never re-ranks. */
type MuxDiagnosticStatus =
  | 'open_failed'
  | 'open_timeout'
  | 'probe_failed'
  | 'probe_timeout'
  | 'no_video_track'
  | 'audio_present_unlabelled'
  | 'no_matching_language'
  | 'no_audio_track'
  | 'duration_mismatch'
  | 'fps_mismatch'
  | 'incompatible_audio_codec'
  | 'audio_filter_mismatch'
  | 'confirmed'
  | 'assumed_unlabelled';

/** One audio track of an audio candidate, as ffprobe reported it. */
interface AudioTrackSummary {
  index: number;
  language: string | null;
  codec: string | null;
  channels: number | null;
  default: boolean | null;
  forced: boolean | null;
  /** This is the track the probe would map (its target). */
  selected: boolean;
}

/** What one probe recorded; written after it decided, never logged on its own. */
interface ProbeSnapshot {
  openMs: number | null;
  openFailed: 'open_failed' | 'open_timeout' | null;
  probeFailed: 'probe_failed' | 'probe_timeout' | null;
  probeMs: number | null;
  videoTracks: number | null;
  audioTracks: number | null;
  audioTrackInfo: AudioTrackSummary[] | null;
  selectedAudioTrack: {
    index: number;
    language: string | null;
    audioTrackCount: number | null;
  } | null;
  cached: boolean | null;
  resolvedUrl?: string;
}

const MAX_PROBE_SNAPSHOTS = 1_000;
const EMPTY_SNAPSHOT: ProbeSnapshot = {
  openMs: null,
  openFailed: null,
  probeFailed: null,
  probeMs: null,
  videoTracks: null,
  audioTracks: null,
  audioTrackInfo: null,
  selectedAudioTrack: null,
  cached: null,
};

/** Last video or audio probe per URL. Bounded, and never logged on its own. */
const probeSnapshots = new Map<string, ProbeSnapshot>();

/** Insert keeping the newest last, and drop the oldest past the bound. */
function rememberBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  max: number
): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function mergeSnapshot(url: string, patch: Partial<ProbeSnapshot>): void {
  rememberBounded(
    probeSnapshots,
    url,
    { ...EMPTY_SNAPSHOT, ...probeSnapshots.get(url), ...patch },
    MAX_PROBE_SNAPSHOTS
  );
}

function isAbortError(reason: unknown): boolean {
  return (
    (reason instanceof Error && reason.name === 'AbortError') ||
    (reason as { signal?: { aborted?: boolean } })?.signal?.aborted === true
  );
}

function probeOrigin(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

type ProbeFailureReason =
  'open_failed' | 'open_timeout' | 'probe_failed' | 'probe_timeout';

/**
 * The probe's own 8 s clock, unlike a deadline abort, carries no named reason;
 * so an abort of this run without one is a timeout even when the kill surfaced
 * as a plain error instead of an AbortError.
 */
function probeFailedReason(
  error: unknown,
  timedOut = false
): 'probe_failed' | 'probe_timeout' {
  if (timedOut || isAbortError(error)) return 'probe_timeout';
  if ((error as { code?: unknown })?.code === 'ABORT_ERR')
    return 'probe_timeout';
  return (error as Partial<ProbeFailureError>)?.reason === 'probe_timeout'
    ? 'probe_timeout'
    : 'probe_failed';
}

class ProbeFailureError extends Error {
  constructor(
    readonly reason: ProbeFailureReason,
    cause: unknown
  ) {
    super(reason, { cause });
  }
}

// Persist across selections so a host in rate-limit (HTTP 429) or repeatedly
// Circuit breaker keyed by role:origin so audio failures on a multi-role host
// (e.g. MovieBox audio links on pengu.uk) never defer its 4K video links.
// Progressive backoff (2m -> 5m -> 10m) auto-recovers on TTL expiry or first success,
// and take()/tryFill() stay fail-open whenever only deferred origins remain.
const PROBE_CIRCUIT_BACKOFF_MS = [120_000, 300_000, 600_000] as const;
const SLOW_VIDEO_DEFER_MS = 300_000;
const probeCircuitFailures = new Map<string, { count: number; lastFailure: number }>();
const probeCircuitDeferred = new Map<string, number>(); // role:origin -> deferredUntil

function probeCircuitKey(role: 'video' | 'audio', origin: string): string {
  return `${role}:${origin}`;
}

function probeCircuitTtlMs(failures: number): number {
  if (failures >= 9) return PROBE_CIRCUIT_BACKOFF_MS[2];
  if (failures >= 6) return PROBE_CIRCUIT_BACKOFF_MS[1];
  return PROBE_CIRCUIT_BACKOFF_MS[0];
}

function isProbeOriginDeferred(role: 'video' | 'audio', origin: string): boolean {
  const key = probeCircuitKey(role, origin);
  const until = probeCircuitDeferred.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  // TTL expired: auto-recover the origin.
  probeCircuitDeferred.delete(key);
  probeCircuitFailures.delete(key);
  return false;
}

/**
 * Temporarily defers a video origin that stalled past the first-segment watchdog
 * (e.g. hosts serving below real-time), while remaining fail-open if no alternative exists.
 */
export function deferSlowVideoOrigin(url: string): void {
  const origin = probeOrigin(url);
  if (!origin) return;
  const key = probeCircuitKey('video', origin);
  const prev = probeCircuitFailures.get(key)?.count ?? 0;
  const count = Math.max(3, prev + 3);
  probeCircuitFailures.set(key, { count, lastFailure: Date.now() });
  probeCircuitDeferred.set(key, Date.now() + SLOW_VIDEO_DEFER_MS);
  logger.warn(
    { reason: 'slow_video_origin_deferred', origin, deferMs: SLOW_VIDEO_DEFER_MS },
    'Stream Merge deferring slow video origin after playback stall'
  );
}

class ProbeOriginCircuit {
  constructor(private readonly role: 'video' | 'audio') {}

  /** True when this origin has already hit the strike cap (would be deferred). */
  wouldExceedStrikeCap(stream: ParsedStream): boolean {
    const origin = stream.url ? probeOrigin(stream.url) : null;
    if (origin === null) return false;
    // Opportunistic expiry so stale failures don't strand a recovered origin.
    isProbeOriginDeferred(this.role, origin);
    const key = probeCircuitKey(this.role, origin);
    return (probeCircuitFailures.get(key)?.count ?? 0) >= 3;
  }

  private isDeferred(stream: ParsedStream): boolean {
    const origin = stream.url ? probeOrigin(stream.url) : null;
    return origin !== null && isProbeOriginDeferred(this.role, origin);
  }

  /** Prefer other origins, but never strand candidates when only deferred ones remain. */
  take(pool: ParsedStream[], limit: number): ParsedStream[] {
    const fallback = !pool.some((stream) => !this.isDeferred(stream));
    const urls = new Set<string>();
    const eligible = pool.filter((stream) => {
      if (!fallback && this.isDeferred(stream)) return false;
      if (!stream.url || urls.has(stream.url)) return false;
      urls.add(stream.url);
      return true;
    });
    // Cap one origin below `limit` (1 slot when limit === 2, 2 slots when
    // limit >= 3) if another origin exists at the exact same resolution tier
    // so one stalled host cannot consume an entire video probe batch.
    let batch: ParsedStream[];
    if (!fallback && this.role === 'video' && limit >= 2 && eligible.length > limit) {
      batch = [];
      const maxPerOrigin = Math.max(1, limit - 1);
      const counts = new Map<string, number>();
      const topRes = namedResolution(eligible[0]);
      for (const stream of eligible) {
        if (batch.length >= limit) break;
        const origin = stream.url ? probeOrigin(stream.url) : null;
        const used = origin ? (counts.get(origin) ?? 0) : 0;
        if (
          origin &&
          used >= maxPerOrigin &&
          topRes > 0 &&
          namedResolution(stream) === topRes &&
          eligible.some(
            (alt) =>
              !batch.includes(alt) &&
              namedResolution(alt) === topRes &&
              alt.url &&
              probeOrigin(alt.url) !== origin
          )
        ) {
          continue;
        }
        batch.push(stream);
        if (origin) counts.set(origin, used + 1);
      }
      if (batch.length < limit) {
        for (const stream of eligible) {
          if (batch.length >= limit) break;
          if (!batch.includes(stream)) batch.push(stream);
        }
      }
    } else {
      batch = eligible.slice(0, limit);
    }
    if (!fallback) return batch;
    const origins = new Set(
      batch
        .map((stream) => (stream.url ? probeOrigin(stream.url) : null))
        .filter(
          (origin): origin is string =>
            !!origin && probeCircuitDeferred.has(probeCircuitKey(this.role, origin))
        )
    );
    for (const origin of origins) {
      const key = probeCircuitKey(this.role, origin);
      logger.warn(
        {
          reason: 'probe_circuit_fallback',
          origin,
          role: this.role,
          failures: probeCircuitFailures.get(key)?.count ?? 0,
        },
        'selectMuxPairAsync: probe circuit fallback'
      );
    }
    return batch;
  }

  /**
   * Pick the next single candidate, preferring non-deferred origins and respecting
   * the per-origin strike cap. Falls back to deferred origins only when nothing else remains.
   */
  takeNext(pool: ParsedStream[], exclude: Set<ParsedStream> = new Set()): ParsedStream | undefined {
    const available = pool.filter((s) => !exclude.has(s) && !!s.url);
    const primary = available.find((s) => !this.isDeferred(s) && !this.wouldExceedStrikeCap(s));
    if (primary) return primary;
    const relaxed = available.find((s) => !this.isDeferred(s));
    if (relaxed) return relaxed;
    return available.find((s) => true);
  }

  /** A completed probe resets the origin; only transport/probe failures strike. */
  record(stream: ParsedStream, reason: string | null): void {
    const origin = stream.url ? probeOrigin(stream.url) : null;
    if (origin === null) return;
    const key = probeCircuitKey(this.role, origin);
    if (
      reason !== 'open_failed' &&
      reason !== 'open_timeout' &&
      reason !== 'probe_failed' &&
      reason !== 'probe_timeout'
    ) {
      probeCircuitFailures.delete(key);
      probeCircuitDeferred.delete(key);
      return;
    }
    const count = (probeCircuitFailures.get(key)?.count ?? 0) + 1;
    probeCircuitFailures.set(key, { count, lastFailure: Date.now() });
    if (count >= 3 && count % 3 === 0) {
      const ttlMs = probeCircuitTtlMs(count);
      probeCircuitDeferred.set(key, Date.now() + ttlMs);
      logger.warn(
        { reason: 'probe_circuit_open', origin, role: this.role, failures: count, ttlMs },
        'selectMuxPairAsync: probe circuit open'
      );
    }
  }
}

function videoFailureKind(
  url: string,
  settled: PromiseSettledResult<unknown>
): NonNullable<CandidateFailure['kind']> {
  if (settled.status !== 'rejected') return 'no_video_track';
  if (settled.reason instanceof ProbeFailureError) return settled.reason.reason;
  const snapshot = probeSnapshots.get(url);
  return snapshot?.openFailed ?? snapshot?.probeFailed ?? 'probe_failed';
}

function addonFields(stream: ParsedStream): MuxDiagnosticCandidate['addon'] {
  return {
    name: stream.addon?.name ?? null,
    presetId: stream.addon?.preset?.id ?? null,
    instanceId: stream.addon?.instanceId ?? null,
    serviceId: stream.service?.id ?? null,
  };
}

function urlHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

const DIAGNOSTIC_URL_PATTERN = /\b(?:https?|ftp):\/\/[^\s"'<>]+/gi;
const DIAGNOSTIC_AUTH_HEADER_PATTERN =
  /((?:proxy-)?authorization\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi;
const DIAGNOSTIC_COOKIE_HEADER_PATTERN =
  /((?:set-)?cookie\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi;
const DIAGNOSTIC_SECRET_ASSIGN_PATTERN =
  /((?:x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|passwd|secret|signature|policy)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi;
const DIAGNOSTIC_AUTH_VALUE_PATTERN =
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi;

/** Fixed diagnostic redaction independent of LOG_SENSITIVE_INFO. */
function sanitizeDiagnosticText(
  value: string | null | undefined,
  maxChars = 200
): string | null {
  if (typeof value !== 'string') return null;
  const redacted = value
    .replace(DIAGNOSTIC_URL_PATTERN, '[redacted-url]')
    .replace(DIAGNOSTIC_AUTH_VALUE_PATTERN, '[redacted-auth]')
    .replace(DIAGNOSTIC_AUTH_HEADER_PATTERN, '$1[redacted]')
    .replace(DIAGNOSTIC_COOKIE_HEADER_PATTERN, '$1[redacted]')
    .replace(DIAGNOSTIC_SECRET_ASSIGN_PATTERN, '$1[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!redacted) return null;
  return redacted.length > maxChars
    ? `${redacted.slice(0, maxChars)}...`
    : redacted;
}

function isSensitivePathSegment(segment: string): boolean {
  if (!segment) return false;
  if (segment.length > 10 && !segment.includes('.')) return true;
  if (
    segment.length >= 8 &&
    !segment.includes('.') &&
    /[A-Za-z]/.test(segment) &&
    /\d/.test(segment)
  ) {
    return true;
  }
  return segment.length >= 24 && /^[A-Za-z0-9._~-]+$/.test(segment);
}

/**
 * Mux-specific URL log redaction: strips userinfo/query/hash and masks
 * sensitive path segments (including dotted tokens like `rsl.<token>` or JWTs)
 * without altering the shared `makeUrlLogSafe` helper.
 */
export function muxSafeLogUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const maskedPathname = parsed.pathname
      .split('/')
      .map((segment) =>
        isSensitivePathSegment(segment) ? '[redacted]' : segment
      )
      .join('/');
    return `${parsed.origin}${maskedPathname}`;
  } catch {
    return makeUrlLogSafe(url);
  }
}

/** The pathname alone, with opaque token components masked independent of log flags. */
function sanitizeLogUrl(url: string | undefined): string | null {
  if (!url) return null;
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const masked = pathname
    .split('/')
    .map((segment) =>
      isSensitivePathSegment(segment) ? '[redacted]' : segment
    )
    .join('/');
  const safe = sanitizeDiagnosticText(masked, 160) ?? '/';
  return safe.length > 160 ? `${safe.slice(0, 160)}...` : safe;
}

function urlType(url: string | undefined): 'hls' | 'file' | 'unknown' | null {
  if (!url) return null;
  // The HLS reader remembers the playlists it sniffed and the codec it picked
  // for their audio; that is the existing classification, not a guess.
  if (hlsHeaders(url) !== undefined || hlsAudioCodec(url) !== undefined) {
    return 'hls';
  }
  try {
    return /\.[a-z0-9]{2,5}$/i.test(new URL(url).pathname) ? 'file' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** A candidate as the last {@link selectMuxPairAsync} saw it. */
interface MuxDiagnosticCandidate {
  /** Position in the global ranking (1-based), or null when never probed. */
  position: number | null;
  role: 'video' | 'audio';
  filename: string | null;
  quality: string | null;
  urlType: 'hls' | 'file' | 'unknown' | null;
  host: string | null;
  path: string | null;
  openMs: number | null;
  probeMs: number | null;
  totalMs: number | null;
  status: MuxDiagnosticStatus;
  videoTracks: number | null;
  audioTracks: number | null;
  audioTrackInfo: AudioTrackSummary[] | null;
  selectedAudioTrack: {
    index: number;
    language: string | null;
    audioTrackCount: number | null;
  } | null;
  addon: {
    name: string | null;
    presetId: string | null;
    instanceId: string | null;
    serviceId: string | null;
  };
  /** Audio candidates only: the probe was answered from the audio probe cache. */
  cacheHit: boolean | null;
}

class AudioTrackProbeError extends Error {
  constructor(
    readonly cause?: unknown,
    readonly reason:
      | 'open_failed'
      | 'open_timeout'
      | 'probe_failed'
      | 'probe_timeout' = isAbortError(cause) ? 'probe_timeout' : 'probe_failed'
  ) {
    super('Audio track probe failed');
    this.name = 'AudioTrackProbeError';
  }
}

const QUALITY_ORDER = [
  'Remux',
  'BluRay',
  'WEB-DL',
  'WEBRip',
  'HDRip',
  'DVDRip',
  'HDTV',
  'CAM',
  'TS',
  'SCR',
];

const ENCODE_ORDER = [
  'AV1',
  'HEVC',
  'H.265',
  'x265',
  'H.264',
  'x264',
  'MPEG-4',
  'XviD',
  'DivX',
];

/**
 * Best-of-both quality tiebreak must recognise every canonical parser value
 * (notably "BluRay REMUX", which the legacy order misses and penalises).
 * The legacy order stays untouched so the flag-off path is unchanged.
 */
const BEST_OF_BOTH_QUALITY_ORDER: readonly string[] = QUALITIES;

function rankOf(value: string | undefined, order: readonly string[]): number {
  if (!value) return order.length;
  const idx = order.findIndex(
    (entry) => entry.toLowerCase() === value.toLowerCase()
  );
  return idx === -1 ? order.length : idx;
}

function resolutionValue(resolution: string | undefined): number {
  if (!resolution) return 0;
  const uhd = resolution.match(/^([48])k$/i);
  if (uhd) return uhd[1] === '8' ? 4320 : 2160;
  const match = resolution.match(/(\d{3,4})/);
  return match ? Number(match[1]) : 0;
}

/** Fallback when parsedFile.resolution is empty: read the raw filename. */
function resolutionFromFilename(filename: string | undefined): number {
  if (!filename) return 0;
  if (/\b(2160p|4k|uhd)\b/i.test(filename)) return 2160;
  const match = filename.match(/\b(\d{3,4})p\b/i);
  return match ? Number(match[1]) : 0;
}

function isPortuguese(stream: ParsedStream): boolean {
  const languages = stream.parsedFile?.languages ?? [];
  // covers both "Portuguese" and "Portuguese (Brazil)"
  if (languages.some((l) => l.toLowerCase().includes('portuguese')))
    return true;
  const tracks = stream.parsedFile?.audioTracks ?? [];
  return tracks.some((t) => {
    const lang = (t.lang ?? '').toLowerCase();
    return lang === 'por' || lang === 'pt' || lang === 'pt-br';
  });
}

function hasTargetLanguage(
  stream: ParsedStream,
  targetLanguage: string
): boolean {
  return [
    ...(stream.parsedFile?.languages ?? []),
    ...(stream.parsedFile?.audioTracks ?? []).map((track) => track.lang ?? ''),
  ].some((language) => languageMatches(language, targetLanguage));
}

/** True when the winning video already carries any of the target languages. */
export function videoHasTargetLanguage(
  video: ParsedStream,
  languages?: string[],
  language?: string
): boolean {
  const preferred = preferredLanguagesOf(languages, language);
  return preferred.some((target) => hasTargetLanguage(video, target));
}

/** Probed duration when known, else the release's own duration in seconds. */
function streamDurationSeconds(stream: ParsedStream): number | undefined {
  const probed = stream.url
    ? probeMediaInfoCache.get(stream.url)?.duration
    : undefined;
  if (typeof probed === 'number' && Number.isFinite(probed) && probed > 0) {
    return probed;
  }
  if (
    typeof stream.duration === 'number' &&
    Number.isFinite(stream.duration) &&
    stream.duration > 0
  ) {
    return stream.duration / 1000;
  }
  return undefined;
}

/**
 * Tier 0: matches video within tolerance; tier 1: unknown duration (neutral);
 * tier 2: confirmed mismatch (demoted, ordered by smallest diff, never dropped).
 */
function durationCloseness(
  candidateSec: number | undefined,
  videoSec: number | undefined
): { tier: number; diff: number } {
  if (videoSec === undefined || candidateSec === undefined) {
    return { tier: 1, diff: Infinity };
  }
  const diff = Math.abs(candidateSec - videoSec);
  return diff <= DURATION_MATCH_TOLERANCE_S
    ? { tier: 0, diff }
    : { tier: 2, diff };
}

/**
 * Returns the over-limit duration diff (in seconds) when both durations are
 * known and exceed the cap, or `null` when allowed / unknown.
 */
function exceedsAudioDurationLimit(
  audioSec: number | undefined,
  videoSec: number | undefined,
  assumedUnlabelled: boolean
): number | null {
  if (videoSec === undefined || audioSec === undefined) return null;
  const limit = assumedUnlabelled
    ? MAX_UNLABELLED_AUDIO_DURATION_DIFF_S
    : maxSyncGapSec(videoSec);
  const diff = Math.abs(audioSec - videoSec);
  return diff > limit ? diff : null;
}

function isPalCadence(fps: number): boolean {
  let base = fps;
  while (base > 32) base /= 2;
  return base >= 24.85 && base <= 25.15;
}

/**
 * Detects PAL (25/50 fps) vs Film/NTSC (23.976/24/29.97/30 fps) speed mismatch.
 * A `-r 25` frame-duplicated re-encode keeps the exact same wall-clock duration
 * (<= 2s diff) and does not drift; true PAL speedup shifts duration by ~4.2%
 * and causes progressive A/V desync that no constant offset can fix.
 */
export function hasIncompatibleFrameRate(
  videoFps: number | undefined,
  audioSourceFps: number | undefined,
  videoDurationSec?: number,
  audioDurationSec?: number
): boolean {
  if (videoFps === undefined || audioSourceFps === undefined) return false;
  if (isPalCadence(videoFps) === isPalCadence(audioSourceFps)) return false;
  if (
    videoDurationSec !== undefined &&
    audioDurationSec !== undefined &&
    Math.abs(videoDurationSec - audioDurationSec) <= DURATION_MATCH_TOLERANCE_S
  ) {
    return false;
  }
  return true;
}

function cadenceBaseFps(fps: number): number | undefined {
  let base = fps;
  while (base > 32) base /= 2;
  if (base >= 24.85 && base <= 25.15) return 25;
  if ((base >= 23.9 && base <= 23.99) || (base >= 29.9 && base <= 30.05)) {
    return 24000 / 1001;
  }
  if (base > 23.99 && base <= 24.05) return 24;
  return undefined;
}

/**
 * Returns the audio playback speed multiplier (`videoCadence / audioCadence`,
 * e.g. `23.976 / 25 ≈ 0.959041`) when a donor has a genuine PAL↔NTSC speed
 * mismatch whose scaled duration matches the video.
 */
export function resolvePalNtscTempoRatio(
  videoFps: number | undefined,
  audioSourceFps: number | undefined,
  videoDurationSec?: number,
  audioDurationSec?: number
): number | undefined {
  if (
    !hasIncompatibleFrameRate(
      videoFps,
      audioSourceFps,
      videoDurationSec,
      audioDurationSec
    )
  ) {
    return undefined;
  }
  const vBase = cadenceBaseFps(videoFps!);
  const aBase = cadenceBaseFps(audioSourceFps!);
  if (vBase === undefined || aBase === undefined || vBase === aBase) {
    return undefined;
  }
  const ratio = vBase / aBase;
  if (Math.abs(ratio - 1) <= 0.0005) return undefined;
  if (
    videoDurationSec !== undefined &&
    audioDurationSec !== undefined &&
    exceedsAudioDurationLimit(audioDurationSec / ratio, videoDurationSec, false) !==
      null
  ) {
    return undefined;
  }
  return Math.round(ratio * 1_000_000) / 1_000_000;
}

function audioChannelsRank(stream: ParsedStream): number {
  const channels = stream.parsedFile?.audioChannels ?? [];
  const tracks = stream.parsedFile?.audioTracks ?? [];
  const values = [
    ...channels,
    ...tracks.map((t) => t.channels).filter((c): c is string => !!c),
  ];
  const score = values.reduce((max, c) => {
    const n = parseFloat(c);
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);
  return score;
}

function namedResolution(stream: ParsedStream): number {
  return (
    resolutionValue(stream.parsedFile?.resolution) ||
    resolutionFromFilename(stream.filename)
  );
}

/** Confirmed video height (ffprobe cache first, then parsed metadata). */
function resolvedVideoHeight(stream: ParsedStream): number | undefined {
  const height =
    (stream.url ? probeResolutionCache.get(stream.url) : undefined) ??
    namedResolution(stream);
  return height > 0 ? height : undefined;
}

/** One tri-state stream merge bucket, mirroring `UserData.streamMerge.filters`. */
export interface StreamMergeFilterBucket {
  required?: string[];
  excluded?: string[];
  preferred?: string[];
}

/** Merge-scoped buckets: video metadata, then audio metadata. */
export interface StreamMergeBucketFilters {
  qualities?: StreamMergeFilterBucket;
  videoCodecs?: StreamMergeFilterBucket;
  visualTags?: StreamMergeFilterBucket;
  audioCodecs?: StreamMergeFilterBucket;
  audioChannels?: StreamMergeFilterBucket;
}

export interface StreamMergeVideoSortConfig {
  mode: StreamMergeSortMode;
  criteria?: SortCriterion[];
  userData?: UserData;
  mediaType?: 'movie' | 'series' | 'anime';
}

/** Merge-scoped pool eligibility shared by injection and selection. */
export interface StreamMergePoolOptions {
  minResolution?: string;
  maxResolution?: string;
  preferredResolutions?: string[];
  maxSizeGb?: number;
  maxBitrateMbps?: number;
  videoAddons?: string[];
  audioAddons?: string[];
  streamTypes?: string[];
  filters?: StreamMergeBucketFilters;
  videoSort?: StreamMergeVideoSortConfig;
}

type StreamMergeBucketCategory =
  | 'qualities'
  | 'videoCodecs'
  | 'visualTags'
  | 'audioCodecs'
  | 'audioChannels';

const VIDEO_MERGE_BUCKETS = [
  'qualities',
  'videoCodecs',
  'visualTags',
] as const;
const AUDIO_MERGE_BUCKETS = ['audioCodecs', 'audioChannels'] as const;

function normalisedValues(values: string[] | undefined): Set<string> {
  return new Set(
    (values ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean)
  );
}

function bucketFieldValues(
  stream: ParsedStream,
  category: StreamMergeBucketCategory
): string[] | undefined {
  const parsed = stream.parsedFile;
  if (!parsed) return undefined;
  switch (category) {
    case 'qualities':
      return parsed.quality ? [parsed.quality] : [];
    case 'videoCodecs':
      return parsed.encode ? [parsed.encode] : [];
    case 'visualTags':
      return parsed.visualTags ?? [];
    case 'audioCodecs':
      return parsed.audioTags ?? [];
    case 'audioChannels':
      return parsed.audioChannels ?? [];
    default:
      return undefined;
  }
}

/**
 * `excluded` beats `required`; a required list fails open when the candidate
 * carries no parsed metadata, and empty lists never restrict anything.
 */
function passesMergeBucket(
  stream: ParsedStream,
  category: StreamMergeBucketCategory,
  bucket: StreamMergeFilterBucket | undefined
): boolean {
  if (!bucket) return true;
  const values = bucketFieldValues(stream, category);
  const excluded = normalisedValues(bucket.excluded);
  if (
    values !== undefined &&
    values.some((value) => excluded.has(value.trim().toLowerCase()))
  ) {
    return false;
  }
  const required = normalisedValues(bucket.required);
  if (required.size === 0) return true;
  if (values === undefined) return true;
  return values.some((value) => required.has(value.trim().toLowerCase()));
}

function passesMergeBuckets(
  stream: ParsedStream,
  filters: StreamMergeBucketFilters | undefined,
  categories: readonly StreamMergeBucketCategory[]
): boolean {
  return categories.every((category) =>
    passesMergeBucket(stream, category, filters?.[category])
  );
}

/** Mirrors {@link isTrustedAudioAddon}: match any addon identifier, case-insensitively. */
function matchesMergeAddonAllowList(
  stream: ParsedStream,
  addons: string[] | undefined
): boolean {
  const allowed = normalisedValues(addons);
  if (allowed.size === 0) return true;
  const identifiers = [
    stream.addon?.instanceId,
    stream.addon?.name,
    stream.addon?.preset?.id,
    stream.addon?.preset?.type,
  ].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
  // No identifier at all: the candidate cannot be proven ineligible.
  if (identifiers.length === 0) return true;
  return identifiers.some((value) => allowed.has(value.trim().toLowerCase()));
}

function matchesMergeStreamTypes(
  stream: ParsedStream,
  streamTypes: string[] | undefined
): boolean {
  const allowed = normalisedValues(streamTypes);
  if (allowed.size === 0) return true;
  return allowed.has(String(stream.type).trim().toLowerCase());
}

/** Pixels, as the ranking sees them; unknown or zero means unbounded (fail open). */
function withinMergeResolutionBounds(
  stream: ParsedStream,
  minResolution: string | undefined,
  maxResolution: string | undefined
): boolean {
  const value = namedResolution(stream);
  if (value <= 0) return true;
  const min = resolutionValue(minResolution);
  const max = resolutionValue(maxResolution);
  if (min > 0 && value < min) return false;
  if (max > 0 && value > max) return false;
  return true;
}

/** Post-probe resolution bounds check closing the filename fail-open. */
function probedResolutionWithinBounds(
  height: number,
  width: number | undefined,
  minResolution: string | undefined,
  maxResolution: string | undefined
): boolean {
  if (height <= 0) return true;
  const min = resolutionValue(minResolution);
  const max = resolutionValue(maxResolution);
  if (min > 0) {
    const minHeight =
      width && width > 0
        ? Math.max(height, Math.round((width * 9) / 16))
        : height;
    if (minHeight < min) return false;
  }
  if (max > 0 && height > max) return false;
  return true;
}

function isDashManifest(stream: ParsedStream): boolean {
  return (
    /\.mpd(?:[?#]|$)/i.test(stream.url ?? '') ||
    /\.mpd\b/i.test(stream.filename ?? '')
  );
}

function isSlowArchiveVideo(stream: ParsedStream): boolean {
  const url = stream.url ?? '';
  if (!url) return false;
  // Internet Archive throttles remote seeks below real-time (~0.38x), causing
  // startup watchdog timeouts even when the header probe succeeds.
  return /(?:^|\/\/|\.|%2f)archive\.org(?:\/|%2f|$)/i.test(url);
}

/** Only http(s) URLs may enter AIOMux merge pools; blocks local paths/file://. */
export function isHttpMuxUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Strip invalid RFC 7230 header names, CR/LF/NUL injection bytes, and Host
 * overrides before formatting `-headers` for ffmpeg/ffprobe.
 */
export function sanitizeHttpHeaders(
  headers?: Record<string, string>
): Array<[string, string]> {
  const seen = new Set<string>();
  const out: Array<[string, string]> = [];
  for (const [rawKey, rawValue] of Object.entries(headers ?? {})) {
    const key = rawKey.trim();
    if (!VALID_HEADER_NAME_RE.test(key)) continue;
    const lower = key.toLowerCase();
    if (lower === 'host' || seen.has(lower)) continue;
    if (typeof rawValue !== 'string' || /[\r\n\0]/.test(rawValue)) continue;
    seen.add(lower);
    out.push([key, rawValue]);
  }
  return out;
}

/** Safety guards that never relax in the per-role fallback. */
export function isMergeVideoSafeCandidate(stream: ParsedStream): boolean {
  if (stream.url && !isHttpMuxUrl(stream.url)) return false;
  if (isDashManifest(stream) || isSlowArchiveVideo(stream)) return false;
  if (pendingDownloadReason(stream) || unplayableVideoReason(stream)) {
    return false;
  }
  return true;
}

/** Size/bitrate caps in GB/Mbps; unknown or zero values fail open. */
function withinMergeSizeAndBitrateBounds(
  stream: ParsedStream,
  maxSizeGb: number | undefined,
  maxBitrateMbps: number | undefined
): boolean {
  if (
    maxSizeGb &&
    maxSizeGb > 0 &&
    stream.size &&
    stream.size > 0 &&
    stream.size > maxSizeGb * 1e9
  ) {
    return false;
  }
  if (
    maxBitrateMbps &&
    maxBitrateMbps > 0 &&
    stream.bitrate &&
    stream.bitrate > 0 &&
    stream.bitrate > maxBitrateMbps * 1e6
  ) {
    return false;
  }
  return true;
}

/** Eligibility of a stream as a video donor for the merge. */
export function isMergeVideoCandidate(
  stream: ParsedStream,
  options: StreamMergePoolOptions = {}
): boolean {
  if (!isMergeVideoSafeCandidate(stream)) return false;
  return (
    matchesMergeStreamTypes(stream, options.streamTypes) &&
    withinMergeResolutionBounds(
      stream,
      options.minResolution,
      options.maxResolution
    ) &&
    withinMergeSizeAndBitrateBounds(
      stream,
      options.maxSizeGb,
      options.maxBitrateMbps
    ) &&
    matchesMergeAddonAllowList(stream, options.videoAddons) &&
    passesMergeBuckets(stream, options.filters, VIDEO_MERGE_BUCKETS)
  );
}

/** Safety guards that never relax in the per-role audio fallback. */
export function isMergeAudioSafeCandidate(stream: ParsedStream): boolean {
  if (stream.url && !isHttpMuxUrl(stream.url)) return false;
  // MPEG-DASH manifests (.mpd) cannot be opened by httpReader/HLS follow-seek.
  return !(isDashManifest(stream) || pendingDownloadReason(stream));
}

/** Eligibility of a stream as an audio donor for the merge. */
export function isMergeAudioCandidate(
  stream: ParsedStream,
  options: StreamMergePoolOptions = {}
): boolean {
  if (!isMergeAudioSafeCandidate(stream)) return false;
  return (
    matchesMergeStreamTypes(stream, options.streamTypes) &&
    matchesMergeAddonAllowList(stream, options.audioAddons) &&
    passesMergeBuckets(stream, options.filters, AUDIO_MERGE_BUCKETS)
  );
}

function preferredListScore(
  values: string[] | undefined,
  preferred: string[] | undefined
): number {
  if (!values?.length || !preferred?.length) return 0;
  const list = preferred
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) return 0;
  let bestIndex = -1;
  for (const value of values) {
    const idx = list.indexOf(value.trim().toLowerCase());
    if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx;
    }
  }
  return bestIndex === -1 ? 0 : list.length - bestIndex;
}

function preferredMergeScores(
  stream: ParsedStream,
  categories: readonly StreamMergeBucketCategory[],
  filters: StreamMergeBucketFilters | undefined
): number[] {
  return categories.map((category) =>
    preferredListScore(
      bucketFieldValues(stream, category),
      filters?.[category]?.preferred
    )
  );
}

function preferredStreamTypeScore(
  stream: ParsedStream | undefined,
  streamTypes: string[] | undefined
): number {
  if (!stream?.type || !streamTypes?.length) return 0;
  return preferredListScore([String(stream.type)], streamTypes);
}

/**
 * Descending score: resolution, then the `preferred` tier, then
 * quality/encode/seeders. Empty preferred buckets keep every component
 * constant, so the order is exactly the pre-redesign one.
 */
function videoScore(
  stream: ParsedStream,
  filters?: StreamMergeBucketFilters
): number[] {
  return [
    namedResolution(stream),
    ...preferredMergeScores(stream, VIDEO_MERGE_BUCKETS, filters),
    -rankOf(stream.parsedFile?.quality, QUALITY_ORDER),
    -rankOf(stream.parsedFile?.encode, ENCODE_ORDER),
    stream.torrent?.seeders ?? 0,
  ];
}

const VISUAL_FORMAT_ORDER = [
  'DV',
  'HDR10+',
  'HDR10',
  'HDR',
  'HLG',
  '10bit',
  'IMAX',
] as const;

const AUDIO_TAG_ORDER = [
  'Atmos',
  'TrueHD',
  'DTS:X',
  'DTS-HD MA',
  'DD+',
  'DTS-HD',
  'DTS-ES',
  'DTS',
  'FLAC',
  'PCM',
  'OPUS',
  'DD',
  'AAC',
] as const;

function visualFormatScore(stream: ParsedStream): number {
  const tags = new Set(
    (stream.parsedFile?.visualTags ?? []).map((tag) => tag.toLowerCase())
  );
  let score = 0;
  for (let i = 0; i < VISUAL_FORMAT_ORDER.length; i++) {
    if (tags.has(VISUAL_FORMAT_ORDER[i].toLowerCase())) {
      score = VISUAL_FORMAT_ORDER.length - i;
      break;
    }
  }
  return score;
}

function metadataAudioTagScore(stream: ParsedStream): number {
  const tags = new Set(
    (stream.parsedFile?.audioTags ?? []).map((tag) => tag.toLowerCase())
  );
  let score = 0;
  for (let i = 0; i < AUDIO_TAG_ORDER.length; i++) {
    if (tags.has(AUDIO_TAG_ORDER[i].toLowerCase())) {
      score = AUDIO_TAG_ORDER.length - i;
      break;
    }
  }
  return score;
}

/** Real episode bitrate (bits/s) from the opened file size, never a pack size. */
function realVideoBitrate(stream: ParsedStream): number {
  const size = stream.url ? probeFileSizeCache.get(stream.url) : undefined;
  const duration = streamDurationSeconds(stream);
  if (!size || size <= 0 || !duration || duration <= 0) return 0;
  return Math.round((size * 8) / duration);
}

function preferredResolutionScore(
  resolutionName: string | undefined,
  preferredResolutions: string[] | undefined
): number {
  if (!resolutionName || !preferredResolutions?.length) return 0;
  return preferredListScore([resolutionName], preferredResolutions);
}

/**
 * Best-of-both video metadata order: resolution, preferred tier, source
 * quality, HDR/DV, encode and seeders (tie-break). The probed batch re-ranks
 * with real resolution and real bitrate.
 */
function bestOfBothVideoScore(
  stream: ParsedStream,
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[],
  preferredResolutions?: string[]
): number[] {
  // Preferred filters are the priority tier, ahead of resolution/bitrate.
  return [
    ...preferredMergeScores(stream, VIDEO_MERGE_BUCKETS, filters),
    preferredStreamTypeScore(stream, streamTypes),
    preferredResolutionScore(
      stream.parsedFile?.resolution,
      preferredResolutions
    ),
    namedResolution(stream),
    -rankOf(stream.parsedFile?.quality, BEST_OF_BOTH_QUALITY_ORDER),
    visualFormatScore(stream),
    -rankOf(stream.parsedFile?.encode, ENCODE_ORDER),
    stream.torrent?.seeders ?? 0,
  ];
}

function bestOfBothVideoActualScore(
  stream: ParsedStream,
  realHeight: number,
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[],
  preferredResolutions?: string[],
  realWidth?: number
): number[] {
  return [
    ...preferredMergeScores(stream, VIDEO_MERGE_BUCKETS, filters),
    preferredStreamTypeScore(stream, streamTypes),
    preferredResolutionScore(
      probedResolutionBucket(realHeight, realWidth),
      preferredResolutions
    ),
    realHeight,
    realVideoBitrate(stream),
    -rankOf(stream.parsedFile?.quality, BEST_OF_BOTH_QUALITY_ORDER),
    visualFormatScore(stream),
    -rankOf(stream.parsedFile?.encode, ENCODE_ORDER),
    stream.torrent?.seeders ?? 0,
  ];
}

function audioMetadataQualityScore(
  stream: ParsedStream,
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[]
): number[] {
  return [
    ...preferredMergeScores(stream, AUDIO_MERGE_BUCKETS, filters),
    preferredStreamTypeScore(stream, streamTypes),
    metadataAudioTagScore(stream),
    audioChannelsRank(stream),
    -rankOf(stream.parsedFile?.quality, BEST_OF_BOTH_QUALITY_ORDER),
    -rankOf(stream.parsedFile?.encode, ENCODE_ORDER),
    stream.torrent?.seeders ?? 0,
  ];
}

/**
 * Audio ranking: the language/trusted tier first, then resolution, the
 * `preferred` tier (audio codecs/channels), quality, encode and seeders.
 */
function audioScore(
  stream: ParsedStream,
  priority: number,
  filters?: StreamMergeBucketFilters,
  bestOfBoth = false,
  streamTypes?: string[],
  preferSmallestDonor = false
): number[] {
  if (preferSmallestDonor) {
    return [
      priority,
      ...preferredMergeScores(stream, AUDIO_MERGE_BUCKETS, filters),
      preferredStreamTypeScore(stream, streamTypes),
      metadataAudioTagScore(stream),
      audioChannelsRank(stream),
      stream.size && stream.size > 0
        ? -stream.size
        : -Number.MAX_SAFE_INTEGER,
      -namedResolution(stream),
      stream.torrent?.seeders ?? 0,
    ];
  }
  if (bestOfBoth) {
    return [priority, ...audioMetadataQualityScore(stream, filters, streamTypes)];
  }
  return [
    priority,
    namedResolution(stream),
    ...preferredMergeScores(stream, AUDIO_MERGE_BUCKETS, filters),
    preferredStreamTypeScore(stream, streamTypes),
    -rankOf(stream.parsedFile?.quality, QUALITY_ORDER),
    -rankOf(stream.parsedFile?.encode, ENCODE_ORDER),
    stream.torrent?.seeders ?? 0,
  ];
}

function compareScores(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function rankMuxCandidates(
  streams: ParsedStream[],
  filters?: StreamMergeBucketFilters,
  preserveVideoOrder = false
): ParsedStream[] {
  const usable = streams.filter(
    (stream) => stream.url || stream.torrent?.infoHash
  );
  // The Sorter already ordered these streams; re-scoring would let a lower
  // quality jump ahead of the user's chosen criteria, so keep the input order.
  if (preserveVideoOrder) return usable;
  return usable.sort((a, b) =>
    compareScores(videoScore(a, filters), videoScore(b, filters))
  );
}

const VIDEO_SORT_IGNORED_KEYS = new Set<string>(['language', 'cached']);

function buildMuxSortUserData(
  base: UserData | undefined,
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[],
  preferredResolutions?: string[]
): UserData {
  const effective: UserData = {
    ...(base ?? ({} as UserData)),
  };
  if (filters?.qualities?.preferred?.length) {
    effective.preferredQualities = filters.qualities
      .preferred as UserData['preferredQualities'];
  }
  if (filters?.videoCodecs?.preferred?.length) {
    effective.preferredEncodes = filters.videoCodecs
      .preferred as UserData['preferredEncodes'];
  }
  if (filters?.visualTags?.preferred?.length) {
    effective.preferredVisualTags = filters.visualTags
      .preferred as UserData['preferredVisualTags'];
  }
  if (filters?.audioCodecs?.preferred?.length) {
    effective.preferredAudioTags = filters.audioCodecs
      .preferred as UserData['preferredAudioTags'];
  }
  if (filters?.audioChannels?.preferred?.length) {
    effective.preferredAudioChannels = filters.audioChannels
      .preferred as UserData['preferredAudioChannels'];
  }
  if (streamTypes?.length) {
    effective.preferredStreamTypes =
      streamTypes as UserData['preferredStreamTypes'];
  }
  if (preferredResolutions?.length) {
    effective.preferredResolutions =
      preferredResolutions as UserData['preferredResolutions'];
  } else if (!effective.preferredResolutions?.length) {
    effective.preferredResolutions = [
      ...constants.RESOLUTIONS,
    ] as UserData['preferredResolutions'];
  }
  if (!effective.sortCriteria) {
    effective.sortCriteria = { global: [] };
  }
  return effective;
}

export function probedResolutionBucket(height: number, width?: number): string {
  const effective =
    width && width > 0 ? Math.max(height, Math.round((width * 9) / 16)) : height;
  if (effective >= 2000) return '2160p';
  if (effective >= 1350) return '1440p';
  if (effective >= 1000) return '1080p';
  if (effective >= 680) return '720p';
  if (effective >= 540) return '576p';
  if (effective >= 440) return '480p';
  if (effective >= 320) return '360p';
  if (effective >= 200) return '240p';
  return '144p';
}

function resolveMuxVideoSort(
  videoSort: StreamMergeVideoSortConfig | undefined,
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[],
  preferredResolutions?: string[]
): { sorter: StreamSorter; criteria: SortCriterion[] } | null {
  if (!videoSort || videoSort.mode === 'aiomux') return null;
  const sorter = new StreamSorter(
    buildMuxSortUserData(
      videoSort.userData,
      filters,
      streamTypes,
      preferredResolutions
    )
  );
  const rawCriteria =
    videoSort.mode === 'global'
      ? sorter.resolvePrimaryCriteria(videoSort.mediaType ?? 'movie')
      : videoSort.criteria ?? [];
  const criteria = rawCriteria.filter(
    (criterion) => !VIDEO_SORT_IGNORED_KEYS.has(criterion.key)
  );
  if (criteria.length === 0) return null;
  return { sorter, criteria };
}

/**
 * StreamSorter treats missing size/bitrate as 0, which lets unknown values win
 * `asc` sorts. Apply this only to ephemeral sort views so `stream.size`/bitrate
 * are never mutated outside comparison.
 */
function withAscUnknownFloor(
  stream: ParsedStream,
  criteria: SortCriterion[]
): ParsedStream {
  const ascSize = criteria.some((c) => c.key === 'size' && c.direction === 'asc');
  const ascBitrate = criteria.some(
    (c) => c.key === 'bitrate' && c.direction === 'asc'
  );
  const needSize = ascSize && !(stream.size && stream.size > 0);
  const needBitrate = ascBitrate && !(stream.bitrate && stream.bitrate > 0);
  if (!needSize && !needBitrate) return stream;
  return {
    ...stream,
    ...(needSize ? { size: Number.MAX_SAFE_INTEGER } : {}),
    ...(needBitrate ? { bitrate: Number.MAX_SAFE_INTEGER } : {}),
  };
}

function rankVideoBestOfBoth(
  streams: ParsedStream[],
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[],
  videoSort?: StreamMergeVideoSortConfig,
  preferredResolutions?: string[]
): ParsedStream[] {
  const usable = streams.filter(
    (stream) => stream.url || stream.torrent?.infoHash
  );
  const resolved = resolveMuxVideoSort(
    videoSort,
    filters,
    streamTypes,
    preferredResolutions
  );
  if (resolved) {
    return usable
      .map((stream) => ({
        stream,
        sortView: withAscUnknownFloor(stream, resolved.criteria),
      }))
      .sort(
        (a, b) =>
          resolved.sorter.compareStreamsByCriteria(
            a.sortView,
            b.sortView,
            resolved.criteria
          ) ||
          compareScores(
            bestOfBothVideoScore(a.stream, filters, streamTypes, preferredResolutions),
            bestOfBothVideoScore(b.stream, filters, streamTypes, preferredResolutions)
          )
      )
      .map((entry) => entry.stream);
  }
  return usable.sort((a, b) =>
    compareScores(
      bestOfBothVideoScore(a, filters, streamTypes, preferredResolutions),
      bestOfBothVideoScore(b, filters, streamTypes, preferredResolutions)
    )
  );
}

function rankAudioBestOfBoth(
  streams: ParsedStream[],
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[]
): ParsedStream[] {
  const usable = streams.filter(
    (stream) => stream.url || stream.torrent?.infoHash
  );
  return usable.sort((a, b) =>
    compareScores(
      audioMetadataQualityScore(a, filters, streamTypes),
      audioMetadataQualityScore(b, filters, streamTypes)
    )
  );
}

/** Presentation only: playback still requires the strict async selection. */
export function bestMuxVideo(
  streams: ParsedStream[],
  options: StreamMergePoolOptions = {},
  preserveVideoOrder = false
): ParsedStream | null {
  if (streamMergeBestOfBothEnabled()) {
    const strict = streams.filter(
      (stream) =>
        (stream.url || stream.torrent?.infoHash) &&
        isMergeVideoCandidate(stream, options)
    );
    return (
      rankVideoBestOfBoth(
        strict,
        options.filters,
        options.streamTypes,
        options.videoSort,
        options.preferredResolutions
      ).find((stream) => !!stream.url) ?? null
    );
  }
  const pool = streams.filter((stream) =>
    isMergeVideoCandidate(stream, options)
  );
  return (
    rankMuxCandidates(pool, options.filters, preserveVideoOrder).find(
      (stream) => !!stream.url
    ) ?? null
  );
}

const probeResolutionCache = new Map<string, number>();
/** Real opened file size per URL (episode file, never a season-pack size). */
const probeFileSizeCache = new Map<string, number>();
/** Complete probes by URL, bounded like the probe snapshots; failures are not stored. */
const probeMediaInfoCache = new Map<string, MediaInfoRecord>();
const probeHlsUrlCache = new Map<string, string>();

interface InFlightOpenEntry {
  promise: Promise<Awaited<ReturnType<typeof openProbedInput>>>;
  controller: AbortController;
  waiters: number;
}
/** Single-flight deduplication for concurrent identical probe opens across presets. */
const inFlightProbeOpens = new Map<string, InFlightOpenEntry>();

function openSingleFlightKey(
  url: string,
  headers: Record<string, string> | undefined,
  useBlockCache: boolean
): string {
  const headerSig = headers
    ? Object.entries(headers)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k.toLowerCase()}=${v}`)
        .join('\0')
    : '';
  return `${url}\0${useBlockCache ? '1' : '0'}\0${headerSig}`;
}

function openProbedSingleFlight(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> | undefined,
  useBlockCache: boolean
): Promise<Awaited<ReturnType<typeof openProbedInput>>> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError')
    );
  }
  const key = openSingleFlightKey(url, headers, useBlockCache);
  let entry = inFlightProbeOpens.get(key);
  if (entry?.controller.signal.aborted) {
    inFlightProbeOpens.delete(key);
    entry = undefined;
  }
  if (!entry) {
    const controller = new AbortController();
    const promise = muxProbe
      .open(url, controller.signal, headers, undefined, useBlockCache)
      .finally(() => {
        if (inFlightProbeOpens.get(key) === entry) {
          inFlightProbeOpens.delete(key);
        }
      });
    entry = { promise, controller, waiters: 0 };
    inFlightProbeOpens.set(key, entry);
  }
  entry.waiters += 1;
  const activeEntry = entry;
  return new Promise((resolve, reject) => {
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (activeEntry.waiters === 0) {
        if (inFlightProbeOpens.get(key) === activeEntry) {
          inFlightProbeOpens.delete(key);
        }
        activeEntry.controller.abort();
      }
    };
    const onAbort = () => {
      release();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    activeEntry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
        reject(error);
      }
    );
  });
}

/** Test hook: forget probed URLs so each case sees its own circuits and caches. */
export function resetMuxProbeState(): void {
  probeMediaInfoCache.clear();
  probeHlsUrlCache.clear();
  probeResolutionCache.clear();
  probeFileSizeCache.clear();
  probeAudioTrackCache.clear();
  probeSnapshots.clear();
  probeCircuitFailures.clear();
  probeCircuitDeferred.clear();
  inFlightProbeOpens.clear();
}

function openedFileName(file: unknown): string | undefined {
  if (typeof file !== 'object' || file === null || !('name' in file)) {
    return undefined;
  }
  const name = (file as { name?: unknown }).name;
  return typeof name === 'string' && name.trim() ? name : undefined;
}

/** Reuse a trustworthy stored container probe, still only after open revalidation. */
async function storedProbeMediaInfo(
  stream: ParsedStream,
  file?: string,
  prefetched?: ReadonlyMap<string, MediaInfoRecord>
): Promise<MediaInfoRecord | undefined> {
  const url = stream.url;
  if (url && prefetched?.has(url)) {
    const hit = prefetched.get(url)!;
    rememberBounded(probeMediaInfoCache, url, hit, MAX_PROBE_SNAPSHOTS);
    return hit;
  }
  // When a batch prefetch already ran for this selection, only hit the DB
  // again if `open()` revealed a filename that the stream metadata lacked.
  if (prefetched && (!file || stream.filename)) {
    return undefined;
  }
  try {
    const record = await trustedProbeMediaInfoFor(stream, undefined, file);
    if (record && url) {
      rememberBounded(probeMediaInfoCache, url, record, MAX_PROBE_SNAPSHOTS);
    }
    return record;
  } catch (err) {
    logger.debug(
      {
        url: url ? muxSafeLogUrl(url) : undefined,
        err: (err as Error)?.message,
      },
      'stored media info lookup failed; probing with ffprobe'
    );
    return undefined;
  }
}

/** Write a fresh AIOMux probe back so formatter and later selections reuse it. */
function writeProbeMediaInfo(
  stream: ParsedStream,
  record: MediaInfoRecord | undefined,
  file?: string,
  size?: number
): Promise<void> | undefined {
  // Streams without a stored-media identity keep the original hot-path timing.
  if (!record || !mediaInfoIdentity(stream)) return undefined;
  return (async () => {
    try {
      await storeProbeMediaInfo(stream, record, { file, size });
    } catch (err) {
      logger.debug(
        {
          url: stream.url ? muxSafeLogUrl(stream.url) : undefined,
          err: (err as Error)?.message,
        },
        'could not store AIOMux probe in media info'
      );
    }
  })();
}

export async function openProbedInput(
  url: string,
  signal: AbortSignal,
  headers?: Record<string, string>,
  readCap?: number,
  useBlockCache = true
) {
  try {
    const file = await httpReader(url, signal, headers, { readCap });
    return {
      file: file.hlsUrl || !useBlockCache ? file : withBlockCache(file),
      sequential: false,
    };
  } catch (err) {
    // Only range-capability failures fall back to a sequential GET. Auth,
    // 404/410, 429/5xx, timeouts, DNS/TLS and other origin errors stay visible.
    if (!(err instanceof NoRangedReadsError) || !err.capabilityFailure) throw err;
    const target = err.resolvedUrl || url;
    const safeHeaders = finalHeaders(url, target, headers ?? {});
    return {
      file: await httpSequentialReader(target, signal, safeHeaders),
      sequential: true,
    };
  }
}

/** Test mocks replace these two boundaries; playback still uses openProbedInput directly. */
export const muxProbe = { open: openProbedInput, mediaInfo: probeMediaInfo };

async function probeOpenedFileMediaInfo(
  input: Awaited<ReturnType<typeof openProbedInput>>,
  signal: AbortSignal,
  headers?: Record<string, string>,
  urlOrName?: string
): Promise<MediaInfoRecord | undefined> {
  const nonFastProbeHint =
    urlOrName !== undefined &&
    /\.(ts|m2ts|avi|wmv|mpg|mpeg)(?:[?#]|$)/i.test(urlOrName);
  if (
    muxProbe.mediaInfo === probeMediaInfo &&
    !input.sequential &&
    !input.file.hlsUrl &&
    !nonFastProbeHint
  ) {
    const fast = await fastProbeMedia(input.file, signal);
    if (fast) return fast;
  }
  return withLoopbackUrl(
    input.file,
    (loopUrl) =>
      muxProbe.mediaInfo(
        'ffprobe',
        loopUrl,
        signal,
        input.file.hlsUrl ? headers : undefined,
        true
      ),
    input.sequential
  );
}

/**
 * Real vertical resolution via a partial ffprobe over Range requests. Each
 * selection opens the origin once, so a dead signed URL is caught even when the
 * resolution is already cached; a second role in the same selection reuses the
 * probe caches instead of opening it again. Only a positive probed height
 * confirms a video and failures are never cached.
 */
function canSkipOpenOnCachedMediaInfo(stream: ParsedStream): boolean {
  return (
    muxSkipOpenOnCachedMediaInfo() &&
    stream.service?.cached === true &&
    Boolean(stream.torrent?.infoHash?.trim()) &&
    Boolean(stream.filename?.trim()) &&
    Boolean(stream.url) &&
    !/\.m3u8(\?|#|$)/i.test(stream.url!)
  );
}

async function probeRealResolution(
  stream: ParsedStream,
  parentSignal?: AbortSignal,
  opened?: Set<string>,
  openTimeoutMs: number = OPEN_TIMEOUT_MS,
  deadlineAt?: number,
  prefetchedMediaInfo?: ReadonlyMap<string, MediaInfoRecord>
): Promise<number | null> {
  const url = stream.url!;
  const headers = stream.requestHeaders ?? stream.responseHeaders;
  const openBudgetMs = clampTimeoutToDeadline(openTimeoutMs, deadlineAt);
  // A reuse path always returns below, before the input is read.
  let input!: Awaited<ReturnType<typeof openProbedInput>>;
  const cached = probeResolutionCache.get(url);
  let known = probeMediaInfoCache.get(url);
  const reuseCache =
    opened?.has(url) === true && (cached !== undefined || known !== undefined);
  if (!reuseCache && canSkipOpenOnCachedMediaInfo(stream)) {
    const cachedInfo =
      known ??
      (await storedProbeMediaInfo(stream, undefined, prefetchedMediaInfo));
    if (cachedInfo) {
      rememberBounded(
        probeMediaInfoCache,
        url,
        cachedInfo,
        MAX_PROBE_SNAPSHOTS
      );
      if (Number.isFinite(stream.size) && (stream.size ?? 0) > 0) {
        rememberBounded(
          probeFileSizeCache,
          url,
          stream.size!,
          MAX_PROBE_SNAPSHOTS
        );
      }
      const track = pickVideoTrack(cachedInfo);
      const height = track ? track.height || null : 0;
      if (height !== null && height > 0) {
        rememberBounded(probeResolutionCache, url, height, MAX_PROBE_SNAPSHOTS);
      }
      mergeSnapshot(url, {
        videoTracks: cachedInfo.tracks.filter((t) => t.type === 'video').length,
        cached: true,
      });
      return height;
    }
  }
  const controller = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([controller.signal, parentSignal])
    : controller.signal;
  let hlsIndex: HlsVideoIndexResult | undefined;
  let hlsVideoHeaders: Record<string, string> | undefined;
  if (!reuseCache) {
    // A cold CDN spent the old shared 8s opening the file, so ffprobe started
    // already aborted; only the probe is on that clock now.
    const openTimeout = setTimeout(() => controller.abort(), openBudgetMs);
    const openStarted = Date.now();
    mergeSnapshot(url, {
      openFailed: null,
      probeFailed: null,
      probeMs: null,
      cached: false,
    });
    try {
      input = await openProbedSingleFlight(
        url,
        signal,
        headers,
        !/\.m3u8(\?|#|$)/i.test(url)
      );
    } catch (error) {
      const reason =
        isAbortError(error) ||
        (controller.signal.aborted && !parentSignal?.aborted)
          ? 'open_timeout'
          : 'open_failed';
      mergeSnapshot(url, {
        openMs: Date.now() - openStarted,
        openFailed: reason,
      });
      if (parentSignal?.aborted) throw error;
      throw new ProbeFailureError(reason, error);
    } finally {
      clearTimeout(openTimeout);
    }
    mergeSnapshot(url, {
      openMs: Date.now() - openStarted,
      resolvedUrl: input.file.resolvedUrl,
    });
    if (Number.isFinite(input.file.size) && input.file.size > 0) {
      rememberBounded(
        probeFileSizeCache,
        url,
        input.file.size,
        MAX_PROBE_SNAPSHOTS
      );
    }
    if (
      muxHlsEnabled() &&
      !input.file.hlsUrl &&
      (input.sequential || input.file.size <= 0)
    ) {
      mergeSnapshot(url, { openFailed: 'open_failed' });
      throw new ProbeFailureError(
        'open_failed',
        new Error('video is non-ranged or has unknown size; skipping for HLS follow-seek')
      );
    }
    if (
      muxHlsEnabled() &&
      input.file.hlsUrl &&
      muxProbe.open === openProbedInput
    ) {
      // Validate VOD HLS video (reject DRM or live playlists without #EXT-X-ENDLIST)
      // before running ffprobe or injecting a broken Stream Merge card.
      hlsVideoHeaders = { ...(hlsHeaders(input.file.hlsUrl) ?? {}), ...headers };
      try {
        hlsIndex = await extractHlsVideoIndex(input.file.hlsUrl, {
          headers: hlsVideoHeaders,
          timeoutMs: Math.min(openBudgetMs, 5_000),
          signal,
        });
      } catch (error) {
        mergeSnapshot(url, { openFailed: 'open_failed' });
        throw new ProbeFailureError('open_failed', error);
      }
    }
    if (input.file.hlsUrl) {
      rememberBounded(
        probeHlsUrlCache,
        url,
        input.file.hlsUrl,
        MAX_PROBE_SNAPSHOTS
      );
    }
    opened?.add(url);
  }
  // The open above already revalidated the origin; a cached result only spares
  // the ffprobe, it never turns a dead origin into a playable candidate.
  if (cached !== undefined && cached > 0) return cached;
  if (!known && mediaInfoIdentity(stream)) {
    known = await storedProbeMediaInfo(
      stream,
      openedFileName(input.file),
      prefetchedMediaInfo
    );
  }
  if (known) {
    const track = pickVideoTrack(known);
    mergeSnapshot(url, {
      videoTracks: known.tracks.filter((track) => track.type === 'video')
        .length,
      cached: true,
    });
    return track ? track.height || null : 0;
  }
  const probeTimeoutMs = clampTimeoutToDeadline(VIDEO_PROBE_TIMEOUT_MS, deadlineAt);
  const timeout = setTimeout(() => controller.abort(), probeTimeoutMs);
  const probeStarted = Date.now();
  let result: number | null = null;
  try {
    const probedInfo = hlsIndex
      ? await withHlsVideoProxy(
          hlsIndex.segments,
          hlsVideoHeaders,
          (proxy) =>
            muxProbe.mediaInfo(
              'ffprobe',
              proxy.windowUrl(0, 0),
              signal,
              undefined,
              true
            ),
          { timeoutMs: probeTimeoutMs, playlistOrigin: hlsIndex.mediaUrl }
        ).then((info) =>
          info ? { ...info, duration: hlsIndex.duration } : undefined
        )
      : await probeOpenedFileMediaInfo(input, signal, headers, url);
    result = await Promise.resolve(probedInfo).then(async (info) => {
      if (!info) {
        mergeSnapshot(url, {
          probeFailed:
            controller.signal.aborted && !parentSignal?.aborted
              ? 'probe_timeout'
              : 'probe_failed',
        });
        return null;
      }
      rememberBounded(probeMediaInfoCache, url, info, MAX_PROBE_SNAPSHOTS);
      const writeback = writeProbeMediaInfo(
        stream,
        info,
        openedFileName(input.file),
        input.file.size
      );
      if (writeback) await writeback;
      const videos = info.tracks.filter(
        (t): t is ProbedVideoTrack => t.type === 'video'
      );
      mergeSnapshot(url, {
        probeMs: Date.now() - probeStarted,
        videoTracks: videos.length,
        audioTracks: info.tracks.filter((t) => t.type === 'audio').length,
      });
      return videos.length === 0 ? 0 : pickVideoTrack(info)?.height || null;
    });
  } catch (error) {
    const reason = probeFailedReason(
      error,
      controller.signal.aborted && !parentSignal?.aborted
    );
    mergeSnapshot(url, { probeFailed: reason });
    logger.debug(
      { url: muxSafeLogUrl(url), reason },
      'selectMuxPair: video probe failed, candidate rejected'
    );
    if (parentSignal?.aborted) throw error;
    throw new ProbeFailureError(reason, error);
  } finally {
    clearTimeout(timeout);
  }
  // Cache only confirmed resolutions; failures must be re-probed next time.
  if (result !== null && result > 0) {
    rememberBounded(probeResolutionCache, url, result, MAX_PROBE_SNAPSHOTS);
  }
  return result;
}

const MAX_DIAGNOSTIC_RECORDS = 64;

function rowKey(url: string, role: MuxDiagnosticCandidate['role']): string {
  return `${role}\u0000${url}`;
}

/** Candidate rows of one {@link selectMuxPairAsync} run. Observation only. */
class MuxDiagnostics {
  readonly attempted = { video: 0, audio: 0 };
  private readonly startedAt = Date.now();
  private readonly rows = new Map<string, MuxDiagnosticCandidate>();

  /** Reserve a row as the selector is about to try the candidate. */
  add(
    stream: ParsedStream,
    role: MuxDiagnosticCandidate['role'],
    position: number
  ): void {
    if (!stream.url) return;
    const key = rowKey(stream.url, role);
    if (this.rows.has(key) || this.rows.size >= MAX_DIAGNOSTIC_RECORDS) return;
    this.attempted[role]++;
    this.rows.set(key, {
      position,
      role,
      filename: sanitizeDiagnosticText(stream.filename),
      quality: sanitizeDiagnosticText(stream.parsedFile?.quality, 80),
      urlType: null,
      host: sanitizeDiagnosticText(urlHost(stream.url), 120),
      path: sanitizeLogUrl(stream.url),
      openMs: null,
      probeMs: null,
      totalMs: null,
      status: 'probe_failed',
      videoTracks: null,
      audioTracks: null,
      audioTrackInfo: null,
      selectedAudioTrack: null,
      addon: sanitizeDiagnosticAddon(addonFields(stream)),
      cacheHit: null,
    });
  }

  /** Last write wins: the summary shows the candidate's terminal state. */
  set(
    stream: ParsedStream | undefined,
    role: MuxDiagnosticCandidate['role'],
    patch: Partial<MuxDiagnosticCandidate>
  ): void {
    if (!stream?.url) return;
    const row = this.rows.get(rowKey(stream.url, role));
    if (row) Object.assign(row, patch);
  }

  /** What the video probe recorded, named as {@link selectVideoWithProbe} names it. */
  video(stream: ParsedStream): void {
    const snapshot = stream.url ? probeSnapshots.get(stream.url) : undefined;
    if (!snapshot) return;
    const status: MuxDiagnosticStatus =
      snapshot.openFailed !== null
        ? snapshot.openFailed
        : snapshot.videoTracks === 0
          ? 'no_video_track'
          : snapshot.videoTracks !== null && snapshot.videoTracks > 0
            ? 'confirmed'
            : snapshot.probeMs === null
              ? (snapshot.probeFailed ?? 'probe_failed')
              : 'confirmed';
    this.set(stream, 'video', {
      urlType: urlType(stream.url),
      openMs: snapshot.openMs,
      probeMs: snapshot.probeMs,
      totalMs:
        snapshot.openMs !== null && snapshot.probeMs !== null
          ? snapshot.openMs + snapshot.probeMs
          : null,
      videoTracks: snapshot.videoTracks,
      audioTracks: snapshot.audioTracks,
      status,
    });
  }

  /**
   * What an audio probe answered. `probe` is undefined when it threw; `how`
   * records whether it was answered from {@link probeAudioTrackCache}.
   */
  audio(
    stream: ParsedStream,
    probe: AudioTrackProbe | undefined,
    statusOverride?: MuxDiagnosticStatus
  ): void {
    const snapshot = stream.url ? probeSnapshots.get(stream.url) : undefined;
    const fromCache = snapshot?.cached === true;
    const list = snapshot?.audioTrackInfo ?? null;
    const unlabelled =
      list !== null &&
      list.every((track) => isUnlabelledLanguage(track.language));
    const status: MuxDiagnosticStatus =
      statusOverride ??
      (probe === undefined
        ? (snapshot?.openFailed ?? snapshot?.probeFailed ?? 'probe_failed')
        : !probe.hasAudio
          ? 'no_audio_track'
          : probe.index !== null && probe.language !== null
            ? probe.assumed
              ? 'assumed_unlabelled'
              : 'confirmed'
            : unlabelled
              ? 'audio_present_unlabelled'
              : 'no_matching_language');
    this.set(stream, 'audio', {
      urlType: urlType(stream.url),
      openMs: snapshot?.openMs ?? null,
      probeMs: snapshot?.probeMs ?? null,
      // A reused record covers the file already; its probe is not added to an open again.
      totalMs:
        snapshot?.openMs != null &&
        snapshot?.probeMs != null &&
        !snapshot.cached
          ? snapshot.openMs + snapshot.probeMs
          : null,
      status,
      audioTrackInfo: list?.map(sanitizeDiagnosticTrack) ?? null,
      audioTracks: list ? list.length : null,
      cacheHit: probe === undefined ? false : fromCache,
    });
  }

  /** The audio track the confirmed video maps in, as far as this selection knows. */
  selected(
    video: ParsedStream,
    audio: ParsedStream,
    index: number,
    language: string | null
  ): void {
    const list = audio.url
      ? probeSnapshots.get(audio.url)?.audioTrackInfo
      : null;
    const count = Array.isArray(list) ? list.length : null;
    this.set(video, 'video', {
      selectedAudioTrack: {
        index,
        language: sanitizeDiagnosticText(language, 64),
        audioTrackCount: count,
      },
    });
  }

  /** One event per selection, not one per candidate. */
  emit(outcome: string): void {
    const selectionMs = Date.now() - this.startedAt;
    const attempted = { ...this.attempted };
    const candidates = [...this.rows.values()];
    recentMuxDiagnostics.push({
      at: Date.now(),
      selectionMs,
      attempted,
      outcome,
      candidates,
    });
    while (recentMuxDiagnostics.length > MAX_RECENT_MUX_DIAGNOSTICS) {
      recentMuxDiagnostics.shift();
    }
    logger.info(
      {
        selectionMs,
        attempted,
        outcome,
        candidates,
      },
      'selectMuxPairAsync: diagnostics'
    );
    // Track lists are kept for the last selection only.
    this.rows.clear();
  }
}

export interface ProbeCircuitSnapshotEntry {
  key: string;
  role: 'video' | 'audio';
  origin: string;
  failures: number;
  deferredUntil: number;
  remainingMs: number;
}

export interface RecentMuxDiagnosticEntry {
  at: number;
  selectionMs: number;
  attempted: { video: number; audio: number };
  outcome: string;
  candidates: MuxDiagnosticCandidate[];
}

const MAX_RECENT_MUX_DIAGNOSTICS = 50;
const recentMuxDiagnostics: RecentMuxDiagnosticEntry[] = [];

export function getProbeCircuitSnapshot(now = Date.now()): ProbeCircuitSnapshotEntry[] {
  const entries: ProbeCircuitSnapshotEntry[] = [];
  for (const [key, deferredUntil] of probeCircuitDeferred.entries()) {
    if (deferredUntil <= now) continue;
    const sep = key.indexOf(':');
    const role = (sep > 0 ? key.slice(0, sep) : 'audio') as 'video' | 'audio';
    const origin = sep > 0 ? key.slice(sep + 1) : key;
    entries.push({
      key,
      role,
      origin,
      failures: probeCircuitFailures.get(key)?.count ?? 0,
      deferredUntil,
      remainingMs: Math.max(0, deferredUntil - now),
    });
  }
  return entries.sort((a, b) => b.remainingMs - a.remainingMs);
}

export function resetProbeCircuits(origin?: string): number {
  const target = origin?.trim();
  let cleared = 0;
  for (const key of [...probeCircuitDeferred.keys()]) {
    if (!target || key.endsWith(`:${target}`) || key === target) {
      probeCircuitDeferred.delete(key);
      cleared += 1;
    }
  }
  for (const key of [...probeCircuitFailures.keys()]) {
    if (!target || key.endsWith(`:${target}`) || key === target) {
      probeCircuitFailures.delete(key);
    }
  }
  return cleared;
}

function sanitizeDiagnosticCandidate(
  candidate: MuxDiagnosticCandidate
): MuxDiagnosticCandidate {
  return {
    ...candidate,
    filename: sanitizeDiagnosticText(candidate.filename),
    quality: sanitizeDiagnosticText(candidate.quality, 80),
    host: sanitizeDiagnosticText(candidate.host, 120),
    path: sanitizeDiagnosticText(candidate.path, 160),
    addon: sanitizeDiagnosticAddon(candidate.addon),
    audioTrackInfo:
      candidate.audioTrackInfo?.map(sanitizeDiagnosticTrack) ?? null,
    selectedAudioTrack: candidate.selectedAudioTrack
      ? {
          ...candidate.selectedAudioTrack,
          language: sanitizeDiagnosticText(
            candidate.selectedAudioTrack.language,
            64
          ),
        }
      : null,
  };
}

function sanitizeDiagnosticAddon(
  addon: MuxDiagnosticCandidate['addon']
): MuxDiagnosticCandidate['addon'] {
  return {
    name: sanitizeDiagnosticText(addon.name, 120),
    presetId: sanitizeDiagnosticText(addon.presetId, 120),
    instanceId: sanitizeDiagnosticText(addon.instanceId, 120),
    serviceId: sanitizeDiagnosticText(addon.serviceId, 120),
  };
}

function sanitizeDiagnosticTrack(
  track: AudioTrackSummary
): AudioTrackSummary {
  return {
    ...track,
    language: sanitizeDiagnosticText(track.language, 64),
    codec: sanitizeDiagnosticText(track.codec, 40),
  };
}

export function getRecentMuxDiagnostics(): RecentMuxDiagnosticEntry[] {
  return [...recentMuxDiagnostics].reverse().map((entry) => ({
    ...entry,
    outcome: sanitizeDiagnosticText(entry.outcome, 80) ?? 'unknown',
    candidates: entry.candidates.map(sanitizeDiagnosticCandidate),
  }));
}

function throwIfSelectionAborted(
  signal: AbortSignal | undefined,
  diag: MuxDiagnostics
): void {
  if (!signal?.aborted) return;
  diag.emit('deadline_exceeded');
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error('deadline_exceeded');
}

async function selectVideoWithProbe(
  ranked: ParsedStream[],
  diag: MuxDiagnostics,
  signal?: AbortSignal,
  opened?: Set<string>,
  preferenceGraceMs = 0,
  preserveOrder = false,
  deadlineAt?: number,
  prefetchedMediaInfo?: ReadonlyMap<string, MediaInfoRecord>,
  probeConcurrencyOverride?: number
): Promise<{
  video: ParsedStream | undefined;
  attempted: number;
  failures: CandidateFailure[];
  resolvedUrl?: string;
}> {
  let remaining = ranked.filter(
    (s, index) =>
      !!s.url &&
      ranked.findIndex((candidate) => candidate.url === s.url) === index
  );
  let attempted = 0;
  let reprioritized = false;
  const failures: CandidateFailure[] = [];
  const circuit = new ProbeOriginCircuit('video');
  const maxProbeCandidates = muxMaxProbeCandidates();
  const probeConcurrency = probeConcurrencyOverride ?? muxProbeConcurrency();
  while (remaining.length > 0 && attempted < maxProbeCandidates) {
    throwIfSelectionAborted(signal, diag);
    const batch = circuit.take(
      remaining,
      Math.min(probeConcurrency, maxProbeCandidates - attempted)
    );
    const selected = new Set(batch);
    remaining = remaining.filter((stream) => !selected.has(stream));
    if (batch.length === 0) break;
    attempted += batch.length;
    batch.forEach((s) => diag.add(s, 'video', ranked.indexOf(s) + 1));
    const controller = new AbortController();
    let winnerSettled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const clearGrace = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    };
    const onParentAbort = () => {
      clearGrace();
      controller.abort(signal?.reason);
    };
    if (signal?.aborted) onParentAbort();
    else signal?.addEventListener('abort', onParentAbort, { once: true });
    const results: (
      | PromiseSettledResult<{ stream: ParsedStream; real: number | null }>
      | undefined
    )[] = new Array(batch.length).fill(undefined);
    let resolveWinner: (index: number) => void;
    const firstWinner = new Promise<number>((resolve) => {
      resolveWinner = resolve;
    });
    const lowestConfirmedIndex = (): number =>
      results.findIndex(
        (result) => result?.status === 'fulfilled' && Boolean(result.value.real)
      );
    const finish = (index: number) => {
      if (winnerSettled) return;
      winnerSettled = true;
      clearGrace();
      resolveWinner(index);
    };
    // A faster lower-ranked candidate waits briefly for a still-pending
    // higher-ranked one, so a SDR server cannot beat the user's HDR/DV pick.
    const checkWinner = () => {
      if (winnerSettled) return;
      const best = lowestConfirmedIndex();
      if (best === -1) return;
      const higherPending =
        preferenceGraceMs > 0 &&
        results.slice(0, best).some((result) => result === undefined);
      if (!higherPending) {
        finish(best);
        return;
      }
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          const idx = lowestConfirmedIndex();
          if (idx !== -1) finish(idx);
        }, preferenceGraceMs);
        graceTimer.unref();
      }
    };
    const batchOpenTimeoutMs = clampTimeoutToDeadline(
      (attempted - batch.length) === 0
        ? FIRST_VIDEO_OPEN_TIMEOUT_MS
        : OPEN_TIMEOUT_MS,
      deadlineAt
    );
    const probes = batch.map((s, index) => {
      const probing = probeRealResolution(
        s,
        controller.signal,
        opened,
        batchOpenTimeoutMs,
        deadlineAt,
        prefetchedMediaInfo
      ).then(
        (real) => ({
          stream: s,
          real,
        })
      );
      probing.then(
        (result) => {
          results[index] = { status: 'fulfilled', value: result };
          checkWinner();
        },
        (reason) => {
          results[index] = { status: 'rejected', reason };
          checkWinner();
        }
      );
      return probing;
    });
    const allSettled = Promise.allSettled(probes);
    const allSettledForRace = allSettled.then(() => {
      // Rejected siblings can unblock a confirmed winner without a grace wait.
      checkWinner();
      return null;
    });
    const winnerIndex = await Promise.race([firstWinner, allSettledForRace]);
    clearGrace();
    signal?.removeEventListener('abort', onParentAbort);
    throwIfSelectionAborted(signal, diag);
    if (winnerIndex !== null) {
      for (const [index, result] of results.entries()) {
        if (index !== winnerIndex && result?.status) {
          diag.video(batch[index]);
        }
      }
      controller.abort();
    }
    const probed = winnerIndex === null ? await allSettled : results;
    const candidates = (
      winnerIndex === null
        ? batch.map((stream, index) => ({ stream, index }))
        : [{ stream: batch[winnerIndex], index: winnerIndex }]
    )
      .map(({ stream: s, index: i }) => {
        const settled = probed[i]!;
        const real = settled.status === 'fulfilled' ? settled.value.real : null;
        const kind =
          settled.status === 'rejected'
            ? videoFailureKind(s.url!, settled)
            : real === null
              ? 'probe_failed'
              : 'no_video_track';
        const reason = real !== null && real > 0 ? null : kind;
        circuit.record(s, reason);
        if (reason) {
          failures.push({
            filename: s.filename,
            url: muxSafeLogUrl(s.url!),
            reason,
            kind,
          });
        }
        logger.debug(
          {
            filename: s.filename,
            url: muxSafeLogUrl(s.url!),
            namedResolution: namedResolution(s),
            probedResolution: real,
            size: s.size,
            reason,
          },
          reason
            ? 'selectMuxPair: video candidate rejected'
            : 'selectMuxPair: video candidate confirmed'
        );
        diag?.video(s);
        // Only a confirmed ffprobe resolution accepts the candidate; the
        // filename is never proof of a playable video track.
        return {
          stream: s,
          real: real ?? 0,
          hasVideo: reason === null,
        };
      })
      .filter((candidate) => candidate.hasVideo);
    candidates.sort((a, b) => {
      if (b.real !== a.real) return b.real - a.real;
      const sizeA = a.stream.size ?? 0;
      const sizeB = b.stream.size ?? 0;
      if (sizeB !== sizeA) return sizeB - sizeA;
      return (
        (b.stream.torrent?.seeders ?? 0) - (a.stream.torrent?.seeders ?? 0)
      );
    });
    const winner = candidates[0]?.stream;
    if (winner) {
      logger.debug(
        {
          filename: winner.filename,
          url: muxSafeLogUrl(winner.url!),
          probedResolution: candidates[0].real,
        },
        'selectMuxPair: video winner after probe'
      );
      return {
        video: winner,
        resolvedUrl: probeSnapshots.get(winner.url!)?.resolvedUrl,
        attempted,
        failures,
      };
    }
    if (!reprioritized && (!preserveOrder || attempted >= probeConcurrency * 2)) {
      reprioritized = true;
      // Only 720/1080p triggers this stable partition of known <=1080p files.
      const shouldReprioritize = remaining.some((stream) => {
        const resolution = namedResolution(stream);
        return resolution === 720 || resolution === 1080;
      });
      if (shouldReprioritize) {
        remaining.sort((a, b) => {
          const aResolution = namedResolution(a);
          const bResolution = namedResolution(b);
          return (
            Number(bResolution > 0 && bResolution <= 1080) -
            Number(aResolution > 0 && aResolution <= 1080)
          );
        });
      }
    }
  }
  return { video: undefined, attempted, failures };
}

/**
 * Best-of-both video batch: confirm all batch members that answer within a
 * short grace after the first confirmation, then pick the real best (probed
 * resolution + real bitrate/source/HDR, preferred filters as bonus).
 */
async function selectVideoWithProbeBestOfBoth(
  ranked: ParsedStream[],
  filters: StreamMergeBucketFilters | undefined,
  diag: MuxDiagnostics,
  signal?: AbortSignal,
  opened?: Set<string>,
  deadlineAt?: number,
  prefetchedMediaInfo?: ReadonlyMap<string, MediaInfoRecord>,
  resolutionBounds?: {
    minResolution?: string;
    maxResolution?: string;
    preferredResolutions?: string[];
    maxSizeGb?: number;
    maxBitrateMbps?: number;
    streamTypes?: string[];
    videoSort?: StreamMergeVideoSortConfig;
    probeConcurrency?: number;
  }
): Promise<{
  video: ParsedStream | undefined;
  attempted: number;
  failures: CandidateFailure[];
  resolvedUrl?: string;
}> {
  const remaining = ranked.filter(
    (s, index) =>
      !!s.url && ranked.findIndex((candidate) => candidate.url === s.url) === index
  );
  let attempted = 0;
  const failures: CandidateFailure[] = [];
  const circuit = new ProbeOriginCircuit('video');
  const maxProbeCandidates = muxMaxProbeCandidates();
  const probeConcurrency =
    resolutionBounds?.probeConcurrency ?? muxProbeConcurrency();
  while (remaining.length > 0 && attempted < maxProbeCandidates) {
    throwIfSelectionAborted(signal, diag);
    const batch = circuit.take(
      remaining,
      Math.min(probeConcurrency, maxProbeCandidates - attempted)
    );
    const selected = new Set(batch);
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (selected.has(remaining[i]!)) remaining.splice(i, 1);
    }
    if (batch.length === 0) break;
    attempted += batch.length;
    batch.forEach((s) => diag.add(s, 'video', ranked.indexOf(s) + 1));
    const controller = new AbortController();
    let batchAborted = false;
    let batchTimer: ReturnType<typeof setTimeout> | undefined;
    const clearBatchTimer = () => {
      if (batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = undefined;
      }
    };
    const onParentAbort = () => {
      clearBatchTimer();
      controller.abort(signal?.reason);
    };
    if (signal?.aborted) onParentAbort();
    else signal?.addEventListener('abort', onParentAbort, { once: true });
    const results: (
      | PromiseSettledResult<{ stream: ParsedStream; real: number | null }>
      | undefined
    )[] = new Array(batch.length).fill(undefined);
    const startBatchTimer = () => {
      if (batchTimer || batchAborted) return;
      batchTimer = setTimeout(() => {
        batchAborted = true;
        controller.abort();
      }, VIDEO_BEST_OF_BOTH_BATCH_WAIT_MS);
      (batchTimer as any).unref?.();
    };
    const batchOpenTimeoutMs = clampTimeoutToDeadline(
      (attempted - batch.length) === 0
        ? FIRST_VIDEO_OPEN_TIMEOUT_MS
        : OPEN_TIMEOUT_MS,
      deadlineAt
    );
    const probes = batch.map((s, index) => {
      const probing = probeRealResolution(
        s,
        controller.signal,
        opened,
        batchOpenTimeoutMs,
        deadlineAt,
        prefetchedMediaInfo
      ).then((real) => ({ stream: s, real }));
      probing.then(
        (result) => {
          results[index] = { status: 'fulfilled', value: result };
          if (result.real) startBatchTimer();
          if (results.every((entry) => entry !== undefined)) clearBatchTimer();
        },
        (reason) => {
          results[index] = { status: 'rejected', reason };
          if (results.every((entry) => entry !== undefined)) clearBatchTimer();
        }
      );
      return probing;
    });
    await Promise.allSettled(probes);
    clearBatchTimer();
    signal?.removeEventListener('abort', onParentAbort);
    throwIfSelectionAborted(signal, diag);
    const confirmed: Array<{ stream: ParsedStream; real: number }> = [];
    for (let i = 0; i < batch.length; i++) {
      const s = batch[i]!;
      const settled = results[i];
      if (!settled) continue;
      if (settled.status === 'rejected' && batchAborted) continue;
      const real =
        settled.status === 'fulfilled' ? settled.value.real : null;
      const kind =
        settled.status === 'rejected'
          ? videoFailureKind(s.url!, settled as PromiseRejectedResult)
          : real === null
            ? 'probe_failed'
            : 'no_video_track';
      const probedInfo = s.url ? probeMediaInfoCache.get(s.url) : undefined;
      const probedTrack = probedInfo ? pickVideoTrack(probedInfo) : undefined;
      const resOutOfBounds =
        real !== null &&
        real > 0 &&
        !probedResolutionWithinBounds(
          real,
          probedTrack?.width,
          resolutionBounds?.minResolution,
          resolutionBounds?.maxResolution
        );
      const realSize = s.url ? probeFileSizeCache.get(s.url) : undefined;
      const sizeOutOfBounds = Boolean(
        resolutionBounds?.maxSizeGb &&
          resolutionBounds.maxSizeGb > 0 &&
          realSize &&
          realSize > 0 &&
          realSize > resolutionBounds.maxSizeGb * 1e9
      );
      const realBitrate = realVideoBitrate(s);
      const bitrateOutOfBounds = Boolean(
        resolutionBounds?.maxBitrateMbps &&
          resolutionBounds.maxBitrateMbps > 0 &&
          realBitrate > 0 &&
          realBitrate > resolutionBounds.maxBitrateMbps * 1e6
      );
      const outOfBounds = resOutOfBounds || sizeOutOfBounds || bitrateOutOfBounds;
      const reason = resOutOfBounds
        ? 'resolution_out_of_bounds'
        : sizeOutOfBounds
          ? 'size_out_of_bounds'
          : bitrateOutOfBounds
            ? 'bitrate_out_of_bounds'
            : real !== null && real > 0
              ? null
              : kind;
      circuit.record(s, outOfBounds ? null : reason);
      if (reason) {
        failures.push({
          filename: s.filename,
          url: muxSafeLogUrl(s.url!),
          reason,
          kind: outOfBounds ? reason : kind,
        });
      }
      logger.debug(
        {
          filename: s.filename,
          url: muxSafeLogUrl(s.url!),
          namedResolution: namedResolution(s),
          probedResolution: real,
          size: s.size,
          reason,
        },
        reason
          ? 'selectMuxPair: video candidate rejected'
          : 'selectMuxPair: video candidate confirmed'
      );
      diag.video(s);
      if (real !== null && real > 0 && !outOfBounds) {
        confirmed.push({ stream: s, real });
      }
    }
    if (confirmed.length > 0) {
      const resolvedSort = resolveMuxVideoSort(
        resolutionBounds?.videoSort,
        filters,
        resolutionBounds?.streamTypes,
        resolutionBounds?.preferredResolutions
      );
      if (resolvedSort) {
        const cloned = confirmed.map((entry) => {
          const probedInfo = entry.stream.url
            ? probeMediaInfoCache.get(entry.stream.url)
            : undefined;
          const probedTrack = probedInfo
            ? pickVideoTrack(probedInfo)
            : undefined;
          const realBitrate = realVideoBitrate(entry.stream);
          const realSize = entry.stream.url
            ? probeFileSizeCache.get(entry.stream.url)
            : undefined;
          const probedStream: ParsedStream = withAscUnknownFloor(
            {
              ...entry.stream,
              parsedFile: {
                ...(entry.stream.parsedFile ?? {}),
                resolution: probedResolutionBucket(entry.real, probedTrack?.width),
              } as ParsedStream['parsedFile'],
              bitrate: realBitrate > 0 ? realBitrate : entry.stream.bitrate,
              ...(realSize && realSize > 0 ? { size: realSize } : {}),
            },
            resolvedSort.criteria
          );
          return { ...entry, probedStream, probedWidth: probedTrack?.width };
        });
        cloned.sort(
          (a, b) =>
            resolvedSort.sorter.compareStreamsByCriteria(
              a.probedStream,
              b.probedStream,
              resolvedSort.criteria
            ) ||
            compareScores(
              bestOfBothVideoActualScore(
                a.stream,
                a.real,
                filters,
                resolutionBounds?.streamTypes,
                resolutionBounds?.preferredResolutions,
                a.probedWidth
              ),
              bestOfBothVideoActualScore(
                b.stream,
                b.real,
                filters,
                resolutionBounds?.streamTypes,
                resolutionBounds?.preferredResolutions,
                b.probedWidth
              )
            )
        );
        confirmed.splice(
          0,
          confirmed.length,
          ...cloned.map(({ stream, real }) => ({ stream, real }))
        );
      } else {
        confirmed.sort((a, b) => {
          const aTrack = a.stream.url
            ? probeMediaInfoCache.get(a.stream.url)
            : undefined;
          const bTrack = b.stream.url
            ? probeMediaInfoCache.get(b.stream.url)
            : undefined;
          return compareScores(
            bestOfBothVideoActualScore(
              a.stream,
              a.real,
              filters,
              resolutionBounds?.streamTypes,
              resolutionBounds?.preferredResolutions,
              aTrack ? pickVideoTrack(aTrack)?.width : undefined
            ),
            bestOfBothVideoActualScore(
              b.stream,
              b.real,
              filters,
              resolutionBounds?.streamTypes,
              resolutionBounds?.preferredResolutions,
              bTrack ? pickVideoTrack(bTrack)?.width : undefined
            )
          );
        });
      }
      const winner = confirmed[0]!;
      logger.debug(
        {
          filename: winner.stream.filename,
          url: muxSafeLogUrl(winner.stream.url!),
          probedResolution: winner.real,
          realBitrate: realVideoBitrate(winner.stream),
        },
        'selectMuxPair: video winner after probe'
      );
      return {
        video: winner.stream,
        resolvedUrl: probeSnapshots.get(winner.stream.url!)?.resolvedUrl,
        attempted,
        failures,
      };
    }
  }
  return { video: undefined, attempted, failures };
}

interface AudioTrackQuality {
  codec: string | null;
  profile: string | null;
  channels: number | null;
  channelLayout: string | null;
  channelLabel: string;
  bitrate: number | null;
  sampleRate: number | null;
  atmos: boolean;
  default: boolean;
  forced: boolean;
  commentary: boolean;
  assumed: boolean;
  copyCompatible: boolean;
  tags: string[];
}

interface AudioTrackProbe {
  index: number | null;
  language: string | null;
  languages: string[];
  hasAudio: boolean;
  assumed: boolean;
  /** Probed container duration in seconds, when ffprobe reported it. */
  duration?: number;
  /** Frame rate of the donor's own video track, when present (for PAL speedup rejection). */
  sourceFps?: number;
  resolvedUrl?: string;
  /** Real quality of the selected target-language track (best-of-both score/filters). */
  quality?: AudioTrackQuality;
}

const probeAudioTrackCache = new Map<string, AudioTrackProbe>();

function isPortugueseLanguage(lang: string | undefined): boolean {
  const l = (lang ?? '').toLowerCase();
  return l === 'por' || l === 'pt' || l === 'pt-br';
}

function isPortugalLanguage(lang: string | undefined): boolean {
  const l = (lang ?? '').trim().toLowerCase();
  return l === 'pt-pt' || l === 'portuguese (portugal)';
}

function languageMatches(lang: string | undefined, language: string): boolean {
  const portugueseRegion = (lang ?? '')
    .trim()
    .match(/^(?:pt|por)[-_]([a-z]{2})$/i)?.[1];
  const preferredLanguage = normaliseLanguage(language);
  if (preferredLanguage === 'Portuguese (Brazil)') {
    if (isPortugalLanguage(lang)) return false;
    if (portugueseRegion) return portugueseRegion.toLowerCase() === 'br';
  }
  if (language === 'Portuguese' && isPortugueseLanguage(lang)) return true;
  const trackLanguage = normaliseLanguage(lang ?? '');
  return (
    trackLanguage === preferredLanguage ||
    (preferredLanguage === 'Portuguese' &&
      trackLanguage === 'Portuguese (Brazil)') ||
    (preferredLanguage === 'Portuguese (Brazil)' &&
      trackLanguage === 'Portuguese')
  );
}

function preferredLanguagesOf(
  languages: string[] | undefined,
  language: string | undefined
): string[] {
  if (language) return [language];
  const list = (languages ?? []).filter(Boolean);
  return list.length > 0 ? list : ['Portuguese'];
}

function isUnlabelledLanguage(language: string | null | undefined): boolean {
  return ['', 'und', 'unknown'].includes((language ?? '').trim().toLowerCase());
}

/**
 * Explicit language markers some donors put in the URL or filename. A trusted
 * addon can expose both `pt_stream_0.m3u8` and `en_stream_0.m3u8` under the
 * same display name; the English sibling has no language tag on its audio
 * track, so it must not be assumed to be the preferred language.
 */
const LANGUAGE_HINT_ALIASES: Record<string, string> = {
  en: 'English',
  eng: 'English',
  english: 'English',
  ingles: 'English',
  pt: 'Portuguese',
  por: 'Portuguese',
  portuguese: 'Portuguese',
  portugues: 'Portuguese',
  ptbr: 'Portuguese (Brazil)',
  es: 'Spanish',
  spa: 'Spanish',
  spanish: 'Spanish',
  espanol: 'Spanish',
  fr: 'French',
  fre: 'French',
  fra: 'French',
  french: 'French',
  frances: 'French',
  de: 'German',
  ger: 'German',
  deu: 'German',
  german: 'German',
  aleman: 'German',
  it: 'Italian',
  ita: 'Italian',
  italian: 'Italian',
  italiano: 'Italian',
  ja: 'Japanese',
  jpn: 'Japanese',
  japanese: 'Japanese',
  japones: 'Japanese',
  ko: 'Korean',
  kor: 'Korean',
  korean: 'Korean',
  zh: 'Chinese',
  chi: 'Chinese',
  zho: 'Chinese',
  chinese: 'Chinese',
  ru: 'Russian',
  rus: 'Russian',
  russian: 'Russian',
  ar: 'Arabic',
  ara: 'Arabic',
  arabic: 'Arabic',
  hi: 'Hindi',
  hin: 'Hindi',
  hindi: 'Hindi',
  pl: 'Polish',
  pol: 'Polish',
  polish: 'Polish',
  tr: 'Turkish',
  tur: 'Turkish',
  turkish: 'Turkish',
};

/** True when the donor itself names a language, none of which is a target. */
function hasContradictingLanguageHint(
  stream: ParsedStream | undefined,
  preferred: string[]
): boolean {
  if (!stream) return false;
  const raw = [stream.url, stream.filename, stream.originalName]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  const hints = new Set<string>();
  for (const token of raw.split(/[^a-z]+/)) {
    const hint = LANGUAGE_HINT_ALIASES[token];
    if (hint) hints.add(hint);
  }
  if (hints.size === 0) return false;
  return ![...hints].some((hint) =>
    preferred.some((target) => languageMatches(hint, target))
  );
}

function isTrustedAudioAddon(
  stream: ParsedStream,
  trustedAudioAddons: string[]
): boolean {
  const trusted = new Set(
    trustedAudioAddons
      .map((addon) => addon.trim().toLowerCase())
      .filter(Boolean)
  );
  return [
    stream.addon.instanceId,
    stream.addon.name,
    stream.addon.preset.id,
    stream.addon.preset.type,
  ].some(
    (value) => value !== undefined && trusted.has(value.trim().toLowerCase())
  );
}

const SUBTITLED_ONLY_RE = /\b(legendado|legendada|subtitled|subbed)\b/i;
const DUBBED_OR_MULTI_RE =
  /\b(dublado|dublada|dub|dual[\s.-]?audio|dual|multi|nacional)\b/i;
const MULTI_OR_DUAL_RE = /\b(multi|dual[\s.-]?audio|dual)\b/i;

function isSubtitledOnlyAudio(
  stream: ParsedStream,
  targetLanguage?: string
): boolean {
  if (
    targetLanguage &&
    (stream.parsedFile?.audioTracks ?? []).some((track) =>
      languageMatches(track.lang, targetLanguage)
    )
  ) {
    return false;
  }
  const text = [
    stream.filename,
    stream.folderName,
    stream.parsedFile?.title,
    stream.originalName,
    stream.originalDescription,
  ]
    .filter(Boolean)
    .join(' ');
  return SUBTITLED_ONLY_RE.test(text) && !DUBBED_OR_MULTI_RE.test(text);
}

function isMultiOrDualAudio(stream: ParsedStream): boolean {
  const langs = [
    ...(stream.parsedFile?.languages ?? []),
    ...(stream.parsedFile?.audioTracks ?? []).map((t) => t.lang ?? ''),
  ].filter(Boolean);
  if (langs.some((lang) => MULTI_OR_DUAL_RE.test(lang))) return true;
  const text = [
    stream.filename,
    stream.folderName,
    stream.parsedFile?.title,
    stream.originalName,
    stream.originalDescription,
  ]
    .filter(Boolean)
    .join(' ');
  return MULTI_OR_DUAL_RE.test(text);
}

function isPlausibleAudioCandidate(
  stream: ParsedStream,
  preferred: string[],
  trustedAudioAddons: string[]
): boolean {
  if (preferred.every((target) => isSubtitledOnlyAudio(stream, target))) {
    return false;
  }
  if (preferred.some((target) => hasTargetLanguage(stream, target))) {
    return true;
  }
  if (isMultiOrDualAudio(stream)) {
    return true;
  }
  return isTrustedAudioAddon(stream, trustedAudioAddons);
}

type ProbedVideoTrack = Extract<
  MediaInfoRecord['tracks'][number],
  { type: 'video' }
>;
type ProbedAudioTrack = Extract<
  MediaInfoRecord['tracks'][number],
  { type: 'audio' }
>;

/** The highest-pixel video track of a record; shared so one probe settles both roles. */
function pickVideoTrack(info: MediaInfoRecord): ProbedVideoTrack | undefined {
  let best: ProbedVideoTrack | undefined;
  for (const track of info.tracks) {
    if (track.type !== 'video') continue;
    const area = (track.width ?? 0) * (track.height ?? 0);
    if (!best || area > (best.width ?? 0) * (best.height ?? 0)) {
      best = track;
    }
  }
  return best;
}

function extractSourceVideoFps(
  info: MediaInfoRecord | null | undefined
): number | undefined {
  const track = info ? pickVideoTrack(info) : undefined;
  const sane = (v: number | undefined) =>
    v !== undefined && Number.isFinite(v) && v >= 10 && v <= 125
      ? v
      : undefined;
  return sane(track?.fps) ?? sane(track?.avgFps);
}

const TS_COPY_COMPATIBLE_AUDIO_CODECS = new Set([
  'ac3',
  'eac3',
  'ec-3',
  'e-ac-3',
  'aac',
  'mp1',
  'mp2',
  'mp3',
]);

const TS_TRANSCODABLE_AUDIO_CODECS = new Set([
  'dts',
  'truehd',
  'opus',
  'flac',
  'vorbis',
]);

export interface MuxSecondaryAudio {
  trackIndex: number;
  language?: string;
  /** Audio-only transcode plan when no copy-compatible original track exists. */
  transcode?: MuxAudioTranscode;
}

export interface MuxAudioTranscode {
  codec: 'eac3' | 'aac';
  bitrate: string;
  channels?: number;
  /** Audio playback speed multiplier (`videoCadence / audioCadence`, e.g. 23.976/25 ≈ 0.959041) for PAL↔NTSC speedup compensation. */
  tempoRatio?: number;
}

export function isTranscodableAudioCodec(codec: string | null | undefined): boolean {
  if (!codec) return false;
  const c = codec.trim().toLowerCase();
  return TS_TRANSCODABLE_AUDIO_CODECS.has(c) || c.startsWith('pcm');
}

export function resolveAudioTranscode(
  quality: Pick<AudioTrackQuality, 'codec' | 'channels' | 'copyCompatible'> | undefined,
  tempoRatio?: number
): MuxAudioTranscode | undefined {
  const needsTempo =
    tempoRatio !== undefined &&
    Number.isFinite(tempoRatio) &&
    Math.abs(tempoRatio - 1) > 0.0005;
  if (quality && !quality.copyCompatible && !isTranscodableAudioCodec(quality.codec)) {
    return undefined;
  }
  if (!needsTempo && (!quality || quality.copyCompatible)) return undefined;
  const channels = quality?.channels ?? 0;
  const base: MuxAudioTranscode =
    channels >= 3
      ? {
          codec: 'eac3',
          bitrate: channels >= 6 ? '448k' : '384k',
          channels: Math.min(channels, 6),
        }
      : {
          codec: 'aac',
          bitrate: '192k',
          channels: Math.min(channels > 0 ? channels : 2, 2),
        };
  return needsTempo ? { ...base, tempoRatio } : base;
}

function audioSourceQuality(
  quality: AudioTrackQuality | undefined
): MuxAudioQuality | undefined {
  if (!quality) return undefined;
  return {
    codec: quality.codec,
    channels: quality.channels,
    copyCompatible: quality.copyCompatible,
  };
}

function audioChannelLabel(
  channels: number | undefined,
  layout: string | undefined
): string {
  const fromLayout = (layout ?? '').match(/(7\.1|6\.1|5\.1|2\.0)/)?.[1];
  if (fromLayout) return fromLayout;
  switch (channels) {
    case 8:
      return '7.1';
    case 7:
      return '6.1';
    case 6:
      return '5.1';
    case 2:
      return '2.0';
    default:
      return 'Unknown';
  }
}

function audioCodecTagsFor(codec: string | null, profile: string | null, atmos: boolean): string[] {
  const c = (codec ?? '').toLowerCase();
  const p = (profile ?? '').toLowerCase();
  const atmosTag = atmos ? ['Atmos'] : [];
  if (c === 'truehd') return ['TrueHD', ...atmosTag];
  if (c === 'eac3' || c === 'ec-3' || c === 'e-ac-3') {
    return ['DD+', ...atmosTag];
  }
  if (c === 'ac3') return ['DD', ...atmosTag];
  if (c === 'dts') {
    if (p.includes('dts:x') || p.includes('dts-x')) return ['DTS:X'];
    if (/\bma\b|master audio/.test(p)) return ['DTS-HD MA'];
    if (p.includes('hd')) return ['DTS-HD'];
    if (p.includes('es')) return ['DTS-ES'];
    return ['DTS'];
  }
  if (c === 'aac') return ['AAC'];
  if (c === 'flac') return ['FLAC'];
  if (c === 'opus') return ['OPUS'];
  if (c.startsWith('pcm')) return ['PCM'];
  return ['Unknown'];
}

function buildAudioTrackQuality(
  track: ProbedAudioTrack,
  assumed = false
): AudioTrackQuality {
  const codec = track.codec?.trim().toLowerCase() || null;
  const profile = track.profile?.trim() || null;
  const title = track.title?.trim() || null;
  const atmos =
    Boolean(track.atmos) ||
    /atmos|joc|joint object coding/i.test(`${profile ?? ''} ${title ?? ''}`);
  const tags = audioCodecTagsFor(codec, profile, atmos);
  const copyCompatible =
    codec === null || TS_COPY_COMPATIBLE_AUDIO_CODECS.has(codec);
  return {
    codec,
    profile,
    channels: track.channels ?? null,
    channelLayout: track.channelLayout ?? null,
    channelLabel: audioChannelLabel(track.channels, track.channelLayout),
    bitrate: track.bitrate ?? null,
    sampleRate: track.sampleRate ?? null,
    atmos,
    default: Boolean(track.default),
    forced: Boolean(track.forced),
    commentary:
      Boolean(track.commentary) ||
      /commentary|coment[áa]rio/i.test(title ?? ''),
    assumed,
    copyCompatible,
    tags,
  };
}

function audioCodecTier(quality: AudioTrackQuality): number {
  const codec = quality.codec ?? '';
  const profile = (quality.profile ?? '').toLowerCase();
  if (codec === 'truehd') return quality.atmos ? 100 : 95;
  if (codec === 'dts') {
    if (profile.includes('dts:x') || profile.includes('dts-x')) return 82;
    if (/\bma\b|master audio/.test(profile)) return 80;
    if (profile.includes('hd')) return 60;
    if (profile.includes('es')) return 55;
    return 50;
  }
  if (codec === 'eac3' || codec === 'ec-3' || codec === 'e-ac-3') {
    return quality.atmos ? 72 : 65;
  }
  if (codec === 'ac3') return 45;
  if (codec === 'flac') return 40;
  if (codec.startsWith('pcm')) return 38;
  if (codec === 'opus') return 35;
  if (codec === 'aac') return 30;
  return 10;
}

function effectiveAudioTrackValues(
  stream: ParsedStream | undefined,
  quality: AudioTrackQuality | undefined,
  category: (typeof AUDIO_MERGE_BUCKETS)[number]
): string[] | undefined {
  if (category === 'audioCodecs') {
    if (
      quality?.tags.length &&
      !(quality.tags.length === 1 && quality.tags[0] === 'Unknown')
    ) {
      return quality.tags;
    }
    return stream ? bucketFieldValues(stream, 'audioCodecs') : undefined;
  }
  if (quality?.channelLabel && quality.channelLabel !== 'Unknown') {
    return [quality.channelLabel];
  }
  return stream ? bucketFieldValues(stream, 'audioChannels') : undefined;
}

function passesAudioTrackFilters(
  stream: ParsedStream | undefined,
  quality: AudioTrackQuality | undefined,
  filters: StreamMergeBucketFilters | undefined
): boolean {
  for (const category of AUDIO_MERGE_BUCKETS) {
    const bucket = filters?.[category];
    if (!bucket) continue;
    const values = effectiveAudioTrackValues(stream, quality, category);
    const excluded = normalisedValues(bucket.excluded);
    if (
      values !== undefined &&
      values.some((value) => excluded.has(value.trim().toLowerCase()))
    ) {
      return false;
    }
    const required = normalisedValues(bucket.required);
    if (required.size === 0) continue;
    if (values === undefined) continue;
    if (!values.some((value) => required.has(value.trim().toLowerCase()))) {
      return false;
    }
  }
  return true;
}

function preferredAudioTrackScores(
  stream: ParsedStream | undefined,
  quality: AudioTrackQuality | undefined,
  filters: StreamMergeBucketFilters | undefined
): number[] {
  return AUDIO_MERGE_BUCKETS.map((category) =>
    preferredListScore(
      effectiveAudioTrackValues(stream, quality, category),
      filters?.[category]?.preferred
    )
  );
}

function audioTrackScoreVector(
  stream: ParsedStream | undefined,
  quality: AudioTrackQuality | undefined,
  filters?: StreamMergeBucketFilters,
  streamTypes?: string[]
): number[] {
  if (!quality) return new Array(AUDIO_MERGE_BUCKETS.length + 8).fill(0);
  return [
    ...preferredAudioTrackScores(stream, quality, filters),
    preferredStreamTypeScore(stream, streamTypes),
    audioCodecTier(quality),
    quality.channels ?? 0,
    quality.bitrate ?? 0,
    quality.default ? 1 : 0,
    quality.forced ? 0 : 1,
    quality.commentary ? 0 : 1,
    quality.assumed ? 0 : 1,
  ];
}

export interface MuxAudioTrackDetails {
  codec: string | null;
  profile: string | null;
  channels: number | null;
  channelLayout: string | null;
  channelLabel: string;
  bitrate: number | null;
  atmos: boolean;
  default: boolean;
  forced: boolean;
  commentary: boolean;
  copyCompatible: boolean;
}

function audioTrackDetails(
  quality: AudioTrackQuality | undefined
): MuxAudioTrackDetails | undefined {
  if (!quality) return undefined;
  return {
    codec: quality.codec,
    profile: quality.profile,
    channels: quality.channels,
    channelLayout: quality.channelLayout,
    channelLabel: quality.channelLabel,
    bitrate: quality.bitrate,
    atmos: quality.atmos,
    default: quality.default,
    forced: quality.forced,
    commentary: quality.commentary,
    copyCompatible: quality.copyCompatible,
  };
}

function selectAudioTrack(
  info: MediaInfoRecord | null | undefined,
  preferred: string[],
  trusted: boolean,
  bestOfBoth = false,
  filters?: StreamMergeBucketFilters,
  stream?: ParsedStream
): {
  audios: ProbedAudioTrack[];
  target: ProbedAudioTrack | undefined;
  result: AudioTrackProbe;
} {
  const audios = (info?.tracks ?? []).filter(
    (track): track is ProbedAudioTrack => track.type === 'audio'
  );
  const languages = audios.map((track) => track.language ?? '');
  let language =
    preferred.find((lang) =>
      audios.some((track) => languageMatches(track.language, lang))
    ) ?? null;
  const matchedLanguage = language;
  let target: ProbedAudioTrack | undefined;
  if (matchedLanguage) {
    const matches = audios.filter((track) =>
      languageMatches(track.language, matchedLanguage)
    );
    const compatible = matches.filter(
      (track) => buildAudioTrackQuality(track).copyCompatible
    );
    const transcodable = matches.filter((track) => {
      const q = buildAudioTrackQuality(track);
      return q.copyCompatible || isTranscodableAudioCodec(q.codec);
    });
    const pool =
      compatible.length > 0
        ? compatible
        : transcodable.length > 0
          ? transcodable
          : matches;
    if (!bestOfBoth) {
      target = pool[0];
    } else {
      const passing = pool.filter((track) =>
        passesAudioTrackFilters(stream, buildAudioTrackQuality(track), filters)
      );
      target = [...passing].sort((a, b) => {
        const qa = buildAudioTrackQuality(a);
        const qb = buildAudioTrackQuality(b);
        return compareScores(
          audioTrackScoreVector(stream, qa, filters),
          audioTrackScoreVector(stream, qb, filters)
        );
      })[0];
    }
  }
  const assumed = Boolean(
    !matchedLanguage &&
    !target &&
    trusted &&
    audios.length === 1 &&
    isUnlabelledLanguage(audios[0].language) &&
    !(bestOfBoth && hasContradictingLanguageHint(stream, preferred))
  );
  if (assumed) {
    target = audios[0];
    language = preferred[0];
  }
  const sourceFps = extractSourceVideoFps(info);
  const quality = target ? buildAudioTrackQuality(target, assumed) : undefined;
  return {
    audios,
    target,
    result: {
      index: target ? audios.findIndex((track) => track === target) : null,
      language,
      languages,
      hasAudio: audios.length > 0,
      assumed,
      ...(typeof info?.duration === 'number' && Number.isFinite(info.duration)
        ? { duration: info.duration }
        : {}),
      ...(sourceFps !== undefined ? { sourceFps } : {}),
      ...(quality !== undefined ? { quality } : {}),
    },
  };
}

function mergeAudioSnapshot(
  url: string,
  selection: ReturnType<typeof selectAudioTrack>,
  patch: Partial<ProbeSnapshot>
): void {
  mergeSnapshot(url, {
    ...patch,
    audioTracks: selection.audios.length,
    audioTrackInfo: selection.audios.map((track) => ({
      index: track.index,
      language: track.language ?? null,
      codec: track.codec ?? null,
      channels: track.channels ?? null,
      default: track.default ?? null,
      forced: track.forced ?? null,
      selected: track === selection.target,
    })),
  });
}

/**
 * Probes the audio file and returns the relative index (among the audio
 * tracks, as used by `-map 1:a:N`) of the first audio track whose language
 * matches one of the preferred languages (in order). The audio "file" is
 * often a whole release (video + several audio tracks), and `-map 1:a:0`
 * would grab the first one, which may be another language. Throws on probe
 * failure; returns a probe with hasAudio=false/index=null when the file has
 * no matching track. Each selection opens the origin once, so a dead signed URL
 * is caught even on a cache hit and a second role in the same selection reuses
 * the caches instead of opening it again; only successful probes are cached,
 * per URL + languages.
 */
async function probeAudioTrackIndex(
  stream: ParsedStream,
  languages?: string[],
  language?: string,
  trustedAudioAddons: string[] = [],
  parentSignal?: AbortSignal,
  opened?: Set<string>,
  deadlineAt?: number,
  filters?: StreamMergeBucketFilters,
  bestOfBoth = false,
  prefetchedMediaInfo?: ReadonlyMap<string, MediaInfoRecord>
): Promise<AudioTrackProbe> {
  const openBudgetMs = clampTimeoutToDeadline(OPEN_TIMEOUT_MS, deadlineAt);
  const probeBudgetMs = clampTimeoutToDeadline(AUDIO_PROBE_TIMEOUT_MS, deadlineAt);
  const preferred = preferredLanguagesOf(languages, language);
  const url = stream.url!;
  const headers = stream.requestHeaders ?? stream.responseHeaders;
  const hasExplicitTargetFilename =
    preferred.some((lang) => /^pt|portugu/i.test(lang)) &&
    typeof stream.filename === 'string' &&
    /\b(portugu[eê]s|portuguese|pt[-_. ]?br|ptbrdubaudio|dublado)\b/i.test(
      stream.filename
    ) &&
    !/\b(dual|multi|legendado|subbed)\b/i.test(stream.filename);
  const trusted =
    isTrustedAudioAddon(stream, trustedAudioAddons) ||
    hasExplicitTargetFilename;
  const cacheKey = JSON.stringify([
    preferred,
    url,
    trusted,
    bestOfBoth
      ? [
          filters ?? null,
          stream.parsedFile?.audioTags ?? null,
          stream.parsedFile?.audioChannels ?? null,
        ]
      : null,
  ]);
  let mediaInfo = probeMediaInfoCache.get(url);
  const cached = probeAudioTrackCache.get(cacheKey);
  const reuseCache =
    opened?.has(url) === true &&
    (mediaInfo !== undefined || cached !== undefined);
  if (!reuseCache && canSkipOpenOnCachedMediaInfo(stream)) {
    const cachedInfo =
      mediaInfo ??
      (await storedProbeMediaInfo(stream, undefined, prefetchedMediaInfo));
    if (cachedInfo) {
      rememberBounded(
        probeMediaInfoCache,
        url,
        cachedInfo,
        MAX_PROBE_SNAPSHOTS
      );
      const selection = selectAudioTrack(
        cachedInfo,
        preferred,
        trusted,
        bestOfBoth,
        filters,
        stream
      );
      mergeAudioSnapshot(url, selection, { cached: true });
      const result = selection.result;
      if (result.hasAudio && result.index !== null) {
        rememberBounded(
          probeAudioTrackCache,
          cacheKey,
          result,
          MAX_PROBE_SNAPSHOTS
        );
      }
      return result;
    }
  }
  let input!: Awaited<ReturnType<typeof openProbedInput>>;
  const controller = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([controller.signal, parentSignal])
    : controller.signal;
  let hlsIndex: HlsVideoIndexResult | undefined;
  let hlsVideoHeaders: Record<string, string> | undefined;
  if (!reuseCache) {
    const openTimeout = setTimeout(() => controller.abort(), openBudgetMs);
    const openStarted = Date.now();
    mergeSnapshot(url, {
      openFailed: null,
      probeFailed: null,
      probeMs: null,
      cached: false,
    });
    input = await openProbedSingleFlight(
      url,
      signal,
      headers,
      !/\.m3u8(\?|#|$)/i.test(url)
    ).catch((error) => {
        const reason =
          controller.signal.aborted && !parentSignal?.aborted
            ? 'open_timeout'
            : 'open_failed';
        mergeSnapshot(url, { openFailed: reason });
        throw new AudioTrackProbeError(error, reason);
      })
      .finally(() => {
        clearTimeout(openTimeout);
        mergeSnapshot(url, { openMs: Date.now() - openStarted });
      });
    mergeSnapshot(url, { resolvedUrl: input.file.resolvedUrl });
    if (Number.isFinite(input.file.size) && input.file.size > 0) {
      rememberBounded(
        probeFileSizeCache,
        url,
        input.file.size,
        MAX_PROBE_SNAPSHOTS
      );
    }
    if (input.file.hlsUrl) {
      rememberBounded(
        probeHlsUrlCache,
        url,
        input.file.hlsUrl,
        MAX_PROBE_SNAPSHOTS
      );
    }
    opened?.add(url);
  }
  // The open above already revalidated the origin; the caches only spare the
  // ffprobe, they never turn a dead origin into a usable audio donor.
  if (!mediaInfo && mediaInfoIdentity(stream)) {
    mediaInfo = await storedProbeMediaInfo(
      stream,
      input ? openedFileName(input.file) : undefined,
      prefetchedMediaInfo
    );
  }
  if (mediaInfo) {
    rememberBounded(probeMediaInfoCache, url, mediaInfo, MAX_PROBE_SNAPSHOTS);
    const selection = selectAudioTrack(
      mediaInfo,
      preferred,
      trusted,
      bestOfBoth,
      filters,
      stream
    );
    // ffmpeg receives the playlist URL, not the original play URL.
    const hlsUrl = probeHlsUrlCache.get(url);
    if (hlsUrl && selection.target?.codec) {
      setHlsAudioCodec(hlsUrl, selection.target.codec);
    }
    mergeAudioSnapshot(url, selection, { cached: true });
    const resolvedUrl = probeSnapshots.get(url)?.resolvedUrl;
    const result = resolvedUrl
      ? { ...selection.result, resolvedUrl }
      : selection.result;
    if (result.hasAudio && result.index !== null) {
      rememberBounded(probeAudioTrackCache, cacheKey, result, MAX_PROBE_SNAPSHOTS);
    }
    return result;
  }
  if (cached !== undefined) {
    mergeSnapshot(url, { cached: true });
    return cached;
  }
  const timeout = setTimeout(() => controller.abort(), probeBudgetMs);
  const probeStarted = Date.now();
  try {
    return await probeOpenedFileMediaInfo(
      input,
      signal,
      headers,
      url
    ).then(async (info) => {
      if (!info) throw new Error('Audio probe returned no media info');
      rememberBounded(probeMediaInfoCache, url, info, MAX_PROBE_SNAPSHOTS);
      const writeback = writeProbeMediaInfo(
        stream,
        info,
        openedFileName(input.file),
        input.file.size
      );
      if (writeback) await writeback;
      const selection = selectAudioTrack(
        info,
        preferred,
        trusted,
        bestOfBoth,
        filters,
        stream
      );
      const { audios, target } = selection;
      const result = input.file.resolvedUrl
        ? { ...selection.result, resolvedUrl: input.file.resolvedUrl }
        : selection.result;
      if (input.file.hlsUrl && target?.codec) {
        setHlsAudioCodec(input.file.hlsUrl, target.codec);
      }
      mergeAudioSnapshot(url, selection, {
        probeMs: Date.now() - probeStarted,
        cached: false,
      });
      logger.info(
        {
          url: muxSafeLogUrl(url),
          audioTracks: audios.map((track) => ({
            index: track.index,
            language: track.language ?? null,
            channels: track.channels ?? null,
            codec: track.codec ?? null,
          })),
          selectedTrackIndex: target?.index ?? null,
          audioDiagnostic: target
            ? result.assumed
              ? 'assumed_unlabelled'
              : 'confirmed'
            : null,
        },
        'audio tracks probed'
      );
      // Cache only selected tracks; failures are re-probed next time.
      if (result.hasAudio && result.index !== null) {
        rememberBounded(probeAudioTrackCache, cacheKey, result, MAX_PROBE_SNAPSHOTS);
      }
      return result;
    });
  } catch (error) {
    const reason = probeFailedReason(
      error,
      controller.signal.aborted && !parentSignal?.aborted
    );
    mergeSnapshot(url, { probeFailed: reason });
    throw new AudioTrackProbeError(error, reason);
  } finally {
    clearTimeout(timeout);
  }
}

function audioCandidates(
  videoPool: ParsedStream[],
  video: ParsedStream,
  targetLanguage = 'Portuguese'
): ParsedStream[] {
  return videoPool
    .filter(
      (s) => s !== video && !!s.url && hasTargetLanguage(s, targetLanguage)
    )
    .sort((a, b) => audioChannelsRank(b) - audioChannelsRank(a));
}

function pickAudio(
  videoPool: ParsedStream[],
  video: ParsedStream
): ParsedStream | null {
  const audio = audioCandidates(videoPool, video)[0];
  if (!audio) {
    logger.debug(
      { videoUrl: video.url },
      'selectMuxPair: no Portuguese audio stream with url, no mux pair'
    );
    return null;
  }
  return audio;
}

export function selectMuxPair(
  streams: ParsedStream[]
): { video: ParsedStream; audio: ParsedStream } | null {
  const withUrl = streams.filter((s) => !!s.url);
  const ptStreams = withUrl.filter(isPortuguese);
  logger.debug(
    {
      totalStreams: streams.length,
      withUrl: withUrl.length,
      portuguese: ptStreams.length,
    },
    'selectMuxPair: stream pool summary'
  );

  const videoPool = streams.filter((s) => s.url || s.torrent?.infoHash);
  if (videoPool.length === 0) {
    logger.debug('selectMuxPair: no streams with url or torrent, no mux pair');
    return null;
  }

  // Only streams with a URL can be muxed by ffmpeg.
  const ranked = rankMuxCandidates(videoPool);
  const video = ranked.find((s) => !!s.url);
  if (!video) {
    logger.debug('selectMuxPair: no video stream with url, no mux pair');
    return null;
  }

  const audio = pickAudio(videoPool, video);
  if (!audio) return null;

  logger.debug(
    {
      videoUrl: video.url,
      videoFilename: video.filename,
      audioUrl: audio.url,
      audioFilename: audio.filename,
    },
    'selectMuxPair: mux pair selected: video + PT audio'
  );
  return { video, audio };
}

interface CandidateFailure {
  filename: string | undefined;
  url: string;
  reason: string;
  /** Observed terminal state, when more is known than `reason` says. */
  kind?:
    | 'open_failed'
    | 'open_timeout'
    | 'probe_failed'
    | 'probe_timeout'
    | 'no_video_track'
    | 'resolution_out_of_bounds'
    | 'size_out_of_bounds'
    | 'bitrate_out_of_bounds';
}

/**
 * Like {@link selectMuxPair}, but probes the top candidates (video and audio
 * share one global score ranking) with ffprobe and only accepts files whose
 * tracks are actually confirmed: video needs a real probed resolution, audio
 * needs a probed track in one of the preferred languages.
 */
export interface MuxAudioQuality {
  codec: string | null;
  channels: number | null;
  copyCompatible: boolean;
}

export interface MuxAudioSource {
  url: string;
  headers?: Record<string, string>;
  trackIndex: number | null;
  filename?: string;
  durationSec?: number;
  /** Confirmed track quality, used to recompute the audio transcode plan on failover. */
  quality?: MuxAudioQuality;
  /** PAL↔NTSC audio playback speed multiplier preserved across backup promotion. */
  tempoRatio?: number;
  /** Pre-probed sync snapshot carried across failover promotion. */
  snapshot?: SyncProbeSnapshot;
}

export interface MuxVideoSource {
  url: string;
  headers?: Record<string, string>;
  /** Pre-probed sync snapshot carried across failover promotion. */
  snapshot?: SyncProbeSnapshot;
}

export interface MuxPair {
  video: ParsedStream;
  audio: ParsedStream;
  audioTrackIndex: number;
  audioLanguage: string;
  /** Real vertical resolution of the selected video when confirmed or parsed. */
  videoHeight?: number;
  videoDurationSec?: number;
  audioDurationSec?: number;
  videoFilename?: string;
  audioFilename?: string;
  /** Pre-probed metadata for the selected video/audio files, when complete. */
  videoSnapshot?: SyncProbeSnapshot;
  audioSnapshot?: SyncProbeSnapshot;
  /** Confirmed audio track metadata (best-of-both card/logs). */
  audioTrack?: MuxAudioTrackDetails;
  /** Confirmed target-language donors for playback failover, distinct origins first. */
  backupAudios?: MuxAudioSource[];
  /** Original addon video URL when video.url was replaced by a redirected resolvedUrl. */
  backupVideos?: MuxVideoSource[];
  /** Suspicious duration gap: playback must confirm sync before serving at offset 0. */
  requireSyncConfirm?: boolean;
  /** Audio-only transcode plan when no TS-copy-compatible donor won. */
  audioTranscode?: MuxAudioTranscode;
  /** Optional copy-compatible original-language audio track from the winning video (single-TS dual-audio). */
  secondaryAudio?: MuxSecondaryAudio;
}

/** Snapshot lookup used by pair selection; resolves against the probe cache. */
function probeSnapshotForUrl(url: string | undefined): SyncProbeSnapshot | undefined {
  if (!url) return undefined;
  return probeSnapshotFromMediaInfo(probeMediaInfoCache.get(url));
}

function probeSnapshotForUrls(
  ...urls: Array<string | undefined>
): SyncProbeSnapshot | undefined {
  for (const url of urls) {
    const snapshot = probeSnapshotForUrl(url);
    if (snapshot) return snapshot;
  }
  return undefined;
}

export interface StreamMergeOptions extends StreamMergePoolOptions {
  languages?: string[];
  language?: string;
  requireLanguageTrack?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  trustedAudioAddons?: string[];
  /** Keep the caller's (Sorter) video order instead of re-scoring candidates. */
  preserveVideoOrder?: boolean;
  /** Opt-in: map a copy-compatible original-language audio track from the video as second audio PID in the same TS segment. */
  includeOriginalAudio?: boolean;
  /** Start probing up to 3 plausible target-language audio candidates while video probes run. */
  parallelAudioPrewarm?: boolean;
  /** Per-role probe concurrency override for listing-time selection (clamped to [1, 3]). */
  probeConcurrency?: number;
  /** List-wait budget (ms) so selection can settle early instead of missing the first response. */
  waitBudgetMs?: number;
  /** Requested metadata titles (original + aliases) used by the title guard. */
  titles?: string[];
  /** Client mode: after audio quality (channels/codec/preferred buckets), prefer the smallest donor file to minimize client bandwidth. */
  preferSmallestDonor?: boolean;
}

interface InternalStreamMergeOptions extends StreamMergeOptions {
  /** Video URLs already tried by a previous pair attempt in the same selection. */
  excludeVideoUrls?: ReadonlySet<string>;
  /** Duration cluster from rejected audio probes, used to prioritize the next video. */
  preferredAudioDurationSec?: number;
}

interface SelectionAttemptInfo {
  videoUrl?: string;
  retryVideo?: boolean;
  retryReason?: string;
  preferredAudioDurationSec?: number;
}

export async function selectMuxPairAsync(
  streams: ParsedStream[],
  options: StreamMergeOptions = {}
): Promise<MuxPair | null> {
  const startedAt = Date.now();
  const overallDeadline =
    options.timeoutMs !== undefined ? startedAt + options.timeoutMs : undefined;
  const controller = new AbortController();
  const signal =
    options.timeoutMs === undefined
      ? options.signal
      : options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const timeout =
    options.timeoutMs === undefined
      ? undefined
      : new Promise<never>((_, reject) => {
          deadline = setTimeout(() => {
            const error = new Error('deadline_exceeded');
            controller.abort(error);
            reject(error);
          }, options.timeoutMs);
          deadline.unref();
        });

  const run = async (): Promise<MuxPair | null> => {
    const excludedVideoUrls = new Set<string>();
    let preferredAudioDurationSec: number | undefined;
    for (let attemptIndex = 0; attemptIndex < MAX_VIDEO_PAIR_ATTEMPTS; attemptIndex++) {
      if (options.signal?.aborted) {
        throw options.signal.reason ?? new Error('aborted');
      }
      const remainingTimeoutMs =
        overallDeadline !== undefined
          ? overallDeadline - Date.now()
          : undefined;
      if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
        throw new Error('deadline_exceeded');
      }
      const elapsedMs = Date.now() - startedAt;
      const remainingWaitBudgetMs =
        options.waitBudgetMs !== undefined && options.waitBudgetMs > 0
          ? Math.max(0, options.waitBudgetMs - elapsedMs)
          : options.waitBudgetMs;
      const attemptInfo: SelectionAttemptInfo = {};
      const attemptOptions: InternalStreamMergeOptions = {
        ...options,
        ...(signal ? { signal } : {}),
        ...(remainingTimeoutMs !== undefined
          ? { timeoutMs: remainingTimeoutMs }
          : {}),
        ...(remainingWaitBudgetMs !== undefined
          ? { waitBudgetMs: remainingWaitBudgetMs }
          : {}),
        ...(excludedVideoUrls.size > 0
          ? { excludeVideoUrls: new Set(excludedVideoUrls) }
          : {}),
        ...(preferredAudioDurationSec !== undefined
          ? { preferredAudioDurationSec }
          : {}),
      };
      const pair = await selectMuxPairWithProbe(
        streams,
        attemptOptions,
        attemptInfo
      );
      if (pair) return pair;
      if (!attemptInfo.videoUrl || !attemptInfo.retryVideo) return null;
      excludedVideoUrls.add(attemptInfo.videoUrl);
      if (attemptInfo.preferredAudioDurationSec !== undefined) {
        preferredAudioDurationSec = attemptInfo.preferredAudioDurationSec;
      }
      logger.info(
        {
          attempt: attemptIndex + 1,
          excludedVideoUrl: muxSafeLogUrl(attemptInfo.videoUrl),
          reason: attemptInfo.retryReason,
          preferredAudioDurationSec: preferredAudioDurationSec
            ? Math.round(preferredAudioDurationSec * 100) / 100
            : undefined,
        },
        'selectMuxPairAsync: retrying with next video candidate'
      );
    }
    return null;
  };

  const selection = run();
  selection.catch(() => {});
  if (!timeout) return selection;
  try {
    return await Promise.race([selection, timeout]);
  } finally {
    if (deadline) clearTimeout(deadline);
  }
}

/**
 * Confirmed target-language donors for playback failover: distinct origins
 * first, never the primary audio, capped at two.
 */
function collectBackupAudios(
  primaryUrl: string,
  entries: Array<{ audio: ParsedStream; probe: AudioTrackProbe }>,
  videoDurationSec?: number
): MuxAudioSource[] {
  const primaryOrigin = probeOrigin(primaryUrl);
  const seen = new Set<string>([primaryUrl]);
  const sorted = [...entries].sort((a, b) => {
    const cA = durationCloseness(
      a.probe.duration ?? streamDurationSeconds(a.audio),
      videoDurationSec
    );
    const cB = durationCloseness(
      b.probe.duration ?? streamDurationSeconds(b.audio),
      videoDurationSec
    );
    return cA.tier - cB.tier || cA.diff - cB.diff;
  });
  const diffOrigin: MuxAudioSource[] = [];
  const sameOrigin: MuxAudioSource[] = [];
  for (const entry of sorted) {
    if (!entry.audio.url || entry.probe.index === null) continue;
    if (entry.probe.language === null) continue;
    const effectiveUrl =
      entry.probe.resolvedUrl && entry.probe.resolvedUrl !== entry.audio.url
        ? entry.probe.resolvedUrl
        : entry.audio.url;
    if (seen.has(entry.audio.url) || seen.has(effectiveUrl)) continue;
    seen.add(entry.audio.url);
    seen.add(effectiveUrl);
    const dur = entry.probe.duration ?? streamDurationSeconds(entry.audio);
    const quality = audioSourceQuality(entry.probe.quality);
    const snapshot = probeSnapshotForUrls(
      entry.audio.url,
      effectiveUrl
    );
    const item: MuxAudioSource = {
      url: effectiveUrl,
      headers: entry.audio.requestHeaders ?? entry.audio.responseHeaders,
      trackIndex: entry.probe.index,
      filename: entry.audio.filename,
      ...(dur !== undefined ? { durationSec: dur } : {}),
      ...(quality ? { quality } : {}),
      ...(snapshot ? { snapshot } : {}),
    };
    const origin = probeOrigin(entry.audio.url) ?? probeOrigin(effectiveUrl);
    if (primaryOrigin && origin && origin === primaryOrigin) {
      sameOrigin.push(item);
    } else {
      diffOrigin.push(item);
    }
  }
  return [...diffOrigin, ...sameOrigin].slice(0, 2);
}

function selectionProbeConcurrency(options: StreamMergeOptions): number {
  const override = options.probeConcurrency;
  if (override === undefined || !Number.isFinite(override)) {
    return muxProbeConcurrency();
  }
  return Math.min(
    AIOMUX_PROBE_CONCURRENCY_MAX,
    Math.max(1, Math.trunc(override))
  );
}

async function selectMuxPairWithProbe(
  streams: ParsedStream[],
  options: InternalStreamMergeOptions,
  attemptInfo?: SelectionAttemptInfo
): Promise<MuxPair | null> {
  const preferred = preferredLanguagesOf(options.languages, options.language);
  const withUrl = streams.filter((s) => !!s.url);
  const ptStreams = withUrl.filter(isPortuguese);
  logger.debug(
    {
      totalStreams: streams.length,
      withUrl: withUrl.length,
      portuguese: ptStreams.length,
    },
    'selectMuxPairAsync: stream pool summary'
  );

  const diag = new MuxDiagnostics();
  const selectionStartedAt = Date.now();
  const selectionDeadlineAt =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? selectionStartedAt + options.timeoutMs
      : undefined;
  const remainingWaitBudgetMs = (): number | undefined =>
    options.waitBudgetMs !== undefined && options.waitBudgetMs > 0
      ? options.waitBudgetMs - (Date.now() - selectionStartedAt)
      : undefined;
  throwIfSelectionAborted(options.signal, diag);
  const bestOfBoth = streamMergeBestOfBothEnabled();
  const videoBasePool = streams.filter(
    (s) =>
      (s.url || s.torrent?.infoHash) &&
      !(s.url && options.excludeVideoUrls?.has(s.url))
  );
  const strictVideoUnfiltered = videoBasePool.filter((s) =>
    isMergeVideoCandidate(s, options)
  );
  const titleAliases = options.titles ?? [];
  let titleRejectedVideos = 0;
  let titleRejectedVideoFilenames: string[] = [];
  let strictVideoPool = strictVideoUnfiltered;
  if (titleAliases.length > 0) {
    const conflicts = new Set<ParsedStream>();
    for (const stream of strictVideoUnfiltered) {
      if (streamTitleConflictsWithMetadata(stream, titleAliases)) {
        conflicts.add(stream);
      }
    }
    const strictKept = strictVideoUnfiltered.filter(
      (s) => !conflicts.has(s)
    );
    // Fail-open when metadata aliases would reject every video (incomplete
    // aliases must not wipe the pool); otherwise drop positive title conflicts.
    if (strictKept.length > 0) {
      strictVideoPool = strictKept;
      titleRejectedVideos = conflicts.size;
      titleRejectedVideoFilenames = [...conflicts]
        .map((stream) => stream.filename ?? 'unknown')
        .slice(0, 10);
    }
  }
  if (withUrl.length === 0) {
    logger.warn(
      {
        reason: 'no_streams',
        preferred,
        videoCandidatesAttempted: 0,
        audioCandidatesAttempted: 0,
        videoFailures: [],
        audioFailures: [],
      },
      'selectMuxPairAsync: no mux pair'
    );
    diag.emit('no_streams');
    return null;
  }

  let ranked = bestOfBoth
    ? rankVideoBestOfBoth(
        strictVideoPool,
        options.filters,
        options.streamTypes,
        options.videoSort,
        options.preferredResolutions
      )
    : rankMuxCandidates(
        strictVideoPool,
        options.filters,
        options.preserveVideoOrder
      );
  if (options.preferredAudioDurationSec !== undefined) {
    // Retry after an audio-duration mismatch: try videos whose known duration
    // matches the consensus audio cluster first, unknown durations next.
    const targetSec = options.preferredAudioDurationSec;
    const buckets = ranked.map((stream, index) => {
      const durationSec = streamDurationSeconds(stream);
      const bucket =
        durationSec === undefined
          ? 1
          : Math.abs(durationSec - targetSec) <= DURATION_MATCH_TOLERANCE_S
            ? 0
            : 2;
      return {
        stream,
        index,
        bucket,
        diff:
          durationSec === undefined
            ? Number.POSITIVE_INFINITY
            : Math.abs(durationSec - targetSec),
      };
    });
    buckets.sort(
      (a, b) => a.bucket - b.bucket || a.diff - b.diff || a.index - b.index
    );
    ranked = buckets.map(({ stream }) => stream);
  }
  const audioStrictPool = streams.filter(
    (s) => (s.url || s.torrent?.infoHash) && isMergeAudioCandidate(s, options)
  );
  // No video-filter buckets leak into the base audio order; audioScore below
  // applies only the audio buckets.
  const audioRanked = bestOfBoth
    ? rankAudioBestOfBoth(audioStrictPool, options.filters, options.streamTypes)
    : rankMuxCandidates(audioStrictPool);
  logger.info(
    {
      strictVideos: strictVideoPool.length,
      titleRejectedVideos,
      titleRejectedVideoFilenames,
      excludedVideos: options.excludeVideoUrls?.size ?? 0,
      strictAudios: audioStrictPool.length,
    },
    'selectMuxPairAsync: merge pool summary'
  );
  // One origin open per URL per selection; a later role reuses its probe cache.
  const opened = new Set<string>();
  const prefetchedMediaInfo = await trustedProbeMediaInfoBatch([
    ...ranked,
    ...audioRanked,
  ]).catch(() => new Map<string, MediaInfoRecord>());
  for (const [prefetchedUrl, record] of prefetchedMediaInfo) {
    rememberBounded(
      probeMediaInfoCache,
      prefetchedUrl,
      record,
      MAX_PROBE_SNAPSHOTS
    );
  }
  const videoGraceMs =
    options.preserveVideoOrder &&
    (options.timeoutMs === undefined ||
      options.timeoutMs > VIDEO_PREFERENCE_GRACE_MS * 2)
      ? VIDEO_PREFERENCE_GRACE_MS
      : 0;
  const probeConcurrency = selectionProbeConcurrency(options);
  const maxProbeCandidates = muxMaxProbeCandidates();
  const topVideoHasTargetLang = Boolean(
    ranked[0] &&
      preferred.some((language) => hasTargetLanguage(ranked[0]!, language))
  );
  const prewarmController =
    options.parallelAudioPrewarm &&
    muxAudioPrewarmEnabled() &&
    probeConcurrency > 1 &&
    !topVideoHasTargetLang
      ? new AbortController()
      : undefined;
  const prewarmSignal =
    prewarmController && options.signal
      ? AbortSignal.any([prewarmController.signal, options.signal])
      : prewarmController?.signal ?? options.signal;
  const prewarmInFlight = new Map<string, Promise<AudioTrackProbe>>();
  const prewarmResolved = new Map<string, AudioTrackProbe>();
  if (prewarmController && audioRanked.length > 0) {
    const firstVideoUrls = new Set(
      ranked
        .slice(0, probeConcurrency)
        .map((s) => s.url)
        .filter((u): u is string => Boolean(u))
    );
    const seenAudio = new Set<string>();
    const prewarmPool = audioRanked
      .filter((s) => {
        if (!s.url || firstVideoUrls.has(s.url) || seenAudio.has(s.url)) {
          return false;
        }
        if (
          !isPlausibleAudioCandidate(
            s,
            preferred,
            options.trustedAudioAddons ?? []
          )
        ) {
          return false;
        }
        seenAudio.add(s.url);
        return true;
      })
      .map((stream) => ({
        stream,
        priority: preferred.some((language) =>
          hasTargetLanguage(stream, language)
        )
          ? 2
          : isTrustedAudioAddon(stream, options.trustedAudioAddons ?? [])
            ? 1
            : 0,
      }))
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          compareScores(
            audioScore(
              a.stream,
              a.priority,
              options.filters,
              bestOfBoth,
              options.streamTypes,
              options.preferSmallestDonor === true
            ),
            audioScore(
              b.stream,
              b.priority,
              options.filters,
              bestOfBoth,
              options.streamTypes,
              options.preferSmallestDonor === true
            )
          )
      )
      .map(({ stream }) => stream);
    const prewarmCandidates: ParsedStream[] = [];
    const prewarmOrigins = new Set<string>();
    const isDeferredCandidateOrigin = (candidate: ParsedStream): boolean => {
      const origin = candidate.url ? probeOrigin(candidate.url) : null;
      return origin !== null && isProbeOriginDeferred('audio', origin);
    };
    // Respect both probe concurrency and max probe candidates so prewarm never
    // opens more audio donors than the configured cap.
    const prewarmLimit = Math.min(probeConcurrency, maxProbeCandidates);
    for (const deferredPass of [false, true] as const) {
      if (prewarmCandidates.length >= prewarmLimit) break;
      for (const candidate of prewarmPool) {
        if (prewarmCandidates.length >= prewarmLimit) break;
        if (isDeferredCandidateOrigin(candidate) !== deferredPass) continue;
        const origin = candidate.url ? probeOrigin(candidate.url) : null;
        if (origin && prewarmOrigins.has(origin)) continue;
        if (origin) prewarmOrigins.add(origin);
        prewarmCandidates.push(candidate);
      }
      if (prewarmCandidates.length < prewarmLimit) {
        const picked = new Set(prewarmCandidates);
        for (const candidate of prewarmPool) {
          if (prewarmCandidates.length >= prewarmLimit) break;
          if (picked.has(candidate)) continue;
          if (isDeferredCandidateOrigin(candidate) !== deferredPass) continue;
          prewarmCandidates.push(candidate);
        }
      }
    }
    for (const audio of prewarmCandidates) {
      const p = probeAudioTrackIndex(
        audio,
        preferred,
        undefined,
        options.trustedAudioAddons,
        prewarmSignal,
        opened,
        selectionDeadlineAt,
        options.filters,
        bestOfBoth,
        prefetchedMediaInfo
      );
      prewarmInFlight.set(audio.url!, p);
      p.then(
        (value) => {
          prewarmResolved.set(audio.url!, value);
        },
        () => {
          if (prewarmInFlight.get(audio.url!) === p) {
            prewarmInFlight.delete(audio.url!);
          }
        }
      );
    }
  }
  const abortPrewarm = () => {
    prewarmInFlight.clear();
    prewarmController?.abort();
  };
  const probeAudioTrack = (
    audio: ParsedStream,
    signal?: AbortSignal
  ): Promise<AudioTrackProbe> => {
    const existing =
      audio.url && !prewarmController?.signal.aborted
        ? prewarmInFlight.get(audio.url)
        : undefined;
    if (existing) {
      if (!signal) return existing;
      if (signal.aborted) {
        return Promise.reject(signal.reason ?? new Error('aborted'));
      }
      return new Promise<AudioTrackProbe>((resolve, reject) => {
        const onAbort = () => {
          signal.removeEventListener('abort', onAbort);
          reject(signal.reason ?? new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        existing.then(
          (value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
          },
          (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
          }
        );
      });
    }
    return probeAudioTrackIndex(
      audio,
      preferred,
      undefined,
      options.trustedAudioAddons,
      signal,
      opened,
      selectionDeadlineAt,
      options.filters,
      bestOfBoth,
      prefetchedMediaInfo
    );
  };
  try {
  let videoSelection: Awaited<ReturnType<typeof selectVideoWithProbe>>;
  if (bestOfBoth) {
    videoSelection = await selectVideoWithProbeBestOfBoth(
      ranked,
      options.filters,
      diag,
      options.signal,
      opened,
      selectionDeadlineAt,
      prefetchedMediaInfo,
      {
        minResolution: options.minResolution,
        maxResolution: options.maxResolution,
        preferredResolutions: options.preferredResolutions,
        maxSizeGb: options.maxSizeGb,
        maxBitrateMbps: options.maxBitrateMbps,
        streamTypes: options.streamTypes,
        videoSort: options.videoSort,
        probeConcurrency,
      }
    );
  } else {
    videoSelection = await selectVideoWithProbe(
      ranked,
      diag,
      options.signal,
      opened,
      videoGraceMs,
      Boolean(options.preserveVideoOrder),
      selectionDeadlineAt,
      prefetchedMediaInfo,
      probeConcurrency
    );
  }
  const {
    video,
    resolvedUrl: videoResolvedUrl,
    attempted: videoCandidatesAttempted,
    failures: videoFailures,
  } = videoSelection;
  if (!video) {
    diag.emit('no_video');
    logger.warn(
      {
        reason:
          videoFailures.length > 0 &&
          videoFailures.every((failure) => failure.reason === 'no_video_track')
            ? 'no_video_track'
            : 'all_candidates_failed',
        preferred,
        videoCandidatesAttempted,
        audioCandidatesAttempted: 0,
        videoFailures,
        audioFailures: [],
      },
      'selectMuxPairAsync: no mux pair'
    );
    return null;
  }

  if (attemptInfo) attemptInfo.videoUrl = video.url;
  // Video uses the global score; audio uses language relevance, then the
  // audio preferred tier, then that score.
  diag.video(video);
  // The duration-mismatch fallback below can swap in a same-resolution video;
  // audio stays fixed. Keep narrowed locals for the emitted pair.
  let selectedVideo: ParsedStream = video;
  let selectedVideoUrl = videoResolvedUrl;
  let videoDurationSec = streamDurationSeconds(video);

  // Reuse the PT-BR track already present in the winning video without opening
  // any external audio donor (probeMediaInfoCache was filled by the video probe).
  const videoInfo = video.url ? probeMediaInfoCache.get(video.url) : undefined;
  let videoFps = extractSourceVideoFps(videoInfo);
  if (
    !bestOfBoth &&
    videoInfo &&
    isPlausibleAudioCandidate(video, preferred, options.trustedAudioAddons ?? [])
  ) {
    const selfAudio = selectAudioTrack(
      videoInfo,
      preferred,
      isTrustedAudioAddon(video, options.trustedAudioAddons ?? [])
    );
    if (
      selfAudio.result.hasAudio &&
      selfAudio.result.index !== null &&
      selfAudio.result.language !== null &&
      !selfAudio.result.assumed
    ) {
      diag.selected(
        video,
        video,
        selfAudio.result.index,
        selfAudio.result.language
      );
      diag.emit('pair');
      const resolvedVideo =
        videoResolvedUrl && videoResolvedUrl !== video.url
          ? { ...video, url: videoResolvedUrl }
          : video;
      const selfAudioTranscode = resolveAudioTranscode(selfAudio.result.quality);
      const selfSecondaryAudio = options.includeOriginalAudio
        ? pickSecondaryOriginalAudio(
            video.url,
            selfAudio.result.language,
            selfAudio.result.index,
            true
          )
        : undefined;
      logger.debug(
        {
          videoUrl: muxSafeLogUrl(video.url!),
          videoFilename: video.filename,
          audioTrackIndex: selfAudio.result.index,
          audioLanguage: selfAudio.result.language,
        },
        'selectMuxPairAsync: winning video already has target audio, reusing'
      );
      const videoHeight = resolvedVideoHeight(video);
      const selfSnapshot = probeSnapshotForUrls(video.url, resolvedVideo.url);
      return {
        video: resolvedVideo,
        audio: resolvedVideo,
        audioTrackIndex: selfAudio.result.index,
        audioLanguage: selfAudio.result.language,
        ...(videoHeight !== undefined ? { videoHeight } : {}),
        ...(selfAudioTranscode ? { audioTranscode: selfAudioTranscode } : {}),
        ...(selfSecondaryAudio ? { secondaryAudio: selfSecondaryAudio } : {}),
        ...(selfSnapshot
          ? { videoSnapshot: selfSnapshot, audioSnapshot: selfSnapshot }
          : {}),
      };
    }
  }
  // Best-of-both: the winning video's own target track competes with external
  // donors; it only wins (and skips remux) when its confirmed quality is best.
  let selfAudioSeed: AudioTrackProbe | undefined;
  if (bestOfBoth && videoInfo) {
    const selfAudio = selectAudioTrack(
      videoInfo,
      preferred,
      isTrustedAudioAddon(video, options.trustedAudioAddons ?? []),
      true,
      options.filters,
      video
    );
    const selfQuality = selfAudio.result.quality;
    if (
      selfAudio.result.hasAudio &&
      selfAudio.result.index !== null &&
      selfAudio.result.language !== null &&
      !selfAudio.result.assumed &&
      (selfQuality?.copyCompatible !== false ||
        isTranscodableAudioCodec(selfQuality?.codec)) &&
      matchesMergeStreamTypes(video, options.streamTypes) &&
      matchesMergeAddonAllowList(video, options.audioAddons) &&
      passesAudioTrackFilters(video, selfQuality, options.filters)
    ) {
      selfAudioSeed = {
        ...selfAudio.result,
        ...(videoResolvedUrl && videoResolvedUrl !== video.url
          ? { resolvedUrl: videoResolvedUrl }
          : {}),
        ...(selfAudio.result.duration === undefined &&
        videoDurationSec !== undefined
          ? { duration: videoDurationSec }
          : {}),
        ...(selfAudio.result.sourceFps === undefined &&
        videoFps !== undefined
          ? { sourceFps: videoFps }
          : {}),
      };
    }
  }

  const hasAudioLanguageHint = (stream: ParsedStream): boolean => {
    const langs = stream.parsedFile?.languages ?? [];
    if (langs.some((l) => /\b(multi|dual)\b/i.test(l))) return true;
    const text = [
      stream.filename,
      stream.originalName,
      stream.originalDescription,
    ]
      .filter(Boolean)
      .join(' ');
    return /\b(multi|dual|dublado|dub|pt[-_. ]?br|portugu[eê]s)\b/i.test(text);
  };
  const isForeignSingleLanguageAudio = (
    stream: ParsedStream,
    targets: string[] = []
  ): boolean => {
    const fn = [stream.filename, stream.originalName].filter(Boolean).join(' ');
    if (
      /\b(multi|dual|pt[-_. ]?br|ptbrdubaudio|portugu[eê]s|portuguese|dublado)\b/i.test(
        fn
      )
    ) {
      return false;
    }
    if (targets.some((target) => hasTargetLanguage(stream, target))) {
      return false;
    }
    const match = fn.match(
      /\b(russian|russiandubaudio|spanish|esladubaudio|hindi|french|german|italian|japanese|korean|arabic|turkish|polish)\b/i
    );
    if (!match) return false;
    const tokenLanguage = normaliseLanguage(match[1])?.toLowerCase();
    return !targets.some(
      (target) =>
        normaliseLanguage(target)?.toLowerCase() === tokenLanguage
    );
  };
  const pairingRejectReasons: Record<string, number> = {};
  const pairingRejectedSamples: Array<{ filename: string; reason: string }> = [];
  let pairingRejectedAudios = 0;
  const scoredAudio = audioRanked
    .filter(
      (s) =>
        s !== video &&
        !!s.url &&
        !isForeignSingleLanguageAudio(s, preferred)
    )
    .filter((s) => {
      const reason = pairingConflictReason(video, s, {
        titles: options.titles,
      });
      if (reason) {
        pairingRejectedAudios += 1;
        pairingRejectReasons[reason] =
          (pairingRejectReasons[reason] ?? 0) + 1;
        if (pairingRejectedSamples.length < 10) {
          pairingRejectedSamples.push({
            filename: s.filename ?? 'unknown',
            reason,
          });
        }
        return false;
      }
      return true;
    })
    .map((stream) => ({
      stream,
      priority: preferred.some((language) =>
        hasTargetLanguage(stream, language)
      )
        ? 2
        : isTrustedAudioAddon(stream, options.trustedAudioAddons ?? [])
          ? 1
          : 0,
    }));
  if (pairingRejectedAudios > 0) {
    logger.info(
      {
        videoFilename: video.filename,
        audioCandidates: audioRanked.length,
        pairingRejectedAudios,
        pairingRejectReasons,
        pairingRejectedSamples,
      },
      'selectMuxPairAsync: audio candidates rejected by pairing guards'
    );
  }
  const hasAnySignal =
    (options.trustedAudioAddons?.length ?? 0) > 0 ||
    scoredAudio.some(
      ({ stream, priority }) => priority >= 1 || hasAudioLanguageHint(stream)
    );
  const audioPool = scoredAudio
    .filter(({ stream, priority }) => {
      if (priority >= 1 || hasAudioLanguageHint(stream)) return true;
      // If trusted audio addons are configured or any target-language/multi/dual
      // candidate exists, never waste probes on unlabelled foreign video files.
      if (hasAnySignal) return false;
      // In large real-world pools without any target-language signal, skip
      // foreign/unlabelled video files instead of probing 9 English releases.
      if (scoredAudio.length > 2) return false;
      return true;
    })
    .map(({ stream, priority }) => {
      const prewarmed = stream.url ? prewarmResolved.get(stream.url) : undefined;
      const prewarmHit = Boolean(
        prewarmed &&
        prewarmed.hasAudio &&
        prewarmed.index !== null &&
        prewarmed.language !== null
      );
      const knownDur = prewarmed?.duration ?? streamDurationSeconds(stream);
      const hardMismatch =
        exceedsAudioDurationLimit(
          knownDur,
          videoDurationSec,
          Boolean(prewarmed?.assumed)
        ) !== null;
      const fpsIncompatible = hasIncompatibleFrameRate(
        videoFps,
        prewarmed?.sourceFps,
        videoDurationSec,
        knownDur
      );
      const preferredTarget = options.preferredAudioDurationSec;
      const preferredBucket =
        preferredTarget === undefined
          ? 0
          : knownDur === undefined
            ? 1
            : Math.abs(knownDur - preferredTarget) <=
                DURATION_MATCH_TOLERANCE_S
              ? 0
              : 2;
      const suspiciousGap =
        knownDur !== undefined &&
        videoDurationSec !== undefined &&
        videoDurationSec > 0 &&
        Math.abs(knownDur - videoDurationSec) > SUSPICIOUS_SYNC_GAP_S;
      return {
        stream,
        priority,
        suspiciousGap,
        prewarmReady: prewarmHit && !hardMismatch,
        hardMismatch,
        fpsIncompatible,
        preferredBucket,
        closeness: durationCloseness(knownDur, videoDurationSec),
        score: audioScore(
          stream,
          prewarmHit ? Math.max(priority, 2) + 1 : priority,
          options.filters,
          bestOfBoth,
          options.streamTypes,
          options.preferSmallestDonor === true
        ),
      };
    })
    .sort((a, b) => {
      if (a.fpsIncompatible !== b.fpsIncompatible) {
        return Number(a.fpsIncompatible) - Number(b.fpsIncompatible);
      }
      if (a.preferredBucket !== b.preferredBucket) {
        return a.preferredBucket - b.preferredBucket;
      }
      if (a.hardMismatch !== b.hardMismatch) {
        return Number(a.hardMismatch) - Number(b.hardMismatch);
      }
      // Never demote an already prewarm-confirmed donor within the valid sync
      // window below unprobed candidates just because its duration differs >2s.
      if (a.prewarmReady !== b.prewarmReady) {
        return Number(b.prewarmReady) - Number(a.prewarmReady);
      }
      // Keep non-suspicious (<=15s or unknown duration) donors ahead of
      // suspicious (>15s) donors so risky cuts are not probed first.
      if (a.suspiciousGap !== b.suspiciousGap) {
        return Number(a.suspiciousGap) - Number(b.suspiciousGap);
      }
      // Keep explicit target-language / trusted-addon candidates ahead of
      // unlabelled MULTi files, then rank by quality/preferred filters and use
      // duration closeness (<=2s > unknown > 2-15s) as the tiebreaker.
      if (a.priority !== b.priority) {
        return b.priority - a.priority;
      }
      return (
        compareScores(a.score, b.score) ||
        a.closeness.tier - b.closeness.tier ||
        (a.closeness.tier === 2 && b.closeness.tier === 2
          ? a.closeness.diff - b.closeness.diff
          : 0)
      );
    })
    .map(({ stream }) => stream);
  let audioRemaining = audioPool;
  let audioCandidatesAttempted = 0;
  const audioFailures: CandidateFailure[] = [];
  const audioCircuit = new ProbeOriginCircuit('audio');
  const recordedAudioCircuit = new Set<ParsedStream>();
  const recordAudioCircuitOnce = (audio: ParsedStream, reason: string | null) => {
    if (recordedAudioCircuit.has(audio)) return;
    recordedAudioCircuit.add(audio);
    audioCircuit.record(audio, reason);
  };
  const confirmedAudios: Array<{ audio: ParsedStream; probe: AudioTrackProbe }> = [];
  /** Target-language donors rejected only by duration for the current video. */
  const durationMismatchAudios: Array<{ audio: ParsedStream; probe: AudioTrackProbe; diff: number }> = [];
  const palFallbackAudios: Array<{ audio: ParsedStream; probe: AudioTrackProbe; tempoRatio: number }> = [];

  const audioChannelQuality = (s: ParsedStream): number => audioChannelsRank(s);

  // Sliding-window audio pool: keep up to AIOMUX_PROBE_CONCURRENCY in flight, never
  // more than MAX_AUDIO_INFLIGHT_PER_ORIGIN per origin. When a candidate fails,
  // advance immediately.
  const inFlight = new Map<ParsedStream, Promise<void>>();
  const inFlightOrigins = new Map<string, number>();
  const inFlightControllers = new Map<ParsedStream, AbortController>();
  /** Candidates aborted only because another audio winner settled; never strike them. */
  const abortedForWinner = new Set<ParsedStream>();
  const results = new Map<ParsedStream, PromiseSettledResult<AudioTrackProbe>>();
  const confirmed: ParsedStream[] = [];
  let settledWinner: ParsedStream | null = null;
  let qualityGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let resolvePool!: () => void;
  const poolNotify = () => { try { resolvePool(); } catch { /* noop */ } };
  let poolWait = new Promise<void>((r) => { resolvePool = r; });
  const resetPoolWait = () => { poolWait = new Promise<void>((r) => { resolvePool = r; }); };
  const abortInFlightExcept = (keep?: ParsedStream | null) => {
    for (const [s, c] of inFlightControllers.entries()) {
      if (keep && s === keep) continue;
      if (!results.has(s)) abortedForWinner.add(s);
      try { c.abort(); } catch { /* noop */ }
    }
  };

  const originOf = (s: ParsedStream) => (s.url ? probeOrigin(s.url) : null);
  const canStart = (s: ParsedStream) => {
    const o = originOf(s);
    if (!o) return true;
    return (inFlightOrigins.get(o) ?? 0) < MAX_AUDIO_INFLIGHT_PER_ORIGIN;
  };
  const incOrigin = (s: ParsedStream) => { const o = originOf(s); if (o) inFlightOrigins.set(o, (inFlightOrigins.get(o) ?? 0) + 1); };
  const decOrigin = (s: ParsedStream) => { const o = originOf(s); if (o) inFlightOrigins.set(o, Math.max(0, (inFlightOrigins.get(o) ?? 1) - 1)); };

  const probeQualityOf = (
    stream: ParsedStream
  ): AudioTrackQuality | undefined => {
    const settled = results.get(stream);
    return settled?.status === 'fulfilled' ? settled.value.quality : undefined;
  };

  // Delivery tier: keep 5.1+ copy-compatible first (0% CPU + surround), allow
  // 5.1+ transcode (DTS/DTS-HD MA/TrueHD -> EAC3 5.1) ahead of stereo copy,
  // and keep stereo copy ahead of stereo transcode.
  const audioDeliveryTier = (q: AudioTrackQuality | undefined): number => {
    const isSurround = (q?.channels ?? 0) >= 6;
    const isCopy = q?.copyCompatible !== false;
    if (isSurround && isCopy) return 0;
    if (isSurround && !isCopy) return 1;
    if (!isSurround && isCopy) return 2;
    return 3;
  };

  const pickBestConfirmed = (): ParsedStream | null => {
    if (confirmed.length === 0) return null;
    return [...confirmed].sort((a, b) => {
      const resA = results.get(a);
      const resB = results.get(b);
      const durA = resA?.status === 'fulfilled' ? (resA.value.duration ?? streamDurationSeconds(a)) : streamDurationSeconds(a);
      const durB = resB?.status === 'fulfilled' ? (resB.value.duration ?? streamDurationSeconds(b)) : streamDurationSeconds(b);
      const cA = durationCloseness(durA, videoDurationSec);
      const cB = durationCloseness(durB, videoDurationSec);
      const tierA = audioDeliveryTier(probeQualityOf(a));
      const tierB = audioDeliveryTier(probeQualityOf(b));
      if (bestOfBoth) {
        const assumedA = probeQualityOf(a)?.assumed ? 1 : 0;
        const assumedB = probeQualityOf(b)?.assumed ? 1 : 0;
        return (
          tierA - tierB ||
          assumedA - assumedB ||
          cA.tier - cB.tier ||
          compareScores(
            audioTrackScoreVector(
              a,
              probeQualityOf(a),
              options.filters,
              options.streamTypes
            ),
            audioTrackScoreVector(
              b,
              probeQualityOf(b),
              options.filters,
              options.streamTypes
            )
          ) ||
          cA.diff - cB.diff ||
          (a === video ? 0 : 1) - (b === video ? 0 : 1) ||
          audioRanked.indexOf(a) - audioRanked.indexOf(b)
        );
      }
      const qA = audioChannelQuality(a);
      const qB = audioChannelQuality(b);
      return (
        tierA - tierB ||
        cA.tier - cB.tier ||
        cA.diff - cB.diff ||
        qB - qA ||
        audioRanked.indexOf(a) - audioRanked.indexOf(b)
      );
    })[0]!;
  };

  const maybeResolveOnQualityGrace = () => {
    if (settledWinner || qualityGraceTimer) return;
    const budgetLeft = remainingWaitBudgetMs();
    const settleNow = (choice: ParsedStream) => {
      settledWinner = choice;
      abortInFlightExcept(choice);
      poolNotify();
    };
    const scheduleGrace = (delayMs: number) => {
      if (qualityGraceTimer) return;
      qualityGraceTimer = setTimeout(() => {
        qualityGraceTimer = undefined;
        if (settledWinner) return;
        const b = pickBestConfirmed();
        if (b) { settledWinner = b; abortInFlightExcept(b); poolNotify(); }
      }, delayMs);
      (qualityGraceTimer as any).unref?.();
    };
    if (bestOfBoth) {
      const delayFor = (baseMs: number, reserveMs: number) =>
        budgetLeft !== undefined
          ? Math.min(baseMs, Math.max(150, budgetLeft - reserveMs))
          : baseMs;
      const best = pickBestConfirmed();
      if (!best) return;
      const moreCandidates = audioPool.some(
        (s) => s !== best && !results.has(s)
      );
      if (moreCandidates && !(budgetLeft !== undefined && budgetLeft <= 1_000)) {
        scheduleGrace(delayFor(AUDIO_BEST_OF_BOTH_GRACE_MS, 1_000));
        return;
      }
      settleNow(best);
      return;
    }
    const best = pickBestConfirmed();
    if (!best) return;
    const bestRes = results.get(best);
    const bestDur = bestRes?.status === 'fulfilled' ? (bestRes.value.duration ?? streamDurationSeconds(best)) : streamDurationSeconds(best);
    const bestClose = durationCloseness(bestDur, videoDurationSec);
    if (bestClose.tier > 1) {
      if (budgetLeft !== undefined && budgetLeft <= 2_500) {
        settleNow(best);
        return;
      }
      const delayMs =
        budgetLeft !== undefined
          ? Math.min(AUDIO_DURATION_GRACE_MS, Math.max(200, budgetLeft - 1_500))
          : AUDIO_DURATION_GRACE_MS;
      // Give in-flight siblings AUDIO_DURATION_GRACE_MS to produce an exact
      // <=2s match, then settle on the best confirmed candidate instead of
      // exhausting all 9 candidates.
      scheduleGrace(delayMs);
      return;
    }
    const bestQ = audioChannelQuality(best);
    const higherInFlight = [...inFlight.keys()].some((s) => audioChannelQuality(s) > Math.max(bestQ, 0));
    if (bestQ > 0 && bestQ <= 2 && higherInFlight) {
      if (budgetLeft !== undefined && budgetLeft <= 2_500) {
        settleNow(best);
        return;
      }
      const delayMs =
        budgetLeft !== undefined
          ? Math.min(AUDIO_QUALITY_GRACE_MS, Math.max(200, budgetLeft - 1_500))
          : AUDIO_QUALITY_GRACE_MS;
      scheduleGrace(delayMs);
      return;
    }
    // If nothing higher in flight, or best is already good quality, accept now.
    settleNow(best);
  };

  const startOne = (audio: ParsedStream) => {
    if (inFlight.has(audio)) return;
    audioCandidatesAttempted += 1;
    diag.add(audio, 'audio', audioRanked.indexOf(audio) + 1);
    incOrigin(audio);
    const controller = new AbortController();
    inFlightControllers.set(audio, controller);
    const onParentAbort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) onParentAbort();
    else options.signal?.addEventListener('abort', onParentAbort, { once: true });
    const timeout = setTimeout(
      () => controller.abort(new Error('audio_candidate_timeout')),
      clampTimeoutToDeadline(AUDIO_CANDIDATE_TIMEOUT_MS, selectionDeadlineAt)
    );
    (timeout as any).unref?.();
    const probing = probeAudioTrack(audio, controller.signal);
    const wrapped = probing.then(
      (value) => {
        results.set(audio, { status: 'fulfilled', value });
        recordAudioCircuitOnce(audio, value.hasAudio ? null : 'no_audio_track');
        if (value.hasAudio && (value.index !== null || value.assumed)) {
          const audioDur = value.duration ?? streamDurationSeconds(audio);
          const fpsBad = hasIncompatibleFrameRate(
            videoFps,
            value.sourceFps,
            videoDurationSec,
            audioDur
          );
          if (!fpsBad) {
            const limitDiff = exceedsAudioDurationLimit(audioDur, videoDurationSec, Boolean(value.assumed));
            const incompatible =
              bestOfBoth &&
              value.quality?.copyCompatible === false &&
              !isTranscodableAudioCodec(value.quality.codec);
            const filterMismatch =
              bestOfBoth &&
              !passesAudioTrackFilters(audio, value.quality, options.filters);
            if (incompatible || filterMismatch) {
              recordAudioCircuitOnce(audio, null);
            } else if (limitDiff === null) {
              confirmed.push(audio);
              confirmedAudios.push({ audio, probe: value });
              maybeResolveOnQualityGrace();
            } else if (audioDur !== undefined && !incompatible) {
              // Keep duration-mismatched donors to detect an audio consensus
              // cluster and retry with a video that matches it.
              durationMismatchAudios.push({ audio, probe: value, diff: limitDiff });
            }
          } else {
            const incompatible =
              value.quality?.copyCompatible === false &&
              !isTranscodableAudioCodec(value.quality.codec);
            const filterMismatch =
              bestOfBoth &&
              !passesAudioTrackFilters(audio, value.quality, options.filters);
            const tempoRatio =
              !incompatible && !filterMismatch
                ? resolvePalNtscTempoRatio(
                    videoFps,
                    value.sourceFps,
                    videoDurationSec,
                    audioDur
                  )
                : undefined;
            if (tempoRatio !== undefined && value.index !== null && value.language !== null) {
              palFallbackAudios.push({ audio, probe: value, tempoRatio });
            }
          }
        }
      },
      (reason) => {
        results.set(audio, { status: 'rejected', reason });
        // Do not strike an origin that was merely aborted because a winner
        // settled or the whole selection hit its global deadline.
        if (!settledWinner && !abortedForWinner.has(audio) && !options.signal?.aborted) {
          const kind =
            reason instanceof AudioTrackProbeError ? reason.reason : 'probe_failed';
          recordAudioCircuitOnce(audio, kind);
        }
      }
    ).finally(() => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onParentAbort);
      inFlight.delete(audio);
      inFlightControllers.delete(audio);
      decOrigin(audio);
      // Advance immediately past a slow/failed candidate.
      poolNotify();
      if (bestOfBoth && !settledWinner) maybeResolveOnQualityGrace();
    });
    inFlight.set(audio, wrapped);
  };

  const tryFill = () => {
    const maxProbeCandidates = muxMaxProbeCandidates();
    while (inFlight.size < probeConcurrency && audioCandidatesAttempted < maxProbeCandidates) {
      const isDeferredAudio = (s: ParsedStream) => {
        const o = s.url ? probeOrigin(s.url) : null;
        return o !== null && isProbeOriginDeferred('audio', o);
      };
      const next = audioRemaining.find((s) => !inFlight.has(s) && !results.has(s) && canStart(s) && !isDeferredAudio(s) && !audioCircuit.wouldExceedStrikeCap(s));
      const nextRelaxed = next ?? audioRemaining.find((s) => !inFlight.has(s) && !results.has(s) && canStart(s) && !isDeferredAudio(s));
      // Fail-open only when no non-deferred candidate remains at all (including in-flight ones).
      const hasNonDeferredRemaining =
        audioRemaining.some((s) => !results.has(s) && !isDeferredAudio(s)) ||
        [...inFlight.keys()].some((s) => !isDeferredAudio(s));
      const pick = nextRelaxed ?? (hasNonDeferredRemaining ? undefined : audioRemaining.find((s) => !inFlight.has(s) && !results.has(s) && canStart(s)));
      if (!pick) break;
      // Remove from remaining so we don't pick again.
      audioRemaining = audioRemaining.filter((s) => s !== pick);
      startOne(pick);
    }
  };

  if (selfAudioSeed) {
    results.set(video, { status: 'fulfilled', value: selfAudioSeed });
    confirmed.push(video);
    confirmedAudios.push({ audio: video, probe: selfAudioSeed });
  }

  tryFill();
  if (selfAudioSeed) maybeResolveOnQualityGrace();
  while (inFlight.size > 0 && !settledWinner) {
    throwIfSelectionAborted(options.signal, diag);
    if (inFlight.size === 0) break;
    await Promise.race([poolWait, ...[...inFlight.values()]]);
    resetPoolWait();
    // If a failure freed a slot, fill immediately.
    if (!settledWinner) tryFill();
    // If nothing can be started but some are in flight, keep waiting.
    if (!settledWinner && inFlight.size === 0 && audioRemaining.length > 0) tryFill();
  }
  if (qualityGraceTimer) { clearTimeout(qualityGraceTimer); qualityGraceTimer = undefined; }

  // Once a winner is settled, abort prewarm and bound draining discarded probes so a slow/hung origin cannot stall selection.
  if (settledWinner) {
    abortPrewarm();
    if (inFlight.size > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...inFlight.values()]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, 150);
          (drainTimer as any).unref?.();
        }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
    }
  } else {
    await Promise.allSettled([...inFlight.values()]);
  }
  throwIfSelectionAborted(options.signal, diag);

  let winner = settledWinner ?? pickBestConfirmed();

  // A confirmed target-language audio can mismatch only the *first* confirmed
  // video while a sibling of the same resolution matches it. Swap the video
  // (never the audio) before the pair is pinned/emitted, using already opened
  // candidates and cached durations so the selection budget is not spent on a
  // second probe round. Exhaustion leaves the normal chunk-42 pending path.
  const maybeSwapVideoForAudioDuration = () => {
    if (!winner) {
      // A duration-mismatched donor never becomes a winner; use the closest
      // mismatch only so this pass records its rejection and can try a swap.
      const mismatch = [...durationMismatchAudios]
        .filter((candidate) => candidate.probe.index !== null && candidate.probe.language !== null)
        .sort((a, b) => a.diff - b.diff)[0];
      if (!mismatch) return;
      winner = mismatch.audio;
    }
    const settled = results.get(winner);
    if (settled?.status !== 'fulfilled') return;
    const audioSec = settled.value.duration ?? streamDurationSeconds(winner);
    if (audioSec === undefined || videoDurationSec === undefined) return;
    const assumed = Boolean(settled.value.assumed);
    const hardMismatch = exceedsAudioDurationLimit(audioSec, videoDurationSec, assumed) !== null;
    const softMismatch = !hardMismatch && Math.abs(audioSec - videoDurationSec) > DURATION_MATCH_TOLERANCE_S;
    if (!hardMismatch && !softMismatch) return;
    const resolutionOf = (stream: ParsedStream) =>
      (stream.url ? probeResolutionCache.get(stream.url) : undefined) ??
      namedResolution(stream);
    const selectedResolution = resolutionOf(selectedVideo);
    if (!selectedResolution || selectedResolution <= 0) return;
    const selectedIndex = ranked.indexOf(selectedVideo);
    let swapped = false;
    const resolvedFallbackSort = resolveMuxVideoSort(
      options.videoSort,
      options.filters,
      options.streamTypes,
      options.preferredResolutions
    );
    const alternates = ranked
      .map((stream, index) => ({ stream, index }))
      .filter(
        ({ stream, index }) =>
          stream !== selectedVideo &&
          !!stream.url &&
          index > selectedIndex &&
          resolutionOf(stream) === selectedResolution &&
          opened.has(stream.url) &&
          streamDurationSeconds(stream) !== undefined
      )
      .map(({ stream, index }) => {
        const durationSec = streamDurationSeconds(stream)!;
        const sortView = resolvedFallbackSort
          ? (() => {
              const probedInfo = stream.url
                ? probeMediaInfoCache.get(stream.url)
                : undefined;
              const probedTrack = probedInfo
                ? pickVideoTrack(probedInfo)
                : undefined;
              const realBitrate = realVideoBitrate(stream);
              const realSize = stream.url
                ? probeFileSizeCache.get(stream.url)
                : undefined;
              const realHeight =
                (stream.url ? probeResolutionCache.get(stream.url) : undefined) ??
                resolutionOf(stream);
              return withAscUnknownFloor(
                {
                  ...stream,
                  parsedFile: {
                    ...(stream.parsedFile ?? {}),
                    resolution: probedResolutionBucket(
                      realHeight,
                      probedTrack?.width
                    ),
                  } as ParsedStream['parsedFile'],
                  bitrate: realBitrate > 0 ? realBitrate : stream.bitrate,
                  ...(realSize && realSize > 0 ? { size: realSize } : {}),
                },
                resolvedFallbackSort.criteria
              );
            })()
          : stream;
        return {
          stream,
          sortView,
          index,
          durationSec,
          diff: Math.abs(durationSec - audioSec),
        };
      })
      .filter(({ durationSec, diff }) =>
        softMismatch
          ? diff <= DURATION_MATCH_TOLERANCE_S
          : exceedsAudioDurationLimit(audioSec, durationSec, assumed) === null
      )
      .sort((a, b) => {
        const realScore = (stream: ParsedStream) =>
          bestOfBothVideoActualScore(
            stream,
            (stream.url ? probeResolutionCache.get(stream.url) : undefined) ??
              resolutionOf(stream),
            options.filters,
            options.streamTypes
          );
        return (
          a.diff - b.diff ||
          (resolvedFallbackSort
            ? resolvedFallbackSort.sorter.compareStreamsByCriteria(
                a.sortView,
                b.sortView,
                resolvedFallbackSort.criteria
              )
            : 0) ||
          (bestOfBoth
            ? compareScores(realScore(a.stream), realScore(b.stream))
            : 0) ||
          a.index - b.index ||
          (a.stream.size ?? 0) - (b.stream.size ?? 0)
        );
      })
      .slice(0, SAME_RES_VIDEO_FALLBACK_LIMIT);
    for (const alternate of alternates) {
      const resolved = alternate.stream.url
        ? probeSnapshots.get(alternate.stream.url)?.resolvedUrl
        : undefined;
      logger.warn(
        {
          reason: 'duration_mismatch_video_fallback',
          filename: alternate.stream.filename,
          url: muxSafeLogUrl(alternate.stream.url!),
          audioDurationSec: Math.round(audioSec * 100) / 100,
          previousVideoDurationSec: Math.round(videoDurationSec * 100) / 100,
          candidateDurationSec: Math.round(alternate.durationSec * 100) / 100,
        },
        'selectMuxPairAsync: switching video to same-resolution duration match'
      );
      selectedVideo = alternate.stream;
      selectedVideoUrl = resolved;
      if (attemptInfo) attemptInfo.videoUrl = alternate.stream.url;
      videoDurationSec = alternate.durationSec;
      videoFps = alternate.stream.url
        ? extractSourceVideoFps(probeMediaInfoCache.get(alternate.stream.url))
        : undefined;
      diag.video(alternate.stream);
      swapped = true;
      break;
    }
    if (!swapped && hardMismatch) {
      logger.warn(
        {
          reason: 'duration_mismatch_video_fallback_exhausted',
          selectedResolution,
          attempted: alternates.length,
        },
        'selectMuxPairAsync: no same-resolution video matches the audio duration'
      );
    }
  };
  maybeSwapVideoForAudioDuration();

  const handleCandidate = (audio: ParsedStream): {
    accepted: boolean;
    backupAudios?: MuxAudioSource[];
    audioTrack?: MuxAudioTrackDetails;
  } => {
    const settled = results.get(audio);
    if (!settled) return { accepted: false };
    if (settled.status === 'rejected') {
      const reason = settled.reason instanceof AudioTrackProbeError ? settled.reason.reason : 'probe_failed';
      recordAudioCircuitOnce(audio, reason);
      audioFailures.push({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), reason, kind: reason });
      diag.audio(audio, undefined);
      logger.warn({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), reason }, 'selectMuxPairAsync: audio candidate rejected');
      return { accepted: false };
    }
    const audioTrack = settled.value;
    if (!audioTrack.hasAudio) {
      recordAudioCircuitOnce(audio, 'no_audio_track');
      audioFailures.push({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), reason: 'no_audio_track' });
      diag.audio(audio, audioTrack);
      logger.warn({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), reason: 'no_audio_track' }, 'selectMuxPairAsync: audio candidate rejected');
      return { accepted: false };
    }
    if (audioTrack.index === null || audioTrack.language === null) {
      recordAudioCircuitOnce(audio, null);
      audioFailures.push({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), reason: 'no_matching_language' });
      diag.audio(audio, audioTrack);
      logger.warn({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), preferred, reason: 'no_matching_language' }, 'selectMuxPairAsync: audio candidate rejected');
      return { accepted: false };
    }
    if (
      bestOfBoth &&
      audioTrack.quality &&
      !audioTrack.quality.copyCompatible &&
      !isTranscodableAudioCodec(audioTrack.quality.codec)
    ) {
      recordAudioCircuitOnce(audio, null);
      audioFailures.push({
        filename: audio.filename,
        url: muxSafeLogUrl(audio.url!),
        reason: 'incompatible_audio_codec',
      });
      diag.audio(audio, audioTrack, 'incompatible_audio_codec');
      logger.warn(
        {
          filename: audio.filename,
          url: muxSafeLogUrl(audio.url!),
          codec: audioTrack.quality.codec,
          reason: 'incompatible_audio_codec',
        },
        'selectMuxPairAsync: audio codec cannot be copied into HLS/TS'
      );
      return { accepted: false };
    }
    const audioDurationSec = audioTrack.duration ?? streamDurationSeconds(audio);
    if (
      hasIncompatibleFrameRate(
        videoFps,
        audioTrack.sourceFps,
        videoDurationSec,
        audioDurationSec
      )
    ) {
      recordAudioCircuitOnce(audio, null);
      audioFailures.push({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), reason: 'fps_mismatch' });
      diag.audio(audio, audioTrack, 'fps_mismatch');
      logger.warn(
        {
          filename: audio.filename,
          url: muxSafeLogUrl(audio.url!),
          videoFps: videoFps !== undefined ? Math.round(videoFps * 1000) / 1000 : undefined,
          audioSourceFps:
            audioTrack.sourceFps !== undefined
              ? Math.round(audioTrack.sourceFps * 1000) / 1000
              : undefined,
          reason: 'fps_mismatch',
        },
        'selectMuxPairAsync: audio candidate rejected due to PAL/NTSC framerate mismatch'
      );
      return { accepted: false };
    }
    const durationDiff = exceedsAudioDurationLimit(audioDurationSec, videoDurationSec, Boolean(audioTrack.assumed));
    if (durationDiff !== null) {
      recordAudioCircuitOnce(audio, null);
      audioFailures.push({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), reason: 'duration_mismatch' });
      diag.audio(audio, audioTrack, 'duration_mismatch');
      logger.warn({ filename: audio.filename, url: muxSafeLogUrl(audio.url!), videoDurationSec: videoDurationSec !== undefined ? Math.round(videoDurationSec * 100) / 100 : undefined, audioDurationSec: audioDurationSec !== undefined ? Math.round(audioDurationSec * 100) / 100 : undefined, durationDiffSec: Math.round(durationDiff * 100) / 100, assumedUnlabelled: Boolean(audioTrack.assumed), reason: 'duration_mismatch' }, 'selectMuxPairAsync: audio candidate rejected');
      return { accepted: false };
    }
    if (
      bestOfBoth &&
      !passesAudioTrackFilters(audio, audioTrack.quality, options.filters)
    ) {
      recordAudioCircuitOnce(audio, null);
      audioFailures.push({
        filename: audio.filename,
        url: muxSafeLogUrl(audio.url!),
        reason: 'audio_filter_mismatch',
      });
      diag.audio(audio, audioTrack, 'audio_filter_mismatch');
      logger.warn(
        {
          filename: audio.filename,
          url: muxSafeLogUrl(audio.url!),
          reason: 'audio_filter_mismatch',
        },
        'selectMuxPairAsync: audio candidate rejected by preset filters'
      );
      return { accepted: false };
    }
    recordAudioCircuitOnce(audio, null);
    diag.audio(audio, audioTrack);
    diag.selected(selectedVideo, audio, audioTrack.index, audioTrack.language);
    diag.emit('pair');
    const details = audioTrackDetails(audioTrack.quality);
    const backupAudios = collectBackupAudios(audio.url!, confirmedAudios, videoDurationSec);
    logger.debug({ videoUrl: muxSafeLogUrl(selectedVideo.url!), videoFilename: selectedVideo.filename, audioUrl: muxSafeLogUrl(audio.url!), audioFilename: audio.filename, audioTrackIndex: audioTrack.index, audioLanguage: audioTrack.language, audioTrackLanguages: audioTrack.languages, audioDiagnostic: audioTrack.assumed ? 'assumed_unlabelled' : 'confirmed', ...(details ? { audioCodec: details.codec, audioChannels: details.channelLabel, audioAtmos: details.atmos } : {}), ...(videoDurationSec !== undefined ? { videoDurationSec: Math.round(videoDurationSec * 100) / 100 } : {}), ...(audioDurationSec !== undefined ? { audioDurationSec: Math.round(audioDurationSec * 100) / 100 } : {}), ...(videoDurationSec !== undefined && audioDurationSec !== undefined ? { durationDiffSec: Math.round(Math.abs(videoDurationSec - audioDurationSec) * 100) / 100 } : {}), backupAudiosCount: backupAudios.length }, 'selectMuxPairAsync: mux pair selected: video + audio track');
    return {
      accepted: true,
      backupAudios,
      ...(details ? { audioTrack: details } : {}),
    };
  };

  if (winner) {
    // Mark non-winner results for diag and record circuit outcomes so deferral
    // persists across selections even when another candidate wins this one.
    for (const [audio, result] of results.entries()) {
      if (audio === winner) continue;
      const probe = result.status === 'fulfilled' ? result.value : undefined;
      const probeDur = probe ? probe.duration ?? streamDurationSeconds(audio) : undefined;
      const statusOverride =
        probe && probe.hasAudio && probe.index !== null && probe.language !== null
          ? hasIncompatibleFrameRate(videoFps, probe.sourceFps, videoDurationSec, probeDur)
            ? 'fps_mismatch'
            : exceedsAudioDurationLimit(probeDur, videoDurationSec, Boolean(probe.assumed)) !== null
              ? 'duration_mismatch'
              : undefined
          : undefined;
      diag.audio(audio, probe, statusOverride);
      if (result.status === 'rejected') {
        if (!abortedForWinner.has(audio) && !options.signal?.aborted) {
          const reason = result.reason instanceof AudioTrackProbeError ? result.reason.reason : 'probe_failed';
          recordAudioCircuitOnce(audio, reason);
        }
      } else if (probe) {
        if (!probe.hasAudio) recordAudioCircuitOnce(audio, 'no_audio_track');
        else recordAudioCircuitOnce(audio, null);
      }
    }
    const outcome = handleCandidate(winner);
    if (outcome.accepted) {
      const settled = results.get(winner)!;
      const audioTrack = (settled as PromiseFulfilledResult<AudioTrackProbe>).value;
      // If the audio addon redirected to an ephemeral signed URL (e.g. duckdns token),
      // keep the original addon URL as first backup so playback can re-resolve on 400/403.
      const audioDurationSec = audioTrack.duration ?? streamDurationSeconds(winner);
      const winnerQuality = audioSourceQuality(audioTrack.quality);
      const winnerSnapshot = probeSnapshotForUrls(
        winner.url,
        audioTrack.resolvedUrl
      );
      const selectedVideoSnapshot = probeSnapshotForUrls(
        selectedVideo.url,
        selectedVideoUrl
      );
      const originalAudioBackup: MuxAudioSource[] =
        audioTrack.resolvedUrl && audioTrack.resolvedUrl !== winner.url && winner.url
          ? [{
              url: winner.url,
              headers: winner.requestHeaders ?? winner.responseHeaders,
              trackIndex: audioTrack.index!,
              ...(audioDurationSec !== undefined ? { durationSec: audioDurationSec } : {}),
              ...(winnerQuality ? { quality: winnerQuality } : {}),
              ...(winnerSnapshot ? { snapshot: winnerSnapshot } : {}),
            }]
          : [];
      const backupAudios = [...originalAudioBackup, ...(outcome.backupAudios ?? [])];
      const originalVideoBackup: MuxVideoSource[] =
        selectedVideoUrl && selectedVideoUrl !== selectedVideo.url && selectedVideo.url
          ? [{
              url: selectedVideo.url,
              headers: selectedVideo.requestHeaders ?? selectedVideo.responseHeaders,
              ...(selectedVideoSnapshot
                ? { snapshot: selectedVideoSnapshot }
                : {}),
            }]
          : [];
      const videoHeight = resolvedVideoHeight(selectedVideo);
      const requireSyncConfirm =
        videoDurationSec !== undefined &&
        audioDurationSec !== undefined &&
        Math.abs(videoDurationSec - audioDurationSec) > SUSPICIOUS_SYNC_GAP_S;
      const audioTranscode = resolveAudioTranscode(audioTrack.quality);
      const secondaryAudio = options.includeOriginalAudio
        ? pickSecondaryOriginalAudio(
            selectedVideo.url,
            audioTrack.language!,
            audioTrack.index!,
            winner === selectedVideo ||
              (audioTrack.resolvedUrl ?? winner.url) ===
                (selectedVideoUrl ?? selectedVideo.url)
          )
        : undefined;
      return {
        video: selectedVideoUrl && selectedVideoUrl !== selectedVideo.url ? { ...selectedVideo, url: selectedVideoUrl } : selectedVideo,
        audio: audioTrack.resolvedUrl && audioTrack.resolvedUrl !== winner.url ? { ...winner, url: audioTrack.resolvedUrl } : winner,
        audioTrackIndex: audioTrack.index!,
        audioLanguage: audioTrack.language!,
        ...(videoHeight !== undefined ? { videoHeight } : {}),
        ...(outcome.audioTrack ? { audioTrack: outcome.audioTrack } : {}),
        ...(videoDurationSec !== undefined ? { videoDurationSec } : {}),
        ...(audioDurationSec !== undefined ? { audioDurationSec } : {}),
        ...(requireSyncConfirm ? { requireSyncConfirm: true } : {}),
        ...(audioTranscode ? { audioTranscode } : {}),
        ...(secondaryAudio ? { secondaryAudio } : {}),
        ...(backupAudios.length > 0 ? { backupAudios } : {}),
        ...(originalVideoBackup.length > 0 ? { backupVideos: originalVideoBackup } : {}),
        ...(selectedVideoSnapshot
          ? { videoSnapshot: selectedVideoSnapshot }
          : {}),
        ...(winnerSnapshot ? { audioSnapshot: winnerSnapshot } : {}),
      };
    }
  } else {
    // No normal winner: evaluate all for diag/failures.
    for (const audio of [...results.keys()]) {
      handleCandidate(audio);
    }
  }

  // A conflicting audio duration no longer emits a pair. When target-language
  // donors agree on a duration cluster that the chosen video cannot match,
  // retry the next video with that cluster as priority.
  const alternateVideos = strictVideoPool;
  // Audio-only streams also appear in the video pool; skip only candidates
  // already probed with zero video tracks so Dual/Multi-audio videos stay
  // eligible for video retries.
  const isConfirmedAudioOnly = (stream: ParsedStream): boolean => {
    const url = stream.url;
    if (!url) return true;
    const snap = probeSnapshots.get(url);
    if (snap?.videoTracks === 0) return true;
    const info = probeMediaInfoCache.get(url);
    if (info && !info.tracks.some((track) => track.type === 'video')) {
      return true;
    }
    return false;
  };
  const hasAlternateVideo = alternateVideos.some(
    (stream) =>
      stream !== selectedVideo &&
      !!stream.url &&
      stream.url !== selectedVideo.url &&
      !isConfirmedAudioOnly(stream)
  );
  const durationFailure = audioFailures.some(
    (failure) =>
      failure.reason === 'duration_mismatch' ||
      failure.reason === 'fps_mismatch'
  );
  let preferredConsensusSec: number | undefined;
  let consensusDonors = 0;
  if (durationMismatchAudios.length >= 2) {
    const byUrl = new Map<string, number>();
    for (const entry of durationMismatchAudios) {
      if (entry.probe.index === null || entry.probe.language === null) continue;
      if (
        bestOfBoth &&
        entry.probe.quality?.copyCompatible === false &&
        !isTranscodableAudioCodec(entry.probe.quality.codec)
      ) {
        continue;
      }
      const dur = entry.probe.duration ?? streamDurationSeconds(entry.audio);
      if (dur === undefined) continue;
      const u = entry.probe.resolvedUrl ?? entry.audio.url!;
      if (!byUrl.has(u)) byUrl.set(u, dur);
    }
    const unique = [...byUrl.values()].sort((a, b) => a - b);
    let bestCount = 0;
    for (let i = 0; i < unique.length; i++) {
      let j = i;
      while (
        j + 1 < unique.length &&
        unique[j + 1]! - unique[i]! <= DURATION_MATCH_TOLERANCE_S
      ) {
        j++;
      }
      const count = j - i + 1;
      if (count >= 2 && count > bestCount) {
        bestCount = count;
        preferredConsensusSec = (unique[i]! + unique[j]!) / 2;
      }
    }
    consensusDonors = bestCount;
  }
  if (attemptInfo) {
    const selectedRes =
      resolvedVideoHeight(selectedVideo) ?? namedResolution(selectedVideo);
    const hasSameOrHigherResAlternateVideo = alternateVideos.some(
      (stream) =>
        stream !== selectedVideo &&
        !!stream.url &&
        stream.url !== selectedVideo.url &&
        !isConfirmedAudioOnly(stream) &&
        (resolvedVideoHeight(stream) ?? namedResolution(stream)) >= selectedRes
    );
    const preferPalFallback =
      palFallbackAudios.length > 0 && !hasSameOrHigherResAlternateVideo;
    attemptInfo.retryVideo = Boolean(
      hasAlternateVideo && durationFailure && !preferPalFallback
    );
    if (attemptInfo.retryVideo) {
      attemptInfo.retryReason =
        preferredConsensusSec !== undefined
          ? 'audio_duration_consensus'
          : 'audio_duration_mismatch';
      if (preferredConsensusSec !== undefined) {
        attemptInfo.preferredAudioDurationSec = preferredConsensusSec;
        logger.info(
          {
            videoFilename: selectedVideo.filename,
            audioClusterDurationSec:
              Math.round(preferredConsensusSec * 100) / 100,
            donors: consensusDonors,
          },
          'selectMuxPairAsync: audio duration consensus conflicts with selected video; retrying video'
        );
      }
    }
  }

  if (!attemptInfo?.retryVideo && palFallbackAudios.length > 0) {
    palFallbackAudios.sort(
      (a, b) => audioRanked.indexOf(a.audio) - audioRanked.indexOf(b.audio)
    );
    const pal = palFallbackAudios[0]!;
    const audioTrack = pal.probe;
    const audio = pal.audio;
    const audioDurationSec = audioTrack.duration ?? streamDurationSeconds(audio);
    const audioTranscode = resolveAudioTranscode(audioTrack.quality, pal.tempoRatio);
    if (audioTranscode && audioTrack.index !== null && audioTrack.language !== null) {
      const details = audioTrackDetails(audioTrack.quality);
      const videoHeight = resolvedVideoHeight(selectedVideo);
      const primaryAudioUrl = audioTrack.resolvedUrl ?? audio.url!;
      const palVideoSnapshot = probeSnapshotForUrls(
        selectedVideo.url,
        selectedVideoUrl
      );
      const palAudioSnapshot = probeSnapshotForUrls(
        audio.url,
        audioTrack.resolvedUrl
      );
      const originalVideoBackup: MuxVideoSource[] =
        selectedVideoUrl && selectedVideoUrl !== selectedVideo.url && selectedVideo.url
          ? [{
              url: selectedVideo.url,
              headers: selectedVideo.requestHeaders ?? selectedVideo.responseHeaders,
              ...(palVideoSnapshot ? { snapshot: palVideoSnapshot } : {}),
            }]
          : [];
      const originalAudioBackup: MuxAudioSource[] =
        audioTrack.resolvedUrl && audioTrack.resolvedUrl !== audio.url && audio.url
          ? [{
              url: audio.url,
              headers: audio.requestHeaders ?? audio.responseHeaders,
              trackIndex: audioTrack.index,
              ...(audioDurationSec !== undefined ? { durationSec: audioDurationSec } : {}),
              ...(audioSourceQuality(audioTrack.quality)
                ? { quality: audioSourceQuality(audioTrack.quality) }
                : {}),
              tempoRatio: pal.tempoRatio,
              ...(palAudioSnapshot ? { snapshot: palAudioSnapshot } : {}),
            }]
          : [];
      const seenBackupUrls = new Set<string>([
        primaryAudioUrl,
        ...originalAudioBackup.map((entry) => entry.url),
      ]);
      const otherPalBackups: MuxAudioSource[] = [];
      for (const entry of palFallbackAudios.slice(1)) {
        if (otherPalBackups.length >= 3) break;
        const backupUrl = entry.probe.resolvedUrl ?? entry.audio.url;
        if (!backupUrl || seenBackupUrls.has(backupUrl)) continue;
        seenBackupUrls.add(backupUrl);
        const backupDurationSec =
          entry.probe.duration ?? streamDurationSeconds(entry.audio);
        const backupQuality = audioSourceQuality(entry.probe.quality);
        const backupSnapshot = probeSnapshotForUrls(
          entry.audio.url,
          backupUrl
        );
        otherPalBackups.push({
          url: backupUrl,
          headers: entry.audio.requestHeaders ?? entry.audio.responseHeaders,
          trackIndex: entry.probe.index,
          ...(entry.audio.filename ? { filename: entry.audio.filename } : {}),
          ...(backupDurationSec !== undefined
            ? { durationSec: backupDurationSec }
            : {}),
          ...(backupQuality ? { quality: backupQuality } : {}),
          tempoRatio: entry.tempoRatio,
          ...(backupSnapshot ? { snapshot: backupSnapshot } : {}),
        });
      }
      const backupAudios = [...originalAudioBackup, ...otherPalBackups];
      const secondaryAudio = options.includeOriginalAudio
        ? pickSecondaryOriginalAudio(
            selectedVideo.url,
            audioTrack.language,
            audioTrack.index,
            audio === selectedVideo ||
              (audioTrack.resolvedUrl ?? audio.url) ===
                (selectedVideoUrl ?? selectedVideo.url)
          )
        : undefined;
      diag.selected(selectedVideo, audio, audioTrack.index, audioTrack.language);
      diag.emit('pair');
      logger.info(
        {
          videoFilename: selectedVideo.filename,
          audioFilename: audio.filename,
          videoFps: videoFps !== undefined ? Math.round(videoFps * 1000) / 1000 : undefined,
          audioSourceFps:
            audioTrack.sourceFps !== undefined
              ? Math.round(audioTrack.sourceFps * 1000) / 1000
              : undefined,
          tempoRatio: pal.tempoRatio,
          audioCodec: audioTranscode.codec,
          audioBitrate: audioTranscode.bitrate,
          backupAudiosCount: backupAudios.length,
        },
        'selectMuxPairAsync: using PAL/NTSC audio tempo fallback'
      );
      return {
        video:
          selectedVideoUrl && selectedVideoUrl !== selectedVideo.url
            ? { ...selectedVideo, url: selectedVideoUrl }
            : selectedVideo,
        audio:
          audioTrack.resolvedUrl && audioTrack.resolvedUrl !== audio.url
            ? { ...audio, url: audioTrack.resolvedUrl }
            : audio,
        audioTrackIndex: audioTrack.index,
        audioLanguage: audioTrack.language,
        ...(videoHeight !== undefined ? { videoHeight } : {}),
        ...(details ? { audioTrack: details } : {}),
        ...(videoDurationSec !== undefined ? { videoDurationSec } : {}),
        ...(audioDurationSec !== undefined ? { audioDurationSec } : {}),
        requireSyncConfirm: true,
        audioTranscode,
        ...(secondaryAudio ? { secondaryAudio } : {}),
        ...(backupAudios.length > 0 ? { backupAudios } : {}),
        ...(originalVideoBackup.length > 0 ? { backupVideos: originalVideoBackup } : {}),
        ...(palVideoSnapshot ? { videoSnapshot: palVideoSnapshot } : {}),
        ...(palAudioSnapshot ? { audioSnapshot: palAudioSnapshot } : {}),
      };
    }
  }

  const reason =
    audioFailures.length === 0
      ? 'no_audio_track'
      : audioFailures.some((failure) =>
            [
              'open_failed',
              'open_timeout',
              'probe_failed',
              'probe_timeout',
            ].includes(failure.reason)
          )
        ? 'all_candidates_failed'
        : audioFailures.some(
              (failure) => failure.reason === 'no_matching_language'
            )
          ? 'no_matching_language'
          : 'no_audio_track';
  logger.warn(
    {
      reason,
      preferred,
      videoCandidatesAttempted,
      audioCandidatesAttempted,
      videoFailures,
      audioFailures,
    },
    'selectMuxPairAsync: no mux pair'
  );
  diag.emit('no_audio');
  return null;
  } finally {
    abortPrewarm();
  }
}

type PendingMuxSelection = { selection: MuxPair | null } | { error: Error };

function pickSecondaryOriginalAudio(
  videoUrl: string | undefined,
  primaryAudioLanguage: string,
  primaryAudioTrackIndex: number,
  isSelfAudio: boolean
): MuxSecondaryAudio | undefined {
  if (!videoUrl) return undefined;
  // HLS video inputs are replaced by a generated segment window (input 0), so
  // `0:a:<track>` no longer refers to the original playlist's audio streams.
  if (probeHlsUrlCache.has(videoUrl)) return undefined;
  const info = probeMediaInfoCache.get(videoUrl);
  if (!info?.tracks?.length) return undefined;
  const audios = info.tracks.filter(
    (track): track is ProbedAudioTrack => track.type === 'audio'
  );
  if (audios.length === 0) return undefined;
  if (
    isSelfAudio &&
    (!Number.isInteger(primaryAudioTrackIndex) ||
      primaryAudioTrackIndex < 0 ||
      primaryAudioTrackIndex >= audios.length)
  ) {
    return undefined;
  }
  const candidates = audios
    .map((track, relativeIndex) => ({
      track,
      relativeIndex,
      quality: buildAudioTrackQuality(track),
    }))
    .filter(({ relativeIndex, track, quality }) => {
      if (
        (!quality.copyCompatible && !isTranscodableAudioCodec(quality.codec)) ||
        quality.commentary ||
        quality.forced
      ) {
        return false;
      }
      if (isSelfAudio && relativeIndex === primaryAudioTrackIndex) {
        return false;
      }
      if (track.language && languageMatches(track.language, primaryAudioLanguage)) {
        return false;
      }
      return true;
    });
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => {
    const copyA = a.quality.copyCompatible ? 1 : 0;
    const copyB = b.quality.copyCompatible ? 1 : 0;
    const langA = (a.track.language ?? '').toLowerCase();
    const langB = (b.track.language ?? '').toLowerCase();
    const origA = /^eng|^en\b|english/.test(langA) ? 1 : 0;
    const origB = /^eng|^en\b|english/.test(langB) ? 1 : 0;
    return (
      copyB - copyA ||
      origB - origA ||
      (b.quality.default ? 1 : 0) - (a.quality.default ? 1 : 0) ||
      audioCodecTier(b.quality) - audioCodecTier(a.quality) ||
      (b.quality.channels ?? 0) - (a.quality.channels ?? 0)
    );
  });
  const chosen = candidates[0]!;
  const transcode = resolveAudioTranscode(chosen.quality);
  return {
    trackIndex: chosen.relativeIndex,
    ...(chosen.track.language ? { language: chosen.track.language } : {}),
    ...(transcode ? { transcode } : {}),
  };
}

interface MuxSession {
  videoUrl: string;
  audioUrl: string;
  audioTrackIndex: number | null;
  audioLanguage?: string;
  secondaryAudio?: MuxSecondaryAudio;
  videoHeaders?: Record<string, string>;
  audioHeaders?: Record<string, string>;
  videoDurationSec?: number;
  audioDurationSec?: number;
  videoFilename?: string;
  audioFilename?: string;
  /** Pre-probed metadata snapshots used to skip redundant ffprobe in sync. */
  videoSnapshot?: SyncProbeSnapshot;
  audioSnapshot?: SyncProbeSnapshot;
  /** Confirmed failover audio donors produced by the selection. */
  backupAudios?: MuxAudioSource[];
  /** Fallback video URLs (e.g. original addon redirect URL if resolvedUrl expires). */
  backupVideos?: MuxVideoSource[];
  /** Suspicious duration gap: playback must confirm sync before serving at offset 0. */
  requireSyncConfirm?: boolean;
  /** Audio-only transcode plan when no TS-copy-compatible donor won. */
  audioTranscode?: MuxAudioTranscode;
  createdAt: number;
  /** When the lazy selection factory last started probing (route wait budget). */
  selectionStartedAt?: number;
  pending?: Promise<PendingMuxSelection>;
  factory?: () => Promise<MuxPair | null>;
  hls?: boolean;
  /** Preset + resolved HLS config captured when this session was created. */
  streamMerge?: StreamMergeSessionSnapshot;
  expiry?: NodeJS.Timeout;
}

const MAX_MUX_SESSIONS = 2000;

export class MuxRegistry {
  private sessions = new Map<string, MuxSession>();

  private evictIfFull(): void {
    while (this.sessions.size >= MAX_MUX_SESSIONS) {
      const oldestId = this.sessions.keys().next().value;
      if (oldestId === undefined) break;
      this.discard(oldestId);
    }
  }

  create(
    videoUrl: string,
    audioUrl: string,
    videoHeaders?: Record<string, string>,
    audioHeaders?: Record<string, string>,
    audioTrackIndex: number | null = null
  ): string {
    this.evictIfFull();
    const sessionId = randomUUID();
    const session: MuxSession = {
      videoUrl,
      audioUrl,
      audioTrackIndex,
      videoHeaders,
      audioHeaders,
      createdAt: Date.now(),
    };
    this.sessions.set(sessionId, session);
    this.scheduleExpiry(sessionId, session, MUX_TTL_MS);
    return sessionId;
  }

  createPending(
    selection: Promise<MuxPair | null> | (() => Promise<MuxPair | null>),
    hls = false,
    streamMerge?: StreamMergeSessionSnapshot
  ): string {
    this.evictIfFull();
    const sessionId = randomUUID();
    const session: MuxSession = {
      videoUrl: '',
      audioUrl: '',
      audioTrackIndex: null,
      createdAt: Date.now(),
      hls,
      ...(streamMerge ? { streamMerge } : {}),
    };
    if (typeof selection === 'function') {
      session.factory = selection;
    } else {
      // Legacy promises already started; normalize them before anyone clicks.
      session.selectionStartedAt = Date.now();
      session.pending = selection.then(
        (value) => ({ selection: value }),
        (error) => ({
          error: error instanceof Error ? error : new Error(String(error)),
        })
      );
    }
    this.sessions.set(sessionId, session);
    this.scheduleExpiry(sessionId, session, hls ? HLS_MUX_TTL_MS : MUX_TTL_MS);
    return sessionId;
  }

  private scheduleExpiry(
    sessionId: string,
    session: MuxSession,
    ttlMs: number
  ): void {
    if (session.expiry) clearTimeout(session.expiry);
    session.expiry = setTimeout(() => {
      if (this.sessions.get(sessionId) === session) {
        this.sessions.delete(sessionId);
      }
    }, ttlMs);
    session.expiry.unref();
  }

  touch(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session?.hls) return;
    session.createdAt = Date.now();
    this.scheduleExpiry(sessionId, session, HLS_MUX_TTL_MS);
  }

  /** Remove a session immediately instead of waiting for its TTL. */
  discard(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.expiry) clearTimeout(session.expiry);
    this.sessions.delete(sessionId);
  }

  get(sessionId: string): MuxSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const ttlMs = session.hls ? HLS_MUX_TTL_MS : MUX_TTL_MS;
    if (Date.now() - session.createdAt > ttlMs) {
      this.sessions.delete(sessionId);
      return null;
    }
    if (session.hls) this.touch(sessionId);
    return session;
  }

  /** Read-only lookup for sweepers/checks: never slides an HLS session TTL. */
  peek(sessionId: string): MuxSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const ttlMs = session.hls ? HLS_MUX_TTL_MS : MUX_TTL_MS;
    if (Date.now() - session.createdAt > ttlMs) {
      this.sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  async resolve(sessionId: string): Promise<MuxSession | null> {
    const session = this.get(sessionId);
    if (!session) return null;
    if (!session.pending && session.factory) {
      session.selectionStartedAt = Date.now();
      session.pending = Promise.resolve()
        .then(session.factory)
        .then(
          (value) => ({ selection: value }),
          (error) => ({
            error: error instanceof Error ? error : new Error(String(error)),
          })
        );
    }
    if (!session.pending) return session;
    const pending = session.pending;
    const result = await pending;
    if (this.sessions.get(sessionId) !== session) return null;
    if ('error' in result || !result.selection) {
      if (session.factory && session.pending === pending) {
        delete session.pending;
      }
      if ('error' in result) throw result.error;
      return null;
    }

    const {
      video,
      audio,
      audioTrackIndex,
      audioLanguage,
      videoHeight,
      videoDurationSec,
      audioDurationSec,
      videoSnapshot,
      audioSnapshot,
      backupAudios,
      backupVideos,
      requireSyncConfirm,
      audioTranscode,
      secondaryAudio,
    } = result.selection;
    session.videoUrl = video.url!;
    session.audioUrl = audio.url!;
    session.videoHeaders = video.requestHeaders ?? video.responseHeaders;
    session.audioHeaders = audio.requestHeaders ?? audio.responseHeaders;
    session.audioTrackIndex = audioTrackIndex;
    session.audioLanguage = audioLanguage;
    session.videoDurationSec = videoDurationSec;
    session.audioDurationSec = audioDurationSec;
    session.videoFilename = video.filename;
    session.audioFilename = audio.filename;
    session.videoSnapshot = videoSnapshot;
    session.audioSnapshot = audioSnapshot;
    session.backupAudios = backupAudios;
    session.backupVideos = backupVideos;
    session.requireSyncConfirm = requireSyncConfirm;
    session.audioTranscode = audioTranscode;
    session.secondaryAudio = secondaryAudio;
    if (session.streamMerge) {
      const height = videoHeight ?? namedResolution(video);
      session.streamMerge = {
        ...session.streamMerge,
        ...(height > 0
          ? { playbackQualityTier: capacityQualityTierForHeight(height) }
          : {}),
        audioTranscode: Boolean(audioTranscode || secondaryAudio?.transcode),
      };
    }
    delete session.pending;
    delete session.factory;
    return session;
  }
}

export const muxRegistry = new MuxRegistry();

/**
 * Headers for ffmpeg input: addon headers first (they win), then a browser UA
 * and the url origin as Referer when the addon did not supply them.
 */
export function inputHeaders(
  url: string,
  extra?: Record<string, string>
): string[] {
  if (!/^https?:\/\//i.test(url)) return [];
  const detectedHls = hlsHeaders(url);
  extra ??= detectedHls;
  const sanitized = sanitizeHttpHeaders(extra);
  const seen = new Set(sanitized.map(([key]) => key.toLowerCase()));
  const lines = sanitized.map(([key, value]) => `${key}: ${value}`);
  if (!seen.has('user-agent')) {
    lines.push(
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );
  }
  if (!seen.has('referer')) {
    let origin = '';
    try {
      origin = new URL(url).origin;
    } catch {
      // leave Referer empty when the url has no parseable origin
    }
    if (origin) lines.push(`Referer: ${origin}/`);
  }
  return [
    // Body-sniffed playlists can have neither a .m3u8 path nor an HLS MIME.
    ...(detectedHls ? ['-f', 'hls'] : []),
    '-headers',
    lines.map((line) => `${line}\r\n`).join(''),
  ];
}

export function spawnFfmpegMux(
  videoUrl: string,
  audioUrl: string | null,
  videoHeaders?: Record<string, string>,
  audioHeaders?: Record<string, string>,
  audioTrackIndex: number | null = null
): ChildProcess {
  // Never guess an audio map: without an ffprobe-confirmed index the pair is
  // invalid and ffmpeg would hang on an unconfirmed track.
  if (audioUrl !== null && audioTrackIndex === null) {
    throw new Error('mux: audio track index not confirmed by ffprobe');
  }
  const audioMap = `1:a:${audioTrackIndex}`;
  const reencodeAac = audioUrl !== null && hlsAudioCodec(audioUrl) === 'aac';
  const args =
    audioUrl !== null
      ? [
          '-y',
          ...inputHeaders(videoUrl, videoHeaders),
          '-i',
          videoUrl,
          ...inputHeaders(audioUrl, audioHeaders),
          '-i',
          audioUrl,
          '-map',
          '0:v:0',
          '-map',
          audioMap,
          '-map_chapters',
          '-1',
          // MPEG-TS AAC gets its extradata from packets, but non-seekable
          // Matroska writes codec parameters before those packets arrive.
          ...(reencodeAac ? ['-c:v', 'copy', '-c:a', 'aac'] : ['-c', 'copy']),
          '-bitexact',
          '-f',
          'matroska',
          'pipe:1',
        ]
      : [
          '-y',
          ...inputHeaders(videoUrl, videoHeaders),
          '-i',
          videoUrl,
          '-map',
          '0',
          '-c',
          'copy',
          '-bitexact',
          '-f',
          'matroska',
          'pipe:1',
        ];
  logger.info(
    { maps: audioUrl !== null ? ['0:v:0', audioMap] : ['0'] },
    'ffmpeg mux map args'
  );
  return spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);
}
