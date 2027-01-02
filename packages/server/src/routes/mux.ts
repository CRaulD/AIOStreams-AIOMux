import { Router, Request, Response } from 'express';
import {
  aiomuxClientOnly,
  config as appConfig,
  createLogger,
  deferSlowVideoOrigin,
  extractHlsVideoIndex,
  isHttpMuxUrl,
  muxSafeLogUrl,
  muxRegistry,
  openProbedInput,
  resolveAudioTranscode,
  withHlsVideoProxy,
  withLoopbackUrl,
  buildHlsPlaylist,
  createHlsCacheFromEnv,
  createHlsIndex,
  createHlsSession,
  isSyncIncompatibleError,
  MUX_SYNC_INCOMPATIBLE_CODE,
  generateHlsSegment,
  muxHlsBackgroundReadRate,
  muxHlsCacheDir,
  muxHlsCacheMaxBytes,
  muxHlsIdleCloseMs,
  muxHlsPrefetch,
  muxHlsPrefetchAhead,
  muxHlsSyncWaitMs,
  STREAM_MERGE_HLS_FOLLOW_WINDOW_SECONDS,
  streamMergeBestOfBothEnabled,
  streamMergeSelectionTimeoutMs,
  capacityGuard,
  type CapacityDenial,
  type CapacityLease,
  HlsCopyError,
  type HlsIndex,
  type HlsInput,
  type HlsSession,
  type SyncWaitSource,
} from '@aiostreams/core';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { basename, join } from 'node:path';

const router: Router = Router();

router.use((_req, res, next) => {
  if (aiomuxClientOnly() && !appConfig.userLimits.trusted.uuids?.trim()) {
    res.status(403).json({
      error:
        'Server-side HLS muxing is disabled on this instance. Use Direct (Client) mode.',
    });
    return;
  }
  next();
});

const logger = createLogger('mux');

const MUX_RATE_WINDOW_MS = 60_000;
const MUX_RATE_DEFAULT_MAX = 600;
const MUX_RATE_MAX_KEYS = 4_096;
const muxRateBuckets = new Map<string, { count: number; resetAt: number }>();

function muxRateLimitMax(): number {
  const raw = Number(process.env.MUX_RATE_LIMIT_MAX);
  return Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : MUX_RATE_DEFAULT_MAX;
}

/** Test hook: clear per-IP /mux rate-limit buckets. */
export function resetMuxRateLimitForTesting(): void {
  muxRateBuckets.clear();
}

router.use((req: Request, res: Response, next) => {
  if (
    process.env.NODE_ENV === 'test' &&
    process.env.MUX_RATE_LIMIT_TEST !== '1'
  ) {
    next();
    return;
  }
  const now = Date.now();
  const key = req.requestIp || req.userIp || req.ip || 'unknown';
  let bucket = muxRateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (muxRateBuckets.size >= MUX_RATE_MAX_KEYS) {
      for (const [k, b] of muxRateBuckets) {
        if (now >= b.resetAt) muxRateBuckets.delete(k);
      }
      if (muxRateBuckets.size >= MUX_RATE_MAX_KEYS) {
        const oldest = muxRateBuckets.keys().next().value;
        if (oldest !== undefined) muxRateBuckets.delete(oldest);
      }
    }
    bucket = { count: 0, resetAt: now + MUX_RATE_WINDOW_MS };
    muxRateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > muxRateLimitMax()) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res
      .status(429)
      .set('retry-after', String(retryAfterSec))
      .json({
        error: 'Too many requests',
        code: 'RATE_LIMITED',
        retryable: true,
      });
    return;
  }
  next();
});

/** Addon URLs carry signatures, tokens, or Basic Auth; never log them raw. */
function masked(url: string): string {
  try {
    return muxSafeLogUrl(new URL(url).toString());
  } catch {
    return '<unparseable url>';
  }
}

/** An error message safe for logs: no URLs, no newlines, bounded length. */
function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/https?:\/\/\S+/gi, '[redacted URL]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 500);
}

async function openMuxInput(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {}
) {
  const input = await openProbedInput(url, signal, headers, Infinity);
  if (input.sequential) {
    logger.warn(
      { url: masked(url) },
      'ranged reads unavailable; using sequential input (MP4 with moov at the end may fail or take longer)'
    );
  }
  return input;
}

type MuxSession = NonNullable<ReturnType<typeof muxRegistry.get>>;
type InputRole = 'video' | 'audio';

/** True when either the primary donor or the original-language secondary track needs audio transcode. */
export function sessionUsesAudioTranscode(
  session: Pick<MuxSession, 'audioTranscode' | 'secondaryAudio'>
): boolean {
  return Boolean(session.audioTranscode || session.secondaryAudio?.transcode);
}

/** At most one backup promotion per role per session (never ping-pong donors). */
const promotedRoles = new WeakMap<object, Set<InputRole>>();

function promotionUsed(session: MuxSession, role: InputRole): boolean {
  return promotedRoles.get(session)?.has(role) === true;
}

function markPromotion(session: MuxSession, role: InputRole): void {
  let roles = promotedRoles.get(session);
  if (!roles) {
    roles = new Set<InputRole>();
    promotedRoles.set(session, roles);
  }
  roles.add(role);
}

function validatePromotedSecondaryAudio(session: MuxSession): void {
  const secondary = session.secondaryAudio;
  if (!secondary) return;
  if (!Number.isInteger(secondary.trackIndex) || secondary.trackIndex < 0) {
    delete session.secondaryAudio;
    return;
  }
  // When video and audio resolve to the same file, both mappings point at the
  // same audio stream list; a duplicate track would emit the same PID twice.
  if (
    urlContentIdentity(session.audioUrl) === urlContentIdentity(session.videoUrl) &&
    session.audioTrackIndex === secondary.trackIndex
  ) {
    delete session.secondaryAudio;
  }
}

function promoteBackupAudio(
  session: MuxSession,
  reason: string,
  sessionId: string,
  filename: number | string
): boolean {
  const next = session.backupAudios?.shift();
  if (!next) return false;
  session.audioUrl = next.url;
  session.audioHeaders = next.headers;
  session.audioTrackIndex = next.trackIndex ?? session.audioTrackIndex;
  session.audioDurationSec = next.durationSec;
  session.audioSnapshot = next.snapshot;
  // Keep the cache/sync key tied to the promoted donor when it is known.
  if (next.filename) session.audioFilename = next.filename;
  // The promoted donor has its own codec/tempo plan; never keep the old donor's plan.
  const audioTranscode =
    next.quality || next.tempoRatio !== undefined
      ? resolveAudioTranscode(next.quality, next.tempoRatio)
      : undefined;
  if (audioTranscode) session.audioTranscode = audioTranscode;
  else delete session.audioTranscode;
  validatePromotedSecondaryAudio(session);
  if (session.streamMerge) {
    session.streamMerge = {
      ...session.streamMerge,
      audioTranscode: sessionUsesAudioTranscode(session),
    };
  }
  markPromotion(session, 'audio');
  logger.warn(
    { sessionId, reason, filename: String(filename), role: 'audio' },
    'Stream Merge switching to backup audio donor'
  );
  return true;
}

