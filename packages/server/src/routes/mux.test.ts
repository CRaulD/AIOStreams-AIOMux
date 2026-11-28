import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

process.env.NODE_ENV ??= 'test';
process.env.SECRET_KEY ??= '0'.repeat(64);
process.env.BASE_URL = 'http://localhost:3000';
process.env.LOG_LEVEL ??= 'error';

let root: string;
let sourceServer: Server;
let appServer: Server;
let muxUrl: string;
let originalTmpdir: string | undefined;

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'mux-route-test-'));
  originalTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = root;
  const { muxRegistry, initDb, initialiseConfig } = await import(
    '@aiostreams/core'
  );
  await initDb(`sqlite://${join(root, 'db.sqlite')}`);
  await initialiseConfig();
  const { default: muxRouter } = await import('./mux.js');
  const videoFile = join(root, 'video.mp4');
  const audioFile = join(root, 'audio.mp4');
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4',
    '-an', '-c:v', 'mpeg4', '-q:v', '2', '-movflags', '+faststart', videoFile,
  ]);
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
    '-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', audioFile,
  ]);

  // httpReader rejects files under 16 MiB; ffmpeg ignores trailing MP4 padding.
  const pad = Buffer.alloc(17 * 1024 * 1024);
  const bodies: Record<string, Buffer> = {
    '/video.mp4': Buffer.concat([readFileSync(videoFile), pad]),
    '/audio.mp4': Buffer.concat([readFileSync(audioFile), pad]),
  };
  sourceServer = createServer((req, res) => {
    const body = bodies[req.url ?? ''];
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (!match) {
      res.writeHead(200, {
        'content-length': body.length,
        'accept-ranges': 'bytes',
      }).end(body);
      return;
    }
    const start = match[1]
      ? Number(match[1])
      : Math.max(0, body.length - Number(match[2]));
    const end = match[2]
      ? Math.min(body.length, Number(match[2]) + 1)
      : body.length;
    res.writeHead(206, {
      'content-length': end - start,
      'content-range': `bytes ${start}-${end - 1}/${body.length}`,
      'accept-ranges': 'bytes',
    }).end(body.subarray(start, end));
  });
  await listen(sourceServer);
  const sourcePort = (sourceServer.address() as AddressInfo).port;

  const app = express();
  app.use('/mux', muxRouter);
  appServer = createServer(app);
  await listen(appServer);
  const appPort = (appServer.address() as AddressInfo).port;
  const sessionId = muxRegistry.create(
    `http://127.0.0.1:${sourcePort}/video.mp4`,
    `http://127.0.0.1:${sourcePort}/audio.mp4`
  );
  muxUrl = `http://127.0.0.1:${appPort}/mux/${sessionId}`;
});

after(async () => {
  await close(appServer);
  await close(sourceServer);
  const { closeDb } = await import('@aiostreams/core');
  await closeDb();
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
  rmSync(root, { recursive: true, force: true });
});

it('serves exact initial and middle byte ranges and the unchanged full stream', { timeout: 60_000 }, async () => {
  const fullResponse = await fetch(muxUrl);
  const full = Buffer.from(await fullResponse.arrayBuffer());
  assert.equal(fullResponse.status, 200);
  assert.equal(fullResponse.headers.get('content-range'), null);
  assert.ok(full.length > 501_000, `full stream is only ${full.length} bytes`);
  assert.equal(fullResponse.headers.get('content-type'), 'video/x-matroska');
  assert.ok(full.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])));

  for (const [start, end] of [[0, 999], [500_000, 500_999]]) {
    const response = await fetch(muxUrl, {
      headers: { Range: `bytes=${start}-${end}` },
    });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 206);
    assert.equal(
      response.headers.get('content-range'),
      `bytes ${start}-${end}/${full.length}`
    );
    assert.equal(response.headers.get('content-length'), '1000');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.ok(body.equals(full.subarray(start, end + 1)));
  }

  const spools = () =>
    readdirSync(root).filter((name) => name.startsWith('aiostreams-mux-'));
  for (let attempt = 0; attempt < 100 && spools().length; attempt++) {
    await delay(10);
  }
  assert.deepEqual(spools(), []);
});

it('returns 410 with a refresh instruction when a signed origin dies before playback', async () => {
  const { muxRegistry } = await import('@aiostreams/core');
  const sourcePort = (sourceServer.address() as AddressInfo).port;
  const id = muxRegistry.create(
    `http://127.0.0.1:${sourcePort}/expired-video.mp4`,
    `http://127.0.0.1:${sourcePort}/expired-audio.mp4`
  );
  const appPort = (appServer.address() as AddressInfo).port;
  const response = await fetch(`http://127.0.0.1:${appPort}/mux/${id}`);
  assert.equal(response.status, 410);
  const body = await response.json() as { error: string };
  assert.match(body.error, /HTTP 404/);
  assert.match(body.error, /refresh addon streams/);
});
