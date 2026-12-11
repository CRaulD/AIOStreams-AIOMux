import { Router, Request, Response } from 'express';
import {
  createLogger,
  muxRegistry,
  spawnFfmpegMux,
  openProbedInput,
  withLoopbackUrl,
  buildHlsPlaylist,
  createHlsCacheFromEnv,
  createHlsIndex,
  generateHlsSegment,
  HlsCopyError,
  type HlsIndex,
  type HlsInput,
} from '@aiostreams/core';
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

// HLS uses the same session as progressive playback. Playlist and segment GETs
// do not consume it; the registry's existing ten-minute TTL closes it.
router.get('/:sessionId/index.m3u8', async (req: Request, res: Response) => {
  const routeSession = await resolveRouteSession(req, res);
  if (!routeSession) return;
  const { sessionId, session } = routeSession;
  const abort = new AbortController();
  const onClientClose = () => abort.abort();
  res.on('close', onClientClose);
  try {
    const index = await getHlsIndex(session, abort.signal);
    if (res.destroyed) return;
    res
      .status(200)
      .type('application/vnd.apple.mpegurl')
      .send(buildHlsPlaylist(index));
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
