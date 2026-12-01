import { before, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  createServer,
  type IncomingMessage,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { ReadableStream } from 'node:stream/web';
import { Response } from 'undici';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { openProbedInput } from '../mux/index.js';
import { sequentialSource } from './readers.js';

const SIZE = 17 * 1024 * 1024;

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
});

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function testDisposableRedirect(sequential: boolean) {
  const body = Buffer.alloc(SIZE, 7);
  let originalHits = 0;
  let originalAuthorized = false;
  const finalRequests: IncomingMessage['headers'][] = [];
  let finalBase = '';
  const originServer = createServer((req, res) => {
    if (req.url !== '/descartavel') {
      res.writeHead(404).end();
      return;
    }
    originalHits++;
    originalAuthorized = req.headers.authorization === 'Bearer f43-secret';
    if (originalHits === 1) {
      res.writeHead(302, { location: `${finalBase}/final` }).end();
    } else {
      res.writeHead(404).end();
    }
  });
  const finalServer = createServer((req, res) => {
    finalRequests.push(req.headers);
    if (req.url !== '/final') {
      res.writeHead(404).end();
      return;
    }
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (!sequential && match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(SIZE, Number(match[2]) + 1) : SIZE;
      res.writeHead(206, {
        'content-type': 'video/x-matroska',
        'content-length': end - start,
        'content-range': `bytes ${start}-${end - 1}/${SIZE}`,
        'accept-ranges': 'bytes',
      }).end(body.subarray(start, end));
      return;
    }
    res.writeHead(200, {
      'content-type': 'video/x-matroska',
      'content-length': SIZE,
      ...(sequential ? {} : { 'accept-ranges': 'bytes' }),
    }).end(body);
  });
  await new Promise<void>((resolve) =>
    finalServer.listen(0, '127.0.0.1', resolve)
  );
  finalBase = `http://127.0.0.1:${(finalServer.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) =>
    originServer.listen(0, '127.0.0.1', resolve)
  );
  const originalBase = `http://127.0.0.1:${(originServer.address() as AddressInfo).port}`;
  const controller = new AbortController();
  try {
    const original = `${originalBase}/descartavel`;
    const input = await openProbedInput(original, controller.signal, {
      authorization: 'Bearer f43-secret',
      cookie: 'session=f43-secret',
      'x-safe': 'kept',
    });
    assert.equal(input.sequential, sequential);
    assert.equal(input.file.resolvedUrl, `${finalBase}/final`);
    assert.equal(originalHits, 1);

    if (sequential) {
      const first = await input.file.open(0, SIZE, controller.signal);
      const second = await input.file.open(0, SIZE, controller.signal);
      assert.equal((await readAll(first)).length, SIZE);
      assert.equal((await readAll(second)).length, SIZE);
    } else {
      const first = await input.file.open(0, 16, controller.signal);
      assert.equal((await readAll(first)).length, 16);
      const second = await input.file.open(16, 32, controller.signal);
      assert.equal((await readAll(second)).length, 16);
    }
    assert.equal(originalHits, 1);
    assert.ok(originalAuthorized);
    assert.ok(finalRequests.length > 0);
    for (const headers of finalRequests) {
      assert.equal(headers.authorization, undefined);
      assert.equal(headers.cookie, undefined);
      assert.equal(headers['x-safe'], 'kept');
    }
  } finally {
    controller.abort();
    await Promise.all([close(originServer), close(finalServer)]);
  }
}

it('reuses the final URL of a disposable ranged redirect', async () => {
  await testDisposableRedirect(false);
});

it('reuses the open response and final URL of a disposable sequential redirect', async () => {
  await testDisposableRedirect(true);
});

it('aborts a reused sequential response with the reader signal', async () => {
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
    })
  );
  const file = await sequentialSource(
    response,
    'https://cdn.f43.test/final',
    new AbortController().signal,
    {},
    'https://origin.f43.test/disposable'
  );
  const controller = new AbortController();
  const stream = await file.open(0, 1, controller.signal);
  const rejection = assert.rejects(
    readAll(stream),
    /sentinel-sequential-abort/
  );
  controller.abort(new Error('sentinel-sequential-abort'));
  await rejection;
});
