import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import type { MuxPair } from '@aiostreams/core';
import express from 'express';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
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
let createRouteSession: (
  videoPath: string,
  audioPath: string,
  videoHeaders?: Record<string, string>,
  audioHeaders?: Record<string, string>
) => string;
const sourceRequests: {
  path: string;
  headers: IncomingMessage['headers'];
}[] = [];
const spools = () =>
  readdirSync(root).filter((name) => name.startsWith('aiostreams-mux-'));

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function fetchAndProbe(name: string, url: string) {
  const response = await fetch(url);
  const body = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200);
  assert.ok(
    body.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
    `route returned ${body.length} bytes without an MKV header`
  );
  const output = join(root, name);
  writeFileSync(output, body);
  return JSON.parse(
    execFileSync('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_streams', output,
    ]).toString()
  ) as { streams: { codec_type: string; codec_name?: string }[] };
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

  // A valid attachment makes the AAC-in-MKV origin large enough for httpReader.
  const pad = Buffer.alloc(17 * 1024 * 1024);
  const paddingFile = join(root, 'padding.bin');
  const audioMkv = join(root, 'audio.mkv');
  writeFileSync(paddingFile, pad);
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', audioFile,
    '-attach', paddingFile, '-metadata:s:t:0', 'mimetype=application/octet-stream',
    '-c', 'copy', audioMkv,
  ]);

  const bodies: Record<string, Buffer> = {
    '/video.mp4': Buffer.concat([readFileSync(videoFile), pad]),
    '/audio.mp4': Buffer.concat([readFileSync(audioFile), pad]),
    '/audio.mkv': readFileSync(audioMkv),
  };
  for (const [kind, input] of [['video', videoFile], ['audio', audioFile]]) {
    const directory = join(root, `${kind}-hls`);
    mkdirSync(directory);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-i', input,
      ...(kind === 'video' ? ['-c:v', 'libx264', '-g', '30'] : ['-c:a', 'ac3']),
      '-hls_time', '1', '-hls_playlist_type', 'vod', join(directory, 'index.m3u8'),
    ]);
    for (const name of readdirSync(directory)) {
      bodies[`/hls/${kind}/${name}`] = readFileSync(join(directory, name));
    }
  }
  sourceServer = createServer((req, res) => {
    sourceRequests.push({ path: req.url ?? '', headers: req.headers });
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
  createRouteSession = (videoPath, audioPath, videoHeaders, audioHeaders) => {
    const sessionId = muxRegistry.create(
      `http://127.0.0.1:${sourcePort}${videoPath}`,
      `http://127.0.0.1:${sourcePort}${audioPath}`,
      videoHeaders,
      audioHeaders,
      0
    );
    return `http://127.0.0.1:${appPort}/mux/${sessionId}`;
  };
  muxUrl = createRouteSession('/video.mp4', '/audio.mp4');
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

it('streams initial ranges progressively and preserves positive range spooling', { timeout: 60_000 }, async () => {
  const fullResponse = await fetch(muxUrl);
  assert.equal(fullResponse.status, 200);
  assert.deepEqual(spools(), []);
  const full = Buffer.from(await fullResponse.arrayBuffer());
  assert.equal(fullResponse.headers.get('content-range'), null);
  assert.ok(full.length > 501_000, `full stream is only ${full.length} bytes`);
  assert.equal(fullResponse.headers.get('content-type'), 'video/x-matroska');
  assert.ok(full.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])));

  for (const range of ['bytes=0-', 'bytes=0-1023', ' BYTES = 0 - 1023 ']) {
    const response = await fetch(muxUrl, { headers: { Range: range } });
    assert.equal(response.status, 200);
    assert.deepEqual(spools(), []);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.headers.get('content-range'), null);
    assert.equal(response.headers.get('content-type'), 'video/x-matroska');
    assert.ok(body.equals(full), `${range} did not return the full stream`);
  }

  const resumeResponse = await fetch(muxUrl, {
    headers: { Range: 'bytes=1024-' },
  });
  const resume = Buffer.from(await resumeResponse.arrayBuffer());
  assert.equal(resumeResponse.status, 206);
  assert.equal(
    resumeResponse.headers.get('content-range'),
    `bytes 1024-${full.length - 1}/${full.length}`
  );
  assert.ok(resume.equals(full.subarray(1024)));

  const [start, end] = [500_000, 500_999];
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

  for (let attempt = 0; attempt < 100 && spools().length; attempt++) {
    await delay(10);
  }
  assert.deepEqual(spools(), []);
});

it('aborts progressive initial-range playback when the client disconnects', async () => {
  const controller = new AbortController();
  const response = await fetch(muxUrl, {
    headers: { Range: 'bytes=0-' },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const body = response.body;
  assert.ok(body);
  const reader = body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  controller.abort();
  await assert.rejects(reader.read());
  assert.deepEqual(spools(), []);
});

it('returns 404 for an unknown mux session', async () => {
  const response = await fetch(new URL('/mux/does-not-exist', muxUrl));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    error: 'Mux session not found or expired',
  });
});