function promoteBackupVideo(
  session: MuxSession,
  reason: string,
  sessionId: string,
  filename: number | string
): boolean {
  const next = session.backupVideos?.shift();
  if (!next) return false;
  session.videoUrl = next.url;
  session.videoHeaders = next.headers;
  session.videoSnapshot = next.snapshot;
  // Secondary audio was chosen from the previous video's track list.
  delete session.secondaryAudio;
  if (session.streamMerge) {
    session.streamMerge = {
      ...session.streamMerge,
      audioTranscode: sessionUsesAudioTranscode(session),
    };
  }
  markPromotion(session, 'video');
  logger.warn(
    { sessionId, reason, filename: String(filename), role: 'video' },
    'Stream Merge switching to backup video URL'
  );
  return true;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Only an explicit final/resolved URL counts for the legacy host fallback. */
function explicitFinalHost(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { finalUrl?: unknown; resolvedUrl?: unknown };
  for (const value of [record.finalUrl, record.resolvedUrl]) {
    if (typeof value !== 'string') continue;
    const host = hostOf(value);
    if (host) return host;
  }
  return undefined;
}

function isAudioPromotionError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const status =
      (error as { statusCode?: number; status?: number }).statusCode ??
      (error as { status?: number }).status;
    if (
      status &&
      (status === 429 ||
        status === 400 ||
        status === 401 ||
        status === 403 ||
        status === 404 ||
        status === 410 ||
        status >= 500)
    ) {
      return true;
    }
  }
  const message = safeError(error);
  return (
    /\b(400|401|403|404|410|429|502|503|504|[45]xx)\b/i.test(message) ||
    /too many requests|no ranged reads|missing audio packets|stream ends prematurely|wait timed out|econnreset|etimedout|epipe|broken pipe|invalid data/i.test(
      message
    )
  );
}

function errorInputRole(error: unknown): 'video' | 'audio' | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const role = (error as { role?: unknown }).role;
  return role === 'video' || role === 'audio' ? role : undefined;
}

function isAbortLikeError(error: unknown): boolean {
  const name =
    error && typeof error === 'object'
      ? (error as { name?: unknown }).name
      : undefined;
  if (name === 'TimeoutError') return false;
  if (name === 'AbortError') return true;
  return /operation was aborted|aborterror|\baborted\b|client (?:closed|disconnected)/i.test(
    safeError(error)
  );
}

export function tryPromoteBackup(
  session: MuxSession,
  error: unknown,
  sessionId: string,
  filename: number | string
): boolean {
  const role = errorInputRole(error);
  if (isAbortLikeError(error)) {
    logger.info(
      { sessionId, role: role ?? null, reason: safeError(error) },
      'Stream Merge backup promotion skipped on abort'
    );
    return false;
  }
  if (role) {
    const reason = safeError(error);
    // A confirmed sync-incompatible audio donor may walk the whole backup
    // queue: each donor is a different cut, not a transient retry loop.
    const walkAudioQueue =
      role === 'audio' && isSyncIncompatibleError(error);
    if (promotionUsed(session, role) && !walkAudioQueue) {
      logger.info(
        { sessionId, role, reason },
        'Stream Merge backup promotion skipped; already used for role'
      );
      return false;
    }
    if (role === 'video') {
      if (
        session.backupVideos?.length &&
        promoteBackupVideo(session, reason, sessionId, filename)
      ) {
        return true;
      }
      logger.warn(
        { sessionId, role, reason },
        'Stream Merge video input failed with no backup video'
      );
      return false;
    }
    if (
      session.backupAudios?.length &&
      promoteBackupAudio(session, reason, sessionId, filename)
    ) {
      return true;
    }
    logger.warn(
      { sessionId, role, reason },
      'Stream Merge audio input failed with no backup audio'
    );
    return false;
  }
  // Legacy errors without a role: only an explicit final/resolved URL host can
  // identify one side, and never more than once per role. No blind default.
  if (!isAudioPromotionError(error)) return false;
  const finalHost = explicitFinalHost(error);
  if (!finalHost) return false;
  const videoMatch = hostOf(session.videoUrl) === finalHost;
  const audioMatch = hostOf(session.audioUrl) === finalHost;
  const reason = safeError(error);
  if (
    videoMatch &&
    !audioMatch &&
    !promotionUsed(session, 'video') &&
    session.backupVideos?.length &&
    promoteBackupVideo(session, reason, sessionId, filename)
  ) {
    return true;
  }
  if (
    audioMatch &&
    !videoMatch &&
    !promotionUsed(session, 'audio') &&
    session.backupAudios?.length &&
    promoteBackupAudio(session, reason, sessionId, filename)
  ) {
    return true;
  }
  return false;
}

// A seek can retire the continuous background worker while a segment request
// is in flight; the Antigravity route retried those transient races instead of
// returning 502. The worker restarts at the requested index on the next try.
function isTransientSegmentError(error: unknown): boolean {
  const message = safeError(error);
  return (
    /superseded by seek/i.test(message) ||
    /background HLS worker/i.test(message) ||
    /This operation was aborted/i.test(message) ||
    /AbortError/i.test(message)
  );
}

async function resolveRouteSession(
  req: Request,
  res: Response
): Promise<{ sessionId: string; session: MuxSession } | null> {
  const sessionId = String(req.params.sessionId);
  let session = muxRegistry.get(sessionId);
  if (!session) {
    logger.info(
      { sessionId, path: req.path },
      'Mux session not found or expired'
    );
    res.status(404).json({ error: 'Mux session not found or expired' });
    return null;
  }

  if (session.pending || session.factory) {
    const selectionTimeoutMs = streamMergeSelectionTimeoutMs();
    // Do not cancel the selection when the request's wait expires: keep it
    // pending so a retry/next click joins the same work instead of cold probing.
    const resolved = muxRegistry.resolve(sessionId);
    resolved.catch(() => undefined);
    const current = muxRegistry.peek(sessionId) ?? session;
    const startedAt = current.selectionStartedAt ?? current.createdAt;
    const waitMs = Math.max(0, selectionTimeoutMs - (Date.now() - startedAt));
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Even with zero remaining wait, race on a real tick so an already
    // settled selection (e.g. resolved before the first click) returns now.
    const outcome = await Promise.race([
      resolved.then(
        (value) => ({ status: 'settled' as const, value }),
        (error) => ({ status: 'error' as const, error })
      ),
      new Promise<{ status: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'timeout' }), waitMs);
        timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (outcome.status === 'timeout') {
      logger.warn(
        { sessionId, waitMs, selectionTimeoutMs },
        'Stream Merge selection still running after request wait; returning retryable 504'
      );
      res
        .status(504)
        .set('cache-control', 'no-store')
        .set('retry-after', '1')
        .json({
          error: 'Stream Merge selection is still running; retry playback',
          retryable: true,
        });
      return null;
    }
    if (outcome.status === 'error') {
      const deadline =
        outcome.error instanceof Error &&
        outcome.error.message === 'deadline_exceeded';
      logger.warn(
        { sessionId, outcome: deadline ? 'deadline_exceeded' : 'failed' },
        'Stream Merge pending selection failed'
      );
      res
        .status(deadline ? 504 : 502)
        .set('cache-control', 'no-store')
        .json({
          error: deadline
            ? `Stream Merge selection exceeded the ${Math.round(selectionTimeoutMs / 1000)} second deadline`
            : 'Stream Merge could not confirm a playable video and audio pair',
          ...(deadline ? { retryable: true } : {}),
        });
      return null;
    }
    session = outcome.value;
    if (!session) {
      res.status(502).json({
        error: 'Stream Merge could not confirm a playable video and audio pair',
      });
      return null;
    }
    if (res.destroyed) return null;
  }
  return { sessionId, session };
}

const hlsCache = createHlsCacheFromEnv();
interface StatelessIndexEntry {
  promise: Promise<HlsIndex>;
  expiresAt: number;
  controller: AbortController;
}
const HLS_STATELESS_INDEX_TTL_MS = 10 * 60 * 1000;
const HLS_STATELESS_INDEX_TIMEOUT_MS = 180_000;
const hlsIndexes = new Map<string, StatelessIndexEntry>();
const hlsIndexCounters = { hits: 0, misses: 0 };

