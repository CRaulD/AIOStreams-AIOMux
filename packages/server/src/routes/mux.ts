import { Router, Request, Response } from 'express';
import {
  createLogger,
  deferSlowVideoOrigin,
  muxRegistry,
  spawnFfmpegMux,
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
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { serveRangeStream } from '../utils/range-stream.js';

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
type Ffmpeg = ReturnType<typeof spawnFfmpegMux>;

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
  logger.warn(
    { sessionId, reason, filename: String(filename) },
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
  logger.warn(
    { sessionId, reason, filename: String(filename) },
    'Stream Merge switching to backup video URL'
  );
  return true;
}

function errorMentionsUrlHost(error: unknown, url: string): boolean {
  try {
    const host = new URL(url).host.toLowerCase();
    return Boolean(host) && safeError(error).toLowerCase().includes(host);
  } catch {
    return false;
  }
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

function tryPromoteBackup(
  session: MuxSession,
  error: unknown,
  sessionId: string,
  filename: number | string
): boolean {
  if (!isAudioPromotionError(error)) return false;
  const reason = safeError(error);
  const videoFailed = errorMentionsUrlHost(error, session.videoUrl);
  if (
    videoFailed &&
    session.backupVideos?.length &&
    promoteBackupVideo(session, reason, sessionId, filename)
  ) {
    return true;
  }
  if (
    session.backupAudios?.length &&
    promoteBackupAudio(session, reason, sessionId, filename)
  ) {
    return true;
  }
  if (
    session.backupVideos?.length &&
    promoteBackupVideo(session, reason, sessionId, filename)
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

async function withFfmpegMux(
  session: MuxSession,
  signal: AbortSignal,
  consume: (ff: Ffmpeg) => Promise<void>
): Promise<void> {
  const video = await openMuxInput(
    session.videoUrl,
    signal,
    session.videoHeaders
  );
  await withLoopbackUrl(
    video.file,
    async (videoLoop) => {
      if (!session.audioUrl) {
        await consume(spawnFfmpegMux(videoLoop, null));
        return;
      }
      if (session.audioTrackIndex === null) {
        throw new Error('Mux session has no confirmed audio track');
      }
      const audio = await openMuxInput(
        session.audioUrl,
        signal,
        session.audioHeaders
      );
      await withLoopbackUrl(
        audio.file,
        (audioLoop) =>
          consume(
            spawnFfmpegMux(
              videoLoop,
              audioLoop,
              undefined,
              undefined,
              session.audioTrackIndex
            )
          ),
        audio.sequential
      );
    },
    video.sequential
  );
}

const hlsCache = createHlsCacheFromEnv();
const hlsIndexes = new WeakMap<MuxSession, Promise<HlsIndex>>();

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

function getHlsIndex(
  session: MuxSession,
  signal: AbortSignal
): Promise<HlsIndex> {
  const cached = hlsIndexes.get(session);
  if (cached) return cached;
  const pending = withHlsInputs(session, signal, (video, audio) =>
    createHlsIndex({
      video,
      audio,
      audioTrackIndex: session.audioTrackIndex,
      signal,
    })
  ).catch((error) => {
    hlsIndexes.delete(session);
    throw error;
  });
  hlsIndexes.set(session, pending);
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
        if (segmentIndex === 0) {
          await follow.ensureBackground();
        }
        const segment = await follow.getSegment(segmentIndex);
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
        res.on('close', () => body.destroy());
        body.on('error', (error) =>
          failSegment(res, sessionId, rawIndex, error)
        );
        body.pipe(res);
        return;
      } catch (error) {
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
    const index = await getHlsIndex(session, abort.signal);
    const segment = index.segments[segmentIndex];
    if (!segment) {
      res.status(404).json({ error: 'HLS segment not found' });
      return;
    }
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
    if (res.destroyed) return;
    res.status(200).type('video/mp2t').send(body);
  } catch (error) {
    hlsError(res, sessionId, error, `segment ${rawIndex} generation`);
  } finally {
    res.removeListener('close', onClientClose);
  }
});

router.get('/:sessionId', async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  const routeSession = await resolveRouteSession(req, res);
  if (!routeSession) return;
  const { sessionId, session } = routeSession;

  // For file inputs, ffmpeg can't fetch signed addon URLs itself (403), so
  // this server reads them via httpReader (instance proxy/host rules) and
  // re-serves the bytes on a loopback URL. HLS uses its playlist directly.
  const abort = new AbortController();
  const onClientClose = () => abort.abort();
  res.on('close', onClientClose);

  const range = req.headers.range;
  const initialRange = /^\s*bytes\s*=\s*0\s*-/i.test(range ?? '');
  logger.info(
    {
      sessionId,
      mode: range && !initialRange ? 'spool-range' : 'progressive',
      range: Boolean(range),
      initialRange,
    },
    'mux playback mode'
  );

  try {
    if (range && !initialRange) {
      // Positive-offset seek/resume still spools the whole file; replace with progressive seek later.
      const directory = await mkdtemp(join(tmpdir(), 'aiostreams-mux-'));
      const file = join(directory, 'combined.mkv');
      try {
        await withFfmpegMux(session, abort.signal, (ff) =>
          spoolMux(res, ff, file, sessionId)
        );
        await serveRangeStream(req, res, {
          disposition: 'none',
          contentType: () => 'video/x-matroska',
          open: async (range) => {
            const info = await stat(file);
            const size = info.size;
            const suffix = range?.suffixLength;
            const start =
              suffix !== undefined
                ? Math.max(0, size - suffix)
                : Math.max(0, range?.start ?? 0);
            const end =
              suffix !== undefined
                ? size
                : Math.min(size, range?.endExclusive ?? size);
            return {
              size,
              start,
              end,
              stream:
                start < end
                  ? createReadStream(file, { start, end: end - 1 })
                  : Readable.from([]),
              filename: 'combined.mkv',
              etag: `"${sessionId}-${size}"`,
              lastModified: info.mtime,
            };
          },
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      return;
    }

    await withFfmpegMux(session, abort.signal, (ff) =>
      pipeMux(res, ff, sessionId, requestStartedAt)
    );
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    logger.error(
      { sessionId, err: safeError(err) },
      `mux input fetch failed for ${masked(session.videoUrl)}`
    );
    const originStatus = /read failed \((401|403|404|410)\)/.exec(
      String(err)
    )?.[1];
    res.status(originStatus ? 410 : 502).json({
      error: originStatus
        ? `Media origin returned HTTP ${originStatus}; refresh addon streams to renew an expired URL or replace a dead origin`
        : 'Failed to fetch mux input from addon (upstream refused the request)',
    });
  } finally {
    res.removeListener('close', onClientClose);
  }
});

async function spoolMux(
  res: Response,
  ff: Ffmpeg,
  file: string,
  sessionId: string
): Promise<void> {
  let stderr = '';
  ff.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
    logger.warn({ sessionId }, chunk.toString().trim());
  });
  res.on('close', () => ff.kill('SIGKILL'));
  const closed = new Promise<number | null>((resolve) =>
    ff.on('close', (code) => resolve(code))
  );
  await pipeline(ff.stdout!, createWriteStream(file));
  const code = await closed;
  if (code !== 0) {
    throw new Error(`ffmpeg mux failed (${code}): ${stderr.trim()}`);
  }
}

async function pipeMux(
  res: Response,
  ff: Ffmpeg,
  sessionId: string,
  requestStartedAt: number
): Promise<void> {
  let stderr = '';
  ff.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
    logger.warn({ sessionId }, chunk.toString().trim());
  });

  res.status(200).set({
    'content-type': 'video/x-matroska',
    'cache-control': 'no-store',
  });
  let firstByte = false;
  ff.stdout?.once('data', () => {
    firstByte = true;
    logger.info(
      { sessionId, firstByteMs: Date.now() - requestStartedAt },
      'mux first byte'
    );
  });
  ff.stdout?.pipe(res, { end: false });
  ff.stdout?.once('end', () => {
    if (firstByte) res.end();
  });

  res.on('close', () => {
    ff.kill('SIGKILL');
  });
  return new Promise<void>((resolve, reject) =>
    ff.on('close', (code) => {
      if (!firstByte) {
        reject(new Error(`ffmpeg mux produced no output (${code})`));
        return;
      }
      if (code !== 0) {
        logger.error(
          { sessionId, code, stderr: stderr.trim() },
          'ffmpeg mux failed'
        );
      }
      resolve();
    })
  );
}

export default router;
