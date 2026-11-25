import { Router, Request, Response } from 'express';
import {
  createLogger,
  muxRegistry,
  spawnFfmpegMux,
  httpReader,
  httpSequentialReader,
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

async function openMuxInput(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {}
) {
  try {
    return {
      file: await httpReader(url, signal, headers, { readCap: Infinity }),
      sequential: false,
    };
  } catch (err) {
    if (!String(err).includes('no ranged reads')) throw err;
    logger.warn(
      { url: masked(url) },
      'ranged reads unavailable; using sequential input (MP4 with moov at the end may fail or take longer)'
    );
    return {
      file: await httpSequentialReader(url, signal, headers),
      sequential: true,
    };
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
    const video = await openMuxInput(
      session.videoUrl,
      abort.signal,
      session.videoHeaders
    );
    await withLoopbackUrl(video.file, async (videoLoop) => {
      if (!session.audioUrl) {
        await pipeMux(res, spawnFfmpegMux(videoLoop, null), sessionId);
        return;
      }
      const audio = await openMuxInput(
        session.audioUrl,
        abort.signal,
        session.audioHeaders
      );
      await withLoopbackUrl(audio.file, (audioLoop) =>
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
        ),
        audio.sequential
      );
    }, video.sequential);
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
  let stderr = '';
  ff.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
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
  return new Promise<void>((resolve) =>
    ff.on('close', (code) => {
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
