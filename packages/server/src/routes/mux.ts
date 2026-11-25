import { Router, Request, Response } from 'express';
import { createLogger, muxRegistry, spawnFfmpegMux } from '@aiostreams/core';

const router: Router = Router();

const logger = createLogger('mux');

router.get('/:sessionId', (req: Request, res: Response) => {
  const sessionId = String(req.params.sessionId);
  const session = muxRegistry.get(sessionId);
  if (!session) {
    res.status(404).json({ error: 'Mux session not found or expired' });
    return;
  }

  const ff = spawnFfmpegMux(
    session.videoUrl,
    session.audioUrl ?? null,
    session.videoHeaders,
    session.audioHeaders
  );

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
});

export default router;
