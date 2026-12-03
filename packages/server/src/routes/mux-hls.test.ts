import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { MuxPair, ParsedStream } from '@aiostreams/core';

process.env.NODE_ENV ??= 'test';
process.env.SECRET_KEY ??= '0'.repeat(64);
process.env.BASE_URL = 'http://localhost:3000';
process.env.LOG_LEVEL ??= 'error';

let root: string;
let source: string;
let server: Server;
let baseUrl: string;
let muxRegistry: typeof import('@aiostreams/core').muxRegistry;
let muxRouter: typeof import('./mux.js').default;

function stream(id: string): ParsedStream {
  return {
    id,
    type: 'http',
    url: source,
    filename: `${id}.mkv`,
    parsedFile: {
      resolution: '1080p',
      languages: ['English'],
      audioChannels: [],
      visualTags: [],
      audioTags: [],
    },
    addon: {
      instanceId: 'test',
      preset: { id: 'test', type: 'http', options: {} },
      manifestUrl: 'https://example.test/manifest.json',
      enabled: true,
      name: 'Test',
      timeout: 30,
      formatPassthrough: true,
    },
  } as ParsedStream;
}

function session(): string {
  const pair: MuxPair = {
    video: stream('video'),
    audio: stream('audio'),
    audioTrackIndex: 0,
    audioLanguage: 'English',
  };
  return muxRegistry.createPending(Promise.resolve(pair), true);
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'aiostreams-hls-route-test-'));
  process.env.MUX_HLS_CACHE_DIR = join(root, 'cache');
  ({ muxRegistry } = await import('@aiostreams/core'));
  ({ default: muxRouter } = await import('./mux.js'));
  source = join(root, 'synthetic.mkv');
  execFileSync('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x120:rate=24:duration=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1000:sample_rate=48000:duration=12',
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '48',
    '-keyint_min',
    '48',
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-shortest',
    source,
  ]);
  const app = express();
  app.use('/mux', muxRouter);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mux`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

it(
  'serves a valid VOD playlist and independent MPEG-TS segments',
  { timeout: 60_000 },
  async () => {
    const id = session();
    const response = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /mpegurl/i);
    const playlist = await response.text();
    assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(playlist, /#EXT-X-ENDLIST/);
    const positions = [...playlist.matchAll(/^segment\/(\d+)\.ts$/gm)].map(
      (match) => Number(match[1])
    );
    const durations = [...playlist.matchAll(/#EXTINF:([0-9.]+),/g)].map(
      (match) => Number(match[1])
    );
    const target = Number(playlist.match(/#EXT-X-TARGETDURATION:(\d+)/)?.[1]);
    assert.ok(positions.length >= 2);
    assert.equal(durations.length, positions.length);
    assert.ok(target >= Math.max(...durations));

    for (const n of [0, positions[Math.floor(positions.length / 2)]]) {
      const segment = await fetch(`${baseUrl}/${id}/segment/${n}.ts`);
      assert.equal(segment.status, 200);
      assert.match(segment.headers.get('content-type') ?? '', /^video\/mp2t/);
      const body = Buffer.from(await segment.arrayBuffer());
      assert.ok(body.length > 0);
      assert.equal(body[0], 0x47);
    }

    // A fresh session can seek straight to a middle segment: no playlist or
    // earlier segment request is needed, and generation does not spool the file.
    const seekId = session();
    const middle = positions[Math.floor(positions.length / 2)];
    const sought = await fetch(`${baseUrl}/${seekId}/segment/${middle}.ts`);
    assert.equal(sought.status, 200);
    assert.match(sought.headers.get('content-type') ?? '', /^video\/mp2t/);
    assert.ok((await sought.arrayBuffer()).byteLength > 0);

    // HLS keeps the same registry session alive for subsequent playlist requests.
    const again = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(again.status, 200);
  }
);

it(
  'renews HLS sessions on playlist and segment requests',
  { timeout: 60_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const sixHours = 6 * 60 * 60 * 1000;
    const id = session();

    t.mock.timers.tick(10 * 60 * 1000 + 1);
    assert.equal((await fetch(`${baseUrl}/${id}/index.m3u8`)).status, 200);

    t.mock.timers.tick(sixHours - 1_000);
    assert.equal((await fetch(`${baseUrl}/${id}/segment/0.ts`)).status, 200);

    t.mock.timers.tick(sixHours - 1_000);
    assert.equal((await fetch(`${baseUrl}/${id}/index.m3u8`)).status, 200);

    t.mock.timers.tick(sixHours + 1_000);
    assert.equal((await fetch(`${baseUrl}/${id}/index.m3u8`)).status, 404);
  }
);
