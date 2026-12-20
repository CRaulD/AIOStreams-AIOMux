import { before, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
// The utils barrel registers lock error classes before readers pull the HTTP
// helpers; importing readers first triggers a circular-init TDZ in tests.
import '../utils/index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { contentRange, httpReader, NoRangedReadsError } from './readers.js';
import { openProbedInput } from '../mux/index.js';

const SIZE = 20 * 1024 * 1024;

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
});

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ server: Server; base: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

it('contentRange parses flexible headers into tri-state sizes', () => {
  assert.deepEqual(contentRange('bytes 0-0/1234'), {
    start: 0,
    end: 0,
    size: 1234,
    total: 'known',
  });
  assert.deepEqual(contentRange('  BYTES   0 - 1023 / 5000  '), {
    start: 0,
    end: 1023,
    size: 5000,
    total: 'known',
  });
  assert.deepEqual(contentRange('Bytes 10-20/*'), {
    start: 10,
    end: 20,
    size: null,
    total: 'unknown',
  });
  for (const invalid of [
    null,
    '',
    'bytes */100',
    'bytes 0-10/100, 20-30/100',
    'bytes 10-5/100',
    'bytes 0-0/0',
    'bytes 0-100/100',
    'bytes 0-100/99',
    'bytes 0-0/-1',
    'bytes 0-0/1.5',
    'bytes 0-0/99999999999999999999',
  ]) {
    assert.equal(contentRange(invalid), undefined, String(invalid));
  }
});

it('sends a browser User-Agent by default and preserves an explicit one', async () => {
  const agents: string[] = [];
  const { server, base } = await listen((req, res) => {
    agents.push(String(req.headers['user-agent'] ?? ''));
    res
      .writeHead(206, {
        'content-type': 'video/mp4',
        'content-length': '1',
        'content-range': `bytes 0-0/${SIZE}`,
      })
      .end(Buffer.from([0x41]));
  });
  const controller = new AbortController();
  try {
    await httpReader(`${base}/default.mkv`, controller.signal);
    await httpReader(`${base}/explicit.mkv`, controller.signal, {
      'user-agent': 'CustomPlayer/1.0',
    });
    assert.match(agents[0], /^Mozilla\/5\.0 /);
    assert.notEqual(agents[0].toLowerCase(), 'undici');
    assert.equal(agents[1], 'CustomPlayer/1.0');
  } finally {
    controller.abort();
    await closeServer(server);
  }
});

it('accepts whitespace/case 206 Content-Range on probe and reads', async () => {
  const requests: string[] = [];
  const { server, base } = await listen((req, res) => {
    const range = String(req.headers.range ?? '');
    requests.push(range);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match) {
      res.writeHead(400).end();
      return;
    }
    const start = Number(match[1]);
    const requestedEnd = Number(match[2]);
    const end = Math.min(requestedEnd, start + 15);
    const body = Buffer.alloc(end - start + 1, 0x41);
    res
      .writeHead(206, {
        'content-type': 'video/x-matroska',
        'content-length': String(body.length),
        'content-range': ` BYTES   ${start} - ${end} / ${SIZE} `,
      })
      .end(body);
  });
  const controller = new AbortController();
  try {
    const file = await httpReader(`${base}/flexible.mkv`, controller.signal);
    assert.equal(file.size, SIZE);
    assert.equal(file.hlsUrl, undefined);
    const body = await readAll(await file.open(16, 32, controller.signal));
    assert.equal(body.length, 16);
    assert.ok(body.every((byte) => byte === 0x41));
    assert.deepEqual(requests, ['bytes=0-0', 'bytes=16-31']);
  } finally {
    controller.abort();
    await closeServer(server);
  }
});

it('aborts a full-file 200 body immediately and keeps Content-Length as size', async () => {
  let requests = 0;
  let chunksSent = 0;
  const timers: NodeJS.Timeout[] = [];
  const { server, base } = await listen((req, res) => {
    requests++;
    res.writeHead(200, {
      'content-type': 'video/x-matroska',
      'content-length': String(SIZE),
    });
    const timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer);
        return;
      }
      chunksSent++;
      res.write(Buffer.alloc(1024, 0x42));
    }, 10);
    timers.push(timer);
    res.on('close', () => clearInterval(timer));
    // Slow stream that would take minutes if httpReader waited for the body.
  });
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('test watchdog')),
    5_000
  );
  try {
    const started = Date.now();
    const rejection = httpReader(`${base}/plain200.mkv`, controller.signal);
    const error = await rejection.then(
      () => {
        throw new Error('expected httpReader to reject');
      },
      (err) => err
    );
    assert.ok(error instanceof NoRangedReadsError);
    assert.equal(error.capabilityFailure, true);
    assert.equal(error.statusCode, 200);
    assert.equal(error.reason, 'not_ranged');
    assert.equal(error.size, SIZE);
    assert.equal(error.response, undefined);
    assert.match(error.message, /content-range=<missing>/);
    assert.match(error.message, /content-length=/);
    assert.ok(Date.now() - started < 1_000, 'probe must not wait for the body');
    assert.equal(requests, 1, 'large 200 must not run an HLS body probe');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(
      chunksSent * 1024 < SIZE / 100,
      'reader kept draining a body it should have aborted'
    );
  } finally {
    for (const handle of timers) clearInterval(handle);
    clearTimeout(timer);
    controller.abort();
    await closeServer(server);
  }
});

