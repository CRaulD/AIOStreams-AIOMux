/**
 * Stateful HLS VOD session: one cache directory, single-flight segments,
 * optional prefetch and one continuous background worker that follows seeks.
 *
 * Kept separate from `./hls.js`, the stateless index/playlist/segment library
 * the routes use today; this module is the opt-in manager that routes can
 * adopt later (see MUX_HLS_* env helpers in `./index.js`).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setPriority } from 'node:os';
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
// The utils barrel must initialize before the readers' HTTP helpers.
import { createLogger } from '../utils/index.js';
import { httpReader } from '../media-info/readers.js';
import { hlsHeaders } from '../media-info/hls.js';
import { withLoopbackUrl, type FileReader } from '../media-info/loopback.js';
import { makeRequest } from '../utils/http/request.js';
import {
  extractMp4Index,
  makeSegments,
  type Mp4Segment,
} from './mp4-index.js';
import { extractMkvIndex } from './mkv-index.js';
import {
  buildHlsVideoWindowPlaylist,
  extractHlsVideoIndex,
  withHlsVideoProxy,
  type HlsVideoIndexResult,
  type HlsVideoProxy,
  type HlsVideoSourceSegment,
} from './hls-video-index.js';
import { detectAvOffsetSec } from './av-sync.js';
import {
  detectDubOffsetSec,
  detectReferenceAudioOffsetSec,
  hasSharedReferenceLanguage,
  hasStrictCrossFileConsensus,
  hasStrictReferenceAudioConsensus,
  probeSnapshotFromMediaInfo,
  type SyncProbeSnapshot,
} from './audio-sync.js';
import type {
  SyncAbortedBy,
  SyncCallDiagnostics,
  SyncCaller,
  SyncWaitOutcome,
  SyncWaitSource,
} from './sync-diagnostics.js';
import type { MuxAudioTranscode, MuxSecondaryAudio } from './index.js';
import { maxSyncGapSec } from './sync-limits.js';

const CACHE_VERSION = 2;
/** Bumped when a cached sync result must be re-evaluated (dub-track alignment). */
const SYNC_OFFSET_CACHE_VERSION = 3;
// The dub probe shares the 18s video-alignment budget: 8s was exhausting the
// initial round when one CDN seek stalled, so a second agreeing window could
// not complete. 14s leaves time for a retried extra window without adding wait.
const DUB_SYNC_TIMEOUT_MS = 14_000;
/** Suspicious pairs probe video frames first so the slow debrid extractions get the budget. */
const SUSPICIOUS_AV_TIMEOUT_MS = 12_000;
/** Bounded wide-lag shared-language audio fast-path on suspicious pairs before frame sync. */
const SUSPICIOUS_SHARED_WIDE_LAG_TIMEOUT_MS = 10_500;
/** Bounded reference-audio fallback after visual frame sync is inconclusive. */
const SUSPICIOUS_REF_AUDIO_FALLBACK_MS = 5_000;
/** Minimum remaining budget worth starting a fallback probe with. */
const SYNC_FALLBACK_MIN_REMAINING_MS = 2_500;
/** Error code carried across sanitized errors when a donor cut is unusable. */
export const MUX_SYNC_INCOMPATIBLE_CODE = 'MUX_SYNC_INCOMPATIBLE';

export class MuxSyncIncompatibleError extends Error {
  readonly code = MUX_SYNC_INCOMPATIBLE_CODE;
  readonly role = 'audio' as const;
  constructor(
    message = 'audio donor cut is incompatible with the video timeline'
  ) {
    super(message);
    this.name = 'MuxSyncIncompatibleError';
  }
}

export function isSyncIncompatibleError(
  error: unknown
): error is Error & { code: typeof MUX_SYNC_INCOMPATIBLE_CODE; role: 'audio' } {
  return (
    error instanceof MuxSyncIncompatibleError ||
    (!!error &&
      typeof error === 'object' &&
      (error as { code?: unknown }).code === MUX_SYNC_INCOMPATIBLE_CODE)
  );
}
const TARGET_SECONDS = 5;
/** First segment is cut at the first keyframe >= this so playback starts on fewer bytes. */
const FIRST_SEGMENT_SECONDS = 2;
const DEFAULT_READ_TIMEOUT_MS = 30_000;
const DEFAULT_JOB_TIMEOUT_MS = 180_000;
const FIRST_SEGMENT_TIMEOUT_MS = 25_000;
// Dexter 4K+1080p matched in 8.0s on a good run and timed out on the next; 8s left no margin.
// Dune 4K REMUX measured 14-16s (one slow probe timed out at 16.007s), so keep
// 18s; the warm preload waits 21s, giving this timeout room to settle cleanly.
const AUTO_SYNC_TIMEOUT_MS = 18_000;
/** Playlist open waits at most this long for auto-sync, then plays with the last known offset. */
const AUTO_SYNC_CRITICAL_WAIT_MS = 2_000;
const DEFAULT_BACKGROUND_SECONDS = 120;
const BACKGROUND_POLL_MS = 100;
/** Background ffmpeg reads this many seconds unthrottled so playback can start fast. */
const BACKGROUND_READRATE_INITIAL_BURST_SECONDS = 12;
const BACKGROUND_MAX_READ_RATE = 10;
/** Background remux workers yield CPU to foreground segment delivery. */
const BACKGROUND_WORKER_NICE = 19;
/** Two cold reads behind the worker cursor this close together mean a rewind, not a probe. */
const BACKWARD_RUN_WINDOW_MS = 15_000;
/** A forward seek at least this many segments beyond the cursor restarts the worker. */
const FORWARD_SEEK_RESTART_SEGMENTS = 2;
const KEY_DIR = /^[0-9a-f]{64}$/;
const MAX_PREFETCH_AHEAD = 4;
const MAX_RUNNING_PREFETCHES = 2;
const logger = createLogger('mux');

export interface HlsSessionOptions {
  videoUrl: string;
  audioUrl: string;
  /** Applied to both inputs; the per-input fields below take precedence. */
  headers?: Record<string, string>;
  videoHeaders?: Record<string, string>;
  audioHeaders?: Record<string, string>;
  /** Relative index among the audio tracks; null is mapped to 0. */
  audioTrackIndex?: number | null;
  cacheRoot: string;
  cacheMaxBytes: number;
  /** Opt-in: after a successful getSegment(N), generate the next segments. Ignored while background is on. */
  prefetch?: boolean;
  /** How many segments after N to prefetch when background is off; integers 1..4, default 1. */
  prefetchAhead?: number;
  /** Timeout for every Range read, including the initial head request. */
  readTimeoutMs?: number;
  jobTimeoutMs?: number;
  /** Opt-in: one continuous ffmpeg fills the first whole segments of the VOD. */
  background?: boolean;
  /** Horizon in seconds; core clamps to 1..600. Default 120. */
  backgroundSeconds?: number;
  /** Opt-in: pace the background worker to N× realtime (1..10). Unset disables pacing. */
  backgroundReadRate?: number;
  /** When true, index the media but do not start the background worker until ensureBackground(). */
  deferBackground?: boolean;
  /** Opt-in: warm the audio head while playback is deferred (explicit ?warm=1 preloads only). */
  warmAudioHead?: boolean;
  /** Max wait for transient retry on audio reads (ms). Defaults to 5_500. */
  audioRetryMaxWaitMs?: number;
  /** Known audio donor duration (seconds) to trigger auto-sync when editions differ. */
  audioDurationSec?: number;
  /** Explicit A/V offset (`audioTime = videoTime + audioOffsetSec`), bypassing auto-sync. */
  audioOffsetSec?: number;
  /** Stable release key (independent of expiring URL tokens) to reuse confirmed sync offsets across restarts. */
  syncCacheKey?: string;
  /**
   * Stable content key (64 hex chars) for the on-disk index/segment directory.
   * Use it so rotating signed URLs do not rebuild the index or discard every
   * generated segment on the next playback. Invalid values fall back to URLs.
   */
  cacheDirKey?: string;
  /** Max time playlist open waits for auto-sync before deferring it to background. Defaults to 6s. */
  autoSyncWaitMs?: number;
  /** Diagnostics-only label describing where autoSyncWaitMs came from. */
  syncWaitSource?: SyncWaitSource;
  /** Wall-clock cap for auto-sync detection (including the background run). Defaults to 14s. */
  autoSyncTimeoutMs?: number;
  /**
   * Suspicious duration-gap pair: a positive frame mismatch from auto-sync
   * rejects the donor as incompatible during playback. Timeouts/extraction
   * errors stay inconclusive (never treated as a positive mismatch).
   */
  requireSyncConfirm?: boolean;
  /** Audio-only transcode plan when no TS-copy-compatible donor won. */
  audioTranscode?: MuxAudioTranscode;
  /** Optional copy-compatible original-language audio track from the winning video. */
  secondaryAudio?: MuxSecondaryAudio;
  /** Optional ISO language code/name for the primary selected audio track. */
  primaryAudioLanguage?: string;
  /** Pre-probed video-release metadata used to skip ffprobe in auto-sync. */
  videoSnapshot?: SyncProbeSnapshot;
  /** Pre-probed audio-donor metadata used to skip ffprobe in auto-sync. */
  audioSnapshot?: SyncProbeSnapshot;
}

let activeHlsCriticalOps = 0;
const hlsIdleWaiters: Array<() => void> = [];

export function isHlsPlaybackActive(): boolean {
  return activeHlsCriticalOps > 0;
}

export function waitForHlsIdle(maxWaitMs = 8_000): Promise<void> {
  if (activeHlsCriticalOps <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (timer) clearTimeout(timer);
      const idx = hlsIdleWaiters.indexOf(done);
      if (idx !== -1) hlsIdleWaiters.splice(idx, 1);
      resolve();
    };
    hlsIdleWaiters.push(done);
    timer = setTimeout(done, maxWaitMs);
    timer.unref();
  });
}

function trackHlsCritical<T>(fn: () => Promise<T>): Promise<T> {
  activeHlsCriticalOps += 1;
  return fn().finally(() => {
    activeHlsCriticalOps = Math.max(0, activeHlsCriticalOps - 1);
    if (activeHlsCriticalOps === 0) {
      const waiters = hlsIdleWaiters.splice(0);
      for (const w of waiters) w();
    }
  });
}

export interface HlsSegment {
  index: number;
  start: number;
  end: number;
  file: string;
  size: number;
}

export interface HlsStats {
  /** ffmpeg spawns per segment index, including failed and prefetched jobs. */
  jobs: Record<number, number>;
  cacheHits: number;
  cacheMisses: number;
  bytesServed: number;
  bytesGenerated: number;
  bytesEvicted: number;
  evictions: number;
  /** Continuous worker spawns, including restarts after a seek. */
  backgroundStarts: number;
  /** Continuous worker spawns triggered by an explicit seek or window rollover. */
  backgroundRestarts: number;
  /** True when fallback audio-only transcode is active for this session. */
  audioTranscode?: boolean;
  /** True when a secondary original-language audio PID is muxed in the same TS segment. */
  hasSecondaryAudio?: boolean;
  /** Active A/V timeline offset (`audioTime = videoTime + audioOffsetSec`). */
  audioOffsetSec?: number;
  /** Active or last completed background worker window. */
  backgroundWindow?: {
    startIndex: number;
    lastIndex: number;
    nextIndex: number;
    capped: boolean;
  };
}

export interface HlsSession {
  playlist: string;
  targetDuration: number;
  segments: readonly Mp4Segment[];
  getSegment(index: number): Promise<HlsSegment>;
  /** Pin a segment against LRU eviction until the caller finishes opening its fd. */
  pinSegment?(index: number): () => void;
  /** Starts the deferred background worker once; no-op when not deferred/already started/closed. */
  ensureBackground(): Promise<void>;
  stats(): HlsStats;
  close(): Promise<void>;
}

interface SegmentMeta {
  index: number;
  start: number;
  end: number;
  bytes: number;
  lastAccess: number;
  /** Offset used when this segment was generated; missing on legacy cache entries. */
  offsetSec?: number;
}

/** No URLs, headers or absolute paths are stored: the directory name is the key. */
interface CacheMetadata {
  version: number;
  duration: number;
  keyframes: number[];
  cuts: number[];
  segments: SegmentMeta[];
  bytes: number;
  lastAccess: number;
  /** Detected or configured A/V timeline offset (`audioTime = videoTime + audioOffsetSec`). */
  audioOffsetSec?: number;
  /** Sync pipeline version that produced `audioOffsetSec`; missing = legacy. */
  syncVersion?: number;
}

interface PersistState {
  rev: number;
  writtenRev: number;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
}

interface RootState {
  dir: string;
  maxBytes: number;
  /** Per-open-session cache ceilings sharing this root; the largest one wins. */
  limits: Map<symbol, number>;
  ready: Promise<void>;
  queue: Promise<void>;
  bytes: number;
  byKey: Map<string, number>;
  metaByKey: Map<string, CacheMetadata>;
  persistByKey: Map<string, PersistState>;
  activeKeys: Map<string, number>;
  pinned: Map<string, number>;
}

interface SessionContext {
  root: RootState;
  /** Token used to unregister this session's cache ceiling on close. */
  rootLimitToken: symbol;
  key: string;
  dir: string;
  videoUrl: string;
  audioUrl: string;
  audioTrackIndex: number;
  videoHeaders: Record<string, string>;
  audioHeaders: Record<string, string>;
  hlsVideoUrl?: string;
  hlsVideoHeaders?: Record<string, string>;
  hlsVideoSegments?: HlsVideoSourceSegment[];
  hlsVideoProxy?: HlsVideoProxy;
  audioDurationSec?: number;
  explicitAudioOffsetSec?: number;
  syncCacheKey?: string;
  audioOffsetSec: number;
  autoSyncWaitMs: number;
  syncWaitSource: SyncWaitSource;
  autoSyncTimeoutMs: number;
  requireSyncConfirm: boolean;
  audioTranscode?: MuxAudioTranscode;
  secondaryAudio?: MuxSecondaryAudio;
  primaryAudioLanguage?: string;
  /** Pre-probed metadata snapshots; updated from the MKV index when rebuilt. */
  videoSnapshot?: SyncProbeSnapshot;
  audioSnapshot?: SyncProbeSnapshot;
  /** Hook used by the index extractor to seed already-read video bytes into the range cache. */
  seedVideoRange?: (start: number, data: Buffer) => void;
  /** Background auto-sync still running after the first open; awaited on close. */
  deferredSync?: Promise<void>;
  /** Resolves when the first segment is served; gates the deferred auto-sync. */
  firstSegment: Promise<void>;
  releaseFirstSegment: () => void;
  prefetch: boolean;
  prefetchAhead: number;
  readTimeoutMs: number;
  jobTimeoutMs: number;
  background: boolean;
  backgroundSeconds: number;
  /** 0 disables readrate pacing of the background worker. */
  backgroundReadRate: number;
  deferBackground: boolean;
  warmAudioHead: boolean;
  /** Recent loopback reads, used only for passive cold-start timing logs. */
  recentOpens: SessionOpenTrace[];
  lifetime: AbortController;
  releaseLoopbacks: () => void;
  lifecycle: Promise<void>;
}

interface SessionOpenTrace {
  role: 'video' | 'audio';
  requestedAt: number;
  readyAt: number;
  start: number;
  end: number;
}

interface BackgroundWaiter {
  resolve(): void;
  reject(error: Error): void;
}

/** Keep 40% cache headroom so a background worker never self-evicts unread segments. */
const BACKGROUND_CACHE_BUDGET_RATIO = 0.6;
/** Max segments generated in one un-paced seeked burst (~40–55s on 4–5.5s segments). */
const BACKGROUND_UNPACED_MAX_SEGMENTS = 10;
/** Proactively warm the next short window when playback reaches this many segments before window end. */
const BACKGROUND_PRE_ROLLOVER_LEAD_SEGMENTS = 3;

