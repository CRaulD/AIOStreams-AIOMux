import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { OpenedFile } from './probe.js';
import { BLOCK_SIZE, withBlockCache } from './block-cache.js';

const SIZE = 6 * 1024 * 1024;
const DATA = Buffer.allocUnsafe(SIZE);
for (let offset = 0; offset < SIZE; offset++) {
  DATA[offset] = (offset * 31 + 7) & 0xff;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function rangedReader(url: string): OpenedFile {
  return {
    size: SIZE,
    resolvedUrl: url,
    open: async (start, end, signal) => {
      const response = await fetch(url, {
        headers: { range: `bytes=${start}-${end - 1}` },
        signal,
      });
      if (response.status === 416) {
        throw new Error('range read failed (416)');
      }
      if (response.status !== 206 || !response.body) {
        throw new Error(`range read failed (${response.status})`);
      }
      const range = /^bytes (\d+)-(\d+)\/\d+$/.exec(
        response.headers.get('content-range') ?? ''
      )!;
      return Object.assign(
        Readable.fromWeb(
          response.body as unknown as WebReadableStream<Uint8Array>
        ),
        { actualRange: { start, end: Number(range[2]) + 1 } }
      );
    },
  };
}

async function fixture(t: TestContext, holdFirstBlock = false) {
  const ranges: { start: number; end: number }[] = [];
  let notifyHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    notifyHeld = resolve;
  });
  const server = createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (!match) {
      res.writeHead(400).end();
      return;
    }
    const start = Number(match[1]);
    const requestedEnd = match[2] ? Number(match[2]) + 1 : SIZE;
    ranges.push({ start, end: requestedEnd });
    if (start >= SIZE) {
      res.writeHead(416, { 'content-range': `bytes */${SIZE}` }).end();
      return;
    }
    const end = Math.min(SIZE, requestedEnd);
    res.writeHead(206, {
      'content-type': 'video/x-matroska',
      'content-length': end - start,
      'content-range': `bytes ${start}-${end - 1}/${SIZE}`,
      'accept-ranges': 'bytes',
    });
    if (holdFirstBlock && start === 0 && requestedEnd === BLOCK_SIZE) {
      res.write(DATA.subarray(0, 1024));
      req.once('close', () => res.destroy());
      notifyHeld();
      return;
    }
    res.end(DATA.subarray(start, end));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );
  const port = (server.address() as AddressInfo).port;
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mux-block-cache-'));
  const dir = path.join(root, 'cache');
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await close(server);
    await fs.rm(root, { recursive: true, force: true });
  });
  const file = rangedReader(
    `http://127.0.0.1:${port}/video.mkv?signature=changes`
  );
  return { file, dir, ranges, controller, held };
}

it('serves a second full read without new origin requests', async (t) => {
  const origin = await fixture(t);
  const file = withBlockCache(origin.file, { dir: origin.dir });
  const baseline = origin.ranges.length;

  const first = await file.open(0, SIZE, origin.controller.signal);
  assert.deepEqual(await readAll(first), DATA);
  assert.equal(origin.ranges.length - baseline, 2);

  const second = await file.open(0, SIZE, origin.controller.signal);
  assert.deepEqual(await readAll(second), DATA);
  assert.equal(origin.ranges.length - baseline, 2);
});

it('reuses both blocks crossed by an unaligned range', async (t) => {
  const origin = await fixture(t);
  const file = withBlockCache(origin.file, { dir: origin.dir });
  const start = Math.floor(3.9 * 1024 * 1024);
  const end = Math.floor(4.1 * 1024 * 1024);
  const baseline = origin.ranges.length;

  const first = await file.open(start, end, origin.controller.signal);
  assert.deepEqual(await readAll(first), DATA.subarray(start, end));
  assert.equal(origin.ranges.length - baseline, 2);

  const second = await file.open(start, end, origin.controller.signal);
  assert.deepEqual(await readAll(second), DATA.subarray(start, end));
  assert.equal(origin.ranges.length - baseline, 2);
});

it('treats a 416 for a block past EOF as an empty read', async (t) => {
  const origin = await fixture(t);
  const file = withBlockCache(origin.file, { dir: origin.dir });
  const baseline = origin.ranges.length;
  const start = 2 * BLOCK_SIZE;

  const stream = await file.open(start, start + BLOCK_SIZE, origin.controller.signal);
  assert.equal((await readAll(stream)).length, 0);
  assert.equal(origin.ranges.length - baseline, 1);
  assert.deepEqual(origin.ranges.at(-1), {
    start,
    end: start + BLOCK_SIZE,
  });
});

it('redownloads a truncated cached block', async (t) => {
  const origin = await fixture(t);
  const file = withBlockCache(origin.file, { dir: origin.dir });
  const first = await file.open(0, BLOCK_SIZE, origin.controller.signal);
  assert.deepEqual(await readAll(first), DATA.subarray(0, BLOCK_SIZE));
  const names = await fs.readdir(origin.dir);
  assert.equal(names.length, 1);
  const cachedPath = path.join(origin.dir, names[0]);
  await fs.truncate(cachedPath, 128);
  const baseline = origin.ranges.length;

  const second = await file.open(0, BLOCK_SIZE, origin.controller.signal);
  assert.deepEqual(await readAll(second), DATA.subarray(0, BLOCK_SIZE));
  assert.equal(origin.ranges.length - baseline, 1);
  assert.equal((await fs.stat(cachedPath)).size, BLOCK_SIZE);
});

it('returns the original reader without creating a directory when disabled', async (t) => {
  const origin = await fixture(t);
  const previous = process.env.AIOSTREAMS_MUX_CACHE;
  try {
    process.env.AIOSTREAMS_MUX_CACHE = '0';
    const file = withBlockCache(origin.file, { dir: origin.dir });
    assert.equal(file, origin.file);
    const baseline = origin.ranges.length;
    for (let i = 0; i < 2; i++) {
      const stream = await file.open(0, 32, origin.controller.signal);
      assert.deepEqual(await readAll(stream), DATA.subarray(0, 32));
    }
    assert.equal(origin.ranges.length - baseline, 2);
    await assert.rejects(fs.stat(origin.dir), { code: 'ENOENT' });
  } finally {
    if (previous === undefined) delete process.env.AIOSTREAMS_MUX_CACHE;
    else process.env.AIOSTREAMS_MUX_CACHE = previous;
  }
});

it('removes the temporary file when a block fetch is aborted', async (t) => {
  const origin = await fixture(t, true);
  const file = withBlockCache(origin.file, { dir: origin.dir });
  const controller = new AbortController();
  const stream = await file.open(0, BLOCK_SIZE, controller.signal);
  const reading = readAll(stream);
  await origin.held;
  controller.abort(new Error('cache test abort'));
  await assert.rejects(reading);
  const names = await fs.readdir(origin.dir);
  assert.equal(names.some((name) => name.endsWith('.tmp')), false);
});