it('falls back once to a fresh sequential GET for a 200+Content-Length origin', async () => {
  const ranges: (string | undefined)[] = [];
  const { server, base } = await listen((req, res) => {
    ranges.push(req.headers.range as string | undefined);
    res.writeHead(200, {
      'content-type': 'video/x-matroska',
      'content-length': String(SIZE),
    });
    res.write(Buffer.alloc(1024, 0x43));
    // Keep open; sequential readers only consume the prefix here.
  });
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('test watchdog')),
    5_000
  );
  try {
    const url = `${base}/plain200-fallback.mkv`;
    const input = await openProbedInput(url, controller.signal);
    assert.equal(input.sequential, true);
    assert.equal(input.file.size, SIZE);
    assert.equal(input.file.resolvedUrl, url);
    const stream = await input.file.open(0, 8, controller.signal);
    const first = await new Promise<Buffer>((resolve, reject) => {
      stream.once('data', (chunk: Buffer) => resolve(Buffer.from(chunk)));
      stream.once('error', reject);
    });
    stream.destroy();
    assert.ok(first.length > 0);
    assert.equal(first[0], 0x43);
    assert.equal(ranges.length, 2);
    assert.equal(ranges[0], 'bytes=0-0');
    assert.equal(ranges[1], undefined, 'sequential GET must not send Range');
  } finally {
    clearTimeout(timer);
    controller.abort();
    await closeServer(server);
  }
});

it('never masks 401/403/404/410/429/5xx as a range-capability fallback', async () => {
  const statuses = [401, 403, 404, 410, 429, 500, 503];
  const controller = new AbortController();
  try {
    for (const status of statuses) {
      const seen: { range: string | undefined }[] = [];
      const { server, base } = await listen((req, res) => {
        seen.push({ range: req.headers.range as string | undefined });
        res.writeHead(status, { 'content-length': '0' }).end();
      });
      try {
        const url = `${base}/status-${status}.mkv`;
        const error = await openProbedInput(url, controller.signal).then(
          () => {
            throw new Error(`expected ${status} to reject`);
          },
          (err) => err
        );
        assert.ok(
          error instanceof NoRangedReadsError,
          `status ${status}: ${error?.constructor?.name}: ${String(error)}`
        );
        assert.equal(error.capabilityFailure, false);
        assert.equal(error.statusCode, status);
        assert.equal(error.reason, 'http_error');
        assert.equal(seen.length, 1);
        assert.equal(seen[0]?.range, 'bytes=0-0');
      } finally {
        await closeServer(server);
      }
    }
  } finally {
    controller.abort();
  }
});

it('caches range-incapable host+path briefly and skips repeated probes', async () => {
  const seen: { path: string; range: string | undefined }[] = [];
  const { server, base } = await listen((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    seen.push({ path, range: req.headers.range as string | undefined });
    res.writeHead(200, {
      'content-type': 'video/x-matroska',
      'content-length': String(SIZE),
    });
    res.write(Buffer.alloc(1024, 0x44));
  });
  const controller = new AbortController();
  try {
    const url = `${base}/cached.mkv`;
    const first = await httpReader(`${url}?sig=one`, controller.signal).then(
      () => {
        throw new Error('expected first probe to reject');
      },
      (err) => err
    );
    assert.ok(first instanceof NoRangedReadsError);
    assert.equal(first.reason, 'not_ranged');
    assert.equal(seen.filter((entry) => entry.path === '/cached.mkv').length, 1);

    const signed = `${url}?token=SUPERSECRET&sig=two`;
    const second = await httpReader(signed, controller.signal).then(
      () => {
        throw new Error('expected cached probe to reject');
      },
      (err) => err
    );
    assert.ok(second instanceof NoRangedReadsError);
    assert.equal(second.reason, 'cached_capability');
    assert.equal(second.capabilityFailure, true);
    assert.equal(second.resolvedUrl, signed);
    assert.equal(
      seen.filter((entry) => entry.path === '/cached.mkv').length,
      1,
      'cached capability must not hit the origin again'
    );
    assert.ok(!String(second.message).includes('SUPERSECRET'));

    const input = await openProbedInput(signed, controller.signal);
    assert.equal(input.sequential, true);
    assert.equal(input.file.size, SIZE);
    const stream = await input.file.open(0, 4, controller.signal);
    stream.destroy();
    assert.equal(
      seen.filter((entry) => entry.path === '/cached.mkv').length,
      2,
      'fallback performs exactly one sequential GET'
    );
    assert.equal(seen.at(-1)?.range, undefined);

    const other = `${base}/other.mkv`;
    await assert.rejects(
      httpReader(other, controller.signal),
      (err: unknown) =>
        err instanceof NoRangedReadsError &&
        err.reason === 'not_ranged' &&
        err.capabilityFailure
    );
    assert.equal(
      seen.filter((entry) => entry.path === '/other.mkv').length,
      1,
      'cache is per host+path, not per host'
    );
  } finally {
    controller.abort();
    await closeServer(server);
  }
});