/** One continuous ffmpeg owns [startIndex..lastIndex]; no cold jobs in there. */
interface BackgroundState {
  /** Incremented on every spawn so obsolete workers cannot commit later. */
  generation: number;
  startIndex: number;
  lastIndex: number;
  nextIndex: number;
  dir: string;
  spawnedAt: number;
  child: ChildProcess | null;
  error: Error | null;
  stderr: string;
  videoMarkers: string[];
  waiters: Map<number, BackgroundWaiter[]>;
  bytesProduced: number;
  capped?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const roots = new Map<string, RootState>();

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clampPrefetchAhead(value: unknown): number {
  return isFiniteNumber(value)
    ? Math.min(MAX_PREFETCH_AHEAD, Math.max(1, Math.trunc(value)))
    : 1;
}

/** Core accepts 1..600 so tests can use short horizons. */
function clampBackgroundSeconds(value: unknown): number {
  return isFiniteNumber(value)
    ? Math.min(600, Math.max(1, Math.trunc(value)))
    : DEFAULT_BACKGROUND_SECONDS;
}

/** 0 disables pacing; otherwise 1..10× realtime. */
function clampBackgroundReadRate(value: unknown): number {
  return isFiniteNumber(value) && value >= 1
    ? Math.min(BACKGROUND_MAX_READ_RATE, value)
    : 0;
}

/** Route-facing env helpers; raw values are never logged. */
export function muxHlsBackground(): boolean {
  return process.env.MUX_HLS_BACKGROUND === '1';
}

export function muxHlsBackgroundSeconds(): number {
  const raw = process.env.MUX_HLS_BACKGROUND_SECONDS?.trim();
  if (!raw) return DEFAULT_BACKGROUND_SECONDS;
  const value = Number(raw);
  if (/^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= 10 && value <= 600) {
    return value;
  }
  logger.warn(
    { value: '<invalid>' },
    'invalid MUX_HLS_BACKGROUND_SECONDS; using default'
  );
  return DEFAULT_BACKGROUND_SECONDS;
}

export { muxHlsPrefetchAhead } from './env.js';

/**
 * Input pacing options for the background remux worker.
 *
 * FFmpeg's `-readrate` derives its initial wall-clock budget from each used
 * stream's first post-seek DTS. On seeked remuxes (multiple audio tracks,
 * edit-list/container offsets) a mapped stream can report a baseline near zero
 * or without PTS while the other packets carry the seek timestamp. Readrate
 * then treats the whole seek offset as lag and sleeps for roughly
 * `(seekStart - initialBurst) / readRate` seconds before emitting the first
 * segment. At a 2-minute seek with readRate 4 that is ~23s, enough to exceed
 * the first-segment timeout and stall every seeked worker.
 *
 * Keep pacing for workers that start at the file head (where it protects slow
 * VMs), but never pace a worker that starts at a seek offset. Its `nice 19`
 * priority still yields CPU to foreground segment delivery.
 */
export function backgroundInputPacingArgs(
  startSec: number,
  readRate: number
): string[] {
  const paceAtHead =
    Number.isFinite(readRate) &&
    readRate > 0 &&
    Number.isFinite(startSec) &&
    startSec <= 0;
  return [
    ...(paceAtHead
      ? [
          '-readrate',
          readRate.toFixed(2),
          '-readrate_initial_burst',
          String(BACKGROUND_READRATE_INITIAL_BURST_SECONDS),
        ]
      : []),
    '-threads',
    '1',
  ];
}

export function capBackgroundWindowLastIndex(params: {
  startIndex: number;
  requestedLastIndex: number;
  maxIndex: number;
  cacheMaxBytes: number;
  avgSegmentBytes?: number;
  unpaced: boolean;
}): number {
  const {
    startIndex,
    requestedLastIndex,
    maxIndex,
    cacheMaxBytes,
    avgSegmentBytes,
    unpaced,
  } = params;
  let last = Math.min(requestedLastIndex, maxIndex);
  if (unpaced) {
    last = Math.min(last, startIndex + BACKGROUND_UNPACED_MAX_SEGMENTS - 1);
  }
  if (
    typeof avgSegmentBytes === 'number' &&
    Number.isFinite(avgSegmentBytes) &&
    avgSegmentBytes > 0 &&
    Number.isFinite(cacheMaxBytes) &&
    cacheMaxBytes > 0
  ) {
    const maxByBudget = Math.max(
      1,
      Math.floor((cacheMaxBytes * BACKGROUND_CACHE_BUDGET_RATIO) / avgSegmentBytes)
    );
    last = Math.min(last, startIndex + maxByBudget - 1);
  }
  return Math.max(startIndex, last);
}

export function buildAudioCodecArgs(
  audioTranscode?: MuxAudioTranscode,
  streamIndex?: number,
  options: { resetFirstPts?: boolean; outputStartSec?: number } = {}
): string[] {
  const sel = streamIndex !== undefined ? `:a:${streamIndex}` : ':a';
  if (!audioTranscode) {
    return [`-c${sel}`, 'copy'];
  }
  const args: string[] = [
    `-c${sel}`,
    audioTranscode.codec,
    `-b${sel}`,
    audioTranscode.bitrate,
  ];
  if (audioTranscode.channels && audioTranscode.channels > 0) {
    args.push(`-ac${sel}`, String(audioTranscode.channels));
  }
  const hasTempo =
    audioTranscode.tempoRatio !== undefined &&
    Number.isFinite(audioTranscode.tempoRatio) &&
    Math.abs(audioTranscode.tempoRatio - 1) > 0.0005;
  const tempoPrefix = hasTempo
    ? `atempo=${audioTranscode.tempoRatio!.toFixed(6)},`
    : '';
  let filter: string;
  if (options.resetFirstPts) {
    filter = `${tempoPrefix}aresample=async=1:first_pts=0`;
  } else if (hasTempo && options.outputStartSec !== undefined) {
    filter = `asetpts=PTS-STARTPTS,${tempoPrefix}aresample=async=1,asetpts=PTS+(${options.outputStartSec.toFixed(6)}/TB)`;
  } else {
    filter = `${tempoPrefix}aresample=async=1`;
  }
  args.push(streamIndex !== undefined ? `-filter${sel}` : '-af', filter);
  return args;
}

function sanitizeIsoLang(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  if (/^[a-z]{2,3}$/.test(v)) return v;
  if (v.startsWith('portug') || v.startsWith('pt-')) return 'por';
  if (v.startsWith('english') || v.startsWith('en-')) return 'eng';
  if (v.startsWith('spanish') || v.startsWith('es-')) return 'spa';
  if (v.startsWith('french') || v.startsWith('fr-')) return 'fra';
  if (v.startsWith('german') || v.startsWith('de-')) return 'deu';
  if (v.startsWith('italian') || v.startsWith('it-')) return 'ita';
  if (v.startsWith('japanese') || v.startsWith('ja-')) return 'jpn';
  return undefined;
}

export function buildDualAudioMappingArgs(
  primaryMap: string,
  audioTranscode: MuxAudioTranscode | undefined,
  secondaryAudio: MuxSecondaryAudio | undefined,
  primaryAudioLanguage: string | undefined,
  options: { resetFirstPts?: boolean; outputStartSec?: number } = {}
): string[] {
  const args: string[] = ['-map', '0:v:0', '-map', primaryMap];
  if (secondaryAudio) {
    args.push('-map', `0:a:${secondaryAudio.trackIndex}`);
  }
  args.push('-map_chapters', '-1', '-map_metadata', '-1', '-c:v', 'copy');
  args.push(...buildAudioCodecArgs(audioTranscode, 0, options));
  if (secondaryAudio) {
    args.push(
      ...buildAudioCodecArgs(secondaryAudio.transcode, 1, options),
      '-disposition:a:0',
      'default',
      '-disposition:a:1',
      '0'
    );
    const pLang = sanitizeIsoLang(primaryAudioLanguage);
    const sLang = sanitizeIsoLang(secondaryAudio.language);
    if (pLang) args.push('-metadata:s:a:0', `language=${pLang}`);
    if (sLang) args.push('-metadata:s:a:1', `language=${sLang}`);
  }
  return args;
}

function segmentFile(dir: string, index: number): string {
  return path.join(dir, 'segments', `${index}.ts`);
}

function headersFor(common: Record<string, string> | undefined, specific: Record<string, string> | undefined): Record<string, string> {
  return { ...common, ...specific };
}

/** Case-insensitive names, trimmed values and a fixed order keep the key stable. */
function canonicalHeaders(headers: Record<string, string>): [string, string][] {
  const byName = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    const name = key.trim().toLowerCase();
    if (name) byName.set(name, String(value).trim());
  }
  return [...byName.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

type SyncOffsetCacheState = 'ok' | 'timeout' | 'incompatible';

interface SyncOffsetCacheEntry {
  offsetSec: number;
  incompatibleCut?: boolean;
  /** `ok`, short-lived `timeout`, or a confirmed unusable pair. Missing = legacy. */
  state?: SyncOffsetCacheState;
  /** Version of the sync pipeline that produced this entry. */
  syncVersion?: number;
  /** Cross-release frame alignment before the dub-track correction. */
  videoOffsetSec?: number;
  /** Measured delay of the target-language track relative to its reference track. */
  dubOffsetSec?: number;
  /** False when the donor had no usable reference track or audio alignment was inconclusive. */
  dubVerified?: boolean;
  dubConfidence?: number;
  updatedAt: number;
}

interface CombinedSyncDetection {
  offsetSec: number;
  confidence?: number;
  incompatibleCut?: boolean;
  mismatch?: boolean;
  videoOffsetSec?: number;
  dubOffsetSec?: number;
  dubVerified?: boolean;
  dubConfidence?: number;
}

const SYNC_OFFSET_CACHE_MAX = 500;
const SYNC_OFFSET_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SYNC_OFFSET_TIMEOUT_TTL_MS = 90 * 1000;

function syncOffsetCacheTtlMs(entry: SyncOffsetCacheEntry): number {
  return entry.state === 'timeout'
    ? SYNC_OFFSET_TIMEOUT_TTL_MS
    : SYNC_OFFSET_CACHE_TTL_MS;
}

function sameOffsetSec(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6;
}

function parseSyncOffsetRows(
  raw: string,
  now: number
): Map<string, SyncOffsetCacheEntry> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const map = new Map<string, SyncOffsetCacheEntry>();
  for (const row of parsed.slice(-SYNC_OFFSET_CACHE_MAX)) {
    if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
    const rawEntry = row[1] as Partial<SyncOffsetCacheEntry> | null;
    if (
      !rawEntry ||
      typeof rawEntry !== 'object' ||
      typeof rawEntry.offsetSec !== 'number' ||
      !Number.isFinite(rawEntry.offsetSec) ||
      typeof rawEntry.updatedAt !== 'number' ||
      !Number.isFinite(rawEntry.updatedAt)
    ) {
      continue;
    }
    if (
      rawEntry.state !== undefined &&
      rawEntry.state !== 'ok' &&
      rawEntry.state !== 'timeout' &&
      rawEntry.state !== 'incompatible'
    ) {
      continue;
    }
    // Legacy "ok" offsets predate dub-track alignment; re-evaluate them once so
    // releases with a delayed dub track (e.g. Dune) pick up the correction.
    if (
      rawEntry.state !== 'timeout' &&
      rawEntry.syncVersion !== SYNC_OFFSET_CACHE_VERSION
    ) {
      continue;
    }
    const entry: SyncOffsetCacheEntry = {
      offsetSec: rawEntry.offsetSec,
      updatedAt: rawEntry.updatedAt,
      ...(rawEntry.incompatibleCut === true ? { incompatibleCut: true } : {}),
      ...(rawEntry.state ? { state: rawEntry.state } : {}),
      ...(typeof rawEntry.videoOffsetSec === 'number' &&
      Number.isFinite(rawEntry.videoOffsetSec)
        ? { videoOffsetSec: rawEntry.videoOffsetSec }
        : {}),
      ...(typeof rawEntry.dubOffsetSec === 'number' &&
      Number.isFinite(rawEntry.dubOffsetSec)
        ? { dubOffsetSec: rawEntry.dubOffsetSec }
        : {}),
      ...(typeof rawEntry.dubVerified === 'boolean'
        ? { dubVerified: rawEntry.dubVerified }
        : {}),
      ...(typeof rawEntry.dubConfidence === 'number' &&
      Number.isFinite(rawEntry.dubConfidence)
        ? { dubConfidence: rawEntry.dubConfidence }
        : {}),
      ...(rawEntry.syncVersion === SYNC_OFFSET_CACHE_VERSION
        ? { syncVersion: SYNC_OFFSET_CACHE_VERSION }
        : {}),
    };
    if (now - entry.updatedAt <= syncOffsetCacheTtlMs(entry)) {
      map.set(row[0], entry);
    }
  }
  return map;
}

async function readSyncOffsetMap(
  cacheRoot: string
): Promise<Map<string, SyncOffsetCacheEntry>> {
  const file = path.join(cacheRoot, 'sync-offsets.json');
  const now = Date.now();
  for (const candidate of [file, `${file}.bak`]) {
    const raw = await readFile(candidate, 'utf8').catch(() => null);
    if (raw === null) continue;
    const map = parseSyncOffsetRows(raw, now);
    if (!map) continue;
    if (candidate !== file) {
      // Restore the primary from the last good backup without clobbering it.
      await atomicWrite(file, raw, false).catch(() => undefined);
    }
    return map;
  }
  return new Map();
}

export interface SyncOffsetSummaryEntry extends SyncOffsetCacheEntry {
  key: string;
}

export async function listSyncOffsetEntries(
  cacheRoot: string
): Promise<SyncOffsetSummaryEntry[]> {
  const map = await readSyncOffsetMap(cacheRoot);
  return [...map.entries()]
    .map(([key, entry]) => ({ key, ...entry }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function isValidSyncOffsetKey(key: string): boolean {
  if (typeof key !== 'string') return false;
  const cleanKey = key.trim();
  if (!cleanKey || cleanKey.length > 512) return false;
  if (cleanKey === '.' || cleanKey === '..') return false;
  if (/[\u0000-\u001f\u007f/\\]/.test(cleanKey)) return false;
  return true;
}

const syncOffsetLocks = new Map<string, Promise<unknown>>();

function withSyncOffsetLock<T>(
  cacheRoot: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = path.resolve(cacheRoot);
  const prev = syncOffsetLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.finally(() => {
    if (syncOffsetLocks.get(key) === tail) syncOffsetLocks.delete(key);
  });
  syncOffsetLocks.set(key, tail);
  return next;
}

export async function deleteSyncOffsetEntry(
  key: string,
  cacheRoot: string
): Promise<boolean> {
  const cleanKey = key.trim();
  if (!isValidSyncOffsetKey(key)) return false;
  return withSyncOffsetLock(cacheRoot, async () => {
    const map = await readSyncOffsetMap(cacheRoot);
    if (!map.delete(cleanKey)) return false;
    const file = path.join(cacheRoot, 'sync-offsets.json');
    await atomicWrite(file, JSON.stringify([...map]));
    return true;
  });
}

export interface ReleaseSyncCacheKeyInput {
  videoFilename?: string;
  videoDurationSec?: number;
  audioUrl: string;
  audioFilename?: string;
  audioDurationSec?: number;
  audioTrackIndex?: number;
}

/**
 * Release-level key for `sync-offsets.json` and cross-preset single-flight.
 * Matches `buildSyncCacheKey` in `packages/server/src/routes/mux.ts`.
 */
export function buildReleaseSyncCacheKey(
  input: ReleaseSyncCacheKeyInput
): string | undefined {
  if (!input.videoFilename) return undefined;
  let audioHost = '';
  try {
    audioHost = new URL(input.audioUrl).host;
  } catch {
    // keep empty host
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.videoFilename,
        Math.round((input.videoDurationSec ?? 0) * 10),
        audioHost,
        input.audioFilename ?? '',
        Math.round((input.audioDurationSec ?? 0) * 10),
        input.audioTrackIndex ?? 0,
      ])
    )
    .digest('hex');
}

export type AutoSyncPriority = 'interactive' | 'background';

interface AutoSyncSlotHolder {
  priority: AutoSyncPriority;
  controller: AbortController;
}

interface AutoSyncSlotWaiter {
  priority: AutoSyncPriority;
  grant: () => void;
}

let activeAutoSyncSlot: AutoSyncSlotHolder | null = null;
const autoSyncSlotQueue: AutoSyncSlotWaiter[] = [];

function dequeueNextAutoSyncWaiter(): void {
  if (activeAutoSyncSlot || autoSyncSlotQueue.length === 0) return;
  const interactiveIdx = autoSyncSlotQueue.findIndex(
    (w) => w.priority === 'interactive'
  );
  const idx = interactiveIdx >= 0 ? interactiveIdx : 0;
  const [next] = autoSyncSlotQueue.splice(idx, 1);
  next?.grant();
}

/**
 * Global 1-slot auto-sync semaphore shared between HLS sessions, warm preloads,
 * and Direct (Client) probes. Interactive HLS playback preempts background
 * listing/warm probes so two presets never compete for origin bandwidth.
 */
export async function withAutoSyncSlot<T>(
  priority: AutoSyncPriority,
  signal: AbortSignal | undefined,
  fn: (slotSignal: AbortSignal) => Promise<T>
): Promise<T | null> {
  if (signal?.aborted) return null;
  if (
    activeAutoSyncSlot &&
    priority === 'interactive' &&
    activeAutoSyncSlot.priority === 'background'
  ) {
    activeAutoSyncSlot.controller.abort();
  }
  while (activeAutoSyncSlot) {
    const acquired = await new Promise<boolean>((resolve) => {
      const waiter: AutoSyncSlotWaiter = {
        priority,
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(true);
        },
      };
      const onAbort = () => {
        const idx = autoSyncSlotQueue.indexOf(waiter);
        if (idx >= 0) autoSyncSlotQueue.splice(idx, 1);
        resolve(false);
      };
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      autoSyncSlotQueue.push(waiter);
    });
    if (!acquired || signal?.aborted) return null;
  }

  const slotController = new AbortController();
  const holder: AutoSyncSlotHolder = { priority, controller: slotController };
  activeAutoSyncSlot = holder;
  const onCallerAbort = () => slotController.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  try {
    return await fn(slotController.signal);
  } finally {
    signal?.removeEventListener('abort', onCallerAbort);
    if (activeAutoSyncSlot === holder) {
      activeAutoSyncSlot = null;
      dequeueNextAutoSyncWaiter();
    }
  }
}

const inFlightAutoSyncByKey = new Map<
  string,
  {
    controller: AbortController;
    waiters: number;
    promise: Promise<CombinedSyncDetection | null>;
    promoteInteractive?: () => void;
  }
>();

function runSharedAutoSync(
  key: string | undefined,
  signal: AbortSignal,
  run: (sharedSignal: AbortSignal) => Promise<CombinedSyncDetection | null>,
  priority: AutoSyncPriority = 'interactive'
): Promise<CombinedSyncDetection | null> {
  if (!key) {
    return withAutoSyncSlot(priority, signal, run);
  }
  let entry = inFlightAutoSyncByKey.get(key);
  if (entry) {
    if (priority === 'interactive') entry.promoteInteractive?.();
  } else {
    const controller = new AbortController();
    let promoted = priority === 'interactive';
    const promise = withAutoSyncSlot(
      priority,
      controller.signal,
      (slotSignal) => {
        if (promoted && activeAutoSyncSlot?.controller.signal === slotSignal) {
          activeAutoSyncSlot.priority = 'interactive';
        }
        return run(slotSignal);
      }
    ).finally(() => {
      if (inFlightAutoSyncByKey.get(key) === entry) {
        inFlightAutoSyncByKey.delete(key);
      }
    });
    entry = {
      controller,
      waiters: 0,
      promise,
      promoteInteractive: () => {
        promoted = true;
        if (activeAutoSyncSlot) {
          activeAutoSyncSlot.priority = 'interactive';
        }
      },
    };
    inFlightAutoSyncByKey.set(key, entry);
  }
  const active = entry;
  active.waiters++;
  return new Promise<CombinedSyncDetection | null>((resolve) => {
    let settled = false;
    const detach = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      active.waiters = Math.max(0, active.waiters - 1);
      if (active.waiters === 0) active.controller.abort();
    };
    const onAbort = () => {
      detach();
      resolve(null);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    active.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        active.waiters = Math.max(0, active.waiters - 1);
        resolve(result);
      },
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        active.waiters = Math.max(0, active.waiters - 1);
        resolve(null);
      }
    );
  });
}

/**
 * Join an already running HLS auto-sync for `key` (if any) without spawning a
 * duplicate ffmpeg job or aborting HLS if the caller times out.
 */
export function awaitInFlightAutoSync(
  key: string | undefined,
  signal?: AbortSignal
): Promise<CombinedSyncDetection | null> | null {
  if (!key) return null;
  const active = inFlightAutoSyncByKey.get(key);
  if (!active) return null;
  return new Promise<CombinedSyncDetection | null>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(null);
    };
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    active.promise.then(
      (result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      },
      () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(null);
      }
    );
  });
}

export async function readPersistedSyncOffset(
  cacheRoot: string,
  key: string | undefined
): Promise<{ offsetSec: number; confidence?: number } | undefined> {
  const entry = await readSyncOffsetCache(cacheRoot, key);
  if (!entry) return undefined;
  if (entry.state === 'timeout' || entry.state === 'incompatible') {
    return undefined;
  }
  if (!Number.isFinite(entry.offsetSec)) return undefined;
  return {
    offsetSec: entry.offsetSec,
    ...(entry.dubConfidence !== undefined
      ? { confidence: entry.dubConfidence }
      : {}),
  };
}

export async function writePersistedSyncOffset(
  cacheRoot: string,
  key: string | undefined,
  offsetSec: number,
  confidence?: number
): Promise<void> {
  if (!key || !Number.isFinite(offsetSec)) return;
  await mkdir(cacheRoot, { recursive: true });
  await writeSyncOffsetCache(cacheRoot, key, {
    offsetSec,
    updatedAt: Date.now(),
    state: 'ok',
    dubOffsetSec: offsetSec,
    dubVerified: true,
    syncVersion: SYNC_OFFSET_CACHE_VERSION,
    ...(confidence !== undefined ? { dubConfidence: confidence } : {}),
  });
}

async function readSyncOffsetCache(
  cacheRoot: string,
  key: string | undefined
): Promise<SyncOffsetCacheEntry | undefined> {
  if (!key) return undefined;
  const map = await readSyncOffsetMap(cacheRoot);
  return map.get(key);
}

async function writeSyncOffsetCache(
  cacheRoot: string,
  key: string | undefined,
  entry: SyncOffsetCacheEntry
): Promise<void> {
  if (!key) return;
  return withSyncOffsetLock(cacheRoot, async () => {
    const map = await readSyncOffsetMap(cacheRoot);
    map.delete(key);
    map.set(key, entry);
    while (map.size > SYNC_OFFSET_CACHE_MAX) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    const file = path.join(cacheRoot, 'sync-offsets.json');
    try {
      await atomicWrite(file, JSON.stringify([...map]));
    } catch {
      // Cache persistence is best effort; playback still has the in-memory offset.
    }
  });
}

export function cacheKey(
  options: HlsSessionOptions,
  videoHeaders: Record<string, string>,
  audioHeaders: Record<string, string>
): string {
  const input = [
    options.videoUrl,
    options.audioUrl,
    options.audioTrackIndex ?? 0,
    canonicalHeaders(videoHeaders),
    canonicalHeaders(audioHeaders),
    options.secondaryAudio
      ? [
          options.secondaryAudio.trackIndex,
          options.secondaryAudio.language ?? null,
          options.secondaryAudio.transcode
            ? [
                options.secondaryAudio.transcode.codec,
                options.secondaryAudio.transcode.bitrate,
                options.secondaryAudio.transcode.channels ?? null,
              ]
            : null,
        ]
      : null,
    options.audioTranscode
      ? [
          options.audioTranscode.codec,
          options.audioTranscode.bitrate,
          options.audioTranscode.channels ?? null,
          options.audioTranscode.tempoRatio ?? null,
        ]
      : null,
  ];
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export type InputRole = 'video' | 'audio';

function tagInputError<T extends object>(error: T, role: InputRole): T {
  const tagged = error as T & { role?: InputRole };
  if (!tagged.role) tagged.role = role;
  return tagged;
}

function tagInputRole(role: InputRole) {
  return (error: unknown): never => {
    if (error && typeof error === 'object') {
      tagInputError(error, role);
    }
    throw error;
  };
}

async function withInputRole<T>(role: InputRole, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error && typeof error === 'object') {
      tagInputError(error, role);
    }
    throw error;
  }
}

function playlistUrlMarkers(playlist: string): string[] {
  const markers = new Set<string>();
  for (const match of playlist.matchAll(/https?:\/\/[^\s"']+/g)) {
    markers.add(match[0]);
  }
  return [...markers];
}

function errorInputRole(error: unknown): InputRole | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const role = (error as { role?: unknown }).role;
  return role === 'video' || role === 'audio' ? role : undefined;
}

/** Carry role and explicit final URLs across a sanitized error wrapper. */
function copyInputErrorMeta(target: Error, source: unknown): Error {
  if (!source || typeof source !== 'object') return target;
  const record = source as {
    role?: unknown;
    resolvedUrl?: unknown;
    finalUrl?: unknown;
    code?: unknown;
  };
  const tagged = target as Error & {
    role?: InputRole;
    resolvedUrl?: string;
    finalUrl?: string;
    code?: string;
  };
  const role = errorInputRole(source);
  if (role) tagged.role = role;
  if (typeof record.resolvedUrl === 'string') {
    tagged.resolvedUrl = record.resolvedUrl;
  }
  if (typeof record.finalUrl === 'string') {
    tagged.finalUrl = record.finalUrl;
  }
  if (typeof record.code === 'string') {
    tagged.code = record.code;
  }
  return target;
}

function safeMessage(error: unknown, options?: Pick<HlsSessionOptions, 'videoUrl' | 'audioUrl' | 'headers' | 'videoHeaders' | 'audioHeaders'>): string {
  let message = error instanceof Error ? error.message : String(error);
  if (options) {
    const secrets = [
      options.videoUrl,
      options.audioUrl,
      ...Object.values(options.headers ?? {}),
      ...Object.values(options.videoHeaders ?? {}),
      ...Object.values(options.audioHeaders ?? {}),
    ];
    for (const secret of secrets) {
      if (secret) message = message.split(secret).join('[redacted]');
    }
  }
  return message.replace(/https?:\/\/\S+/gi, '[redacted URL]').replace(/[\r\n]+/g, ' ').slice(0, 1000);
}

async function atomicWrite(
  file: string,
  data: string,
  preserveBackup = true
): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const tmp = path.join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    // Cache metadata is disposable and validated by parseMetadata (bad files
    // fall back to .bak). Do NOT fsync here: on this host a journal commit can
    // block for seconds while a background worker writes 60 MB segments, and
    // every index update (segment publish, cache hit touch, playlist prepare)
    // holds the shared root lock. Atomic rename keeps readers consistent.
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(data, 'utf8');
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600);
    const backup = `${file}.bak`;
    if (preserveBackup) {
      // Keep the last good generation as .bak before swapping the primary in.
      try {
        await rename(file, backup);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          await rm(backup, { force: true }).catch(() => undefined);
          await rename(file, backup).catch(() => undefined);
        }
      }
    }
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function parseMetadata(raw: string): CacheMetadata | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const meta = value as Partial<CacheMetadata>;
  if (meta.version !== CACHE_VERSION || !isFiniteNumber(meta.duration) || meta.duration <= 0) return null;
  const totalBytes = meta.bytes;
  if (typeof totalBytes !== 'number' || !Number.isSafeInteger(totalBytes) || totalBytes < 0 || !isFiniteNumber(meta.lastAccess)) return null;
  if (!Array.isArray(meta.cuts) || meta.cuts.length < 2 || !meta.cuts.every(isFiniteNumber)) return null;
  if (!Array.isArray(meta.keyframes) || !meta.keyframes.every(isFiniteNumber)) return null;
  if (!Array.isArray(meta.segments)) return null;
  if (meta.audioOffsetSec !== undefined && !isFiniteNumber(meta.audioOffsetSec)) return null;
  if (meta.syncVersion !== undefined && !isFiniteNumber(meta.syncVersion)) return null;
  if (Math.abs(meta.cuts[meta.cuts.length - 1] - meta.duration) > 1e-3) return null;
  const segments: SegmentMeta[] = [];
  for (let i = 0; i < meta.segments.length; i++) {
    const seg = meta.segments[i] as Partial<SegmentMeta> | null;
    if (!seg || seg.index !== i || !isFiniteNumber(seg.start) || !isFiniteNumber(seg.end) || seg.end <= seg.start) return null;
    const bytes = seg.bytes;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || !isFiniteNumber(seg.lastAccess)) return null;
    if (seg.offsetSec !== undefined && !isFiniteNumber(seg.offsetSec)) return null;
    if (Math.abs(seg.start - meta.cuts[i]) > 1e-6 || Math.abs(seg.end - meta.cuts[i + 1]) > 1e-6) return null;
    segments.push({
      index: i,
      start: seg.start,
      end: seg.end,
      bytes,
      lastAccess: seg.lastAccess,
      ...(isFiniteNumber(seg.offsetSec) ? { offsetSec: seg.offsetSec } : {}),
    });
  }
  if (segments.length !== meta.cuts.length - 1) return null;
  for (let i = 1; i < meta.keyframes.length; i++) {
    if (meta.keyframes[i] <= meta.keyframes[i - 1]) return null;
  }
  return {
    version: CACHE_VERSION,
    duration: meta.duration,
    keyframes: meta.keyframes,
    cuts: meta.cuts,
    segments,
    bytes: totalBytes,
    lastAccess: meta.lastAccess,
    ...(isFiniteNumber(meta.audioOffsetSec)
      ? { audioOffsetSec: meta.audioOffsetSec }
      : {}),
    ...(isFiniteNumber(meta.syncVersion)
      ? { syncVersion: meta.syncVersion }
      : {}),
  };
}

