import { Router, Request, Response } from 'express';
import {
  createLogger,
  muxRegistry,
  spawnFfmpegMux,
  httpReader,
  withLoopbackUrl,
} from '@aiostreams/core';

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

router.get('/:sessionId', async (req: Request, res: Response) => {
  const sessionId = String(req.params.sessionId);
  const session = muxRegistry.get(sessionId);
  if (!session) {
    res.status(404).json({ error: 'Mux session not found or expired' });
    return;
  }

  // ffmpeg can't fetch signed addon URLs itself (403), so this server reads
  // them via httpReader (instance proxy/host rules) and re-serves the bytes
  // to ffmpeg on a loopback URL.
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  try {
    // readCap: Infinity — the mux needs the whole file, unlike the probe, which only reads the ends.
    const video = await httpReader(session.videoUrl, abort.signal, {
      ...session.videoHeaders,
    }, { readCap: Infinity });
    await withLoopbackUrl(video, async (videoLoop) => {
      if (!session.audioUrl) {
        await pipeMux(res, spawnFfmpegMux(videoLoop, null), sessionId);
        return;
      }
      // readCap: Infinity — the mux needs the whole file, unlike the probe.
      const audio = await httpReader(session.audioUrl, abort.signal, {
        ...session.audioHeaders,
      }, { readCap: Infinity });
      await withLoopbackUrl(audio, (audioLoop) =>
        pipeMux(
          res,
          spawnFfmpegMux(
            videoLoop,
            audioLoop,
            undefined,
            undefined,
            session.audioTrackIndex
          ),
          sessionId
        )
      );
    });
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    logger.error(
      { sessionId, err: String(err) },
      `mux input fetch failed for ${masked(session.videoUrl)}`
    );
    res.status(502).json({
      error: 'Failed to fetch mux input from addon (upstream refused the request)',
    });
  }
});

// Resolves when ffmpeg exits, so the loopback servers stay up for the whole
// stream instead of closing under a running ffmpeg.
function pipeMux(
  res: Response,
  ff: ReturnType<typeof spawnFfmpegMux>,
  sessionId: string
): Promise<void> {
  ff.stderr?.on('data', (chunk: Buffer) => {
    logger.warn({ sessionId }, chunk.toString().trim());
  });

  res.writeHead(200, {
    'content-type': 'video/mp4',
    'cache-control': 'no-store',
  });
  ff.stdout?.pipe(res);

  res.on('close', () => {
    ff.kill('SIGKILL');
  });
  return new Promise<void>((resolve) => ff.on('close', () => resolve()));
}

export default router;