it('plays HLS video with a local MKV/AAC audio input through the route', { timeout: 60_000 }, async () => {
  const firstRequest = sourceRequests.length;
  const url = createRouteSession(
    '/hls/video/index.m3u8',
    '/audio.mkv',
    { 'x-video-session': 'video-token' },
    { 'x-audio-session': 'audio-token' }
  );
  const probe = await fetchAndProbe('hls-video-route.mkv', url);
  assert.deepEqual(probe.streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
  assert.equal(probe.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'aac');

  const requests = sourceRequests.slice(firstRequest);
  const hlsRequests = requests.filter((r) => r.path.startsWith('/hls/video/'));
  assert.ok(
    hlsRequests.some(
      (r) =>
        r.path === '/hls/video/index.m3u8' &&
        (r.headers.range === undefined || r.headers.range === 'bytes=0-')
    ),
    `ffmpeg should fetch the .m3u8 URL directly: ${JSON.stringify(
      hlsRequests.map((r) => ({ path: r.path, range: r.headers.range }))
    )}`
  );
  assert.ok(hlsRequests.every((r) => r.headers['x-video-session'] === 'video-token'));
  assert.ok(
    requests.some(
      (r) => r.path === '/audio.mkv' && r.headers['x-audio-session'] === 'audio-token'
    ),
    'the file input should keep using its session headers'
  );
});

it('plays file video with direct HLS audio through the route', { timeout: 60_000 }, async () => {
  const firstRequest = sourceRequests.length;
  const url = createRouteSession(
    '/video.mp4',
    '/hls/audio/index.m3u8',
    { 'x-video-session': 'video-token' },
    { 'x-audio-session': 'audio-token' }
  );
  const probe = await fetchAndProbe('hls-audio-route.mkv', url);
  assert.deepEqual(probe.streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
  assert.equal(probe.streams.find((s) => s.codec_type === 'audio')?.codec_name, 'ac3');

  const requests = sourceRequests.slice(firstRequest);
  const hlsRequests = requests.filter((r) => r.path.startsWith('/hls/audio/'));
  assert.ok(
    hlsRequests.some(
      (r) =>
        r.path === '/hls/audio/index.m3u8' &&
        (r.headers.range === undefined || r.headers.range === 'bytes=0-')
    ),
    'ffmpeg should fetch the .m3u8 URL directly'
  );
  assert.ok(hlsRequests.every((r) => r.headers['x-audio-session'] === 'audio-token'));
  assert.ok(
    requests.some(
      (r) => r.path === '/video.mp4' && r.headers['x-video-session'] === 'video-token'
    ),
    'the file input should keep using its session headers'
  );
});

it('resolves a pending session before using the unchanged playback path', async () => {
  const { muxRegistry } = await import('@aiostreams/core');
  const sourcePort = (sourceServer.address() as AddressInfo).port;
  const id = muxRegistry.createPending(
    Promise.resolve({
      video: {
        url: `http://127.0.0.1:${sourcePort}/video.mp4`,
      } as MuxPair['video'],
      audio: {
        url: `http://127.0.0.1:${sourcePort}/audio.mp4`,
      } as MuxPair['audio'],
      audioTrackIndex: 0,
      audioLanguage: 'Portuguese',
    })
  );
  const url = new URL(`/mux/${id}`, muxUrl).toString();
  const probed = await fetchAndProbe('pending-ready.mkv', url);
  assert.deepEqual(
    probed.streams.map((stream) => stream.codec_type).sort(),
    ['audio', 'video']
  );
  assert.equal(muxRegistry.get(id)?.audioTrackIndex, 0);
  assert.equal(muxRegistry.get(id)?.pending, undefined);
});

it('returns 502 and keeps a failed pending selection memoized', async () => {
  const { muxRegistry } = await import('@aiostreams/core');
  const id = muxRegistry.createPending(Promise.resolve(null));
  const url = new URL(`/mux/${id}`, muxUrl);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url);
    assert.equal(response.status, 502);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /could not confirm a playable video and audio pair/);
  }
  assert.ok(muxRegistry.get(id)?.pending);
});

it('returns 504 when the pending selection reaches its deadline', async () => {
  const { muxRegistry } = await import('@aiostreams/core');
  const id = muxRegistry.createPending(
    Promise.reject(new Error('deadline_exceeded'))
  );
  const response = await fetch(new URL(`/mux/${id}`, muxUrl));
  assert.equal(response.status, 504);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /45 second deadline/);
  assert.ok(muxRegistry.get(id)?.pending);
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

it('rejects a mux session without a confirmed audio track index', async () => {
  const { muxRegistry } = await import('@aiostreams/core');
  const currentId = new URL(muxUrl).pathname.split('/').pop()!;
  const current = muxRegistry.get(currentId)!;
  const id = muxRegistry.create(
    current.videoUrl,
    current.audioUrl,
    current.videoHeaders,
    current.audioHeaders
  );
  const response = await fetch(new URL(`/mux/${id}`, muxUrl));
  assert.equal(response.status, 502);
  const body = (await response.json()) as { error: string };
  assert.match(body.error, /Failed to fetch mux input from addon/);
});

it('returns 502 instead of an empty 200 when ffmpeg produces no stdout', async () => {
  const bin = join(root, 'failing-ffmpeg');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ffmpeg'), '#!/bin/sh\nexit 8\n', { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath ?? ''}`;
  try {
    const response = await fetch(
      createRouteSession('/video.mp4', '/audio.mp4')
    );
    assert.equal(response.status, 502);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /Failed to fetch mux input from addon/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});