async function readMetadata(dir: string): Promise<CacheMetadata | null> {
  const file = path.join(dir, 'index.json');
  for (const candidate of [file, `${file}.bak`]) {
    const raw = await readFile(candidate, 'utf8').catch(() => null);
    if (raw === null) continue;
    const meta = parseMetadata(raw);
    if (!meta) continue;
    if (candidate !== file) {
      // Recover the primary from the last good backup without clobbering it.
      await atomicWrite(file, raw, false).catch(() => undefined);
    }
    return meta;
  }
  return null;
}

let metadataWriteCount = 0;

/** Diagnostic hook: number of main index.json writes in this process. */
export function hlsMetadataWriteCount(): number {
  return metadataWriteCount;
}

function writeMetadata(dir: string, meta: CacheMetadata): Promise<void> {
  metadataWriteCount += 1;
  return atomicWrite(path.join(dir, 'index.json'), JSON.stringify(meta));
}

const DEFAULT_METADATA_PERSIST_DEBOUNCE_MS = 1_000;

function metadataPersistDebounceMs(): number {
  const raw = process.env.MUX_HLS_PERSIST_DEBOUNCE_MS?.trim();
  if (!raw) return DEFAULT_METADATA_PERSIST_DEBOUNCE_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_METADATA_PERSIST_DEBOUNCE_MS;
}

function persistStateFor(state: RootState, key: string): PersistState {
  let persist = state.persistByKey.get(key);
  if (!persist) {
    persist = { rev: 0, writtenRev: 0, dirty: false };
    state.persistByKey.set(key, persist);
  }
  return persist;
}

function clearPersistTimer(persist: PersistState): void {
  if (persist.timer) {
    clearTimeout(persist.timer);
    persist.timer = undefined;
  }
}

/**
 * Starts one metadata writer outside the root lock. It serializes metadata at
 * write time (never under the root lock) and debounces further mutations so a
 * busy key writes at most about once per debounce interval.
 */
function kickPersist(state: RootState, key: string, persist: PersistState): void {
  if (persist.running) return;
  clearPersistTimer(persist);
  const run = (async () => {
    while (persist.dirty) {
      const rev = persist.rev;
      persist.dirty = false;
      const meta = state.metaByKey.get(key);
      if (!meta) {
        persist.writtenRev = Math.max(persist.writtenRev, rev);
        break;
      }
      let snapshot: string;
      try {
        snapshot = JSON.stringify(meta);
      } catch (error) {
        persist.writtenRev = Math.max(persist.writtenRev, rev);
        logger.debug(
          { error: safeMessage(error) },
          'HLS cache metadata serialization failed'
        );
        break;
      }
      try {
        metadataWriteCount += 1;
        await atomicWrite(path.join(state.dir, key, 'index.json'), snapshot);
      } catch (error) {
        // Cache metadata is disposable; a failed snapshot must not wedge the
        // writer or a durability barrier forever.
        logger.debug(
          { error: safeMessage(error) },
          'HLS cache metadata write failed'
        );
      }
      persist.writtenRev = Math.max(persist.writtenRev, rev);
      // Only one snapshot per turn; mutations that arrived during the write
      // are debounced from the finally block instead of written immediately.
      break;
    }
  })().finally(() => {
    if (persist.running === run) persist.running = undefined;
    if (persist.dirty && !persist.timer) {
      persist.timer = setTimeout(() => {
        persist.timer = undefined;
        kickPersist(state, key, persist);
      }, metadataPersistDebounceMs());
      persist.timer.unref?.();
    }
  });
  persist.running = run;
}

/** Marks metadata dirty under the root lock; no serialization or disk I/O here. */
function schedulePersistLocked(state: RootState, key: string): number {
  const persist = persistStateFor(state, key);
  persist.rev += 1;
  persist.dirty = true;
  if (!persist.timer && !persist.running) {
    persist.timer = setTimeout(() => {
      persist.timer = undefined;
      kickPersist(state, key, persist);
    }, metadataPersistDebounceMs());
    persist.timer.unref?.();
  }
  return persist.rev;
}

/** Durability barrier: waits until the snapshot at targetRev (or newer) is written. */
async function flushPersist(
  state: RootState,
  key: string,
  targetRev?: number
): Promise<void> {
  const initial = state.persistByKey.get(key);
  if (!initial) return;
  const target = targetRev ?? initial.rev;
  for (let guard = 0; guard < 100; guard++) {
    const persist = state.persistByKey.get(key);
    if (!persist) return;
    clearPersistTimer(persist);
    if (persist.running) {
      await persist.running;
      continue;
    }
    if (!persist.dirty) {
      if (persist.writtenRev >= target) return;
      return;
    }
    kickPersist(state, key, persist);
    await persist.running;
  }
}

/** Invalidates queued snapshots and waits for an in-flight write (eviction). */
async function stopPersist(state: RootState, key: string): Promise<void> {
  const persist = state.persistByKey.get(key);
  if (!persist) return;
  clearPersistTimer(persist);
  persist.rev += 1;
  persist.dirty = false;
  await persist.running?.catch(() => undefined);
  state.persistByKey.delete(key);
}

function setKeyBytes(state: RootState, key: string, bytes: number): void {
  const previous = state.byKey.get(key) ?? 0;
  if (bytes <= 0) state.byKey.delete(key);
  else state.byKey.set(key, bytes);
  state.bytes = Math.max(0, state.bytes + bytes - previous);
}

/**
 * A cached segment is reusable only when its timeline offset matches this
 * session. Legacy files without a tag were produced with meta.audioOffsetSec.
 */
function segmentMatchesOffset(
  meta: CacheMetadata,
  seg: SegmentMeta | undefined,
  offsetSec: number
): boolean {
  if (!seg) return false;
  if (isFiniteNumber(seg.offsetSec)) return sameOffsetSec(seg.offsetSec, offsetSec);
  const legacyOffset = isFiniteNumber(meta.audioOffsetSec) ? meta.audioOffsetSec : 0;
  return sameOffsetSec(legacyOffset, offsetSec);
}

async function sizeOf(file: string): Promise<number> {
  const info = await stat(file).catch(() => null);
  return info?.isFile() && info.size > 0 ? info.size : 0;
}

function withLock<T>(state: RootState, fn: () => Promise<T>): Promise<T> {
  const run = state.queue.then(fn, fn);
  state.queue = run.then(() => undefined, () => undefined);
  return run;
}

