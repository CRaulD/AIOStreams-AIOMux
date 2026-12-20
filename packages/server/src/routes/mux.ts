import { Router, Request, Response } from 'express';
import {
  createLogger,
  deferSlowVideoOrigin,
  muxRegistry,
  openProbedInput,
  withLoopbackUrl,
  buildHlsPlaylist,
  createHlsCacheFromEnv,
  createHlsIndex,
  createHlsSession,
  generateHlsSegment,
  muxHlsCacheDir,
  muxHlsCacheMaxBytes,
  muxHlsPrefetch,
  muxHlsPrefetchAhead,
  HlsCopyError,
  type HlsIndex,
  type HlsInput,
  type HlsSession,
} from '@aiostreams/core';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';

const router: Router = Router();

const logger = createLogger('mux');

/** Addon URLs carry signatures in the query (psig=...); never log them raw. */
function masked(url: string): string {
  try {
    const u = new URL(url);
    u.search = '';
    return u.toString();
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
    const status = (error as { statusCode?: number; status?: number }).statusCode
      ?? (error as { status?: number }).status;
    if (status && (status === 429 || status === 400 || status === 401 || status === 403 || status === 404 || status === 410 || status >= 500)) {
      return true;
    }
  }
  const message = safeError(error);
  return (
    /\b(400|401|403|404|410|429|502|503|504|[45]xx)\b/i.test(message) ||
    /too many requests|no ranged reads|missing audio packets|stream ends prematurely|wait timed out|econnreset|etimedout|epipe|broken pipe|invalid data/i.test(message)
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
    if (promotionUsed(session, role)) {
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
    res.status(404).json({ error: 'Mux session not found or expired' });
    return null;
  }

  if (session.pending || session.factory) {
    try {
      session = await muxRegistry.resolve(sessionId);
    } catch (error) {
      const deadline =
        error instanceof Error && error.message === 'deadline_exceeded';
      logger.warn(
        { sessionId, outcome: deadline ? 'deadline_exceeded' : 'failed' },
        'Stream Merge pending selection failed'
      );
      res.status(deadline ? 504 : 502).json({
        error: deadline
          ? 'Stream Merge selection exceeded the 45 second deadline'
          : 'Stream Merge could not confirm a playable video and audio pair',
      });
      return null;
    }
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
  // Local files do not need the HTTP reader/loopback used for remote origins.
  if (!/^https?:\/\//i.test(url)) return consume(url);
  const input = await openMuxInput(url, signal, headers);
  return withLoopbackUrl(input.file, consume, input.sequential);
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
  logger.error({ sessionId, err: detail }, `HLS ${operation} failed`);
  if (res.destroyed) return;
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
const HLS_FOLLOW_WINDOW_SECONDS = 600;
const HLS_SWEEP_MS = 60_000;
const HLS_SEGMENT_TRANSIENT_RETRIES = 3;
const HOLD_POLL_MS = 500;
const HOLD_DEFAULT_MIN_SECONDS = 190;
const HOLD_DEFAULT_MAX_MS = 150_000;

// muxHlsCacheDir() is read once, like hlsCache: tests set the env before import.
const hlsFollowCacheRoot = muxHlsCacheDir();
const hlsFollowCacheDir = join(hlsFollowCacheRoot, 'follow-seek');
const hlsFollowSessions = new Map<string, HlsSession>();
const hlsFollowOpening = new Map<string, Promise<HlsSession | null>>();
const hlsFollowOpeningByContent = new Map<string, Promise<unknown>>();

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
function buildFollowHlsCacheKey(session: MuxSession): string | undefined {
  const syncKey = buildSyncCacheKey(session);
  if (!syncKey) return undefined;
  let videoHost = '';
  try {
    videoHost = new URL(session.videoUrl).host.toLowerCase();
  } catch {
    // keep empty host
  }
  return createHash('sha256')
    .update(`follow-hls:${syncKey}:${videoHost}`)
    .digest('hex');
}

function followContentKey(session: MuxSession): string {
  return `${session.videoUrl}\0${session.audioUrl ?? ''}\0${session.audioTrackIndex ?? ''}`;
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
function getOrOpenFollowSeekSession(
  sessionId: string,
  session: MuxSession,
  deferBackground = false
): Promise<HlsSession | null> {
  if (!canFollowSeek(session)) return Promise.resolve(null);
  const existing = hlsFollowSessions.get(sessionId);
  if (existing) return Promise.resolve(existing);
  const inFlight = hlsFollowOpening.get(sessionId);
  if (inFlight) return inFlight;

  const contentKey = followContentKey(session);
  const peerOpening = hlsFollowOpeningByContent.get(contentKey);
  let opening!: Promise<HlsSession | null>;
  opening = (async (): Promise<HlsSession | null> => {
    // Serialize concurrent opens for the same media so the second reuses the on-disk index cache.
    if (peerOpening) await peerOpening.catch(() => undefined);
    const startedAt = Date.now();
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
            syncCacheKey: buildSyncCacheKey(session),
            cacheDirKey: buildFollowHlsCacheKey(session),
            cacheRoot: hlsFollowCacheDir,
            cacheMaxBytes: muxHlsCacheMaxBytes(),
            prefetch: muxHlsPrefetch(),
            prefetchAhead: muxHlsPrefetchAhead(),
            background: true,
            backgroundSeconds: HLS_FOLLOW_WINDOW_SECONDS,
            deferBackground,
          });
          // The mux session may have expired while the index was being built.
          if (!muxRegistry.get(sessionId)) {
            await hls.close().catch(() => undefined);
            return null;
          }
          hlsFollowSessions.set(sessionId, hls);
          logger.info(
            {
              sessionId,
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

async function closeHlsSession(sessionId: string): Promise<void> {
  const hls = hlsFollowSessions.get(sessionId);
  if (!hls) return;
  hlsFollowSessions.delete(sessionId);
  await hls.close().catch((error) =>
    logger.warn(
      { sessionId, err: safeError(error) },
      'HLS follow-seek session close failed'
    )
  );
}

/** Shutdown/test hook: close every live session, including in-flight openings. */
export async function closeAllHlsSessions(): Promise<void> {
  for (const entry of hlsIndexes.values()) entry.controller.abort();
  hlsIndexes.clear();
  const sessions = [...hlsFollowSessions.values()];
  hlsFollowSessions.clear();
  await Promise.allSettled(sessions.map((hls) => hls.close()));
  const pending = [...hlsFollowOpening.values()];
  if (pending.length === 0) return;
  const opened = await Promise.allSettled(pending);
  await Promise.allSettled(
    opened.map((entry) =>
      entry.status === 'fulfilled' && entry.value
        ? entry.value.close()
        : Promise.resolve()
    )
  );
}

// The registry has no expiry hook; a sweeper mirrors its TTL by checking that
// the mux session still resolves. get() also refreshes live HLS sessions.
const hlsSweeper = setInterval(() => {
  for (const sessionId of [...hlsFollowSessions.keys()]) {
    if (muxRegistry.get(sessionId)) continue;
    void closeHlsSession(sessionId);
  }
}, HLS_SWEEP_MS);
hlsSweeper.unref();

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

// HLS uses the same session as progressive playback. Playlist and segment GETs
// do not consume it; the registry's HLS TTL and the sweeper close it.
router.get('/:sessionId/index.m3u8', async (req: Request, res: Response) => {
  const routeSession = await resolveRouteSession(req, res);
  if (!routeSession) return;
  const { sessionId, session } = routeSession;
  const warmOnly = req.query.warm === '1';
  const abort = new AbortController();
  const onClientClose = () => abort.abort();
  res.on('close', onClientClose);
  try {
    // Warm requests only open the session/index; they never send the playlist.
    // Both warm and normal playlist open deferred: the worker starts on first segment.
    const follow = await getOrOpenFollowSeekSession(sessionId, session, true);
    if (abort.signal.aborted) return;
    if (warmOnly) {
      if (!follow) await getHlsIndex(session, abort.signal);
      if (!abort.signal.aborted) res.status(204).end();
      return;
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
    res.removeListener('close', onClientClose);
  }
});

router.get('/:sessionId/segment/:n.ts', async (req: Request, res: Response) => {
  const routeSession = await resolveRouteSession(req, res);
  if (!routeSession) return;
  const { sessionId, session } = routeSession;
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

  // A playlist request opens the follow-seek session; its segments are served
  // from that session. Without one, the stateless path below is unchanged.
  let follow =
    hlsFollowSessions.get(sessionId) ??
    (await hlsFollowOpening.get(sessionId)) ??
    null;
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
        if (segmentIndex === 0) {
          await follow.ensureBackground();
        }
        const segment = await follow.getSegment(segmentIndex);
        const segmentReadyAt = Date.now();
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
        // HLS players ask for whole segments (Range: bytes=0-). Partial ranges
        // are ignored on purpose: the whole file is served with 200.
        res
          .status(200)
          .set('accept-ranges', 'bytes')
          .set('content-length', String(segment.size))
          .set('cache-control', 'public, max-age=31536000, immutable')
          .type('video/mp2t');
        const body = createReadStream(segment.file);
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
          follow = await getOrOpenFollowSeekSession(sessionId, session, true);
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
    const body = await hlsCache.get(sessionId, segmentIndex, (outputPath) =>
      withHlsInputs(session, abort.signal, (video, audio) =>
        generateHlsSegment({
          video,
          audio,
          audioTrackIndex: session.audioTrackIndex,
          segment,
          outputPath,
          signal: abort.signal,
        })
      )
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
  }
});

export default router;
