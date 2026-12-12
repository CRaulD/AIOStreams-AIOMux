import { before, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
// The utils barrel registers lock error classes before readers pull the HTTP
// helpers; importing readers first triggers a circular-init TDZ in tests.
import '../utils/index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { httpReader } from './readers.js';

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
});

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

it('skips redundant detectHlsSource request for large 206 responses in httpReader', async () => {
  const requests: string[] = [];
  const totalSize = 20 * 1024 * 1024;
  const server = createServer((req, res) => {
    requests.push(req.headers.range ?? '');
    if (req.headers.range === 'bytes=0-0') {
      res
        .writeHead(206, {
          'content-type': 'video/x-matroska',
          'content-length': '1',
          'content-range': `bytes 0-0/${totalSize}`,
        })
        .end(Buffer.from([0x1a]));
      return;
    }
    res.writeHead(500).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const controller = new AbortController();
    const file = await httpReader(
      `http://127.0.0.1:${port}/movie.mkv`,
      controller.signal
    );
    assert.equal(file.size, totalSize);
    assert.equal(file.hlsUrl, undefined);
    assert.deepEqual(requests, ['bytes=0-0']);
  } finally {
    await close(server);
  }
});

it('still probes HLS when the 206 response advertises an mpegurl content type', async () => {
  const requests: string[] = [];
  const totalSize = 20 * 1024 * 1024;
  const server = createServer((req, res) => {
    requests.push(req.headers.range ?? '');
    if (req.headers.range === 'bytes=0-0') {
      res
        .writeHead(206, {
          'content-type': 'application/vnd.apple.mpegurl',
          'content-length': '1',
          'content-range': `bytes 0-0/${totalSize}`,
        })
        .end(Buffer.from([0x1a]));
      return;
    }
    // detectHlsSource probes with Range: bytes=0-65535; return 500 so it gives up.
    res.writeHead(500).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const controller = new AbortController();
    const file = await httpReader(
      `http://127.0.0.1:${port}/small.mkv`,
      controller.signal
    );
    assert.equal(file.size, totalSize);
    assert.equal(file.hlsUrl, undefined);
    // First is our 0-0 probe; detectHlsSource should have made at least one extra request.
    assert.equal(requests[0], 'bytes=0-0');
    assert.ok(requests.length > 1, `expected HLS detection request, got ${requests.length}`);
  } finally {
    await close(server);
  }
});