/** Aborts when any source signal aborts (portable stand-in for AbortSignal.any). */
function combineAbortSignals(...signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

async function scanRoot(state: RootState): Promise<void> {
  const names = await readdir(state.dir).catch(() => []);
  for (const key of names) {
    if (!KEY_DIR.test(key)) continue;
    const dir = path.join(state.dir, key);
    const meta = await readMetadata(dir);
    if (!meta) continue;
    let bytes = 0;
    for (const seg of meta.segments) {
      const size = await sizeOf(segmentFile(dir, seg.index));
      seg.bytes = size;
      bytes += size;
    }
    if (bytes !== meta.bytes) {
      meta.bytes = bytes;
      await writeMetadata(dir, meta).catch(() => undefined);
    }
    state.byKey.set(key, bytes);
    state.metaByKey.set(key, meta);
    state.bytes += bytes;
  }
}

function refreshRootLimit(state: RootState): void {
  if (state.limits.size === 0) return;
  state.maxBytes = Math.max(...state.limits.values());
}

function releaseRootLimit(root: RootState, token: symbol): void {
  if (!root.limits.delete(token)) return;
  refreshRootLimit(root);
}

async function getRoot(
  cacheRoot: string,
  maxBytes: number,
  limitToken: symbol
): Promise<RootState> {
  const dir = path.resolve(cacheRoot);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  let state = roots.get(dir);
  if (!state) {
    state = {
      dir,
      maxBytes,
      limits: new Map(),
      ready: Promise.resolve(),
      queue: Promise.resolve(),
      bytes: 0,
      byKey: new Map(),
      metaByKey: new Map(),
      persistByKey: new Map(),
      activeKeys: new Map(),
      pinned: new Map(),
    };
    roots.set(dir, state);
    state.ready = scanRoot(state);
  }
  state.limits.set(limitToken, maxBytes);
  refreshRootLimit(state);
  await state.ready;
  return state;
}

async function unlinkInside(state: RootState, file: string): Promise<void> {
  const resolved = path.resolve(file);
  if (!resolved.startsWith(state.dir + path.sep)) return;
  await rm(resolved, { force: true });
}

/**
 * Eviction paths run under the root lock, use in-memory metadata only and
 * schedule one debounced metadata write per affected key.
 */
async function evictInactiveTo(state: RootState, need: number): Promise<number> {
  let freed = 0;
  while (freed < need) {
    let victimKey: string | undefined;
    let victimMeta: CacheMetadata | undefined;
    for (const [key, meta] of state.metaByKey) {
      if ((state.activeKeys.get(key) ?? 0) > 0 || meta.bytes <= 0) continue;
      if (!victimMeta || meta.lastAccess < victimMeta.lastAccess) {
        victimKey = key;
        victimMeta = meta;
      }
    }
    if (!victimKey || !victimMeta) break;
    await stopPersist(state, victimKey);
    const dir = path.join(state.dir, victimKey);
    let removed = 0;
    for (const seg of victimMeta.segments) {
      if (seg.bytes <= 0) continue;
      try {
        await unlinkInside(state, segmentFile(dir, seg.index));
        removed += seg.bytes;
        seg.bytes = 0;
      } catch {
        // Keep unremoved bytes accounted; never subtract before rm succeeds.
      }
    }
    if (removed > 0) {
      victimMeta.bytes = victimMeta.segments.reduce(
        (sum, seg) => sum + seg.bytes,
        0
      );
      setKeyBytes(state, victimKey, victimMeta.bytes);
      freed += removed;
    }
    if (victimMeta.bytes <= 0) {
      await unlinkInside(state, path.join(dir, 'index.json')).catch(
        () => undefined
      );
      await unlinkInside(state, path.join(dir, 'index.json.bak')).catch(
        () => undefined
      );
      state.metaByKey.delete(victimKey);
      setKeyBytes(state, victimKey, 0);
    } else {
      schedulePersistLocked(state, victimKey);
    }
    if (removed === 0) break;
  }
  return freed;
}

function pinSegment(root: RootState, pin: string): void {
  root.pinned.set(pin, (root.pinned.get(pin) ?? 0) + 1);
}

function unpinSegment(root: RootState, pin: string): void {
  const next = (root.pinned.get(pin) ?? 0) - 1;
  if (next <= 0) root.pinned.delete(pin);
  else root.pinned.set(pin, next);
}

function isPinned(root: RootState, pin: string): boolean {
  return (root.pinned.get(pin) ?? 0) > 0;
}

async function evictOldestSegmentsTo(state: RootState, need: number): Promise<number> {
  const candidates: Array<{ key: string; seg: SegmentMeta }> = [];
  for (const [key, meta] of state.metaByKey) {
    for (const seg of meta.segments) {
      if (seg.bytes <= 0 || isPinned(state, `${key}:${seg.index}`)) continue;
      candidates.push({ key, seg });
    }
  }
  candidates.sort((a, b) => a.seg.lastAccess - b.seg.lastAccess);
  let freed = 0;
  const dirtyKeys = new Set<string>();
  for (const candidate of candidates) {
    if (freed >= need) break;
    const meta = state.metaByKey.get(candidate.key);
    if (
      !meta ||
      meta.segments[candidate.seg.index] !== candidate.seg ||
      candidate.seg.bytes <= 0 ||
      isPinned(state, `${candidate.key}:${candidate.seg.index}`)
    ) {
      continue;
    }
    try {
      await unlinkInside(
        state,
        segmentFile(path.join(state.dir, candidate.key), candidate.seg.index)
      );
    } catch {
      continue;
    }
    freed += candidate.seg.bytes;
    candidate.seg.bytes = 0;
    dirtyKeys.add(candidate.key);
  }
  for (const key of dirtyKeys) {
    const meta = state.metaByKey.get(key);
    if (!meta) continue;
    meta.bytes = meta.segments.reduce((sum, seg) => sum + seg.bytes, 0);
    setKeyBytes(state, key, meta.bytes);
    schedulePersistLocked(state, key);
  }
  return freed;
}

const DEFAULT_MIN_FREE_DISK_BYTES = 1 * 1024 ** 3;

function minFreeDiskBytes(): number {
  const raw = Number(process.env.MUX_HLS_MIN_FREE_BYTES);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_MIN_FREE_DISK_BYTES;
}

async function freeDiskBytes(dir: string): Promise<number | null> {
  try {
    const info = await statfs(dir);
    const free = Number(info.bavail) * Number(info.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

async function enforceLimit(state: RootState, onEvict: (bytes: number) => void): Promise<void> {
  const minFree = minFreeDiskBytes();
  let guard = 0;
  while (guard++ < 100) {
    let need = state.bytes - state.maxBytes;
    if (need <= 0 && state.bytes > 0 && minFree > 0) {
      const free = await freeDiskBytes(state.dir);
      if (free !== null && free < minFree) {
        const floor = Math.min(
          state.bytes,
          Math.max(64 * 1024 * 1024, Math.floor(state.maxBytes * 0.05))
        );
        need = Math.min(state.bytes, Math.max(minFree - free, floor));
      }
    }
    if (need <= 0) break;
    let freed = await evictInactiveTo(state, need);
    if (freed <= 0) freed = await evictOldestSegmentsTo(state, need);
    if (freed <= 0) break;
    onEvict(freed);
  }
}

async function touchSegment(ctx: SessionContext, index: number): Promise<void> {
  await withLock(ctx.root, async () => {
    const meta = ctx.root.metaByKey.get(ctx.key);
    if (!meta?.segments[index]) return;
    const now = Date.now();
    meta.segments[index].lastAccess = now;
    meta.lastAccess = now;
    schedulePersistLocked(ctx.root, ctx.key);
  });
}

async function recordSegmentBytes(ctx: SessionContext, index: number, size: number, onEvict: (bytes: number) => void): Promise<void> {
  await withLock(ctx.root, async () => {
    const meta = ctx.root.metaByKey.get(ctx.key);
    if (!meta?.segments[index]) return;
    const now = Date.now();
    meta.segments[index].bytes = size;
    meta.segments[index].lastAccess = now;
    meta.segments[index].offsetSec = ctx.audioOffsetSec;
    meta.lastAccess = now;
    meta.bytes = meta.segments.reduce((sum, seg) => sum + seg.bytes, 0);
    setKeyBytes(ctx.root, ctx.key, meta.bytes);
    schedulePersistLocked(ctx.root, ctx.key);
    await enforceLimit(ctx.root, onEvict);
  });
}

function buildPlaylist(segments: readonly Mp4Segment[], target: number): string {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${target}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
  ];
  for (const segment of segments) {
    // Must match the server route: /mux/:sessionId/segment/:n.ts
    lines.push(`#EXTINF:${(segment.end - segment.start).toFixed(6)},`, `segment/${segment.index}.ts`);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

/**
 * Per-read inactivity timeout: aborts if opening or the gap between consecutive
 * data chunks exceeds `timeoutMs`, without killing active long-lived streams
 * (such as a 600s 4K background worker) after 30s of wall-clock time.
 */
function timedReader(file: FileReader, timeoutMs: number): FileReader {
  return {
    size: file.size,
    hlsUrl: file.hlsUrl,
    onRead: file.onRead,
    open: async (start, end, signal) => {
      const idle = new AbortController();
      const combined = AbortSignal.any([signal, idle.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const bump = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(
          () => idle.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
          timeoutMs
        );
        timer.unref();
      };
      const clear = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      bump();
      try {
        const stream = await file.open(start, end, combined);
        bump();
        stream.on('data', bump);
        stream.once('end', clear);
        stream.once('close', clear);
        stream.once('error', clear);
        return stream;
      } catch (error) {
        clear();
        throw error;
      }
    },
  };
}

/**
 * Verifies a muxed MPEG-TS segment actually carries packets on more than one
 * elementary PID (i.e. both video and audio, not a poisoned video-only segment
 * produced after an upstream audio drop). Scans 188-byte TS headers only.
 */
async function tsHasAudioPackets(filePath: string): Promise<boolean> {
  const fh = await open(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(256 * 188);
    let offset = 0;
    const mediaPids = new Set<number>();
    // Cap scan at 8 MiB; audio appears within the first ~100 KiB of any valid 5s TS.
    const maxScan = 8 * 1024 * 1024;
    while (offset < maxScan) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, offset);
      if (bytesRead < 188) break;
      for (let i = 0; i + 188 <= bytesRead; i += 188) {
        if (chunk[i] !== 0x47) continue;
        const pid = ((chunk[i + 1] & 0x1f) << 8) | chunk[i + 2];
        // Ignore PAT (0x00), CAT (0x01), SDT/BAT (0x11), PMT (0x1000), null (0x1fff).
        if (pid === 0x00 || pid === 0x01 || pid === 0x11 || pid === 0x1000 || pid === 0x1fff) {
          continue;
        }
        mediaPids.add(pid);
        if (mediaPids.size >= 2) return true;
      }
      offset += bytesRead;
    }
    return false;
  } finally {
    await fh.close();
  }
}

const READ_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const READ_CACHE_HEAD_MAX_BYTES = 12 * 1024 * 1024;
const READ_CACHE_NONHEAD_MAX_BYTES = 4 * 1024 * 1024;
const WARM_HEAD_BYTES = 10 * 1024 * 1024;
const READ_CACHE_SLICE_BYTES = 64 * 1024;

export interface RangeCacheStats {
  /** Bytes retained in completed cache entries. */
  bytes: number;
  /** Bytes buffered by in-flight shared reads for replay/late joiners. */
  inflightBytes: number;
  entries: number;
  inflightRequests: number;
  maxBytes: number;
}

export interface CachedFileReader extends FileReader {
  /** Seed bytes already read from this same file (e.g. MKV/Cues index extraction). */
  seed(start: number, data: Buffer): void;
  /** Non-copying accounting snapshot for tests and diagnostics. */
  cacheStats(): RangeCacheStats;
}

interface RangeConsumer {
  stream: Readable & { actualRange?: { start: number; end: number } };
  requestedStart: number;
  requestedEnd: number;
  prefix?: Buffer;
  prefixOffset: number;
  prefixLength: number;
  shared?: SharedRangeFetch;
  cursor: number;
  live: boolean;
  blocked: boolean;
  closed: boolean;
  finished: boolean;
  tailRequested: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface SharedRangeFetch {
  key: string;
  fetchStart: number;
  end: number;
  controller: AbortController;
  ready: Promise<void>;
  resolveReady: () => void;
  openError?: unknown;
  upstream: (Readable & { actualRange?: { start: number; end: number } }) | null;
  consumers: Set<RangeConsumer>;
  /** Callers waiting for upstream open/headers before attaching their consumer. */
  waiters: number;
  chunks: Array<{ start: number; data: Buffer }>;
  replayLength: number;
  replayLimit: number;
  /** Head/head-extension reads truncate and commit at the cap; non-head drops oversize ranges. */
  truncateReplay: boolean;
  overflowed: boolean;
  committed: boolean;
  ended: boolean;
  networkError: boolean;
  done: boolean;
  actualStart: number;
  actualEnd: number;
}

/**
 * Per-session LRU RAM cache bounded to 16 MiB total (cache entries plus
 * in-flight replay buffers; <=12 MiB contiguous head prefix at start=0 for
 * moov/MKV headers, <=4 MiB per non-head range like Cues). Concurrent identical
 * Range requests share one upstream fetch (single-flight); each consumer keeps
 * its own abort signal so a timed-out window never cancels a fetch another
 * active window still needs.
 */
export function cachedRangeReader(
  file: FileReader,
  role?: 'video' | 'audio'
): CachedFileReader {
  if (file.hlsUrl || file.size <= 0) {
    return {
      size: file.size,
      hlsUrl: file.hlsUrl,
      onRead: file.onRead,
      open: (start, end, signal) => file.open(start, end, signal),
      seed: () => undefined,
      cacheStats: () => ({
        bytes: 0,
        inflightBytes: 0,
        entries: 0,
        inflightRequests: 0,
        maxBytes: READ_CACHE_MAX_BYTES,
      }),
    };
  }
  const entries = new Map<number, Buffer>();
  const inflight = new Map<string, SharedRangeFetch>();
  let totalBytes = 0;
  let inflightBytes = 0;

  const evictOne = (allowHead = true): boolean => {
    let victimKey: number | undefined;
    for (const key of entries.keys()) {
      if (key !== 0) {
        victimKey = key;
        break;
      }
    }
    if (victimKey === undefined && allowHead) {
      victimKey = entries.keys().next().value;
    }
    if (victimKey === undefined) return false;
    const old = entries.get(victimKey);
    entries.delete(victimKey);
    if (old) totalBytes -= old.length;
    return true;
  };

  const storeEntry = (start: number, buf: Buffer): boolean => {
    const maxBytes =
      start === 0 ? READ_CACHE_HEAD_MAX_BYTES : READ_CACHE_NONHEAD_MAX_BYTES;
    if (buf.length === 0 || buf.length > maxBytes) return false;
    const existing = entries.get(start);
    if (existing && existing.length >= buf.length) return true;
    if (existing) {
      totalBytes -= existing.length;
      entries.delete(start);
    }
    while (
      totalBytes + inflightBytes + buf.length > READ_CACHE_MAX_BYTES &&
      evictOne(false)
    ) {
      // Evict oldest non-head entries; never evict the head prefix for a non-head store.
    }
    if (totalBytes + inflightBytes + buf.length > READ_CACHE_MAX_BYTES) {
      if (
        existing &&
        totalBytes + inflightBytes + existing.length <= READ_CACHE_MAX_BYTES
      ) {
        entries.set(start, existing);
        totalBytes += existing.length;
      }
      return false;
    }
    entries.set(start, buf);
    totalBytes += buf.length;
    return true;
  };

  const findCover = (start: number, end: number): Buffer | null => {
    let bestStart = -1;
    let bestBuf: Buffer | null = null;
    let bestLen = 0;
    for (const [entryStart, buf] of entries) {
      if (entryStart <= start && start < entryStart + buf.length) {
        const coverLen = Math.min(entryStart + buf.length, end) - start;
        if (coverLen > bestLen) {
          bestStart = entryStart;
          bestBuf = buf;
          bestLen = coverLen;
        }
      }
    }
    if (!bestBuf) return null;
    entries.delete(bestStart);
    entries.set(bestStart, bestBuf);
    const offset = start - bestStart;
    return bestBuf.subarray(offset, offset + bestLen);
  };

  const seed = (start: number, data: Buffer): void => {
    if (!Number.isFinite(start) || start < 0 || !data || data.length === 0) {
      return;
    }
    if (start >= file.size) return;
    const length = Math.min(data.length, file.size - start);
    const buf = length === data.length ? data : data.subarray(0, length);
    if (buf.length === 0) return;
    if (start === 0) {
      storeEntry(
        0,
        buf.length <= READ_CACHE_HEAD_MAX_BYTES
          ? buf
          : buf.subarray(0, READ_CACHE_HEAD_MAX_BYTES)
      );
      return;
    }
    const head = entries.get(0);
    if (
      head &&
      start <= head.length &&
      start + buf.length > head.length &&
      head.length < READ_CACHE_HEAD_MAX_BYTES
    ) {
      const offset = head.length - start;
      const room = READ_CACHE_HEAD_MAX_BYTES - head.length;
      const part = buf.subarray(
        offset,
        offset + Math.min(buf.length - offset, room)
      );
      if (part.length > 0) {
        storeEntry(0, Buffer.concat([head, part], head.length + part.length));
        return;
      }
    }
    if (head && start < head.length) return;
    if (buf.length <= READ_CACHE_NONHEAD_MAX_BYTES) {
      storeEntry(start, buf);
    }
  };

  const removeInflight = (shared: SharedRangeFetch): void => {
    if (inflight.get(shared.key) === shared) inflight.delete(shared.key);
  };

  const releaseReplay = (shared: SharedRangeFetch): number => {
    const length = shared.replayLength;
    if (length > 0) inflightBytes = Math.max(0, inflightBytes - length);
    shared.chunks = [];
    shared.replayLength = 0;
    return length;
  };

  const commitReplay = (shared: SharedRangeFetch): void => {
    if (shared.committed || shared.overflowed || shared.replayLength === 0) {
      return;
    }
    if (shared.actualStart !== shared.fetchStart) {
      releaseReplay(shared);
      return;
    }
    shared.committed = true;
    const length = shared.replayLength;
    const chunks = shared.chunks;
    releaseReplay(shared);
    const data = chunks.length === 1 ? chunks[0]!.data : Buffer.concat(
      chunks.map((chunk) => chunk.data),
      length
    );
    const start = shared.fetchStart;
    if (start === 0) {
      storeEntry(0, data);
      return;
    }
    const head = entries.get(0);
    if (head && start === head.length && head.length < READ_CACHE_HEAD_MAX_BYTES) {
      const room = READ_CACHE_HEAD_MAX_BYTES - head.length;
      const part = data.length <= room ? data : data.subarray(0, room);
      if (part.length > 0) {
        storeEntry(0, Buffer.concat([head, part], head.length + part.length));
      }
      return;
    }
    if (data.length <= READ_CACHE_NONHEAD_MAX_BYTES) {
      storeEntry(start, data);
    }
  };

  const overflowReplay = (shared: SharedRangeFetch): void => {
    if (shared.overflowed) return;
    shared.overflowed = true;
    releaseReplay(shared);
    removeInflight(shared);
  };

  const appendReplayBytes = (
    shared: SharedRangeFetch,
    data: Buffer
  ): boolean => {
    if (data.length === 0) return true;
    while (
      totalBytes + inflightBytes + data.length > READ_CACHE_MAX_BYTES &&
      evictOne(shared.fetchStart === 0)
    ) {
      // Evict non-head entries to keep the rigid cap; never evict head for non-head replay.
    }
    if (totalBytes + inflightBytes + data.length > READ_CACHE_MAX_BYTES) {
      return false;
    }
    shared.chunks.push({ start: shared.replayLength, data });
    shared.replayLength += data.length;
    inflightBytes += data.length;
    return true;
  };

  const appendReplay = (shared: SharedRangeFetch, chunk: Buffer): void => {
    if (shared.overflowed) return;
    const limit = shared.replayLimit;
    if (limit <= 0) {
      overflowReplay(shared);
      return;
    }
    const remaining = limit - shared.replayLength;
    if (chunk.length > remaining) {
      if (shared.truncateReplay) {
        const needed = Math.max(0, remaining);
        if (needed > 0) {
          const ok = appendReplayBytes(shared, Buffer.from(chunk.subarray(0, needed)));
          if (ok) commitReplay(shared);
        }
        overflowReplay(shared);
        return;
      }
      overflowReplay(shared);
      return;
    }
    if (!appendReplayBytes(shared, chunk)) {
      overflowReplay(shared);
      return;
    }
    if (shared.truncateReplay && shared.replayLength >= limit) {
      commitReplay(shared);
      overflowReplay(shared);
    }
  };

  const readReplaySlice = (
    shared: SharedRangeFetch,
    cursor: number,
    maxLen: number
  ): Buffer | null => {
    for (const entry of shared.chunks) {
      const end = entry.start + entry.data.length;
      if (cursor >= entry.start && cursor < end) {
        const offset = cursor - entry.start;
        const length = Math.min(end - cursor, maxLen);
        return entry.data.subarray(offset, offset + length);
      }
    }
    return null;
  };

  const maybeResume = (shared: SharedRangeFetch): void => {
    const upstream = shared.upstream;
    if (!upstream || shared.done || shared.ended) return;
    let active = 0;
    let ready = true;
    for (const consumer of shared.consumers) {
      if (consumer.closed) continue;
      active++;
      if (!consumer.live || consumer.blocked) {
        ready = false;
        break;
      }
    }
    if (active > 0 && ready) {
      if (upstream.isPaused()) upstream.resume();
    } else if (!upstream.isPaused()) {
      upstream.pause();
    }
  };

  const abortReason = (signal: AbortSignal) =>
    signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted', 'AbortError');

  const abortUnusedShared = (shared: SharedRangeFetch): void => {
    if (shared.done) return;
    shared.done = true;
    if (shared.upstream && !shared.ended) shared.upstream.destroy();
    shared.ended = true;
    if (!shared.controller.signal.aborted) shared.controller.abort();
    releaseReplay(shared);
    removeInflight(shared);
    shared.resolveReady();
  };

  const dropSharedIfUnused = (shared: SharedRangeFetch): void => {
    if (shared.consumers.size > 0 || shared.waiters > 0 || shared.done) return;
    shared.done = true;
    if (!shared.controller.signal.aborted) shared.controller.abort();
    if (shared.upstream && !shared.ended) shared.upstream.destroy();
    releaseReplay(shared);
    removeInflight(shared);
  };

  const requestTail = (consumer: RangeConsumer): void => {
    if (consumer.tailRequested || consumer.closed) return;
    consumer.tailRequested = true;
    if (consumer.signal?.aborted) {
      if (!consumer.stream.destroyed) consumer.stream.destroy();
      return;
    }
    const fetchStart = consumer.requestedStart + consumer.prefixLength;
    const end = consumer.requestedEnd;
    if (fetchStart >= end) {
      consumer.finished = true;
      consumer.stream.push(null);
      return;
    }
    acquireShared(fetchStart, end, consumer.signal)
      .then((shared) => {
        if (consumer.closed || consumer.stream.destroyed) {
          dropSharedIfUnused(shared);
          return;
        }
        attachToShared(consumer, shared);
      })
      .catch((error) => {
        if (!consumer.stream.destroyed) {
          consumer.stream.destroy(
            error instanceof Error ? error : new Error(String(error))
          );
        }
      });
  };

  const drainConsumer = (consumer: RangeConsumer): void => {
    const stream = consumer.stream;
    if (consumer.closed || stream.destroyed || consumer.finished) return;
    for (;;) {
      if (consumer.prefix && consumer.prefixOffset < consumer.prefix.length) {
        if (consumer.signal?.aborted) {
          stream.destroy();
          return;
        }
        const next = Math.min(
          consumer.prefix.length,
          consumer.prefixOffset + READ_CACHE_SLICE_BYTES
        );
        const slice = consumer.prefix.subarray(consumer.prefixOffset, next);
        consumer.prefixOffset = next;
        if (!stream.push(slice)) {
          consumer.blocked = true;
          return;
        }
        continue;
      }
      if (consumer.prefix) consumer.prefix = undefined;
      if (!consumer.shared) {
        requestTail(consumer);
        return;
      }
      const shared = consumer.shared;
      if (!consumer.live) {
        if (consumer.cursor < shared.replayLength) {
          const slice = readReplaySlice(
            shared,
            consumer.cursor,
            READ_CACHE_SLICE_BYTES
          );
          if (slice && slice.length > 0) {
            consumer.cursor += slice.length;
            if (!stream.push(slice)) {
              consumer.blocked = true;
              return;
            }
            continue;
          }
        }
        consumer.live = true;
        if (shared.ended) maybeFinalizeEnded(shared);
        maybeResume(shared);
      }
      if (shared.ended) {
        consumer.finished = true;
        stream.push(null);
      }
      return;
    }
  };

  const makeConsumer = (
    requestedStart: number,
    requestedEnd: number,
    signal: AbortSignal,
    prefix: Buffer | undefined
  ): RangeConsumer => {
    const consumer = {
      stream: undefined as unknown as RangeConsumer['stream'],
      requestedStart,
      requestedEnd,
      prefix,
      prefixOffset: 0,
      prefixLength: prefix ? prefix.length : 0,
      cursor: 0,
      live: false,
      blocked: false,
      closed: false,
      finished: false,
      tailRequested: false,
      signal,
    } as RangeConsumer;
    const stream = new Readable({
      read() {
        consumer.blocked = false;
        if (consumer.signal?.aborted) {
          if (!consumer.stream.destroyed) consumer.stream.destroy();
          return;
        }
        drainConsumer(consumer);
        if (consumer.shared) maybeResume(consumer.shared);
      },
      destroy: (err, done) => {
        detachConsumer(consumer);
        done(err);
      },
    }) as Readable & { actualRange?: { start: number; end: number } };
    consumer.stream = stream;
    if (signal) {
      const onAbort = () => {
        if (!consumer.stream.destroyed) consumer.stream.destroy();
      };
      consumer.onAbort = onAbort;
      if (!signal.aborted) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    return consumer;
  };

  const attachToShared = (
    consumer: RangeConsumer,
    shared: SharedRangeFetch
  ): void => {
    consumer.shared = shared;
    consumer.cursor = 0;
    // A prefix consumer must finish replaying its cached bytes before it can
    // receive live chunks; otherwise upstream data could overtake the prefix.
    consumer.live = consumer.prefixLength === 0 && shared.replayLength === 0;
    consumer.blocked = false;
    consumer.tailRequested = true;
    shared.consumers.add(consumer);
    if (!consumer.live && shared.upstream) shared.upstream.pause();
    if (!consumer.live) {
      drainConsumer(consumer);
    } else if (shared.ended) {
      consumer.finished = true;
      consumer.stream.push(null);
      maybeFinalizeEnded(shared);
    } else {
      maybeResume(shared);
    }
  };

  const detachConsumer = (consumer: RangeConsumer): void => {
    if (consumer.closed) return;
    consumer.closed = true;
    if (consumer.onAbort && consumer.signal) {
      consumer.signal.removeEventListener('abort', consumer.onAbort);
    }
    consumer.onAbort = undefined;
    const shared = consumer.shared;
    consumer.shared = undefined;
    if (!shared) return;
    shared.consumers.delete(consumer);
    if (shared.ended) {
      maybeFinalizeEnded(shared);
      if (shared.consumers.size > 0) maybeResume(shared);
      return;
    }
    if (shared.done) return;
    if (shared.consumers.size > 0 || shared.waiters > 0) {
      maybeResume(shared);
      return;
    }
    shared.done = true;
    if (shared.upstream && !shared.ended) {
      if (!shared.controller.signal.aborted) shared.controller.abort();
      shared.upstream.destroy();
    }
    if (!shared.networkError && !shared.overflowed && !shared.committed) {
      commitReplay(shared);
    }
    releaseReplay(shared);
    removeInflight(shared);
  };

  const onUpstreamData = (shared: SharedRangeFetch, raw: Buffer | string): void => {
    if (shared.done || shared.ended) return;
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (!shared.overflowed) appendReplay(shared, chunk);
    let pauseNeeded = false;
    for (const consumer of shared.consumers) {
      if (consumer.closed) continue;
      if (consumer.live) {
        if (!consumer.stream.push(chunk)) {
          consumer.blocked = true;
          pauseNeeded = true;
        }
      } else if (shared.overflowed) {
        consumer.stream.destroy(
          new Error('shared range replay overflowed before consumer became live')
        );
      } else {
        pauseNeeded = true;
      }
    }
    if (
      (pauseNeeded || shared.consumers.size === 0) &&
      shared.upstream &&
      !shared.upstream.isPaused()
    ) {
      shared.upstream.pause();
    }
  };

  const onUpstreamError = (shared: SharedRangeFetch, error: unknown): void => {
    if (shared.done) return;
    shared.networkError = true;
    shared.done = true;
    shared.ended = true;
    shared.openError ??= error;
    releaseReplay(shared);
    removeInflight(shared);
    const err = error instanceof Error ? error : new Error(String(error));
    for (const consumer of shared.consumers) {
      if (!consumer.stream.destroyed) consumer.stream.destroy(err);
    }
  };

  const maybeFinalizeEnded = (shared: SharedRangeFetch): void => {
    if (!shared.ended || shared.done || shared.networkError) return;
    if (shared.waiters > 0) return;
    for (const consumer of shared.consumers) {
      if (!consumer.closed && !consumer.live) return;
    }
    shared.done = true;
    if (!shared.overflowed && !shared.committed) commitReplay(shared);
    releaseReplay(shared);
    removeInflight(shared);
  };

  const onUpstreamEnd = (shared: SharedRangeFetch): void => {
    if (shared.done || shared.ended) return;
    shared.ended = true;
    for (const consumer of shared.consumers) {
      if (consumer.closed || !consumer.live) continue;
      consumer.finished = true;
      consumer.stream.push(null);
    }
    // A late joiner still draining the replay buffer delays commit/release.
    maybeFinalizeEnded(shared);
  };

  const openSharedUpstream = (shared: SharedRangeFetch): void => {
    void file.open(shared.fetchStart, shared.end, shared.controller.signal).then(
      (upstream) => {
        if (shared.done || shared.ended || shared.controller.signal.aborted) {
          upstream.destroy();
          shared.resolveReady();
          return;
        }
        shared.upstream = upstream;
        const actual = upstream.actualRange;
        if (actual) {
          shared.actualStart = actual.start;
          shared.actualEnd = actual.end;
        }
        upstream.on('data', (chunk: Buffer | string) =>
          onUpstreamData(shared, chunk)
        );
        upstream.on('end', () => onUpstreamEnd(shared));
        upstream.on('error', (error: unknown) => onUpstreamError(shared, error));
        upstream.on('close', () => {
          if (!shared.done && !shared.ended) {
            onUpstreamError(shared, new Error('range stream closed before end'));
          }
        });
        // Keep upstream paused until at least one live consumer attaches so
        // fast/synchronous streams cannot overflow replay before attach.
        upstream.pause();
        shared.resolveReady();
      },
      (error: unknown) => {
        shared.openError = error;
        shared.done = true;
        shared.ended = true;
        removeInflight(shared);
        releaseReplay(shared);
        shared.resolveReady();
      }
    );
  };

  const waitForSharedReady = (
    shared: SharedRangeFetch,
    signal?: AbortSignal
  ): Promise<void> => {
    if (!signal) return shared.ready;
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      shared.ready.then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  };

  const acquireShared = async (
    fetchStart: number,
    end: number,
    signal?: AbortSignal
  ): Promise<SharedRangeFetch> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (signal?.aborted) throw abortReason(signal);
      const key = `${fetchStart}:${end}`;
      let shared = inflight.get(key);
      if (
        !shared ||
        shared.done ||
        shared.overflowed ||
        shared.openError
      ) {
        const controller = new AbortController();
        let resolveReady!: () => void;
        const ready = new Promise<void>((resolve) => {
          resolveReady = resolve;
        });
        const head = entries.get(0);
        const extendsHead =
          fetchStart !== 0 &&
          head !== undefined &&
          fetchStart === head.length &&
          head.length < READ_CACHE_HEAD_MAX_BYTES;
        const replayLimit =
          fetchStart === 0
            ? READ_CACHE_HEAD_MAX_BYTES
            : extendsHead
              ? READ_CACHE_HEAD_MAX_BYTES - head!.length
              : READ_CACHE_NONHEAD_MAX_BYTES;
        shared = {
          key,
          fetchStart,
          end,
          controller,
          ready,
          resolveReady,
          upstream: null,
          consumers: new Set(),
          waiters: 0,
          chunks: [],
          replayLength: 0,
          replayLimit,
          truncateReplay: fetchStart === 0 || extendsHead,
          overflowed: replayLimit <= 0,
          committed: false,
          ended: false,
          networkError: false,
          done: false,
          actualStart: fetchStart,
          actualEnd: end,
        };
        inflight.set(key, shared);
        openSharedUpstream(shared);
      }
      const chosen = shared;
      chosen.waiters++;
      let handedOff = false;
      try {
        await waitForSharedReady(chosen, signal);
        if (signal?.aborted) throw abortReason(signal);
        if (chosen.openError) throw chosen.openError;
        if (chosen.done || chosen.overflowed) continue;
        handedOff = true;
        return chosen;
      } finally {
        chosen.waiters--;
        if (
          !handedOff &&
          chosen.waiters === 0 &&
          chosen.consumers.size === 0
        ) {
          abortUnusedShared(chosen);
        }
      }
    }
    throw new Error('range read could not join a shared fetch');
  };

  return {
    size: file.size,
    hlsUrl: file.hlsUrl,
    onRead: file.onRead,
    seed,
    cacheStats: () => ({
      bytes: totalBytes,
      inflightBytes,
      entries: entries.size,
      inflightRequests: inflight.size,
      maxBytes: READ_CACHE_MAX_BYTES,
    }),
    open: async (start, end, signal) => {
      const hit = findCover(start, end);
      if (hit && role) {
        logger.debug(
          {
            role,
            start,
            end,
            hitBytes: hit.length,
            cacheHit: start + hit.length >= end ? 'full' : 'prefix',
          },
          'HLS loopback cache hit'
        );
      }
      if (hit && start + hit.length >= end) {
        return Object.assign(Readable.from([hit]), {
          actualRange: { start, end },
        });
      }
      if (hit) {
        if (signal.aborted) throw abortReason(signal);
        const consumer = makeConsumer(start, end, signal, hit);
        let actualEnd = end;
        if (role === 'video') {
          // Video loopback reads are the latency-critical path: join/open the
          // missing tail upstream before returning so upstream errors, timeouts
          // and aborts reject the open before headers are sent, and the cached
          // prefix is still streamed first once the tail is reachable.
          try {
            const shared = await acquireShared(
              start + hit.length,
              end,
              signal
            );
            if (consumer.closed || signal.aborted) {
              dropSharedIfUnused(shared);
              if (signal.aborted) throw abortReason(signal);
              throw new Error('range consumer closed before attach');
            }
            actualEnd = shared.actualEnd;
            attachToShared(consumer, shared);
          } catch (error) {
            if (!consumer.stream.destroyed) consumer.stream.destroy();
            throw error;
          }
        } else {
          // Partial hit on non-video/unknown readers: serve the cached bytes
          // first and only fetch the missing tail if the consumer reaches it,
          // so short reads from a large cached prefix never touch upstream.
          consumer.tailRequested = false;
        }
        consumer.stream.actualRange = { start, end: actualEnd };
        return consumer.stream;
      }
      if (signal.aborted) throw abortReason(signal);
      const consumer = makeConsumer(start, end, signal, undefined);
      let shared: SharedRangeFetch;
      try {
        shared = await acquireShared(start, end, signal);
        if (consumer.closed || signal.aborted) {
          dropSharedIfUnused(shared);
          if (signal.aborted) throw abortReason(signal);
          throw new Error('range consumer closed before attach');
        }
      } catch (error) {
        if (!consumer.stream.destroyed) consumer.stream.destroy();
        throw error;
      }
      attachToShared(consumer, shared);
      consumer.stream.actualRange = {
        start: shared.actualStart,
        end: shared.actualEnd,
      };
      return consumer.stream;
    },
  };
}

/** Wraps a loopback reader to record request/ready times for cold-start diagnostics. */
function traceReader(
  reader: FileReader,
  role: 'video' | 'audio',
  ctx: SessionContext
): FileReader {
  return {
    size: reader.size,
    hlsUrl: reader.hlsUrl,
    onRead: reader.onRead,
    open: async (start, end, signal) => {
      const requestedAt = Date.now();
      const stream = await reader.open(start, end, signal);
      const readyAt = Date.now();
      ctx.recentOpens.push({ role, requestedAt, readyAt, start, end });
      if (ctx.recentOpens.length > 64) ctx.recentOpens.shift();
      return stream;
    },
  };
}

/** First loopback open per input after a job spawned, relative to its spawn. */
function openBreakdown(
  ctx: SessionContext,
  spawnedAt: number,
  readyAt: number
): Record<string, number> {
  const breakdown: Record<string, number> = {};
  for (const role of ['video', 'audio'] as const) {
    let first: SessionOpenTrace | undefined;
    for (const entry of ctx.recentOpens) {
      if (entry.role !== role) continue;
      if (entry.requestedAt < spawnedAt || entry.requestedAt > readyAt) continue;
      if (!first || entry.requestedAt < first.requestedAt) first = entry;
    }
    if (first) {
      breakdown[`${role}OpenMs`] = first.requestedAt - spawnedAt;
      breakdown[`${role}ReadyMs`] = first.readyAt - spawnedAt;
    }
  }
  return breakdown;
}

async function warmHead(reader: FileReader, signal: AbortSignal): Promise<void> {
  const size = reader.size;
  const end = Math.min(size > 0 ? size : WARM_HEAD_BYTES, WARM_HEAD_BYTES);
  if (end <= 0) return;
  const stream = await reader.open(0, end, signal);
  // drain
  for await (const _ of stream as AsyncIterable<unknown>) {
    // consume to populate cache
  }
}

async function detectContainer(
  url: string,
  timeoutMs: number
): Promise<{ container: 'mp4' | 'mkv'; headChunk?: Buffer; fileSize?: number }> {
  const response = await fetch(url, {
    headers: { Range: 'bytes=0-131071' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`container probe returned ${response.status}, expected 206`);
  }
  const match = /^bytes 0-(\d+)\/(\d+)$/.exec(
    response.headers.get('content-range') ?? ''
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length < 8) throw new Error('container probe is truncated');
  const fileSize = match ? Number(match[2]) : undefined;
  const headChunk =
    fileSize && Number.isSafeInteger(fileSize) && fileSize > 0 ? bytes : undefined;
  if (bytes.toString('latin1', 4, 8) === 'ftyp') {
    return { container: 'mp4', headChunk, fileSize };
  }
  if (bytes.readUInt32BE(0) === 0x1a45dfa3) {
    return { container: 'mkv', headChunk, fileSize };
  }
  throw new Error('unsupported container; expected MP4 or Matroska');
}

class HlsSessionImpl implements HlsSession {
  readonly playlist: string;
  readonly targetDuration: number;
  readonly segments: readonly Mp4Segment[];

  private readonly pending = new Map<number, Promise<HlsSegment>>();
  private readonly done = new Map<number, HlsSegment>();
  private readonly prefetched = new Set<number>();
  private readonly prefetchRunning = new Set<number>();
  private readonly activeJobs = new Set<ChildProcess>();
  private readonly jobCounts = new Map<number, number>();
  private background: BackgroundState | undefined;
  /** Last cold read behind the worker cursor, to tell reload probes from rewinds. */
  private backwardRun: { index: number; at: number } | undefined;
  private backgroundDone: Promise<void> | undefined;
  private backgroundGeneration = 0;
  private backgroundQueue: Promise<void> = Promise.resolve();
  private backgroundStartPromise: Promise<void> | undefined;
  private readonly counters = {
    cacheHits: 0,
    cacheMisses: 0,
    bytesServed: 0,
    bytesGenerated: 0,
    bytesEvicted: 0,
    evictions: 0,
    backgroundStarts: 0,
    backgroundRestarts: 0,
  };
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    private readonly ctx: SessionContext,
    segments: Mp4Segment[]
  ) {
    this.segments = segments;
    this.targetDuration = Math.max(
      1,
      Math.ceil(Math.max(...segments.map((s) => s.end - s.start)) - 1e-6)
    );
    this.playlist = buildPlaylist(segments, this.targetDuration);
  }

  getSegment(index: number): Promise<HlsSegment> {
    if (this.closed) return Promise.reject(new Error('HLS session is closed'));
    try {
      this.assertIndex(index);
    } catch (error) {
      return Promise.reject(error);
    }
    const startedAt = Date.now();
    const hitsBefore = this.counters.cacheHits;
    const promise = trackHlsCritical(() => this.fetchOnce(index, false));
    promise.then(
      (segment) => {
        // Playback actually started: let the deferred auto-sync run now instead
        // of competing with the cold worker startup.
        this.ctx.releaseFirstSegment();
        const ms = Date.now() - startedAt;
        if (!this.closed) {
          this.scheduleNext(index);
          const bg = this.background;
          if (
            this.ctx.background &&
            bg &&
            !bg.error &&
            bg.nextIndex > bg.lastIndex &&
            index <= bg.lastIndex &&
            bg.lastIndex + 1 < this.segments.length
          ) {
            const windowLen = bg.lastIndex - bg.startIndex + 1;
            const cappedWindow =
              bg.capped === true || windowLen >= BACKGROUND_UNPACED_MAX_SEGMENTS;
            const lead = Math.min(
              BACKGROUND_PRE_ROLLOVER_LEAD_SEGMENTS,
              Math.max(1, Math.floor(windowLen / 3))
            );
            if (cappedWindow && index >= bg.lastIndex - lead) {
              void this.restartBackground(bg.lastIndex + 1, false).catch(() => undefined);
            }
          }
        }
        // Passive latency probe: slow waits and periodic samples go to info;
        // the rest stays out of the steady-state log volume.
        if (ms >= 1500 || (index > 0 && index % 60 === 0)) {
          logger.info(
            {
              segment: index,
              ms,
              bytes: segment.size,
              cacheHit: this.counters.cacheHits > hitsBefore,
              background: !!this.background,
            },
            'HLS segment fetch timing'
          );
        }
      },
      () => undefined
    );
    return promise;
  }

  pinSegment(index: number): () => void {
    const pin = `${this.ctx.key}:${index}`;
    pinSegment(this.ctx.root, pin);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unpinSegment(this.ctx.root, pin);
    };
  }

  stats(): HlsStats {
    const bg = this.background;
    const hasTx = Boolean(this.ctx.audioTranscode || this.ctx.secondaryAudio?.transcode);
    return {
      jobs: Object.fromEntries(this.jobCounts),
      ...this.counters,
      audioOffsetSec: this.ctx.audioOffsetSec,
      ...(hasTx ? { audioTranscode: true } : {}),
      ...(this.ctx.secondaryAudio ? { hasSecondaryAudio: true } : {}),
      ...(bg
        ? {
            backgroundWindow: {
              startIndex: bg.startIndex,
              lastIndex: bg.lastIndex,
              nextIndex: bg.nextIndex,
              capped: bg.capped === true,
            },
          }
        : {}),
    };
  }

  ensureBackground(): Promise<void> {
    if (!this.ctx.background || this.closed || this.background) {
      return Promise.resolve();
    }
    if (!this.backgroundStartPromise) {
      this.backgroundStartPromise = this.startBackground();
    }
    return this.backgroundStartPromise;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      this.ctx.lifetime.abort();
      this.ctx.releaseFirstSegment();
      for (const child of this.activeJobs) child.kill('SIGKILL');
      this.failBackground(this.background, new Error('HLS session closed'));
      await Promise.allSettled([...this.pending.values()]);
      await this.backgroundQueue.catch(() => undefined);
      await this.backgroundDone?.catch(() => undefined);
      await this.ctx.deferredSync?.catch(() => undefined);
      // Durability barrier for any debounced cache metadata (e.g. lastAccess).
      await flushPersist(this.ctx.root, this.ctx.key).catch(() => undefined);
      const jobsDir = path.join(this.ctx.dir, 'jobs');
      for (const name of await readdir(jobsDir).catch(() => [])) {
        await rm(path.join(jobsDir, name), { recursive: true, force: true });
      }
      this.ctx.releaseLoopbacks();
      await this.ctx.lifecycle.catch(() => undefined);
      const count = this.ctx.root.activeKeys.get(this.ctx.key) ?? 0;
      if (count <= 1) this.ctx.root.activeKeys.delete(this.ctx.key);
      else this.ctx.root.activeKeys.set(this.ctx.key, count - 1);
      releaseRootLimit(this.ctx.root, this.ctx.rootLimitToken);
    })();
    return this.closePromise;
  }

  private assertIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.segments.length) {
      throw new Error('segment index out of range');
    }
  }

  /** Only explicit getSegment calls open the next window; background owns its window. */
  private scheduleNext(index: number): void {
    if (!this.ctx.prefetch || this.ctx.background || this.closed) return;
    const limit = Math.min(index + this.ctx.prefetchAhead, this.segments.length - 1);
    for (let next = index + 1; next <= limit; next++) {
      if (this.done.has(next) || this.pending.has(next) || this.prefetched.has(next)) continue;
      if (this.prefetchRunning.size >= MAX_RUNNING_PREFETCHES) break;
      this.prefetched.add(next);
      this.fetchOnce(next, true).catch(() => undefined);
    }
  }

  /** fromPrefetch reserves a prefetch slot and never schedules further work. */
  private fetchOnce(index: number, fromPrefetch: boolean): Promise<HlsSegment> {
    const existing = this.pending.get(index);
    if (existing) return existing;
    if (fromPrefetch) this.prefetchRunning.add(index);
    const promise = this.fetch(index).finally(() => {
      if (this.pending.get(index) === promise) this.pending.delete(index);
      if (fromPrefetch) this.prefetchRunning.delete(index);
    });
    this.pending.set(index, promise);
    return promise;
  }

  private async fetch(index: number): Promise<HlsSegment> {
    if (this.closed) throw new Error('HLS session is closed');
    const cached = this.done.get(index);
    if (cached) {
      const current = await sizeOf(cached.file);
      if (current > 0 && current === cached.size) return cached;
      this.done.delete(index);
    }
    const pin = `${this.ctx.key}:${index}`;
    pinSegment(this.ctx.root, pin);
    try {
      const file = segmentFile(this.ctx.dir, index);
      const meta = this.ctx.root.metaByKey.get(this.ctx.key);
      const seg = meta?.segments[index];
      const size = await sizeOf(file);
      if (
        meta &&
        seg &&
        size > 0 &&
        size === seg.bytes &&
        segmentMatchesOffset(meta, seg, this.ctx.audioOffsetSec)
      ) {
        this.counters.cacheHits++;
        this.counters.bytesServed += size;
        await touchSegment(this.ctx, index);
        const result = this.makeResult(index, file, size);
        this.done.set(index, result);
        this.backwardRun = undefined;
        return result;
      }
      this.counters.cacheMisses++;
      const state = this.background;
      const failedWindow = !!state?.error && index >= state.startIndex && index <= state.lastIndex;
      if (state && !state.error && this.isBackgroundCurrent(state)) {
        if (index >= state.nextIndex && index <= state.lastIndex) {
          // A worker-owned segment close ahead has no cold job: wait for its
          // atomic commit. A distant seek jumps the window to the target
          // instead of waiting for the worker to walk there sequentially.
          this.backwardRun = undefined;
          if (this.shouldRestartForForwardSeek(state, index)) {
            const fresh = await this.restartBackground(index, true);
            if (this.closed) throw new Error('HLS session is closed');
            const ready = await this.publishedSegment(index);
            if (ready) {
              this.counters.bytesServed += ready.size;
              return ready;
            }
            if (fresh) {
              if (!this.isBackgroundCurrent(fresh)) {
                throw this.backgroundError('background HLS worker superseded by seek');
              }
              if (index >= fresh.nextIndex && index <= fresh.lastIndex) {
                await this.waitForBackground(index, fresh);
                const fromWorker = await this.publishedSegment(index);
                if (fromWorker) {
                  this.counters.bytesServed += fromWorker.size;
                  return fromWorker;
                }
              }
            }
          } else {
            await this.waitForBackground(index, state);
            const ready = await this.publishedSegment(index);
            if (ready) {
              this.counters.bytesServed += ready.size;
              return ready;
            }
          }
        } else if (index < state.nextIndex) {
          // Behind the worker cursor: an isolated probe (e.g. segment 1 on a
          // playlist reload) is served cold and leaves the worker alone. Two
          // sequential backward reads mean real backward playback, which moves
          // the window to the seek target.
          if (this.noteBackwardRead(index)) {
            const fresh = await this.restartBackground(index, true);
            if (this.closed) throw new Error('HLS session is closed');
            const ready = await this.publishedSegment(index);
            if (ready) {
              this.counters.bytesServed += ready.size;
              return ready;
            }
            if (fresh) {
              if (!this.isBackgroundCurrent(fresh)) {
                throw this.backgroundError('background HLS worker superseded by seek');
              }
              if (index >= fresh.nextIndex && index <= fresh.lastIndex) {
                await this.waitForBackground(index, fresh);
                const fromWorker = await this.publishedSegment(index);
                if (fromWorker) {
                  this.counters.bytesServed += fromWorker.size;
                  return fromWorker;
                }
              }
            }
          }
        }
      }
      if (this.backgroundNeedsRestart(state, index)) {
        this.backwardRun = undefined;
        const fresh = await this.restartBackground(index);
        if (this.closed) throw new Error('HLS session is closed');
        const ready = await this.publishedSegment(index);
        if (ready) {
          this.counters.bytesServed += ready.size;
          return ready;
        }
        if (fresh) {
          if (!this.isBackgroundCurrent(fresh)) {
            throw this.backgroundError('background HLS worker superseded by seek');
          }
          if (index >= fresh.nextIndex && index <= fresh.lastIndex) {
            await this.waitForBackground(index, fresh);
            const fromWorker = await this.publishedSegment(index);
            if (fromWorker) {
              this.counters.bytesServed += fromWorker.size;
              return fromWorker;
            }
          }
        }
      }
      if (this.closed) throw new Error('HLS session is closed');
      // A real worker failure falls back cold for this request only; no retry loop.
      if (failedWindow) {
        if (this.background === state) this.background = undefined;
      }
      const result = await this.runJob(index, file);
      this.counters.bytesGenerated += result.size;
      this.counters.bytesServed += result.size;
      this.done.set(index, result);
      return result;
    } finally {
      unpinSegment(this.ctx.root, pin);
    }
  }

  private makeResult(index: number, file: string, size: number): HlsSegment {
    return {
      index,
      start: this.segments[index].start,
      end: this.segments[index].end,
      file,
      size,
    };
  }

  private async publishedSegment(index: number): Promise<HlsSegment | null> {
    const ready = this.done.get(index);
    if (!ready || (await sizeOf(ready.file)) !== ready.size) return null;
    return ready;
  }

  private backgroundError(message: string, role?: InputRole): Error {
    const error = new Error(safeMessage(new Error(message), this.ctx));
    if (role) tagInputError(error, role);
    return error;
  }

  /** Attribute a failed ffmpeg run to one input only on positive stderr evidence. */
  private failureRole(stderr: string, videoMarkers: string[]): InputRole | undefined {
    if (!stderr) return undefined;
    const mentions = (value: string) => value.length > 0 && stderr.includes(value);
    const audio = mentions(this.ctx.audioUrl);
    const video = videoMarkers.some(mentions) || mentions(this.ctx.videoUrl);
    if (audio && !video) return 'audio';
    if (video && !audio) return 'video';
    return undefined;
  }

  private isBackgroundCurrent(state: BackgroundState): boolean {
    return !this.closed && this.background === state && !state.error &&
      state.generation === this.backgroundGeneration;
  }

  /** True when the request jumps beyond the worker's next segment to restart at target. */
  private shouldRestartForForwardSeek(state: BackgroundState, index: number): boolean {
    return index >= state.nextIndex + FORWARD_SEEK_RESTART_SEGMENTS;
  }

  /** Records a cold read behind the worker cursor; true for sustained backward playback. */
  private noteBackwardRead(index: number): boolean {
    const now = Date.now();
    const previous = this.backwardRun;
    this.backwardRun = { index, at: now };
    return (
      previous !== undefined &&
      index === previous.index + 1 &&
      now - previous.at <= BACKWARD_RUN_WINDOW_MS
    );
  }

  /**
   * Only a request past the worker's window moves it. A probe or a rewind
   * behind the cursor never kills a healthy worker; it is served cold instead.
   * Distant forward seeks are handled earlier by shouldRestartForForwardSeek.
   */
  private backgroundNeedsRestart(state: BackgroundState | undefined, index: number): boolean {
    if (!this.ctx.background || this.closed) return false;
    // Nuvio's HlsParameterSetInit probes segment 1 right after the playlist;
    // a deferred worker must not be born at 1 only to be superseded when the
    // real resume request arrives. Serve that probe cold instead.
    if (!state) return index !== 1;
    if (state.error) return index < state.startIndex || index > state.lastIndex;
    if (!this.isBackgroundCurrent(state)) return true;
    return index > state.lastIndex;
  }

  private withBackgroundLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.backgroundQueue.then(fn, fn);
    this.backgroundQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Mean size of already-cached segments for this session, used to bound worker windows. */
  private averageCachedSegmentBytes(): number | undefined {
    const meta = this.ctx.root.metaByKey.get(this.ctx.key);
    let total = 0;
    let count = 0;
    if (meta) {
      for (const seg of meta.segments) {
        if (seg && seg.bytes > 0) {
          total += seg.bytes;
          count++;
        }
      }
    }
    if (count === 0) {
      for (const seg of this.done.values()) {
        if (seg.size > 0) {
          total += seg.size;
          count++;
        }
      }
    }
    return count > 0 ? total / count : undefined;
  }

  /** Spawns one ffmpeg at the first gap; the monitor itself runs detached. */
  async startBackground(): Promise<void> {
    if (!this.ctx.background || this.closed) return;
    await this.withBackgroundLock(async () => {
      if (!this.ctx.background || this.closed || this.background) return;
      try {
        const firstAfter = this.segments.findIndex(
          (segment) => segment.end > this.ctx.backgroundSeconds
        );
        const rawLastIndex = firstAfter === -1 ? this.segments.length - 1 : firstAfter - 1;
        if (rawLastIndex < 0) return;
        const meta = this.ctx.root.metaByKey.get(this.ctx.key);
        if (!meta) return;
        let startIndex = -1;
        for (let index = 0; index <= rawLastIndex; index++) {
          const size = await sizeOf(segmentFile(this.ctx.dir, index));
          if (
            size === 0 ||
            size !== meta.segments[index]?.bytes ||
            !segmentMatchesOffset(meta, meta.segments[index], this.ctx.audioOffsetSec)
          ) {
            startIndex = index;
            break;
          }
        }
        if (startIndex < 0) return; // the whole window is already cached
        const unpaced = !backgroundInputPacingArgs(
          this.segments[startIndex].start,
          this.ctx.backgroundReadRate
        ).includes('-readrate');
        const lastIndex = capBackgroundWindowLastIndex({
          startIndex,
          requestedLastIndex: rawLastIndex,
          maxIndex: this.segments.length - 1,
          cacheMaxBytes: this.ctx.root.maxBytes,
          avgSegmentBytes: this.averageCachedSegmentBytes(),
          unpaced,
        });
        await this.spawnBackground(startIndex, lastIndex, false);
      } catch (error) {
        logger.debug(
          { error: safeMessage(error, this.ctx) },
          'background HLS worker not started'
        );
      }
    });
  }

  /** A seek window runs from the target to the last whole segment in the horizon. */
  private async backgroundWindow(index: number): Promise<{ startIndex: number; lastIndex: number }> {
    const horizon = this.segments[index].start + this.ctx.backgroundSeconds;
    let lastIndex = index;
    for (let i = index; i < this.segments.length && this.segments[i].end <= horizon + 1e-6; i++) {
      lastIndex = i;
    }
    const meta = this.ctx.root.metaByKey.get(this.ctx.key);
    let startIndex = lastIndex + 1; // target became cached while the restart waited
    for (let i = index; i <= lastIndex; i++) {
      const size = await sizeOf(segmentFile(this.ctx.dir, i));
      if (
        size === 0 ||
        size !== meta?.segments[i]?.bytes ||
        !meta ||
        !segmentMatchesOffset(meta, meta.segments[i], this.ctx.audioOffsetSec)
      ) {
        startIndex = i;
        break;
      }
    }
    if (startIndex <= lastIndex) {
      const unpaced = !backgroundInputPacingArgs(
        this.segments[startIndex].start,
        this.ctx.backgroundReadRate
      ).includes('-readrate');
      lastIndex = capBackgroundWindowLastIndex({
        startIndex,
        requestedLastIndex: lastIndex,
        maxIndex: this.segments.length - 1,
        cacheMaxBytes: this.ctx.root.maxBytes,
        avgSegmentBytes: this.averageCachedSegmentBytes(),
        unpaced,
      });
    }
    return { startIndex, lastIndex };
  }

  /** Serialized: kill and drain the old worker before spawning the next one. */
  private restartBackground(index: number, force = false): Promise<BackgroundState | undefined> {
    return this.withBackgroundLock(async () => {
      if (this.closed) return undefined;
      const previous = this.background;
      if (!force && previous && !this.backgroundNeedsRestart(previous, index)) {
        return previous;
      }
      if (previous) {
        logger.info(
          {
            segment: index,
            force,
            previousStart: previous.startIndex,
            previousNext: previous.nextIndex,
            previousLast: previous.lastIndex,
            failed: !!previous.error,
          },
          'background HLS worker restarted'
        );
        this.retireBackground(previous, 'background HLS worker superseded by seek');
        await this.waitChildExit(previous.child);
        await this.backgroundDone?.catch(() => undefined);
        await rm(previous.dir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (this.closed) return undefined;
      const { startIndex, lastIndex } = await this.backgroundWindow(index);
      if (this.closed || startIndex > lastIndex) return undefined;
      return await this.spawnBackground(startIndex, lastIndex, true);
    });
  }

  private retireBackground(state: BackgroundState, message: string): void {
    if (this.background !== state) return;
    const error = this.backgroundError(message);
    state.error = error;
    this.background = undefined;
    state.child?.kill('SIGKILL');
    this.rejectBackgroundWaiters(state, error);
  }

  private rejectBackgroundWaiters(state: BackgroundState, error: Error): void {
    for (const [index, waiters] of state.waiters) {
      state.waiters.delete(index);
      for (const waiter of waiters) waiter.reject(error);
    }
  }

  private async waitChildExit(child: ChildProcess | null): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
  }

  private async spawnBackground(
    startIndex: number,
    lastIndex: number,
    restart: boolean
  ): Promise<BackgroundState | undefined> {
    try {
      const dir = path.join(this.ctx.dir, 'jobs', `background-${randomUUID()}`);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (this.closed) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        return undefined;
      }
      const start = this.segments[startIndex].start;
      const end = this.segments[lastIndex].end;
      const times = this.segments
        .slice(startIndex, lastIndex + 1)
        .map((segment) => (segment.end - start).toFixed(6));
      const map = this.ctx.audioTrackIndex === null ? '1:a:0' : `1:a:${this.ctx.audioTrackIndex}`;
      let args: string[];
      let videoMarkers: string[] = [this.ctx.videoUrl];
      const offset = this.ctx.audioOffsetSec;
      // Optional readrate pacing keeps the worker just ahead of playback instead
      // of saturating the VM's CPUs. The initial burst lets the first segments
      // land quickly so startup is not delayed by the steady-state pace.
      const inputPacingArgs = backgroundInputPacingArgs(
        start,
        this.ctx.backgroundReadRate
      );
      if (this.ctx.hlsVideoSegments) {
        const videoWindowPath = path.join(dir, 'video-window.m3u8');
        const windowPlaylist = this.ctx.hlsVideoProxy
          ? this.ctx.hlsVideoProxy.buildWindowPlaylist(startIndex, lastIndex)
          : buildHlsVideoWindowPlaylist(this.ctx.hlsVideoSegments, startIndex, lastIndex);
        videoMarkers = [
          videoWindowPath,
          ...playlistUrlMarkers(windowPlaylist),
        ];
        await writeFile(videoWindowPath, windowPlaylist, { mode: 0o600 });
        const tempoRatio =
          this.ctx.audioTranscode?.tempoRatio &&
          Math.abs(this.ctx.audioTranscode.tempoRatio - 1) > 0.0005
            ? this.ctx.audioTranscode.tempoRatio
            : 1;
        const rawAudioStart = (start + offset) * tempoRatio;
        const audioSeek = Math.max(0, rawAudioStart);
        const audioDelay = rawAudioStart < 0 ? -rawAudioStart / tempoRatio : 0;
        const audioDur = Math.max(0.001, (end - start - audioDelay) * tempoRatio);
        const hlsProtocolWhitelist =
          this.ctx.hlsVideoProxy &&
          /^http:\/\/127\.0\.0\.1:\d+\//.test(this.ctx.audioUrl)
            ? 'file,http,tcp,crypto'
            : 'file,http,https,tcp,tls,crypto';
        args = [
          '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
          '-fflags', '+discardcorrupt',
          '-protocol_whitelist', hlsProtocolWhitelist,
          '-allowed_extensions', 'ALL',
          ...inputPacingArgs,
          '-i', videoWindowPath,
          ...(audioDelay > 0 ? ['-itsoffset', audioDelay.toFixed(6)] : []),
          ...inputPacingArgs,
          '-vn', '-ss', audioSeek.toFixed(6), '-t', audioDur.toFixed(6), '-i', this.ctx.audioUrl,
          ...buildDualAudioMappingArgs(
            map,
            this.ctx.audioTranscode,
            this.ctx.secondaryAudio,
            this.ctx.primaryAudioLanguage,
            { resetFirstPts: true }
          ),
          '-threads', '1',
          // Drop negative-PTS audio packets before the seek point so MP4 audio donors align to 0ms.
          '-ss', '0',
          '-f', 'segment', '-segment_format', 'mpegts',
          '-segment_format_options', 'mpegts_flags=+initial_discontinuity',
          '-segment_start_number', String(startIndex),
          '-segment_time_delta', '0.05',
          '-segment_times', times.join(','),
          '-output_ts_offset', start.toFixed(6),
          '-segment_list', path.join(dir, 'index.m3u8'),
          '-segment_list_type', 'flat',
          '-segment_list_flags', 'live',
          path.join(dir, 'seg%d.ts'),
        ];
      } else {
        const tempoRatio =
          this.ctx.audioTranscode?.tempoRatio &&
          Math.abs(this.ctx.audioTranscode.tempoRatio - 1) > 0.0005
            ? this.ctx.audioTranscode.tempoRatio
            : 1;
        const hasTempo = tempoRatio !== 1;
        const rawAudioStart = (start + offset) * tempoRatio;
        const audioSeek = Math.max(0, rawAudioStart);
        const audioDelay = rawAudioStart < 0 ? -rawAudioStart / tempoRatio : 0;
        const audioDur = Math.max(0.001, (end - start - audioDelay) * tempoRatio);
        const audioInputArgs = hasTempo
          ? [
              '-vn',
              ...inputPacingArgs,
              '-ss', audioSeek.toFixed(6),
              '-t', audioDur.toFixed(6),
              '-i', this.ctx.audioUrl,
            ]
          : offset !== 0
            ? [
                '-vn',
                ...inputPacingArgs,
                '-itsoffset', (-offset).toFixed(6),
                '-ss', Math.max(0, start + offset).toFixed(6),
                '-to', Math.max(Math.max(0, start + offset) + 0.001, end + offset).toFixed(6),
                '-i', this.ctx.audioUrl,
              ]
            : [
                ...inputPacingArgs,
                '-ss', start.toFixed(6), '-to', end.toFixed(6), '-i', this.ctx.audioUrl,
              ];
        args = [
          '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-y',
          '-copyts', '-start_at_zero',
          ...inputPacingArgs,
          '-ss', start.toFixed(6), '-to', end.toFixed(6), '-i', this.ctx.videoUrl,
          ...audioInputArgs,
          ...buildDualAudioMappingArgs(
            map,
            this.ctx.audioTranscode,
            this.ctx.secondaryAudio,
            this.ctx.primaryAudioLanguage,
            hasTempo ? { outputStartSec: start + audioDelay } : undefined
          ),
          '-threads', '1',
          ...(start > 0 || offset !== 0 ? ['-copypriorss', '0'] : []),
          '-avoid_negative_ts', 'disabled',
          '-f', 'segment', '-segment_format', 'mpegts',
          '-segment_format_options', 'mpegts_flags=+initial_discontinuity:avoid_negative_ts=disabled',
          '-segment_start_number', String(startIndex),
          '-segment_time_delta', '0.001',
          '-segment_times', times.join(','),
          '-segment_list', path.join(dir, 'index.m3u8'),
          '-segment_list_type', 'flat',
          '-segment_list_flags', 'live',
          path.join(dir, 'seg%d.ts'),
        ];
      }
      const spawnedAt = Date.now();
      const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      if (child.pid) {
        try {
          // Best effort: lower scheduling priority so foreground delivery wins the CPUs.
          setPriority(child.pid, BACKGROUND_WORKER_NICE);
        } catch {
          // Platforms without setPriority keep the default niceness.
        }
      }
      const state: BackgroundState = {
        generation: ++this.backgroundGeneration,
        startIndex, lastIndex, nextIndex: startIndex, dir, spawnedAt, child,
        error: null, stderr: '', videoMarkers, waiters: new Map(),
        bytesProduced: 0,
      };
      this.background = state;
      this.counters.backgroundStarts++;
      if (restart) this.counters.backgroundRestarts++;
      logger.info(
        {
          startIndex,
          lastIndex,
          segments: lastIndex - startIndex + 1,
          restart,
          windowSeconds: this.ctx.backgroundSeconds,
        },
        'background HLS worker started'
      );
      this.jobCounts.set(startIndex, (this.jobCounts.get(startIndex) ?? 0) + 1);
      this.activeJobs.add(child);
      if (this.closed) child.kill('SIGKILL');
      child.stderr?.on('data', (chunk: Buffer) => {
        state.stderr += chunk.toString();
        if (state.stderr.length > 65_536) state.stderr = state.stderr.slice(-65_536);
      });
      this.backgroundDone = this.runBackground(state).catch(() => undefined);
      return state;
    } catch (error) {
      logger.debug(
        { error: safeMessage(error, this.ctx) },
        'background HLS worker not started'
      );
      return undefined;
    }
  }

  private waitForBackground(index: number, state: BackgroundState): Promise<void> {
    if (!this.isBackgroundCurrent(state)) {
      return Promise.reject(state.error ?? this.backgroundError('background HLS worker superseded by seek'));
    }
    let list = state.waiters.get(index);
    if (!list) {
      list = [];
      state.waiters.set(index, list);
    }
    const waiters = list;
    return new Promise<void>((resolve, reject) => {
      // Kill a stalled worker, not a slow one: the timer restarts while the
      // segment ffmpeg is writing keeps growing (or the window advances).
      // The first segment keeps the shorter no-progress threshold; jobTimeoutMs
      // stays the hard ceiling for any wait.
      const firstSegment = state.nextIndex === state.startIndex;
      const stallTimeoutMs = firstSegment
        ? Math.min(this.ctx.jobTimeoutMs, FIRST_SEGMENT_TIMEOUT_MS)
        : this.ctx.jobTimeoutMs;
      const hardDeadline = Date.now() + this.ctx.jobTimeoutMs;
      let lastProgressAt = Date.now();
      let seenNext = state.nextIndex;
      let lastSize = 0;
      let checking = false;
      const timer = setInterval(() => {
        if (!this.isBackgroundCurrent(state) || checking) return;
        const now = Date.now();
        if (state.nextIndex !== seenNext) {
          seenNext = state.nextIndex;
          lastSize = 0;
          lastProgressAt = now;
        } else if (!checking) {
          checking = true;
          void sizeOf(path.join(state.dir, `seg${state.nextIndex}.ts`))
            .then((size) => {
              if (size > lastSize) {
                lastSize = size;
                lastProgressAt = Math.max(lastProgressAt, Date.now());
              }
            })
            .catch(() => undefined)
            .finally(() => {
              checking = false;
            });
        }
        if (now >= hardDeadline || now - lastProgressAt >= stallTimeoutMs) {
          this.failBackground(
            state,
            this.backgroundError(`background seg${index} wait timed out`)
          );
        }
      }, BACKGROUND_POLL_MS);
      timer.unref?.();
      waiters.push({
        resolve: () => { clearInterval(timer); resolve(); },
        reject: (error) => { clearInterval(timer); reject(error); },
      });
    });
  }

  private failBackground(state: BackgroundState | undefined, error: unknown): void {
    if (!state || this.background !== state || state.error) return;
    const role =
      errorInputRole(error) ?? this.failureRole(state.stderr, state.videoMarkers);
    const safe = this.backgroundError(safeMessage(error, this.ctx), role);
    if (!this.closed) logger.warn({ error: safe.message }, 'background HLS worker failed');
    state.error = safe;
    state.child?.kill('SIGKILL');
    this.rejectBackgroundWaiters(state, safe);
  }

  /** The native segment playlist lists a file only after ffmpeg closed it. */
  private async consumeBackground(
    state: BackgroundState,
    onEvict: (bytes: number) => void
  ): Promise<void> {
    if (!this.isBackgroundCurrent(state)) return;
    const raw = await readFile(path.join(state.dir, 'index.m3u8'), 'utf8').catch(() => '');
    for (const match of raw.matchAll(/^seg(\d+)\.ts\s*$/gm)) {
      if (!this.isBackgroundCurrent(state)) return;
      const index = Number(match[1]);
      // ffmpeg can emit a short tail past the last cut; never publish it.
      if (index < state.startIndex || index < state.nextIndex || index > state.lastIndex) continue;
      if (index !== state.nextIndex) {
        throw new Error(`background seg${index} out of order; expected seg${state.nextIndex}`);
      }
      const produced = path.join(state.dir, `seg${index}.ts`);
      if ((await sizeOf(produced)) === 0) throw new Error(`background seg${index} produced no file`);
      const audioStartsLater =
        this.ctx.audioOffsetSec < 0 &&
        this.segments[index].end <= -this.ctx.audioOffsetSec + 0.1;
      if (
        this.ctx.audioUrl &&
        !audioStartsLater &&
        index < this.segments.length - 1 &&
        !(await tsHasAudioPackets(produced))
      ) {
        throw tagInputError(
          new Error(`background seg${index} missing audio packets`),
          'audio'
        );
      }
      const target = segmentFile(this.ctx.dir, index);
      const pin = `${this.ctx.key}:${index}`;
      pinSegment(this.ctx.root, pin);
      let size = 0;
      try {
        await chmod(produced, 0o600);
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await chmod(path.dirname(target), 0o700);
        if (!this.isBackgroundCurrent(state)) return;
        await rename(produced, target);
        size = await sizeOf(target);
        if (size === 0) throw new Error(`background seg${index} produced no file`);
        await recordSegmentBytes(this.ctx, index, size, onEvict);
      } finally {
        unpinSegment(this.ctx.root, pin);
      }
      if (!this.isBackgroundCurrent(state)) return;
      if ((await sizeOf(target)) === 0) continue;
      this.counters.bytesGenerated += size;
      this.done.set(index, this.makeResult(index, target, size));
      state.nextIndex = index + 1;
      state.bytesProduced += size;
      if (index === state.startIndex) {
        const readyAt = Date.now();
        logger.info(
          {
            startIndex: state.startIndex,
            lastIndex: state.lastIndex,
            segment: index,
            ms: readyAt - state.spawnedAt,
            bytes: size,
            ...openBreakdown(this.ctx, state.spawnedAt, readyAt),
          },
          'background HLS first segment ready'
        );
      }
      const waiters = state.waiters.get(index);
      state.waiters.delete(index);
      for (const waiter of waiters ?? []) waiter.resolve();
      const budgetBytes = Math.floor(
        this.ctx.root.maxBytes * BACKGROUND_CACHE_BUDGET_RATIO
      );
      if (
        budgetBytes > 0 &&
        state.bytesProduced >= budgetBytes &&
        state.nextIndex <= state.lastIndex
      ) {
        state.capped = true;
        state.lastIndex = state.nextIndex - 1;
        for (const [waiterIndex, list] of [...state.waiters.entries()]) {
          if (waiterIndex > state.lastIndex) {
            state.waiters.delete(waiterIndex);
            for (const waiter of list) waiter.resolve();
          }
        }
        try {
          state.child?.kill('SIGKILL');
        } catch {
          // Process may have already exited.
        }
        break;
      }
    }
  }

  private async runBackground(state: BackgroundState): Promise<void> {
    const onEvict = (bytes: number): void => {
      this.counters.evictions++;
      this.counters.bytesEvicted += bytes;
    };
    let exited: number | null | undefined;
    const exit = new Promise<number | null>((resolve, reject) => {
      state.child?.once('error', reject);
      state.child?.once('close', resolve);
    });
    exit.then((code) => { exited = code; }, () => undefined);
    let code: number | null | undefined;
    try {
      while (state.nextIndex <= state.lastIndex && exited === undefined) {
        if (!this.isBackgroundCurrent(state)) break;
        await this.consumeBackground(state, onEvict);
        if (state.nextIndex > state.lastIndex) break;
        await sleep(BACKGROUND_POLL_MS);
      }
      code = await exit;
      await this.consumeBackground(state, onEvict); // final parse: last segment closes on exit
    } catch (error) {
      if (this.isBackgroundCurrent(state)) this.failBackground(state, error);
    } finally {
      if (exited === undefined && state.child) {
        try { state.child.kill('SIGKILL'); } catch { /* noop */ }
        await Promise.race([exit.catch(() => undefined), sleep(1000)]);
      }
      await rm(state.dir, { recursive: true, force: true }).catch(() => undefined);
      this.activeJobs.delete(state.child as ChildProcess);
    }
    if (!this.isBackgroundCurrent(state)) return;
    if ((code === 0 || state.capped) && state.nextIndex > state.lastIndex) {
      logger.info(
        {
          startIndex: state.startIndex,
          lastIndex: state.lastIndex,
          nextIndex: state.nextIndex,
          ...(state.capped ? { capped: true, bytesProduced: state.bytesProduced } : {}),
        },
        'background HLS worker completed window'
      );
      return;
    }
    if (code !== 0 || state.nextIndex <= state.lastIndex) {
      const detail = state.stderr.replace(/[\r\n]+/g, ' ').slice(-1000);
      this.failBackground(
        state,
        `background ffmpeg exit ${code} at seg${state.nextIndex}/${state.lastIndex}${detail ? `: ${detail}` : ''}`
      );
    }
  }

  private async runJob(index: number, target: string): Promise<HlsSegment> {
    if (this.closed) throw new Error('HLS session is closed');
    this.jobCounts.set(index, (this.jobCounts.get(index) ?? 0) + 1);
    const segment = this.segments[index];
    const jobDir = path.join(this.ctx.dir, 'jobs', `seg-${index}-${randomUUID()}`);
    await rm(jobDir, { recursive: true, force: true });
    await mkdir(jobDir, { recursive: true, mode: 0o700 });
    try {
      if (this.closed) {
        throw new Error('HLS session is closed');
      }
    const map = this.ctx.audioTrackIndex === null ? '1:a:0' : `1:a:${this.ctx.audioTrackIndex}`;
    const relative = (segment.end - segment.start).toFixed(6);
    let args: string[];
    let videoMarkers: string[] = [this.ctx.videoUrl];
    const offset = this.ctx.audioOffsetSec;
    if (this.ctx.hlsVideoSegments) {
      const videoWindowPath = path.join(jobDir, 'video-window.m3u8');
      const windowPlaylist = this.ctx.hlsVideoProxy
        ? this.ctx.hlsVideoProxy.buildWindowPlaylist(index, index)
        : buildHlsVideoWindowPlaylist(this.ctx.hlsVideoSegments, index, index);
      videoMarkers = [videoWindowPath, ...playlistUrlMarkers(windowPlaylist)];
      await writeFile(videoWindowPath, windowPlaylist, { mode: 0o600 });
      const tempoRatio =
        this.ctx.audioTranscode?.tempoRatio &&
        Math.abs(this.ctx.audioTranscode.tempoRatio - 1) > 0.0005
          ? this.ctx.audioTranscode.tempoRatio
          : 1;
      const rawAudioStart = (segment.start + offset) * tempoRatio;
      const audioSeek = Math.max(0, rawAudioStart);
      const audioDelay = rawAudioStart < 0 ? -rawAudioStart / tempoRatio : 0;
      const audioDur = Math.max(
        0.001,
        (segment.end - segment.start - audioDelay) * tempoRatio
      );
      const hlsProtocolWhitelist =
        this.ctx.hlsVideoProxy &&
        /^http:\/\/127\.0\.0\.1:\d+\//.test(this.ctx.audioUrl)
          ? 'file,http,tcp,crypto'
          : 'file,http,https,tcp,tls,crypto';
      args = [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
        '-fflags', '+discardcorrupt',
        '-protocol_whitelist', hlsProtocolWhitelist,
        '-allowed_extensions', 'ALL',
        '-i', videoWindowPath,
        ...(audioDelay > 0 ? ['-itsoffset', audioDelay.toFixed(6)] : []),
        '-vn', '-ss', audioSeek.toFixed(6), '-t', audioDur.toFixed(6), '-i', this.ctx.audioUrl,
        ...buildDualAudioMappingArgs(
          map,
          this.ctx.audioTranscode,
          this.ctx.secondaryAudio,
          this.ctx.primaryAudioLanguage,
          { resetFirstPts: true }
        ),
        '-ss', '0',
        '-f', 'mpegts',
        '-mpegts_flags', '+initial_discontinuity',
        '-output_ts_offset', segment.start.toFixed(6),
        path.join(jobDir, `seg${index}.ts`),
      ];
    } else {
      const tempoRatio =
        this.ctx.audioTranscode?.tempoRatio &&
        Math.abs(this.ctx.audioTranscode.tempoRatio - 1) > 0.0005
          ? this.ctx.audioTranscode.tempoRatio
          : 1;
      const hasTempo = tempoRatio !== 1;
      const rawAudioStart = (segment.start + offset) * tempoRatio;
      const audioSeek = Math.max(0, rawAudioStart);
      const audioDelay = rawAudioStart < 0 ? -rawAudioStart / tempoRatio : 0;
      const audioDur = Math.max(
        0.001,
        (segment.end - segment.start - audioDelay) * tempoRatio
      );
      const audioInputArgs = hasTempo
        ? [
            '-vn',
            '-ss', audioSeek.toFixed(6),
            '-t', audioDur.toFixed(6),
            '-i', this.ctx.audioUrl,
          ]
        : offset !== 0
          ? [
              '-vn',
              '-itsoffset', (-offset).toFixed(6),
              '-ss', Math.max(0, segment.start + offset).toFixed(6),
              '-to', Math.max(Math.max(0, segment.start + offset) + 0.001, segment.end + offset).toFixed(6),
              '-i', this.ctx.audioUrl,
            ]
          : ['-ss', segment.start.toFixed(6), '-to', segment.end.toFixed(6), '-i', this.ctx.audioUrl];
      args = [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-y',
        '-copyts', '-start_at_zero',
        '-ss', segment.start.toFixed(6), '-to', segment.end.toFixed(6), '-i', this.ctx.videoUrl,
        ...audioInputArgs,
        ...buildDualAudioMappingArgs(
          map,
          this.ctx.audioTranscode,
          this.ctx.secondaryAudio,
          this.ctx.primaryAudioLanguage,
          hasTempo ? { outputStartSec: segment.start + audioDelay } : undefined
        ),
        '-copypriorss', '0', '-avoid_negative_ts', 'disabled',
        '-f', 'segment', '-segment_format', 'mpegts',
        '-segment_format_options', 'mpegts_flags=+initial_discontinuity:avoid_negative_ts=disabled',
        '-segment_start_number', String(index),
        '-segment_time_delta', '0.001',
        '-segment_times', relative,
        path.join(jobDir, 'seg%d.ts'),
      ];
    }
    const spawnedAt = Date.now();
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.activeJobs.add(child);
    if (this.closed) child.kill('SIGKILL');
    let stderr = '';
    let timedOut = false;
    const onEvict = (bytes: number): void => {
      this.counters.evictions++;
      this.counters.bytesEvicted += bytes;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, this.ctx.jobTimeoutMs);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 65_536) stderr = stderr.slice(-65_536);
    });
    let code: number | null;
    try {
      code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
    } catch (error) {
      throw new Error(safeMessage(error, this.ctx));
    } finally {
      clearTimeout(timer);
      this.activeJobs.delete(child);
    }
    if (this.closed || timedOut || code !== 0) {
      await rm(jobDir, { recursive: true, force: true });
      const reason = this.closed ? 'HLS session closed' : timedOut ? 'timeout' : `exit ${code}`;
      const detail = stderr
        .replace(/https?:\/\/\S+/gi, '[redacted URL]')
        .replace(/[\r\n]+/g, ' ')
        .slice(-1000);
      const failure = new Error(
        `ffmpeg seg${index} ${reason}${detail ? `: ${detail}` : ''}`
      );
      const role = this.failureRole(stderr, videoMarkers);
      if (role) tagInputError(failure, role);
      throw failure;
    }
    const produced = path.join(jobDir, `seg${index}.ts`);
    const size = await sizeOf(produced);
    if (size === 0) {
      await rm(jobDir, { recursive: true, force: true });
      throw new Error(`ffmpeg seg${index} produced no file`);
    }
      const audioStartsLater =
        this.ctx.audioOffsetSec < 0 &&
        segment.end <= -this.ctx.audioOffsetSec + 0.1;
      if (
        this.ctx.audioUrl &&
        !audioStartsLater &&
        index < this.segments.length - 1 &&
        !(await tsHasAudioPackets(produced))
      ) {
        throw tagInputError(
          new Error(`ffmpeg seg${index} missing audio packets`),
          'audio'
        );
      }
      await chmod(produced, 0o600);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await chmod(path.dirname(target), 0o700);
      await rename(produced, target);
      const finalSize = await sizeOf(target);
      if (finalSize === 0) throw new Error(`ffmpeg seg${index} produced no file`);
      await recordSegmentBytes(this.ctx, index, finalSize, onEvict);
      const readyAt = Date.now();
      if (readyAt - spawnedAt >= 1500) {
        logger.info(
          {
            segment: index,
            ms: readyAt - spawnedAt,
            bytes: finalSize,
            ...openBreakdown(this.ctx, spawnedAt, readyAt),
          },
          'HLS cold segment timing'
        );
      }
      return this.makeResult(index, target, finalSize);
    } finally {
      await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function nextSyncOffsetCacheEntry(
  detected: CombinedSyncDetection | null
): SyncOffsetCacheEntry {
  if (detected === null) {
    // Short-lived negative cache so every reopen does not wait for the same
    // stalled detection. Incompatible cuts get their own persistent state so
    // later opens reject the donor immediately.
    return { offsetSec: 0, state: 'timeout', updatedAt: Date.now() };
  }
  const incompatible = Boolean(detected.incompatibleCut || detected.mismatch);
  return {
    offsetSec: detected.offsetSec,
    ...(incompatible ? { incompatibleCut: true } : {}),
    ...(detected.videoOffsetSec !== undefined
      ? { videoOffsetSec: detected.videoOffsetSec }
      : {}),
    ...(detected.dubOffsetSec !== undefined
      ? { dubOffsetSec: detected.dubOffsetSec }
      : {}),
    ...(detected.dubVerified !== undefined
      ? { dubVerified: detected.dubVerified }
      : {}),
    ...(detected.dubConfidence !== undefined
      ? { dubConfidence: detected.dubConfidence }
      : {}),
    syncVersion: SYNC_OFFSET_CACHE_VERSION,
    state: incompatible ? 'incompatible' : 'ok',
    updatedAt: Date.now(),
  };
}

/** Persist a detection outcome for future opens without touching the live session's offset. */
async function writeSyncOutcomeForFutureOpens(
  ctx: SessionContext,
  detected: CombinedSyncDetection | null,
  abortedBy: SyncAbortedBy = 'none'
): Promise<void> {
  await withLock(ctx.root, async () => {
    if (ctx.lifetime.signal.aborted) return;
    // A cancelled wait/player abort must not poison the negative cache.
    if (detected === null && abortedBy !== 'none') return;
    await writeSyncOffsetCache(
      ctx.root.dir,
      ctx.syncCacheKey,
      nextSyncOffsetCacheEntry(detected)
    );
  });
}

/**
 * Record a confirmed offset in index.json before the session is exposed. Stale
 * cached segments from a different offset are dropped so aligned audio is served.
 */
async function applyConfirmedOffsetBeforeSession(
  ctx: SessionContext,
  meta: CacheMetadata,
  offsetSec: number
): Promise<CacheMetadata> {
  const applied = await withLock(ctx.root, async () => {
    const fresh = ctx.root.metaByKey.get(ctx.key) ?? meta;
    ctx.root.metaByKey.set(ctx.key, fresh);
    const previousOffset = isFiniteNumber(fresh.audioOffsetSec)
      ? fresh.audioOffsetSec
      : 0;
    fresh.audioOffsetSec = offsetSec;
    fresh.syncVersion = SYNC_OFFSET_CACHE_VERSION;
    if (!sameOffsetSec(previousOffset, offsetSec) && fresh.bytes > 0) {
      await rm(path.join(ctx.dir, 'segments'), { recursive: true, force: true }).catch(() => undefined);
      for (const seg of fresh.segments) {
        seg.bytes = 0;
        seg.offsetSec = undefined;
      }
      fresh.bytes = 0;
      setKeyBytes(ctx.root, ctx.key, 0);
    }
    const rev = schedulePersistLocked(ctx.root, ctx.key);
    return { fresh, rev };
  });
  // Durability barrier before the session is exposed.
  await flushPersist(ctx.root, ctx.key, applied.rev);
  return applied.fresh;
}

/**
 * Drop an offset produced by an older sync pipeline, together with segments
 * cut at that offset, so the release cache or detection can run again.
 */
async function dropStaleSyncOffset(
  ctx: SessionContext,
  meta: CacheMetadata
): Promise<CacheMetadata> {
  const applied = await withLock(ctx.root, async () => {
    const fresh = ctx.root.metaByKey.get(ctx.key) ?? meta;
    ctx.root.metaByKey.set(ctx.key, fresh);
    fresh.audioOffsetSec = undefined;
    fresh.syncVersion = undefined;
    if (fresh.bytes > 0) {
      await rm(path.join(ctx.dir, 'segments'), { recursive: true, force: true }).catch(() => undefined);
      for (const seg of fresh.segments) {
        seg.bytes = 0;
        seg.offsetSec = undefined;
      }
      fresh.bytes = 0;
      setKeyBytes(ctx.root, ctx.key, 0);
    }
    const rev = schedulePersistLocked(ctx.root, ctx.key);
    return { fresh, rev };
  });
  await flushPersist(ctx.root, ctx.key, applied.rev);
  return applied.fresh;
}

async function commitNewMetadata(
  ctx: SessionContext,
  meta: CacheMetadata
): Promise<void> {
  const rev = await withLock(ctx.root, async () => {
    ctx.root.metaByKey.set(ctx.key, meta);
    setKeyBytes(ctx.root, ctx.key, meta.bytes);
    return schedulePersistLocked(ctx.root, ctx.key);
  });
  await flushPersist(ctx.root, ctx.key, rev);
}

/** Stale jobs are never trusted; a crash can leave partial MPEG-TS files. */
async function prepareContent(
  ctx: SessionContext,
  videoLoopback: string,
  preloadedHlsIndex?: HlsVideoIndexResult
): Promise<HlsSessionImpl> {
  const { root, key, dir } = ctx;
  const active = root.activeKeys.get(key) ?? 0;
  if (active === 0) await rm(path.join(dir, 'jobs'), { recursive: true, force: true });
  root.activeKeys.set(key, active + 1);
  try {
    // In-memory metadata reconciled by scanRoot/eviction is the source of truth;
    // per-open disk scans of every segment were a global-lock bottleneck.
    let meta = root.metaByKey.get(key) ?? null;
    if (ctx.hlsVideoUrl) {
      // Always parse the HLS media playlist to get fresh segment URLs; reuse
      // any already-cached TS segments on disk when the timeline matches.
      const hlsIndex =
        preloadedHlsIndex ??
        (await withInputRole('video', () =>
          extractHlsVideoIndex(ctx.hlsVideoUrl!, {
            headers: ctx.hlsVideoHeaders,
            timeoutMs: ctx.readTimeoutMs,
            signal: ctx.lifetime.signal,
          })
        ));
      ctx.hlsVideoSegments = hlsIndex.segments;
      // A generated HLS window replaces input 0; it cannot reliably address the
      // original playlist audio track, so drop the optional secondary mapping.
      delete ctx.secondaryAudio;
      const cuts = [
        ...hlsIndex.segments.map((seg) => seg.start),
        hlsIndex.duration,
      ];
      const sameTimeline =
        meta !== null &&
        meta.segments.length === hlsIndex.segments.length &&
        Math.abs(meta.duration - hlsIndex.duration) <= 0.5;
      if (!meta || !sameTimeline) {
        if (meta && !sameTimeline) {
          await rm(path.join(ctx.dir, 'segments'), {
            recursive: true,
            force: true,
          }).catch(() => undefined);
        }
        const now = Date.now();
        meta = {
          version: CACHE_VERSION,
          duration: hlsIndex.duration,
          keyframes: hlsIndex.segments.map((seg) => seg.start),
          cuts,
          segments: hlsIndex.segments.map((seg) => ({
            index: seg.index,
            start: seg.start,
            end: seg.end,
            bytes: 0,
            lastAccess: now,
          })),
          bytes: 0,
          lastAccess: now,
        };
        await commitNewMetadata(ctx, meta);
      }
    } else if (!meta) {
      const probe = await withInputRole('video', () =>
        detectContainer(videoLoopback, ctx.readTimeoutMs)
      );
      const index = await withInputRole<{
        keyframes: number[];
        duration: number;
        audioTracks?: import('./mkv-index.js').MkvAudioTrack[];
      }>('video', () =>
        probe.container === 'mkv'
          ? extractMkvIndex(videoLoopback, {
              timeoutMs: ctx.readTimeoutMs,
              initialHead: probe.headChunk,
              fileSize: probe.fileSize,
              readAheadBytes: 1024 * 1024,
              signal: ctx.lifetime.signal,
              onChunk: ctx.seedVideoRange,
            })
          : extractMp4Index(videoLoopback, {
              timeoutMs: ctx.readTimeoutMs,
              signal: ctx.lifetime.signal,
              onChunk: ctx.seedVideoRange,
            })
      );
      if (
        !ctx.videoSnapshot &&
        probe.container === 'mkv' &&
        index.audioTracks &&
        index.audioTracks.length > 0
      ) {
        ctx.videoSnapshot = probeSnapshotFromMediaInfo({
          duration: index.duration,
          tracks: index.audioTracks,
        });
      }
      const plan = makeSegments(
        index.keyframes,
        index.duration,
        TARGET_SECONDS,
        FIRST_SEGMENT_SECONDS
      );
      const now = Date.now();
      meta = {
        version: CACHE_VERSION,
        duration: index.duration,
        keyframes: index.keyframes,
        cuts: plan.cuts,
        segments: plan.segments.map((seg) => ({ ...seg, bytes: 0, lastAccess: now })),
        bytes: 0,
        lastAccess: now,
      };
      await commitNewMetadata(ctx, meta);
    }
    // Offsets persisted by an older sync pipeline predate dub-track alignment.
    // Drop them together with segments cut at the stale offset so the release
    // cache or auto-sync runs again.
    if (
      ctx.explicitAudioOffsetSec === undefined &&
      typeof meta.audioOffsetSec === 'number' &&
      meta.syncVersion !== SYNC_OFFSET_CACHE_VERSION
    ) {
      meta = await dropStaleSyncOffset(ctx, meta);
    }
    const detectionLimitMs = Math.min(ctx.readTimeoutMs, ctx.autoSyncTimeoutMs);
    const syncWaitLogFields = {
      waitSource: ctx.syncWaitSource,
      effectiveWaitMs: ctx.autoSyncWaitMs,
      detectionLimitMs,
      warmAudioHead: ctx.warmAudioHead,
    };
    const syncWaitOutcomeFields = (
      waitOutcome: SyncWaitOutcome,
      cacheHit: boolean,
      abortedBy: SyncAbortedBy = 'none'
    ) => ({
      ...syncWaitLogFields,
      cacheHit,
      waitOutcome,
      abortedBy,
    });
    // Resolve A/V timeline offset: explicit > cached in index.json > release sync-offsets.json > frame-based auto-sync
    // (only when video and audio durations differ by > 1s, so matching pairs add 0 ms).
    const cachedReleaseSync =
      ctx.explicitAudioOffsetSec === undefined &&
      typeof meta.audioOffsetSec !== 'number'
        ? await withLock(root, () =>
            readSyncOffsetCache(root.dir, ctx.syncCacheKey)
          )
        : undefined;

    if (ctx.explicitAudioOffsetSec !== undefined) {
      ctx.audioOffsetSec = ctx.explicitAudioOffsetSec;
      logger.info(
        {
          ...syncWaitOutcomeFields('explicit-offset', false),
          offsetSec: ctx.audioOffsetSec,
        },
        'HLS auto-sync skipped (explicit offset)'
      );
    } else if (typeof meta.audioOffsetSec === 'number' && Number.isFinite(meta.audioOffsetSec)) {
      ctx.audioOffsetSec = meta.audioOffsetSec;
      logger.info(
        {
          ...syncWaitOutcomeFields('index-cache', true),
          offsetSec: meta.audioOffsetSec,
        },
        'HLS auto-sync reused from index cache'
      );
    } else if (
      cachedReleaseSync &&
      (cachedReleaseSync.state === 'incompatible' ||
        cachedReleaseSync.incompatibleCut === true)
    ) {
      logger.warn(
        {
          ...syncWaitOutcomeFields('cached-incompatible', true),
          cachedAt: cachedReleaseSync.updatedAt,
          offsetSec: cachedReleaseSync.offsetSec,
        },
        'HLS auto-sync cached donor is incompatible'
      );
      throw new MuxSyncIncompatibleError();
    } else if (cachedReleaseSync?.state === 'timeout') {
      ctx.audioOffsetSec = 0;
      logger.info(
        {
          ...syncWaitOutcomeFields('cached-timeout', true),
          cachedAt: cachedReleaseSync.updatedAt,
          retryAfterMs: SYNC_OFFSET_TIMEOUT_TTL_MS,
        },
        'HLS auto-sync skipped (cached timeout)'
      );
    } else if (cachedReleaseSync) {
      ctx.audioOffsetSec = cachedReleaseSync.offsetSec;
      meta = await applyConfirmedOffsetBeforeSession(
        ctx,
        meta,
        cachedReleaseSync.offsetSec
      ).catch((error) => {
        logger.warn(
          { error: safeMessage(error, ctx) },
          'HLS auto-sync could not persist release cache offset'
        );
        return meta;
      });
      logger.info(
        {
          ...syncWaitOutcomeFields('cache-hit', true),
          offsetSec: cachedReleaseSync.offsetSec,
          incompatibleCut: cachedReleaseSync.incompatibleCut,
        },
        'HLS auto-sync reused from release cache'
      );
    } else if (
      ctx.audioDurationSec !== undefined &&
      (() => {
        const tempoRatio =
          ctx.audioTranscode?.tempoRatio &&
          Math.abs(ctx.audioTranscode.tempoRatio - 1) > 0.0005
            ? ctx.audioTranscode.tempoRatio
            : 1;
        const gap = Math.abs(meta.duration - ctx.audioDurationSec);
        const fullSyncEligible =
          tempoRatio !== 1 || (gap > 1.0 && gap <= maxSyncGapSec(meta.duration));
        const smallGapRefAudioOnly =
          !fullSyncEligible &&
          gap <= 1.0 &&
          !ctx.hlsVideoSegments &&
          meta.duration >= 22 &&
          ctx.audioDurationSec >= 22;
        return fullSyncEligible || smallGapRefAudioOnly;
      })()
    ) {
      const tempoRatio =
        ctx.audioTranscode?.tempoRatio &&
        Math.abs(ctx.audioTranscode.tempoRatio - 1) > 0.0005
          ? ctx.audioTranscode.tempoRatio
          : 1;
      const gap = Math.abs(meta.duration - ctx.audioDurationSec);
      const fullSyncEligible =
        tempoRatio !== 1 || (gap > 1.0 && gap <= maxSyncGapSec(meta.duration));
      const smallGapRefAudioOnly = !fullSyncEligible;
      const videoDurationSec = meta.duration;
      const audioDurationSec = ctx.audioDurationSec;
      let syncCalls: SyncCallDiagnostics[] = [];
      const newSyncDiagnostics = (
        caller: SyncCaller
      ): SyncCallDiagnostics => {
        const diagnostics: SyncCallDiagnostics = { caller };
        syncCalls.push(diagnostics);
        return diagnostics;
      };
      const runVideoDetection = (
        signal: AbortSignal,
        timeoutMs = detectionLimitMs,
        diagnostics = newSyncDiagnostics('hls-av')
      ) =>
        detectAvOffsetSec({
          video:
            ctx.hlsVideoSegments && ctx.hlsVideoProxy
              ? {
                  type: 'hls',
                  segments: ctx.hlsVideoSegments,
                  proxy: ctx.hlsVideoProxy,
                  durationSec: meta!.duration,
                }
              : {
                  type: 'url',
                  url: videoLoopback,
                  durationSec: meta!.duration,
                },
          audioUrl: ctx.audioUrl,
          audioDurationSec,
          ...(tempoRatio !== 1 ? { audioTempoRatio: tempoRatio } : {}),
          timeoutMs,
          signal,
          reportMismatch: ctx.requireSyncConfirm,
          diagnostics,
        }).catch(() => null);
      // Audio-only alignment runs in parallel with the video probes: if the
      // donor has an original-language track, its shared music/effects bed tells
      // whether the dubbed track itself is late relative to the picture.
      const runDubDetection = (
        signal: AbortSignal,
        timeoutMs = Math.min(detectionLimitMs, DUB_SYNC_TIMEOUT_MS)
      ) =>
        detectDubOffsetSec({
          audioUrl: ctx.audioUrl,
          audioTrackIndex: ctx.audioTrackIndex,
          durationSec: audioDurationSec,
          ...(ctx.audioSnapshot ? { audioSnapshot: ctx.audioSnapshot } : {}),
          timeoutMs,
          signal,
          diagnostics: newSyncDiagnostics('hls-parallel'),
        }).catch(() => null);
      const runReferenceAudioDetection = (
        signal: AbortSignal,
        timeoutMs: number,
        hintOffsetSec?: number,
        wideLagFirst = false
      ) =>
        detectReferenceAudioOffsetSec({
          videoUrl: videoLoopback,
          audioUrl: ctx.audioUrl,
          audioTrackIndex: ctx.audioTrackIndex,
          videoDurationSec: meta!.duration,
          audioDurationSec,
          ...(ctx.videoSnapshot ? { videoSnapshot: ctx.videoSnapshot } : {}),
          ...(ctx.audioSnapshot ? { audioSnapshot: ctx.audioSnapshot } : {}),
          ...(hintOffsetSec !== undefined ? { hintOffsetSec } : {}),
          ...(wideLagFirst ? { wideLagFirst: true } : {}),
          allowCrossLanguageFallback: !smallGapRefAudioOnly,
          ...(smallGapRefAudioOnly ? { windowSec: 6, maxLagSec: 1.5 } : {}),
          timeoutMs,
          signal,
          diagnostics: newSyncDiagnostics('hls-ref-audio'),
        }).catch(() => null);
      const combineDetection = (
        video: Awaited<ReturnType<typeof detectAvOffsetSec>>,
        dub: Awaited<ReturnType<typeof detectDubOffsetSec>>
      ): CombinedSyncDetection | null => {
        if (!video) return null;
        if (video.incompatibleCut || video.mismatch) {
          return {
            offsetSec: 0,
            confidence: video.confidence,
            ...(video.incompatibleCut ? { incompatibleCut: true } : {}),
            ...(video.mismatch ? { mismatch: true } : {}),
            videoOffsetSec: video.offsetSec,
          };
        }
        const dubOffsetSec = dub
          ? Math.round((dub.offsetSec / tempoRatio) * 1000) / 1000
          : 0;
        const total =
          Math.round((video.offsetSec + dubOffsetSec) * 1000) / 1000;
        return {
          offsetSec: total,
          confidence: video.confidence,
          videoOffsetSec: video.offsetSec,
          ...(dub
            ? {
                dubOffsetSec,
                dubVerified: true,
                dubConfidence: dub.confidence,
              }
            : { dubVerified: false }),
        };
      };
      const resolveReferenceAudioResult = async (
        refAudio: NonNullable<
          Awaited<ReturnType<typeof detectReferenceAudioOffsetSec>>
        >,
        signal: AbortSignal,
        detectionStartedAt: number,
        dubTimeoutCapMs: number
      ): Promise<CombinedSyncDetection> => {
        if (refAudio.crossLanguage) {
          return {
            offsetSec: refAudio.offsetSec,
            confidence: refAudio.confidence,
            dubOffsetSec: refAudio.offsetSec,
            dubVerified: true,
            dubConfidence: refAudio.confidence,
          };
        }
        const remainingForDub =
          detectionLimitMs - (Date.now() - detectionStartedAt);
        const dub =
          remainingForDub > SYNC_FALLBACK_MIN_REMAINING_MS && !signal.aborted
            ? await detectDubOffsetSec({
                audioUrl: ctx.audioUrl,
                audioTrackIndex: ctx.audioTrackIndex,
                durationSec: audioDurationSec,
                ...(ctx.audioSnapshot ? { audioSnapshot: ctx.audioSnapshot } : {}),
                timeoutMs: Math.min(remainingForDub, dubTimeoutCapMs),
                signal,
                diagnostics: newSyncDiagnostics('hls-ref-followup'),
              }).catch(() => null)
            : null;
        const dubOffsetSec = dub
          ? Math.round((dub.offsetSec / tempoRatio) * 1000) / 1000
          : 0;
        const rawTotal =
          Math.round((refAudio.offsetSec + dubOffsetSec) * 1000) / 1000;
        const total =
          smallGapRefAudioOnly && Math.abs(rawTotal) < 0.08 ? 0 : rawTotal;
        return {
          offsetSec: total,
          confidence: refAudio.confidence,
          videoOffsetSec: refAudio.offsetSec,
          ...(dub
            ? {
                dubOffsetSec,
                dubVerified: true,
                dubConfidence: dub.confidence,
              }
            : { dubVerified: false }),
        };
      };
      const runDetection = async (signal: AbortSignal) => {
        // Each detection run reports only its own calls; a background re-run
        // starts a fresh list instead of keeping the cancelled first attempt.
        syncCalls = [];
        const detectionStartedAt = Date.now();
        const dubController = new AbortController();
        const dubSignal = combineAbortSignals(signal, dubController.signal);
        const suspiciousDirect =
          Boolean(ctx.requireSyncConfirm) && !ctx.hlsVideoSegments;
        // Fast path: match a shared original-language reference track (e.g. English <-> English)
        // before decoding video frames or opening dub-sync connections so it gets full bandwidth.
        // Suspicious pairs skip it: visual frame sync gets the budget first.
        if (!suspiciousDirect && !ctx.hlsVideoSegments && tempoRatio === 1) {
          const refAudio = await runReferenceAudioDetection(
            signal,
            Math.min(
              detectionLimitMs,
              smallGapRefAudioOnly ? 12_000 : 11_000
            )
          );
          if (refAudio && hasStrictReferenceAudioConsensus(refAudio)) {
            return resolveReferenceAudioResult(
              refAudio,
              dubSignal,
              detectionStartedAt,
              3_000
            );
          }
          if (smallGapRefAudioOnly) {
            return null;
          }
        }
        if (suspiciousDirect) {
          // When snapshots already prove a shared reference language (e.g. eng<->eng)
          // on a >2s gap, try bounded wide-lag audio first (~8.5s): immune to HDR/DV
          // differences and leaves ~9.5s for frame sync (and incompatibleCut detection)
          // if inconclusive.
          let triedSharedWideLag = false;
          if (
            tempoRatio === 1 &&
            gap > 2.0 &&
            hasSharedReferenceLanguage(
              ctx.videoSnapshot,
              ctx.audioSnapshot,
              ctx.audioTrackIndex
            )
          ) {
            triedSharedWideLag = true;
            const refAudio = await runReferenceAudioDetection(
              signal,
              Math.min(detectionLimitMs, SUSPICIOUS_SHARED_WIDE_LAG_TIMEOUT_MS),
              undefined,
              true
            );
            if (refAudio && hasStrictReferenceAudioConsensus(refAudio)) {
              return resolveReferenceAudioResult(
                refAudio,
                signal,
                detectionStartedAt,
                3_000
              );
            }
            if (signal.aborted) return null;
          }
          // Suspicious pairs: give frame sync up to 12s (or remaining budget after
          // shared wide-lag) before spending budget on dub or fallback alignment.
          const remainingForAv =
            detectionLimitMs - (Date.now() - detectionStartedAt);
          const avDiag = newSyncDiagnostics('hls-av');
          const video =
            remainingForAv >= SYNC_FALLBACK_MIN_REMAINING_MS
              ? await runVideoDetection(
                  signal,
                  Math.min(remainingForAv, SUSPICIOUS_AV_TIMEOUT_MS),
                  avDiag
                )
              : null;
          if (video) {
            if (video.incompatibleCut || video.mismatch) {
              return combineDetection(video, null);
            }
            const remainingForDub =
              detectionLimitMs - (Date.now() - detectionStartedAt);
            const dub =
              remainingForDub > SYNC_FALLBACK_MIN_REMAINING_MS &&
              !signal.aborted
                ? await runDubDetection(
                    signal,
                    Math.min(remainingForDub, DUB_SYNC_TIMEOUT_MS)
                  )
                : null;
            return combineDetection(video, dub);
          }
          if (signal.aborted) return null;
          const remainingForRef =
            detectionLimitMs - (Date.now() - detectionStartedAt);
          if (
            tempoRatio === 1 &&
            remainingForRef >= SYNC_FALLBACK_MIN_REMAINING_MS &&
            (!triedSharedWideLag || avDiag.hintOffsetSec !== undefined)
          ) {
            const refAudio = await runReferenceAudioDetection(
              signal,
              Math.min(remainingForRef, SUSPICIOUS_REF_AUDIO_FALLBACK_MS),
              avDiag.hintOffsetSec
            );
            if (refAudio && hasStrictReferenceAudioConsensus(refAudio)) {
              return resolveReferenceAudioResult(
                refAudio,
                signal,
                detectionStartedAt,
                DUB_SYNC_TIMEOUT_MS
              );
            }
          }
          if (signal.aborted) return null;
          const remainingForCrossFile =
            detectionLimitMs - (Date.now() - detectionStartedAt);
          if (
            remainingForCrossFile >= SYNC_FALLBACK_MIN_REMAINING_MS &&
            canAttemptCrossFileSync(
              meta!.duration,
              audioDurationSec,
              remainingForCrossFile,
              signal.aborted
            )
          ) {
            const cross = await detectDubOffsetSec({
              audioUrl: ctx.audioUrl,
              audioTrackIndex: ctx.audioTrackIndex,
              referenceUrl: videoLoopback,
              durationSec: Math.min(meta!.duration, audioDurationSec),
              initialOffsetSec: audioDurationSec - meta!.duration,
              ...(ctx.audioSnapshot ? { audioSnapshot: ctx.audioSnapshot } : {}),
              ...(ctx.videoSnapshot ? { referenceSnapshot: ctx.videoSnapshot } : {}),
              timeoutMs: Math.min(remainingForCrossFile, DUB_SYNC_TIMEOUT_MS),
              signal,
              diagnostics: newSyncDiagnostics('hls-cross-file'),
            }).catch(() => null);
            if (
              !signal.aborted &&
              cross &&
              cross.crossFile &&
              hasStrictCrossFileConsensus(cross)
            ) {
              const offset = Math.round(cross.offsetSec * 1000) / 1000;
              return {
                offsetSec: offset,
                confidence: cross.confidence,
                dubOffsetSec: offset,
                dubVerified: true,
                dubConfidence: cross.confidence,
              };
            }
          }
          return null;
        }
        const dubPromise = runDubDetection(dubSignal);
        const videoTimeoutMs = Math.max(
          1,
          detectionLimitMs - (Date.now() - detectionStartedAt)
        );
        const videoPromise = runVideoDetection(signal, videoTimeoutMs).then(
          (video) => {
          // combineDetection discards dub whenever video is null/incompatible;
          // abort dub immediately so first-play startup does not wait for it.
          if (!video || video.incompatibleCut || video.mismatch) {
            dubController.abort();
          }
          return video;
        });
        const [video, dub] = await Promise.all([videoPromise, dubPromise]);
        const combined = combineDetection(video, dub);
        if (combined) return combined;
        // Scoped cross-file audio-sync fallback: only when visual frame sync
        // returned inconclusive (null, never mismatch/incompatibleCut) and
        // direct loopback video is available.
        const remainingMs =
          detectionLimitMs - (Date.now() - detectionStartedAt);
        if (
          !video &&
          !ctx.hlsVideoSegments &&
          canAttemptCrossFileSync(
            meta!.duration,
            audioDurationSec,
            remainingMs,
            signal.aborted
          )
        ) {
          const cross = await detectDubOffsetSec({
            audioUrl: ctx.audioUrl,
            audioTrackIndex: ctx.audioTrackIndex,
            referenceUrl: videoLoopback,
            durationSec: Math.min(meta!.duration, audioDurationSec),
            initialOffsetSec: audioDurationSec - meta!.duration,
            ...(ctx.audioSnapshot ? { audioSnapshot: ctx.audioSnapshot } : {}),
            ...(ctx.videoSnapshot ? { referenceSnapshot: ctx.videoSnapshot } : {}),
            timeoutMs: Math.min(remainingMs, DUB_SYNC_TIMEOUT_MS),
            signal,
            diagnostics: newSyncDiagnostics('hls-cross-file'),
          }).catch(() => null);
          if (
            !signal.aborted &&
            cross &&
            cross.crossFile &&
            hasStrictCrossFileConsensus(cross)
          ) {
            const offset = Math.round(cross.offsetSec * 1000) / 1000;
            return {
              offsetSec: offset,
              confidence: cross.confidence,
              dubOffsetSec: offset,
              dubVerified: true,
              dubConfidence: cross.confidence,
            };
          }
        }
        return null;
      };
      // The short critical wait may probe right away; when it does not settle in
      // time the probe is cancelled and re-run only after the first segment is
      // served, so two cold ffmpegs never fight over the VM during first play.
      const criticalSync = new AbortController();
      const detectedPromise = runSharedAutoSync(
        ctx.syncCacheKey,
        combineAbortSignals(ctx.lifetime.signal, criticalSync.signal),
        runDetection,
        ctx.warmAudioHead ? 'background' : 'interactive'
      );
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        detectedPromise.then((detected) => ({
          settled: true as const,
          detected,
        })),
        new Promise<{ settled: false }>((resolve) => {
          waitTimer = setTimeout(
            () => resolve({ settled: false }),
            ctx.autoSyncWaitMs
          );
          waitTimer.unref?.();
        }),
      ]).finally(() => {
        if (waitTimer) clearTimeout(waitTimer);
      });
      const logOutcome = (
        detected: CombinedSyncDetection | null,
        deferred: boolean,
        abortedBy: SyncAbortedBy
      ): void => {
        logger.info(
          {
            ...syncWaitOutcomeFields(
              deferred ? 'deferred' : 'settled',
              false,
              abortedBy
            ),
            videoDurationSec: Math.round(videoDurationSec * 100) / 100,
            audioDurationSec: Math.round(audioDurationSec * 100) / 100,
            detected: detected !== null,
            offsetSec: detected?.offsetSec ?? 0,
            confidence: detected?.confidence,
            incompatibleCut: detected?.incompatibleCut,
            mismatch: detected?.mismatch,
            requireSyncConfirm: ctx.requireSyncConfirm,
            videoOffsetSec: detected?.videoOffsetSec,
            dubOffsetSec: detected?.dubOffsetSec,
            dubVerified: detected?.dubVerified,
            dubConfidence: detected?.dubConfidence,
            deferred,
            calls: syncCalls,
          },
          'HLS auto-sync result'
        );
      };

      if (outcome.settled) {
        const detected = outcome.detected;
        const offsetSec = detected?.offsetSec ?? 0;
        const settledAbortedBy: SyncAbortedBy = ctx.lifetime.signal.aborted
          ? 'lifetime'
          : criticalSync.signal.aborted
            ? 'critical-wait'
            : 'none';
        logOutcome(detected, false, settledAbortedBy);
        if (detected?.incompatibleCut || detected?.mismatch) {
          // Persist the rejection before failing this open so later opens skip
          // this donor immediately and can promote a confirmed backup.
          try {
            await writeSyncOutcomeForFutureOpens(
              ctx,
              detected,
              settledAbortedBy
            );
          } catch (error) {
            logger.warn(
              { error: safeMessage(error, ctx) },
              'HLS incompatible donor could not be persisted'
            );
          }
          throw new MuxSyncIncompatibleError();
        }
        if (detected === null && ctx.requireSyncConfirm) {
          // Inconclusive is NOT treated as a positive mismatch: slow CDNs and
          // extraction errors must not reject a valid suspicious pair. Keep
          // the short negative cache so the background/later open retries.
          logger.warn(
            {
              videoDurationSec: Math.round(videoDurationSec * 100) / 100,
              audioDurationSec: Math.round(audioDurationSec * 100) / 100,
            },
            'HLS auto-sync inconclusive for suspicious pair; serving unconfirmed offset'
          );
        }
        ctx.audioOffsetSec = offsetSec;
        try {
          // Only persist audioOffsetSec when detection succeeded so a timeout
          // never permanently pins offset=0 in index.json for future opens.
          if (detected !== null) {
            meta = await applyConfirmedOffsetBeforeSession(ctx, meta, offsetSec);
          }
          await writeSyncOutcomeForFutureOpens(
            ctx,
            detected,
            settledAbortedBy
          );
        } catch (error) {
          logger.warn(
            { error: safeMessage(error, ctx) },
            'HLS auto-sync result could not be persisted'
          );
        }
      } else {
        // Player watchdog is ~20s: deliver the stream now with the last known
        // offset (0 when none is confirmed) and cache the result in background
        // for the next open instead of blocking playback or hot-patching mid-play.
        ctx.audioOffsetSec = 0;
        logger.info(
          {
            ...syncWaitOutcomeFields(
              'deferred',
              false,
              ctx.background ? 'critical-wait' : 'none'
            ),
            waitMs: ctx.autoSyncWaitMs,
            videoDurationSec: Math.round(videoDurationSec * 100) / 100,
            audioDurationSec: Math.round(audioDurationSec * 100) / 100,
            calls: syncCalls,
          },
          'HLS auto-sync deferred to background'
        );
        // With a background worker the startup probe is cancelled so the first
        // cold segment gets the CPUs; the probe re-runs once playback starts.
        if (ctx.background) criticalSync.abort();
        ctx.deferredSync = (ctx.background ? ctx.firstSegment : Promise.resolve())
          .then(async () => {
            if (ctx.lifetime.signal.aborted) return;
            const detected = ctx.background
              ? await runDetection(ctx.lifetime.signal)
              : await detectedPromise;
            if (ctx.lifetime.signal.aborted) return;
            logOutcome(detected, true, 'none');
            await writeSyncOutcomeForFutureOpens(ctx, detected, 'none');
            logger.info(
              {
                ...syncWaitOutcomeFields('deferred', false, 'none'),
                detected: detected !== null,
                offsetSec: detected?.offsetSec ?? 0,
                incompatibleCut: detected?.incompatibleCut,
                mismatch: detected?.mismatch,
                videoOffsetSec: detected?.videoOffsetSec,
                dubOffsetSec: detected?.dubOffsetSec,
                dubVerified: detected?.dubVerified,
                calls: syncCalls,
              },
              'HLS auto-sync cached for next open'
            );
          })
          .catch((error) => {
            if (!ctx.lifetime.signal.aborted) {
              logger.warn(
                { error: safeMessage(error, ctx) },
                'HLS auto-sync background task failed'
              );
            }
          });
      }
    } else {
      logger.info(
        {
          videoDurationSec: Math.round(meta.duration * 100) / 100,
          audioDurationSec:
            ctx.audioDurationSec !== undefined
              ? Math.round(ctx.audioDurationSec * 100) / 100
              : undefined,
          maxGapSec: maxSyncGapSec(meta.duration),
        },
        'HLS auto-sync skipped (duration gap outside sync range)'
      );
      ctx.audioOffsetSec = 0;
    }

    const session = new HlsSessionImpl(
      ctx,
      meta!.segments.map(({ index, start, end }) => ({ index, start, end }))
    );
    if (!ctx.deferBackground) {
      await session.startBackground();
    }
    return session;
  } catch (error) {
    const count = root.activeKeys.get(key) ?? 0;
    if (count <= 1) root.activeKeys.delete(key);
    else root.activeKeys.set(key, count - 1);
    throw copyInputErrorMeta(new Error(safeMessage(error, ctx)), error);
  }
}