function statelessIndexTtlMs(): number {
  const raw = Number(process.env.MUX_STATELESS_INDEX_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : HLS_STATELESS_INDEX_TTL_MS;
}

async function withHlsInput<T>(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> | undefined,
  consume: (inputUrl: string) => Promise<T>
): Promise<T> {
  if (!isHttpMuxUrl(url)) {
    // Only unit tests feed synthetic local files; production strictly requires http(s).
    if (process.env.NODE_ENV === 'test') return consume(url);
    throw new Error('HLS input must use an http(s) URL');
  }
  const input = await openMuxInput(url, signal, headers);
  if (input.file.hlsUrl) {
    const hlsIndex = await extractHlsVideoIndex(input.file.hlsUrl, {
      headers,
      timeoutMs: 15_000,
      signal,
    });
    return withHlsVideoProxy(
      hlsIndex.segments,
      headers,
      (proxy) => consume(proxy.windowUrl(0, hlsIndex.segments.length - 1)),
      { timeoutMs: 25_000, playlistOrigin: hlsIndex.mediaUrl }
    );
  }
  return withLoopbackUrl(input.file, consume, input.sequential);
}

function sameInputHeaders(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined
): boolean {
  if (a === b) return true;
  const keys = Object.keys(a ?? {});
  if (keys.length !== Object.keys(b ?? {}).length) return false;
  return keys.every((key) => a?.[key] === b?.[key]);
}

async function withHlsInputs<T>(
  session: MuxSession,
  signal: AbortSignal,
  consume: (video: HlsInput, audio?: HlsInput) => Promise<T>
): Promise<T> {
  return withHlsInput(
    session.videoUrl,
    signal,
    session.videoHeaders,
    async (videoUrl) => {
      if (!session.audioUrl) return consume({ url: videoUrl });
      if (session.audioTrackIndex === null) {
        throw new Error('Mux session has no confirmed audio track');
      }
      // A video that already carries the target audio uses one input for both
      // roles; open it once instead of duplicating the reader and loopback.
      if (
        session.audioUrl === session.videoUrl &&
        sameInputHeaders(session.videoHeaders, session.audioHeaders)
      ) {
        return consume({ url: videoUrl }, { url: videoUrl });
      }
      return withHlsInput(
        session.audioUrl,
        signal,
        session.audioHeaders,
        (audioUrl) => consume({ url: videoUrl }, { url: audioUrl })
      );
    }
  );
}

/** URL identity without signed query/hash, safe for content-keyed caches. */
function urlContentIdentity(url: string | undefined): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return `${parsed.host.toLowerCase()}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/, 1)[0] ?? url;
  }
}

/**
 * Stateless index key by content identity (host+path + metadata), never by
 * signed query tokens. The registry entry keeps only the hash, not the URLs.
 */
function statelessIndexKey(session: MuxSession): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        urlContentIdentity(session.videoUrl),
        urlContentIdentity(session.audioUrl),
        session.audioTrackIndex ?? '',
        Math.round((session.videoDurationSec ?? 0) * 10),
        Math.round((session.audioDurationSec ?? 0) * 10),
        session.videoFilename ?? '',
        session.audioFilename ?? '',
      ])
    )
    .digest('hex');
}

function getHlsIndex(
  session: MuxSession,
  _signal: AbortSignal
): Promise<HlsIndex> {
  const key = statelessIndexKey(session);
  const now = Date.now();
  const cached = hlsIndexes.get(key);
  if (cached && cached.expiresAt > now) {
    hlsIndexCounters.hits++;
    return cached.promise;
  }
  if (cached) {
    cached.controller.abort();
    hlsIndexes.delete(key);
  }
  hlsIndexCounters.misses++;
  // The index has its own lifetime: a player abort must not discard progress
  // and force three clients to re-index the same container from scratch.
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error('stateless HLS index timeout')),
    HLS_STATELESS_INDEX_TIMEOUT_MS
  );
  timeout.unref?.();
  let pending!: Promise<HlsIndex>;
  pending = withHlsInputs(session, controller.signal, (video, audio) =>
    createHlsIndex({
      video,
      audio,
      audioTrackIndex: session.audioTrackIndex,
      signal: controller.signal,
    })
  )
    .finally(() => clearTimeout(timeout))
    .catch((error) => {
      if (hlsIndexes.get(key)?.promise === pending) hlsIndexes.delete(key);
      throw error;
    });
  hlsIndexes.set(key, {
    promise: pending,
    expiresAt: now + statelessIndexTtlMs(),
    controller,
  });
  if (hlsIndexes.size > 64) {
    for (const [entryKey, entry] of hlsIndexes) {
      if (hlsIndexes.size <= 64) break;
      if (entry.expiresAt <= now) {
        entry.controller.abort();
        hlsIndexes.delete(entryKey);
      }
    }
    for (const [entryKey, entry] of hlsIndexes) {
      if (hlsIndexes.size <= 64) break;
      entry.controller.abort();
      hlsIndexes.delete(entryKey);
    }
  }
  return pending;
}

function hlsError(
  res: Response,
  sessionId: string,
  error: unknown,
  operation: string
): void {
  const detail = safeError(error);
  if (isSyncIncompatibleError(error)) {
    logger.warn(
      { sessionId, err: detail },
      `HLS ${operation} rejected: no compatible audio donor`
    );
    if (res.destroyed || res.headersSent) return;
    res.set('retry-after', '2');
    res.status(503).set('cache-control', 'no-store').json({
      error:
        'No compatible audio donor is available for this video; try again shortly or choose another stream',
      code: MUX_SYNC_INCOMPATIBLE_CODE,
      retryable: true,
    });
    return;
  }
  logger.error({ sessionId, err: detail }, `HLS ${operation} failed`);
  if (res.destroyed || res.headersSent) return;
  if (error instanceof HlsCopyError) {
    res.status(422).json({ error: error.message });
    return;
  }
  res.status(502).json({ error: `HLS ${operation} failed` });
}

/**
 * Stateful follow-seek HLS sessions, one per mux session. The playlist is a
 * complete VOD playlist built from the container index, so it is independent
 * of how far the background worker has got; segments follow seeks on demand.
 */
const HLS_SWEEP_MS = 5_000;
const HLS_SEGMENT_TRANSIENT_RETRIES = 3;
const HOLD_POLL_MS = 500;
const HOLD_DEFAULT_MIN_SECONDS = 190;
const HOLD_DEFAULT_MAX_MS = 150_000;
/**
 * The listing-side warm preload (`?warm=1`, 30s fetch budget) is not tied to
 * the player's startup watchdog, so it can hold longer than the first-click
 * wait. Indexing takes ~2s before detection starts, so a 21s wait gives the
 * 18s detection timeout room to finish even when the 4K HEVC probe is slow.
 */
const HLS_WARM_PRELOAD_SYNC_WAIT_MS = 21_000;

/**
 * First-open sync budget for best-of-both sessions. Legacy/off keeps the
 * session default 2s critical wait. MUX_HLS_SYNC_WAIT_MS=0 restores that
 * fallback; values are capped so index + detection stay under the player's
 * ~20s startup watchdog.
 */
export function hlsFirstPlaySyncWaitMs(): number | undefined {
  return muxHlsSyncWaitMs();
}

function hlsIdleCloseMs(): number {
  return muxHlsIdleCloseMs();
}

export function hlsFollowBackgroundReadRate(): number {
  return muxHlsBackgroundReadRate();
}

export interface FollowSeekHlsTuning {
  firstPlaySyncWaitMs: number | undefined;
  cacheMaxBytes: number;
  prefetch: boolean;
  prefetchAhead: number;
  background: boolean;
  backgroundSeconds: number;
  backgroundReadRate: number;
}

/**
 * HLS engine options for one mux session. Multi-preset sessions carry their
 * resolved profile snapshot; legacy sessions keep using the process-wide env
 * helpers, and a snapshot's `undefined` sync wait never falls back to env.
 */
export function followSeekTuningForSession(
  session: Pick<MuxSession, 'streamMerge'>
): FollowSeekHlsTuning {
  const presetHls = session.streamMerge?.hls;
  if (presetHls) {
    return {
      firstPlaySyncWaitMs: presetHls.syncWaitMs,
      cacheMaxBytes: presetHls.cacheMaxBytes,
      prefetch: presetHls.prefetch,
      prefetchAhead: presetHls.prefetchAhead,
      background: presetHls.background,
      backgroundSeconds: presetHls.backgroundSeconds,
      backgroundReadRate: presetHls.backgroundReadRate,
    };
  }
  return {
    firstPlaySyncWaitMs: hlsFirstPlaySyncWaitMs(),
    cacheMaxBytes: muxHlsCacheMaxBytes(),
    prefetch: muxHlsPrefetch(),
    prefetchAhead: muxHlsPrefetchAhead(),
    background: true,
    backgroundSeconds: STREAM_MERGE_HLS_FOLLOW_WINDOW_SECONDS,
    backgroundReadRate: hlsFollowBackgroundReadRate(),
  };
}

// muxHlsCacheDir() is read once, like hlsCache: tests set the env before import.
const hlsFollowCacheRoot = muxHlsCacheDir();
const hlsFollowCacheDir = join(hlsFollowCacheRoot, 'follow-seek');
const hlsFollowSessions = new Map<string, HlsSession>();
const hlsFollowOpening = new Map<string, Promise<HlsSession | null>>();
const hlsFollowOpeningByContent = new Map<string, Promise<unknown>>();
const hlsFollowActivity = new Map<
  string,
  { lastActivity: number; inFlight: number }
>();
const hlsFollowClosures = new Map<string, Promise<void>>();
const hlsFollowEpochs = new Map<string, number>();
const MAX_STATELESS_INFLIGHT_PER_SESSION = 2;
const statelessInFlightBySession = new Map<string, number>();
/** Mux sessions that previously opened a follow-seek worker (idle reopen marker). */
const hlsFollowKnown = new Set<string>();

/**
 * Playback leases held per active follow-seek session. A lease is acquired
 * before opening ffmpeg and released when the session closes, idles out or
 * its mux session expires. Listing/probing reservations live in the guard as
 * a separate load, so a card selection never masquerades as a playback.
 */
const hlsPlaybackLeases = new Map<string, CapacityLease>();
/** Active ?warm=1 request leases by sessionId so playback promotion releases them first. */
const hlsWarmLeases = new Map<string, Set<() => void>>();

function releaseHlsWarmLeases(sessionId: string): void {
  const releases = hlsWarmLeases.get(sessionId);
  if (!releases) return;
  hlsWarmLeases.delete(sessionId);
  for (const release of releases) release();
}

function releaseHlsPlaybackLease(sessionId: string): void {
  const lease = hlsPlaybackLeases.get(sessionId);
  if (!lease) return;
  hlsPlaybackLeases.delete(sessionId);
  capacityGuard.release(lease);
}

async function ensureHlsPlaybackLease(
  sessionId: string,
  session: MuxSession
): Promise<{ ok: true } | CapacityDenial> {
  // A close in progress releases the old lease; wait for it before deciding.
  const closing = hlsFollowClosures.get(sessionId);
  if (closing) await closing.catch(() => undefined);
  if (hlsPlaybackLeases.has(sessionId)) return { ok: true };
  // Never double-count an active ?warm=1 request lease for the same session.
  releaseHlsWarmLeases(sessionId);
  const admission = capacityGuard.acquirePlayback(session.streamMerge?.preset, {
    kind: 'session',
    sessionId,
    presetId: session.streamMerge?.presetId,
    qualityTier: session.streamMerge?.playbackQualityTier,
    audioTranscode: sessionUsesAudioTranscode(session),
  });
  if (!admission.ok) {
    logger.warn(
      { sessionId, reason: admission.code },
      'HLS playback blocked by AIOMux capacity guard'
    );
    return admission;
  }
  hlsPlaybackLeases.set(sessionId, admission.lease);
  return { ok: true };
}

function sendCapacityDenial(
  res: Response,
  sessionId: string,
  denial: CapacityDenial
): void {
  if (res.headersSent || res.destroyed) return;
  if (denial.retryable) res.set('retry-after', '2');
  res.status(503).set('cache-control', 'no-store').json({
    error: denial.description,
    code: denial.code,
    retryable: denial.retryable,
  });
}

/** Track an in-flight playback request; streaming responses only close on res close. */
function beginHlsFollowActivity(sessionId: string, res: Response): void {
  const now = Date.now();
  const activity = hlsFollowActivity.get(sessionId) ?? {
    lastActivity: now,
    inFlight: 0,
  };
  activity.inFlight += 1;
  activity.lastActivity = now;
  hlsFollowActivity.set(sessionId, activity);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const current = hlsFollowActivity.get(sessionId);
    if (current !== activity) return;
    activity.inFlight = Math.max(0, activity.inFlight - 1);
    activity.lastActivity = Date.now();
  };
  res.once('close', release);
}

function buildSyncCacheKey(session: MuxSession): string | undefined {
  if (!session.videoFilename) return undefined;
  let audioHost = '';
  try {
    audioHost = new URL(session.audioUrl).host;
  } catch {
    // keep empty host
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        session.videoFilename,
        Math.round((session.videoDurationSec ?? 0) * 10),
        audioHost,
        session.audioFilename ?? '',
        Math.round((session.audioDurationSec ?? 0) * 10),
        session.audioTrackIndex ?? 0,
      ])
    )
    .digest('hex');
}

/**
 * Content key for the on-disk follow-seek index and generated segments, so a
 * rotated signed URL (FenixFlix audio token, Comet playback token) reuses the
 * previous index and warm segments instead of rebuilding everything cold.
 */
const HLS_SEGMENT_READ_HIGH_WATER_MARK = 256 * 1024;

function followAudioVariant(session: MuxSession): unknown[] {
  const secondary = session.secondaryAudio;
  const transcode = session.audioTranscode;
  return [
    secondary
      ? [
          secondary.trackIndex,
          secondary.language ?? null,
          secondary.transcode
            ? [
                secondary.transcode.codec,
                secondary.transcode.bitrate,
                secondary.transcode.channels ?? null,
              ]
            : null,
        ]
      : null,
    transcode
      ? [
          transcode.codec,
          transcode.bitrate,
          transcode.channels ?? null,
          transcode.tempoRatio ?? null,
        ]
      : null,
  ];
}

export function buildFollowHlsCacheKey(
  session: MuxSession
): string | undefined {
  const syncKey = buildSyncCacheKey(session);
  if (!syncKey) return undefined;
  let videoHost = '';
  try {
    videoHost = new URL(session.videoUrl).host.toLowerCase();
  } catch {
    // keep empty host
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        'follow-hls',
        syncKey,
        videoHost,
        ...followAudioVariant(session),
      ])
    )
    .digest('hex');
}

export function followContentKey(session: MuxSession): string {
  return JSON.stringify([
    session.videoUrl,
    session.audioUrl ?? '',
    session.audioTrackIndex ?? null,
    ...followAudioVariant(session),
  ]);
}

/**
 * The session engine indexes the container itself, so it only applies to
 * remote MP4/Matroska video with a confirmed separate audio input. Local files
 * and HLS sources stay on the stateless index/segment path below.
 */
function canFollowSeek(session: MuxSession): boolean {
  return (
    !!session.audioUrl &&
    session.audioTrackIndex !== null &&
    /^https?:\/\//i.test(session.videoUrl) &&
    /^https?:\/\//i.test(session.audioUrl)
  );
}

/**
 * Single-flight per session: playlist requests and the warm preload share one
 * opening. Returns null when the engine cannot be built, so the caller falls
 * back to the stateless index without failing the request.
 */
async function getOrOpenFollowSeekSession(
  sessionId: string,
  session: MuxSession,
  deferBackground = false,
  warmAudioHead = false
): Promise<HlsSession | null> {
  if (!canFollowSeek(session)) return Promise.resolve(null);
  const closing = hlsFollowClosures.get(sessionId);
  if (closing) await closing.catch(() => undefined);
  const existing = hlsFollowSessions.get(sessionId);
  if (existing) return Promise.resolve(existing);
  const inFlight = hlsFollowOpening.get(sessionId);
  if (inFlight) return inFlight;

  const epoch = hlsFollowEpochs.get(sessionId) ?? 0;
  const contentKey = followContentKey(session);
  const peerOpening = hlsFollowOpeningByContent.get(contentKey);
  let opening!: Promise<HlsSession | null>;
  opening = (async (): Promise<HlsSession | null> => {
    // Serialize concurrent opens for the same media so the second reuses the on-disk index cache.
    if (peerOpening) await peerOpening.catch(() => undefined);
    // A close/expiry that raced the peer wait makes this open obsolete.
    if (
      (hlsFollowEpochs.get(sessionId) ?? 0) !== epoch ||
      !muxRegistry.peek(sessionId)
    ) {
      return null;
    }
    const startedAt = Date.now();
    const {
      firstPlaySyncWaitMs,
      cacheMaxBytes,
      prefetch,
      prefetchAhead,
      background,
      backgroundSeconds,
      backgroundReadRate,
    } = followSeekTuningForSession(session);
    const autoSyncWaitMs =
      firstPlaySyncWaitMs === undefined
        ? undefined
        : warmAudioHead
          ? Math.max(firstPlaySyncWaitMs, HLS_WARM_PRELOAD_SYNC_WAIT_MS)
          : firstPlaySyncWaitMs;
    const syncWaitSource: SyncWaitSource =
      autoSyncWaitMs === undefined
        ? 'default'
        : warmAudioHead
          ? 'warm-preload'
          : session.streamMerge?.hls
            ? 'preset'
            : 'env';
    try {
      for (;;) {
        try {
          // createHlsSession opens both inputs itself (httpReader + loopback) with
          // these headers, so no signed URL ever reaches ffmpeg directly.
          const hls = await createHlsSession({
            videoUrl: session.videoUrl,
            audioUrl: session.audioUrl,
            videoHeaders: session.videoHeaders,
            audioHeaders: session.audioHeaders,
            audioTrackIndex: session.audioTrackIndex,
            audioDurationSec: session.audioDurationSec,
            videoSnapshot: session.videoSnapshot,
            audioSnapshot: session.audioSnapshot,
            requireSyncConfirm: session.requireSyncConfirm,
            ...(session.audioTranscode
              ? { audioTranscode: session.audioTranscode }
              : {}),
            ...(session.secondaryAudio
              ? { secondaryAudio: session.secondaryAudio }
              : {}),
            ...(session.audioLanguage
              ? { primaryAudioLanguage: session.audioLanguage }
              : {}),
            syncCacheKey: buildSyncCacheKey(session),
            cacheDirKey: buildFollowHlsCacheKey(session),
            cacheRoot: hlsFollowCacheDir,
            cacheMaxBytes,
            prefetch,
            prefetchAhead,
            background,
            backgroundSeconds,
            backgroundReadRate,
            deferBackground,
            warmAudioHead,
            syncWaitSource,
            ...(autoSyncWaitMs !== undefined ? { autoSyncWaitMs } : {}),
          });
          // The mux session may have expired or been closed while the index was
          // being built. peek() is read-only: opening must not renew the TTL.
          if (
            (hlsFollowEpochs.get(sessionId) ?? 0) !== epoch ||
            !muxRegistry.peek(sessionId)
          ) {
            await hls.close().catch(() => undefined);
            return null;
          }
          hlsFollowSessions.set(sessionId, hls);
          hlsFollowKnown.add(sessionId);
          if (!hlsFollowActivity.has(sessionId)) {
            hlsFollowActivity.set(sessionId, {
              lastActivity: Date.now(),
              inFlight: 0,
            });
          }
          logger.info(
            {
              sessionId,
              presetId: session.streamMerge?.presetId,
              hlsProfile: session.streamMerge?.hls?.profile ?? 'env',
              syncWaitMs: autoSyncWaitMs ?? null,
              syncWaitSource,
              warmAudioHead,
              prefetch,
              prefetchAhead,
              backgroundSeconds,
              backgroundReadRate,
              idleCloseMs:
                session.streamMerge?.hls?.idleCloseMs ?? hlsIdleCloseMs(),
              cacheMaxBytes,
              readyMs: Date.now() - startedAt,
              segments: hls.segments.length,
              targetDuration: hls.targetDuration,
            },
            'HLS follow-seek session ready'
          );
          return hls;
        } catch (error) {
          if (tryPromoteBackup(session, error, sessionId, 'index.m3u8')) {
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (isSyncIncompatibleError(error)) {
        // The caller must surface a retryable failure (or use another stream)
        // rather than fall through to the stateless offset-0 path.
        logger.warn(
          { sessionId, err: safeError(error) },
          'HLS follow-seek rejected all audio donors for an incompatible cut'
        );
        throw error;
      }
      logger.warn(
        { sessionId, err: safeError(error) },
        'HLS follow-seek unavailable; using the stateless HLS index'
      );
      return null;
    } finally {
      if (hlsFollowOpening.get(sessionId) === opening) {
        hlsFollowOpening.delete(sessionId);
      }
      if (hlsFollowOpeningByContent.get(contentKey) === opening) {
        hlsFollowOpeningByContent.delete(contentKey);
      }
    }
  })();
  hlsFollowOpening.set(sessionId, opening);
  hlsFollowOpeningByContent.set(contentKey, opening);
  return opening;
}

function closeHlsSession(sessionId: string): Promise<void> {
  const existing = hlsFollowClosures.get(sessionId);
  if (existing) return existing;
  hlsFollowEpochs.set(sessionId, (hlsFollowEpochs.get(sessionId) ?? 0) + 1);
  const closing = (async () => {
    const hls = hlsFollowSessions.get(sessionId);
    if (hls) {
      hlsFollowSessions.delete(sessionId);
      await hls
        .close()
        .catch((error) =>
          logger.warn(
            { sessionId, err: safeError(error) },
            'HLS follow-seek session close failed'
          )
        );
    }
    // An open already in flight sees the epoch change and closes its result.
    const opening = hlsFollowOpening.get(sessionId);
    if (opening) await opening.catch(() => undefined);
  })().finally(() => {
    if (hlsFollowClosures.get(sessionId) === closing) {
      hlsFollowClosures.delete(sessionId);
    }
    releaseHlsWarmLeases(sessionId);
    releaseHlsPlaybackLease(sessionId);
    const activity = hlsFollowActivity.get(sessionId);
    if (!activity || activity.inFlight === 0) {
      hlsFollowActivity.delete(sessionId);
    }
  });
  hlsFollowClosures.set(sessionId, closing);
  return closing;
}

/** Sweeps sessions by read-only mux TTL and closes truly idle follow-seek workers. */
export async function sweepIdleHlsSessions(now = Date.now()): Promise<void> {
  const defaultIdleMs = hlsIdleCloseMs();
  const toClose: string[] = [];
  for (const sessionId of [...hlsFollowSessions.keys()]) {
    const session = muxRegistry.peek(sessionId);
    if (!session) {
      toClose.push(sessionId);
      hlsFollowKnown.delete(sessionId);
      continue;
    }
    const idleMs = session.streamMerge?.hls.idleCloseMs ?? defaultIdleMs;
    const activity = hlsFollowActivity.get(sessionId);
    if (
      activity &&
      activity.inFlight === 0 &&
      now - activity.lastActivity >= idleMs
    ) {
      toClose.push(sessionId);
    }
  }
  await Promise.all(toClose.map((sessionId) => closeHlsSession(sessionId)));
  for (const sessionId of [...hlsFollowKnown]) {
    if (
      !hlsFollowSessions.has(sessionId) &&
      !hlsFollowOpening.has(sessionId) &&
      !hlsFollowClosures.has(sessionId) &&
      !muxRegistry.peek(sessionId)
    ) {
      hlsFollowKnown.delete(sessionId);
    }
  }
  for (const [sessionId, activity] of [...hlsFollowActivity]) {
    if (
      activity.inFlight === 0 &&
      !hlsFollowSessions.has(sessionId) &&
      !hlsFollowOpening.has(sessionId) &&
      !hlsFollowClosures.has(sessionId)
    ) {
      hlsFollowActivity.delete(sessionId);
    }
  }
  for (const sessionId of [...hlsFollowEpochs.keys()]) {
    if (
      !hlsFollowSessions.has(sessionId) &&
      !hlsFollowOpening.has(sessionId) &&
      !hlsFollowClosures.has(sessionId) &&
      !muxRegistry.peek(sessionId)
    ) {
      hlsFollowEpochs.delete(sessionId);
    }
  }
  // Release reservations for expired mux sessions and for stateless/idle
  // requests that are no longer backed by a follow-seek worker.
  for (const sessionId of [...hlsPlaybackLeases.keys()]) {
    if (!muxRegistry.peek(sessionId)) {
      releaseHlsPlaybackLease(sessionId);
      continue;
    }
    if (
      !hlsFollowSessions.has(sessionId) &&
      !hlsFollowOpening.has(sessionId) &&
      !hlsFollowClosures.has(sessionId)
    ) {
      const activity = hlsFollowActivity.get(sessionId);
      if (!activity || activity.inFlight === 0) {
        releaseHlsPlaybackLease(sessionId);
      }
    }
  }
}

/** Test/diagnostic hook: number of live follow-seek sessions. */
export function activeHlsFollowSessionCount(): number {
  return hlsFollowSessions.size;
}

/** Test/diagnostic hook: number of follow-seek opens currently in flight. */
export function activeHlsFollowOpeningCount(): number {
  return hlsFollowOpening.size;
}

export interface ActiveHlsFollowSessionSummary {
  sessionId: string;
  createdAt: number;
  lastActivityAt: number;
  videoFilename?: string;
  audioDurationSec?: number;
  videoDurationSec?: number;
  audioOffsetSec?: number;
  backgroundWindow?: {
    startIndex: number;
    lastIndex: number;
    nextIndex: number;
    capped: boolean;
  };
  requireSyncConfirm: boolean;
  audioTranscode: boolean;
  hasSecondaryAudio: boolean;
  stats: ReturnType<HlsSession['stats']>;
}

/** Sanitized snapshot of active follow-seek HLS sessions for admin diagnostics (no URLs, tokens, or headers). */
export function listActiveHlsFollowSessions(): ActiveHlsFollowSessionSummary[] {
  const rows: ActiveHlsFollowSessionSummary[] = [];
  for (const [sessionId, hls] of hlsFollowSessions.entries()) {
    const session = muxRegistry.peek(sessionId);
    const stats = hls.stats();
    const safeFilename = session?.videoFilename
      ? basename(session.videoFilename).slice(0, 120)
      : undefined;
    rows.push({
      sessionId,
      createdAt: session?.createdAt ?? 0,
      lastActivityAt: hlsFollowActivity.get(sessionId)?.lastActivity ?? 0,
      ...(safeFilename ? { videoFilename: safeFilename } : {}),
      ...(session?.audioDurationSec !== undefined
        ? { audioDurationSec: session.audioDurationSec }
        : {}),
      ...(session?.videoDurationSec !== undefined
        ? { videoDurationSec: session.videoDurationSec }
        : {}),
      ...(stats.audioOffsetSec !== undefined
        ? { audioOffsetSec: stats.audioOffsetSec }
        : {}),
      ...(stats.backgroundWindow
        ? { backgroundWindow: stats.backgroundWindow }
        : {}),
      requireSyncConfirm: session?.requireSyncConfirm === true,
      audioTranscode:
        stats.audioTranscode === true ||
        Boolean(session?.secondaryAudio?.transcode),
      hasSecondaryAudio: stats.hasSecondaryAudio === true,
      stats,
    });
  }
  return rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

/** Shutdown/test hook: close every live session, including in-flight openings. */
export async function closeAllHlsSessions(): Promise<void> {
  for (const entry of hlsIndexes.values()) entry.controller.abort();
  hlsIndexes.clear();
  for (const sessionId of new Set([
    ...hlsFollowSessions.keys(),
    ...hlsFollowOpening.keys(),
  ])) {
    hlsFollowEpochs.set(sessionId, (hlsFollowEpochs.get(sessionId) ?? 0) + 1);
  }
  const sessions = [...hlsFollowSessions.values()];
  hlsFollowSessions.clear();
  await Promise.allSettled(sessions.map((hls) => hls.close()));
  const pending = [...hlsFollowOpening.values()];
  if (pending.length === 0) {
    await Promise.allSettled([...hlsFollowClosures.values()]);
    for (const sessionId of [...hlsWarmLeases.keys()]) {
      releaseHlsWarmLeases(sessionId);
    }
    for (const sessionId of [...hlsPlaybackLeases.keys()]) {
      releaseHlsPlaybackLease(sessionId);
    }
    hlsFollowActivity.clear();
    hlsFollowKnown.clear();
    hlsFollowEpochs.clear();
    statelessInFlightBySession.clear();
    return;
  }
  const opened = await Promise.allSettled(pending);
  await Promise.allSettled(
    opened.map((entry) =>
      entry.status === 'fulfilled' && entry.value
        ? entry.value.close()
        : Promise.resolve()
    )
  );
  await Promise.allSettled([...hlsFollowClosures.values()]);
  for (const sessionId of [...hlsWarmLeases.keys()]) {
    releaseHlsWarmLeases(sessionId);
  }
  for (const sessionId of [...hlsPlaybackLeases.keys()]) {
    releaseHlsPlaybackLease(sessionId);
  }
  hlsFollowActivity.clear();
  hlsFollowKnown.clear();
  hlsFollowEpochs.clear();
  statelessInFlightBySession.clear();
}

// peek() does not slide the HLS TTL; close only when the registry expired the
// session or the follow-seek worker has been idle with no in-flight request.
let hlsSweeper: ReturnType<typeof setInterval> | undefined;
if (process.env.NODE_ENV !== 'test' || process.env.MUX_HLS_SWEEPER !== '0') {
  hlsSweeper = setInterval(() => {
    void sweepIdleHlsSessions().catch(() => undefined);
  }, HLS_SWEEP_MS);
  hlsSweeper.unref?.();
}

function playlistMediaSeconds(text: string): number {
  let total = 0;
  for (const match of text.matchAll(/^#EXTINF:([\d.]+)/gm)) {
    total += Number(match[1]);
  }
  return total;
}

/** A complete VOD playlist (ENDLIST) never grows, so only a short live one holds. */
function playlistIsReady(text: string, minSeconds: number): boolean {
  return (
    text.includes('#EXT-X-ENDLIST') || playlistMediaSeconds(text) >= minSeconds
  );
}

function holdSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Players like Nuvio reject a playlist shorter than ~3 minutes as a
 * placeholder, so a short stateless playlist is held while it is
 * re-resolved. The stateless index is derived from the whole file and is
 * memoized per session, so in practice the first check already sees ENDLIST
 * and returns immediately; the loop only matters for a growing index. The
 * response is bounded by HLS_HOLD_MAX_MS and by client disconnects.
 */
export async function holdPlaylist(
  sessionId: string,
  loadPlaylist: () => Promise<string>,
  signal: AbortSignal
): Promise<string> {
  const rawMin = Number(process.env.HLS_MIN_PLAYLIST_SECONDS);
  const minSeconds = Number.isFinite(rawMin)
    ? rawMin
    : HOLD_DEFAULT_MIN_SECONDS;
  const rawMax = Number(process.env.HLS_HOLD_MAX_MS);
  const holdMaxMs = Number.isFinite(rawMax) ? rawMax : HOLD_DEFAULT_MAX_MS;
  const deadline = Date.now() + holdMaxMs;
  let playlist = await loadPlaylist();
  while (!playlistIsReady(playlist, minSeconds)) {
    if (signal.aborted) return playlist;
    if (Date.now() >= deadline) {
      logger.warn(
        { sessionId, seconds: playlistMediaSeconds(playlist) },
        'HLS playlist hold timed out; responding with the partial playlist'
      );
      return playlist;
    }
    await holdSleep(HOLD_POLL_MS, signal);
    if (signal.aborted) return playlist;
    playlist = await loadPlaylist();
  }
  return playlist;
}

function failSegment(
  res: Response,
  sessionId: string,
  rawIndex: string,
  error: unknown
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  hlsError(res, sessionId, error, `segment ${rawIndex} delivery`);
}

type SegmentByteRange =
  | { start: number; end: number }
  | 'unsatisfiable'
  | null;

/**
 * Parses a single HTTP byte range for a cached segment. Returns null when the
 * header is absent or should be ignored (multi-range/garbled), and
 * 'unsatisfiable' when it must be answered with 416.
 */
function parseSegmentByteRange(
  header: string | undefined,
  size: number
): SegmentByteRange {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return null;
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;
  if (size <= 0) return 'unsatisfiable';
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (start >= size) return 'unsatisfiable';
  if (!endRaw) return { start, end: size - 1 };
  const end = Number(endRaw);
  if (!Number.isSafeInteger(end) || end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

// HLS uses the same session as progressive playback. Playlist and segment GETs
// do not consume it; the registry's HLS TTL and the sweeper close it.
router.get('/:sessionId/index.m3u8', async (req: Request, res: Response) => {
  const routeSession = await resolveRouteSession(req, res);
  if (!routeSession) return;
  if (res.destroyed) return;
  const { sessionId, session } = routeSession;
  const warmOnly = req.query.warm === '1';
  // A player playlist request that arrives while the listing-side warm preload
  // is already opening this same session should wait on that opening (and the
  // detection CPU it uses) instead of being refused by the CPU precheck for
  // work it is already waiting for. The playback lease is acquired once the
  // shared opening settles.
  const waitForWarmOpen =
    !warmOnly &&
    !hlsFollowSessions.has(sessionId) &&
    hlsFollowOpening.has(sessionId);
  let releaseWarmLease: (() => void) | undefined;
  if (warmOnly) {
    // Warm preload is listing-side work: hold a request lease only while the
    // preload runs, never a session lease for the whole idle-close window.
    const admission = capacityGuard.acquirePlayback(
      session.streamMerge?.preset,
      {
        kind: 'request',
        sessionId,
        presetId: session.streamMerge?.presetId,
        qualityTier: session.streamMerge?.playbackQualityTier,
      }
    );
    if (!admission.ok) {
      sendCapacityDenial(res, sessionId, admission);
      return;
    }
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const set = hlsWarmLeases.get(sessionId);
      if (set) {
        set.delete(release);
        if (set.size === 0) hlsWarmLeases.delete(sessionId);
      }
      capacityGuard.release(admission.lease);
    };
    let set = hlsWarmLeases.get(sessionId);
    if (!set) {
      set = new Set();
      hlsWarmLeases.set(sessionId, set);
    }
    set.add(release);
    releaseWarmLease = release;
    res.once('close', release);
    res.once('finish', release);
  } else if (!waitForWarmOpen) {
    const admission = await ensureHlsPlaybackLease(sessionId, session);
    if (!admission.ok) {
      sendCapacityDenial(res, sessionId, admission);
      return;
    }
    if (res.destroyed) return;
  }
  beginHlsFollowActivity(sessionId, res);
  const abort = new AbortController();
  const onClientClose = () => abort.abort();
  res.on('close', onClientClose);
  try {
    // Warm requests only open the session/index; they never send the playlist.
    // Both warm and normal playlist open deferred: the worker starts on first segment.
    // Only explicit ?warm=1 preloads warm the audio head during that deferral.
    const follow = await getOrOpenFollowSeekSession(
      sessionId,
      session,
      true,
      warmOnly
    );
    if (abort.signal.aborted) return;
    if (warmOnly) {
      if (!follow) await getHlsIndex(session, abort.signal);
      releaseWarmLease?.();
      if (!abort.signal.aborted) res.status(204).end();
      return;
    }
    if (waitForWarmOpen) {
      const admission = await ensureHlsPlaybackLease(sessionId, session);
      if (!admission.ok) {
        sendCapacityDenial(res, sessionId, admission);
        return;
      }
      if (abort.signal.aborted || res.destroyed) return;
    }
    if (follow) {
      logger.info(
        {
          sessionId,
          segments: follow.segments.length,
          audioTrackIndex: session.audioTrackIndex,
        },
        'HLS playlist served to player'
      );
      res
        .status(200)
        .set('cache-control', 'no-store')
        .type('application/vnd.apple.mpegurl')
        .send(follow.playlist);
      return;
    }
    await getHlsIndex(session, abort.signal);
    if (abort.signal.aborted) return;
    const playlist = await holdPlaylist(
      sessionId,
      async () => buildHlsPlaylist(await getHlsIndex(session, abort.signal)),
      abort.signal
    );
    if (abort.signal.aborted) return;
    res
      .status(200)
      .set('cache-control', 'no-store')
      .type('application/vnd.apple.mpegurl')
      .send(playlist);
  } catch (error) {
    hlsError(res, sessionId, error, 'playlist indexing');
  } finally {
    releaseWarmLease?.();
    res.removeListener('close', onClientClose);
  }
});

router.get('/:sessionId/segment/:n.ts', async (req: Request, res: Response) => {
  const routeSession = await resolveRouteSession(req, res);
  if (!routeSession) return;
  if (res.destroyed) return;
  const { sessionId, session } = routeSession;
  const waitForWarmOpen =
    !hlsFollowSessions.has(sessionId) &&
    hlsFollowOpening.has(sessionId);
  if (!waitForWarmOpen) {
    const admission = await ensureHlsPlaybackLease(sessionId, session);
    if (!admission.ok) {
      sendCapacityDenial(res, sessionId, admission);
      return;
    }
    if (res.destroyed) return;
  }
  beginHlsFollowActivity(sessionId, res);
  const rawIndex = String(req.params.n);
  if (!/^\d+$/.test(rawIndex)) {
    res.status(404).json({ error: 'HLS segment not found' });
    return;
  }
  const segmentIndex = Number(rawIndex);
  if (!Number.isSafeInteger(segmentIndex)) {
    res.status(404).json({ error: 'HLS segment not found' });
    return;
  }
  const requestStartedAt = Date.now();
  let segmentResponseFinished = false;
  res.once('finish', () => {
    segmentResponseFinished = true;
  });
  res.once('close', () => {
    if (segmentResponseFinished || res.writableFinished) return;
    logger.info(
      {
        sessionId,
        segment: rawIndex,
        afterMs: Date.now() - requestStartedAt,
        headersSent: res.headersSent,
      },
      'HLS segment request closed before completion'
    );
  });

  // A playlist request opens the follow-seek session; its segments are served
  // from that session. After an idle close, a direct segment request reopens it
  // deferred so the worker starts at the requested index instead of segment 0.
  // Without a known follow session, the stateless path below is unchanged.
  let follow = hlsFollowSessions.get(sessionId) ?? null;
  if (!follow) {
    try {
      const opening = hlsFollowOpening.get(sessionId);
      if (opening) follow = await opening;
      else if (hlsFollowKnown.has(sessionId)) {
        follow = await getOrOpenFollowSeekSession(sessionId, session, true);
      }
    } catch (error) {
      hlsError(res, sessionId, error, `segment ${rawIndex} opening`);
      return;
    }
  }
  if (waitForWarmOpen) {
    const admission = await ensureHlsPlaybackLease(sessionId, session);
    if (!admission.ok) {
      sendCapacityDenial(res, sessionId, admission);
      return;
    }
    if (res.destroyed) return;
  }
  if (follow) {
    let transientRetries = 0;
    for (;;) {
      try {
        if (segmentIndex >= follow.segments.length) {
          res.status(404).json({ error: 'HLS segment not found' });
          return;
        }
        // Only start the seg-0 background worker when the player requests segment 0;
        // segment 1 alone (e.g. Nuvio HlsParameterSetInit on resume) or any seek
        // lets getSegment() open directly at the requested segment without wasting seg 0.
        const statsBefore = follow.stats();
        const releasePin = follow.pinSegment?.(segmentIndex) ?? (() => undefined);
        let pinTransferred = false;
        let segmentReadyAt = requestStartedAt;
        try {
          if (segmentIndex === 0) {
            await follow.ensureBackground();
          }
          const segment = await follow.getSegment(segmentIndex);
          segmentReadyAt = Date.now();
          const waitMs = segmentReadyAt - requestStartedAt;
          const statsAfter = follow.stats();
          const cacheHit = statsAfter.cacheHits > statsBefore.cacheHits;
          const workerRestarts =
            statsAfter.backgroundRestarts - statsBefore.backgroundRestarts;
          if (res.destroyed) return;
          if (segmentIndex === 0) {
            logger.info(
              { sessionId, bytes: segment.size },
              'HLS segment 0 served to player'
            );
          }
          // HLS players fetch segments with Range: bytes=0- (full 200). A resume
          // after an interrupted download arrives as Range: bytes=N-; ignoring
          // it made libmpv retry the whole segment forever, so serve real 206
          // slices for partial ranges.
          const byteRange = parseSegmentByteRange(
            req.headers.range,
            segment.size
          );
          if (byteRange === 'unsatisfiable') {
            res
              .status(416)
              .set('accept-ranges', 'bytes')
              .set('content-range', `bytes */${segment.size}`);
            res.end();
            return;
          }
          const partial =
            byteRange &&
            (byteRange.start !== 0 || byteRange.end !== segment.size - 1)
              ? byteRange
              : null;
          if (partial) {
            res
              .status(206)
              .set('accept-ranges', 'bytes')
              .set(
                'content-range',
                `bytes ${partial.start}-${partial.end}/${segment.size}`
              )
              .set('content-length', String(partial.end - partial.start + 1))
              .set('cache-control', 'public, max-age=31536000, immutable')
              .type('video/mp2t');
          } else {
            res
              .status(200)
              .set('accept-ranges', 'bytes')
              .set('content-length', String(segment.size))
              .set('cache-control', 'public, max-age=31536000, immutable')
              .type('video/mp2t');
          }
          const body = partial
            ? createReadStream(segment.file, {
                start: partial.start,
                end: partial.end,
                highWaterMark: HLS_SEGMENT_READ_HIGH_WATER_MARK,
              })
            : createReadStream(segment.file, {
                highWaterMark: HLS_SEGMENT_READ_HIGH_WATER_MARK,
              });
          pinTransferred = true;
          body.once('open', releasePin);
          body.once('error', releasePin);
          res.once('close', releasePin);
          let firstByteAt: number | null = null;
          res.on('close', () => body.destroy());
          body.on('error', (error) =>
            failSegment(res, sessionId, rawIndex, error)
          );
          // Passive per-segment timing instrumentation; never changes delivery.
          res.once('finish', () => {
            const totalMs = Date.now() - requestStartedAt;
            logger.info(
              {
                sessionId,
                segment: segmentIndex,
                path: 'follow',
                waitMs,
                firstByteMs:
                  firstByteAt !== null ? firstByteAt - requestStartedAt : waitMs,
                totalMs,
                bytes: segment.size,
                hit: cacheHit,
                cacheHits: statsAfter.cacheHits - statsBefore.cacheHits,
                cacheMisses: statsAfter.cacheMisses - statsBefore.cacheMisses,
                workerRestarts,
                videoHost: hostOf(session.videoUrl) ?? null,
                audioHost: hostOf(session.audioUrl) ?? null,
              },
              'HLS segment timing'
            );
          });
          body.pipe(res);
          body.once('data', () => {
            if (firstByteAt === null) firstByteAt = Date.now();
          });
          return;
        } finally {
          if (!pinTransferred) releasePin();
        }
      } catch (error) {
        if (res.destroyed) return;
        if (/wait timed out/i.test(safeError(error)) && session.videoUrl) {
          deferSlowVideoOrigin(session.videoUrl);
        }
        if (
          !res.headersSent &&
          tryPromoteBackup(session, error, sessionId, rawIndex)
        ) {
          await closeHlsSession(sessionId);
          const readmitted = await ensureHlsPlaybackLease(sessionId, session);
          if (!readmitted.ok) {
            sendCapacityDenial(res, sessionId, readmitted);
            return;
          }
          try {
            follow = await getOrOpenFollowSeekSession(sessionId, session, true);
          } catch (openError) {
            hlsError(
              res,
              sessionId,
              openError,
              `segment ${rawIndex} delivery`
            );
            return;
          }
          if (!follow) break;
          continue;
        }
        // A seek may retire the worker mid-request; retry on the restarted
        // worker with a brief pause instead of failing the whole segment.
        if (res.destroyed) return;
        if (
          !res.headersSent &&
          follow &&
          isTransientSegmentError(error) &&
          transientRetries < HLS_SEGMENT_TRANSIENT_RETRIES
        ) {
          transientRetries++;
          logger.debug(
            { sessionId, segment: rawIndex, attempt: transientRetries },
            'HLS segment retry after transient worker race'
          );
          await new Promise((resolve) =>
            setTimeout(resolve, 80 * transientRetries)
          );
          if (res.destroyed) return;
          continue;
        }
        failSegment(res, sessionId, rawIndex, error);
        return;
      }
    }
  }

  const inFlightCount = statelessInFlightBySession.get(sessionId) ?? 0;
  if (inFlightCount >= MAX_STATELESS_INFLIGHT_PER_SESSION) {
    res.set('retry-after', '2');
    res.status(503).set('cache-control', 'no-store').json({
      error: 'Too many concurrent segment requests for this session; retry shortly',
      code: 'session_limit',
      retryable: true,
    });
    return;
  }
  statelessInFlightBySession.set(sessionId, inFlightCount + 1);
  const abort = new AbortController();
  const onClientClose = () => abort.abort();
  res.on('close', onClientClose);
  try {
    const indexHitsBefore = hlsIndexCounters.hits;
    const index = await getHlsIndex(session, abort.signal);
    const indexCacheHit = hlsIndexCounters.hits > indexHitsBefore;
    const segment = index.segments[segmentIndex];
    if (!segment) {
      res.status(404).json({ error: 'HLS segment not found' });
      return;
    }
    const cacheBefore = hlsCache.stats();
    const body = await hlsCache.get(
      sessionId,
      segmentIndex,
      (outputPath, segSignal) =>
        withHlsInputs(session, segSignal, (video, audio) =>
          generateHlsSegment({
            video,
            audio,
            audioTrackIndex: session.audioTrackIndex,
            segment,
            outputPath,
            signal: segSignal,
          })
        ),
      abort.signal
    );
    const waitMs = Date.now() - requestStartedAt;
    const cacheAfter = hlsCache.stats();
    if (res.destroyed) return;
    res.once('finish', () => {
      const totalMs = Date.now() - requestStartedAt;
      logger.info(
        {
          sessionId,
          segment: segmentIndex,
          path: 'stateless',
          waitMs,
          firstByteMs: waitMs,
          totalMs,
          bytes: body.length,
          hit: cacheAfter.hits > cacheBefore.hits,
          cacheHits: cacheAfter.hits - cacheBefore.hits,
          cacheMisses: cacheAfter.misses - cacheBefore.misses,
          indexCacheHit,
          videoHost: hostOf(session.videoUrl) ?? null,
          audioHost: hostOf(session.audioUrl) ?? null,
        },
        'HLS segment timing'
      );
    });
    res.status(200).type('video/mp2t').send(body);
  } catch (error) {
    if (res.destroyed) return;
    hlsError(res, sessionId, error, `segment ${rawIndex} generation`);
  } finally {
    res.removeListener('close', onClientClose);
    const remaining = (statelessInFlightBySession.get(sessionId) ?? 1) - 1;
    if (remaining <= 0) statelessInFlightBySession.delete(sessionId);
    else statelessInFlightBySession.set(sessionId, remaining);
  }
});

export default router;