it('does not cache non-capability 404 responses', async () => {
  let requests = 0;
  const { server, base } = await listen((req, res) => {
    requests++;
    assert.equal(req.headers.range, 'bytes=0-0');
    res.writeHead(404, { 'content-length': '0' }).end();
  });
  const controller = new AbortController();
  try {
    const url = `${base}/missing.mkv`;
    for (let i = 0; i < 2; i++) {
      const error = await openProbedInput(url, controller.signal).then(
        () => {
          throw new Error('expected 404 to reject');
        },
        (err) => err
      );
      assert.ok(error instanceof NoRangedReadsError);
      assert.equal(error.reason, 'http_error');
      assert.equal(error.statusCode, 404);
      assert.equal(error.capabilityFailure, false);
    }
    assert.equal(requests, 2);
  } finally {
    controller.abort();
    await closeServer(server);
  }
});

it('never guesses a size for total=* and uses sequential fallback', async () => {
  const seen: { path: string; range: string | undefined }[] = [];
  const { server, base } = await listen((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    seen.push({ path, range: req.headers.range as string | undefined });
    const match = /^bytes=(\d+)-(\d+)$/.exec(
      String(req.headers.range ?? '')
    );
    if (!match) {
      res.writeHead(200, {
        'content-type': 'video/x-matroska',
        'content-length': String(SIZE),
      });
      res.write(Buffer.alloc(1024, 0x45));
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), start + 1023);
    const body = Buffer.alloc(end - start + 1, 0x30);
    res
      .writeHead(206, {
        'content-type': 'video/x-matroska',
        'content-length': String(body.length),
        'content-range': `bytes ${start}-${end}/*`,
      })
      .end(body);
  });
  const controller = new AbortController();
  try {
    const probeUrl = `${base}/unknown.mkv`;
    const error = await httpReader(probeUrl, controller.signal).then(
      () => {
        throw new Error('expected total=* probe to reject');
      },
      (err) => err
    );
    assert.ok(error instanceof NoRangedReadsError);
    assert.equal(error.reason, 'unknown_size');
    assert.equal(error.capabilityFailure, true);
    assert.equal(error.size, undefined);
    assert.match(error.message, /content-range="bytes 0-0\/\*"/);

    const freshUrl = `${base}/unknown-fresh.mkv`;
    const input = await openProbedInput(freshUrl, controller.signal);
    assert.equal(input.sequential, true);
    assert.equal(input.file.size, SIZE);
    const sequentialRequests = seen.filter(
      (entry) => entry.path === '/unknown-fresh.mkv' && entry.range === undefined
    );
    assert.equal(sequentialRequests.length, 1);
  } finally {
    controller.abort();
    await closeServer(server);
  }
});

it('masks token-like values when rejecting malformed Content-Range headers', async () => {
  const { server, base } = await listen((req, res) => {
    res
      .writeHead(206, {
        'content-type': 'video/x-matroska',
        'content-length': '1',
        'content-range': 'bytes 0-0/100 token=SUPERSECRET',
      })
      .end(Buffer.from('x'));
  });
  const controller = new AbortController();
  try {
    const error = await httpReader(`${base}/bad.mkv`, controller.signal).then(
      () => {
        throw new Error('expected malformed range to reject');
      },
      (err) => err
    );
    assert.ok(error instanceof NoRangedReadsError);
    assert.equal(error.reason, 'invalid_content_range');
    assert.equal(error.capabilityFailure, true);
    assert.ok(!error.message.includes('SUPERSECRET'));
    assert.match(error.message, /token=\[redacted\]/);
  } finally {
    controller.abort();
    await closeServer(server);
  }
});