/** Cross-file auto-sync only applies to suspicious (1s, maxSyncGap] duration gaps. */
export function canAttemptCrossFileSync(
  videoDurationSec: number,
  audioDurationSec: number | undefined,
  remainingMs: number,
  aborted = false
): boolean {
  if (
    aborted ||
    !Number.isFinite(remainingMs) ||
    remainingMs < SYNC_FALLBACK_MIN_REMAINING_MS
  ) {
    return false;
  }
  if (audioDurationSec === undefined || !Number.isFinite(audioDurationSec)) {
    return false;
  }
  const gapSec = Math.abs(audioDurationSec - videoDurationSec);
  return gapSec > 1 && gapSec <= maxSyncGapSec(videoDurationSec);
}

/**
 * Opens a VOD HLS session over a ranged MP4 or Matroska video and a ranged
 * audio input. The returned session is ready: `playlist` is complete and
 * `getSegment` works for any segment index.
 */
export async function createHlsSession(options: HlsSessionOptions): Promise<HlsSession> {
  if (!options.videoUrl || !options.audioUrl || !options.cacheRoot) {
    throw new Error('videoUrl, audioUrl and cacheRoot are required');
  }
  if (!Number.isFinite(options.cacheMaxBytes) || options.cacheMaxBytes <= 0) {
    throw new Error('cacheMaxBytes must be positive');
  }
  const readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  if (!Number.isFinite(readTimeoutMs) || readTimeoutMs <= 0 || !Number.isFinite(jobTimeoutMs) || jobTimeoutMs <= 0) {
    throw new Error('timeouts must be positive');
  }

  const videoHeaders = headersFor(options.headers, options.videoHeaders);
  const audioHeaders = headersFor(options.headers, options.audioHeaders);
  const rootLimitToken = Symbol('hls-cache-limit');
  const root = await getRoot(
    options.cacheRoot,
    options.cacheMaxBytes,
    rootLimitToken
  );
  const stableKey =
    typeof options.cacheDirKey === 'string' && KEY_DIR.test(options.cacheDirKey)
      ? options.cacheDirKey
      : undefined;
  const key = stableKey ?? cacheKey(options, videoHeaders, audioHeaders);
  const dir = path.join(root.dir, key);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  } catch (error) {
    releaseRootLimit(root, rootLimitToken);
    throw error;
  }

  const lifetime = new AbortController();
  let releaseLoopbacks!: () => void;
  const closing = new Promise<void>((resolve) => {
    releaseLoopbacks = resolve;
  });
  let accept!: (session: HlsSession) => void;
  let reject!: (error: unknown) => void;
  let accepted = false;
  const ready = new Promise<HlsSession>((resolve, fail) => {
    accept = resolve;
    reject = fail;
  });

  const audioRetryMaxWaitMs = options.audioRetryMaxWaitMs ?? 5_500;
  const autoSyncWaitMs =
    typeof options.autoSyncWaitMs === 'number' &&
    Number.isFinite(options.autoSyncWaitMs) &&
    options.autoSyncWaitMs >= 0
      ? options.autoSyncWaitMs
      : AUTO_SYNC_CRITICAL_WAIT_MS;
  const autoSyncTimeoutMs =
    typeof options.autoSyncTimeoutMs === 'number' &&
    Number.isFinite(options.autoSyncTimeoutMs) &&
    options.autoSyncTimeoutMs > 0
      ? options.autoSyncTimeoutMs
      : AUTO_SYNC_TIMEOUT_MS;
  const syncWaitSource: SyncWaitSource =
    options.syncWaitSource ??
    (typeof options.autoSyncWaitMs === 'number' &&
    Number.isFinite(options.autoSyncWaitMs) &&
    options.autoSyncWaitMs >= 0
      ? 'configured'
      : 'default');
  let releaseFirstSegment!: () => void;
  const firstSegment = new Promise<void>((resolve) => {
    releaseFirstSegment = resolve;
  });
  const ctx: SessionContext = {
    root,
    rootLimitToken,
    key,
    dir,
    videoUrl: '',
    audioUrl: '',
    audioTrackIndex: options.audioTrackIndex ?? 0,
    videoHeaders,
    audioHeaders,
    audioDurationSec: options.audioDurationSec,
    syncCacheKey: options.syncCacheKey,
    explicitAudioOffsetSec:
      options.audioOffsetSec !== undefined && Number.isFinite(options.audioOffsetSec)
        ? options.audioOffsetSec
        : undefined,
    audioOffsetSec:
      options.audioOffsetSec !== undefined && Number.isFinite(options.audioOffsetSec)
        ? options.audioOffsetSec
        : 0,
    autoSyncWaitMs,
    syncWaitSource,
    autoSyncTimeoutMs,
    requireSyncConfirm: options.requireSyncConfirm === true,
    ...(options.audioTranscode ? { audioTranscode: options.audioTranscode } : {}),
    ...(options.secondaryAudio &&
    Number.isInteger(options.secondaryAudio.trackIndex) &&
    options.secondaryAudio.trackIndex >= 0
      ? { secondaryAudio: options.secondaryAudio }
      : {}),
    ...(options.primaryAudioLanguage
      ? { primaryAudioLanguage: options.primaryAudioLanguage }
      : {}),
    ...(options.videoSnapshot ? { videoSnapshot: options.videoSnapshot } : {}),
    ...(options.audioSnapshot ? { audioSnapshot: options.audioSnapshot } : {}),
    prefetch: options.prefetch ?? false,
    prefetchAhead: clampPrefetchAhead(options.prefetchAhead),
    readTimeoutMs,
    jobTimeoutMs,
    background: options.background ?? false,
    backgroundSeconds: clampBackgroundSeconds(options.backgroundSeconds),
    backgroundReadRate: clampBackgroundReadRate(options.backgroundReadRate),
    deferBackground: options.deferBackground ?? false,
    warmAudioHead: options.warmAudioHead ?? false,
    recentOpens: [],
    firstSegment,
    releaseFirstSegment,
    lifetime,
    releaseLoopbacks,
    lifecycle: Promise.resolve(),
  };
  let lifecyclePromise!: Promise<void>;
  lifecyclePromise = (async () => {
    ctx.videoUrl = '';
    const openStarted = Date.now();
    const [videoBase, audioBase] = await Promise.all([
      httpReader(options.videoUrl, lifetime.signal, videoHeaders, {
        readCap: Infinity,
        retryTransient: true,
        retryMaxWaitMs: 5_500,
      }).catch(tagInputRole('video')),
      httpReader(options.audioUrl, lifetime.signal, audioHeaders, {
        readCap: Infinity,
        retryTransient: true,
        retryMaxWaitMs: audioRetryMaxWaitMs,
      }).catch(tagInputRole('audio')),
    ]);
    const openMs = Date.now() - openStarted;
    if (!videoBase.hlsUrl && videoBase.size <= 0) {
      throw tagInputError(
        new Error('video input has unknown size; follow-seek requires a ranged container or VOD HLS playlist'),
        'video'
      );
    }
    if (videoBase.hlsUrl) {
      ctx.hlsVideoUrl = videoBase.hlsUrl;
      ctx.hlsVideoHeaders = {
        ...(hlsHeaders(videoBase.hlsUrl) ?? {}),
        ...videoHeaders,
      };
    }
    const videoCache = cachedRangeReader(videoBase, 'video');
    ctx.seedVideoRange = (start, data) => videoCache.seed(start, data);
    const video = traceReader(videoCache, 'video', ctx);
    const audio = traceReader(cachedRangeReader(audioBase, 'audio'), 'audio', ctx);
    ctx.lifecycle = lifecyclePromise;
    // Warm audio head only for explicit ?warm=1 preloads so first-click playback
    // does not open a competing second connection to the audio origin.
    const warmHeadPromise = ctx.warmAudioHead && ctx.deferBackground && readTimeoutMs >= 1000 && !audio.hlsUrl
      ? warmHead(audio, lifetime.signal).catch(() => undefined)
      : Promise.resolve();
    const openSessionInLoopbacks = async (
      videoLoopback: string,
      audioLoopback: string,
      preloadedHlsIndex?: HlsVideoIndexResult
    ): Promise<void> => {
      ctx.videoUrl = videoLoopback;
      ctx.audioUrl = audioLoopback;
      const prepareStarted = Date.now();
      const session = await prepareContent(ctx, videoLoopback, preloadedHlsIndex);
      logger.info(
        {
          openMs,
          prepareMs: Date.now() - prepareStarted,
          segments: session.segments.length,
          deferBackground: ctx.deferBackground,
        },
        'HLS follow-seek session prepared'
      );
      // Let warmHead continue in background so playlist delivery isn't stalled by slow audio origins.
      void warmHeadPromise;
      accepted = true;
      accept(session);
      await closing;
    };

    const withAudioLoopback = async (
      use: (audioLoopback: string) => Promise<void>
    ): Promise<void> => {
      if (audio.hlsUrl) {
        const audioHlsIndex = await withInputRole('audio', () =>
          extractHlsVideoIndex(audio.hlsUrl!, {
            headers: audioHeaders,
            timeoutMs: readTimeoutMs,
            signal: lifetime.signal,
          })
        );
        await withHlsVideoProxy(
          audioHlsIndex.segments,
          audioHeaders,
          async (audioProxy) => {
            await use(
              audioProxy.windowUrl(0, audioHlsIndex.segments.length - 1)
            );
          },
          { timeoutMs: readTimeoutMs, playlistOrigin: audioHlsIndex.mediaUrl }
        );
        return;
      }
      await withLoopbackUrl(timedReader(audio, readTimeoutMs), use);
    };

    if (ctx.hlsVideoUrl) {
      const hlsIndex = await withInputRole('video', () =>
        extractHlsVideoIndex(ctx.hlsVideoUrl!, {
          headers: ctx.hlsVideoHeaders,
          timeoutMs: readTimeoutMs,
          signal: lifetime.signal,
        })
      );
      await withHlsVideoProxy(
        hlsIndex.segments,
        ctx.hlsVideoHeaders,
        async (proxy) => {
          ctx.hlsVideoProxy = proxy;
          await withAudioLoopback(async (audioLoopback) => {
            await openSessionInLoopbacks(ctx.hlsVideoUrl!, audioLoopback, hlsIndex);
          });
        },
        { timeoutMs: readTimeoutMs, playlistOrigin: hlsIndex.mediaUrl }
      );
    } else {
      await withLoopbackUrl(timedReader(video, readTimeoutMs), async (videoLoopback) => {
        await withAudioLoopback(async (audioLoopback) => {
          await openSessionInLoopbacks(videoLoopback, audioLoopback);
        });
      });
    }
  })();
  lifecyclePromise.catch((error) => {
    if (!accepted) {
      reject(copyInputErrorMeta(new Error(safeMessage(error, options)), error));
    }
  });

  try {
    return await ready;
  } catch (error) {
    lifetime.abort();
    releaseLoopbacks();
    await lifecyclePromise.catch(() => undefined);
    releaseRootLimit(root, rootLimitToken);
    throw error;
  }
}
