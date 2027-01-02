import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type {
  MuxPair,
  StreamMergePreset,
  StreamMergeSessionSnapshot,
} from '@aiostreams/core';

process.env.NODE_ENV ??= 'test';
process.env.SECRET_KEY ??= '0'.repeat(64);
process.env.BASE_URL = 'http://localhost:3000';
process.env.LOG_LEVEL ??= 'error';
// Only the stateless playlist uses the hold; keep the worst case short here.
process.env.HLS_HOLD_MAX_MS = '2000';

let root: string;
let cacheDir: string;
let server: Server;
let baseUrl: string;
let muxRegistry: typeof import('@aiostreams/core').muxRegistry;
let muxRouter: typeof import('./mux.js').default;
let closeAllHlsSessions: typeof import('./mux.js').closeAllHlsSessions;
let tryPromoteBackup: typeof import('./mux.js').tryPromoteBackup;
let sweepIdleHlsSessions: typeof import('./mux.js').sweepIdleHlsSessions;
let activeHlsFollowSessionCount: typeof import('./mux.js').activeHlsFollowSessionCount;
let activeHlsFollowOpeningCount: typeof import('./mux.js').activeHlsFollowOpeningCount;
let hlsFollowBackgroundReadRate: typeof import('./mux.js').hlsFollowBackgroundReadRate;
let hlsFirstPlaySyncWaitMs: typeof import('./mux.js').hlsFirstPlaySyncWaitMs;
let followSeekTuningForSession: typeof import('./mux.js').followSeekTuningForSession;
let buildFollowHlsCacheKey: typeof import('./mux.js').buildFollowHlsCacheKey;
let followContentKey: typeof import('./mux.js').followContentKey;
let sessionUsesAudioTranscode: typeof import('./mux.js').sessionUsesAudioTranscode;
let listActiveHlsFollowSessions: typeof import('./mux.js').listActiveHlsFollowSessions;
let StreamMergeSchema: typeof import('@aiostreams/core').StreamMergeSchema;
let resolveStreamMergeHlsConfig: typeof import('@aiostreams/core').resolveStreamMergeHlsConfig;
let rangedOrigin: Origin;
let plainOrigin: Origin;

interface Origin {
  url: (path: string) => string;
  requests: { pathname: string; range: string | undefined }[];
  close: () => Promise<void>;
}

/**
 * Same fake origin pattern as mux.test.ts, but with an option to answer Range
 * requests with a full 200 so httpReader takes its sequential fallback.
 */
function startOrigin(
  bodies: Map<string, Buffer>,
  allowRange: boolean
): Promise<Origin> {
  const requests: Origin['requests'] = [];
  const httpServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    requests.push({
      pathname,
      range: req.headers.range as string | undefined,
    });
    const body = bodies.get(pathname);
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    const match = allowRange
      ? /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? '').trim())
      : null;
    if (!match) {
      // No Range, or a host without ranged reads: the whole file with 200.
      res.writeHead(200, {
        'content-length': String(body.length),
        ...(allowRange ? { 'accept-ranges': 'bytes' } : {}),
      });
      res.end(body);
      return;
    }
    const start = match[1]
      ? Number(match[1])
      : Math.max(0, body.length - Number(match[2]));
    const end = match[2]
      ? Math.min(body.length - 1, Number(match[2]))
      : body.length - 1;
    if (start < 0 || end < start || end >= body.length) {
      res.writeHead(416, { 'content-range': `bytes */${body.length}` }).end();
      return;
    }
    res.writeHead(206, {
      'accept-ranges': 'bytes',
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${body.length}`,
    });
    res.end(body.subarray(start, end + 1));
  });
  return new Promise<Origin>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => {
      const { port } = httpServer.address() as AddressInfo;
      resolve({
        url: (path) => `http://127.0.0.1:${port}${path}`,
        requests,
        close: async () => {
          httpServer.closeAllConnections();
          await new Promise<void>((done) => httpServer.close(() => done()));
        },
      });
    });
  });
}

function createSession(videoUrl: string, audioUrl: string): string {
  return muxRegistry.create(videoUrl, audioUrl, undefined, undefined, 0);
}

/**
 * Seed the release sync cache with a confirmed incompatible entry for the
 * session's current audio donor, mirroring buildSyncCacheKey() in mux.ts.
 */
function seedIncompatibleSyncEntry(
  audioUrl: string,
  audioFilename: string
): string {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        'video.mp4',
        160,
        new URL(audioUrl).host,
        audioFilename,
        160,
        0,
      ])
    )
    .digest('hex');
  const dir = join(cacheDir, 'follow-seek');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'sync-offsets.json');
  let rows: unknown[] = [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (Array.isArray(parsed)) rows = parsed;
  } catch {
    // first entry in this cache
  }
  rows = rows.filter((row) => !(Array.isArray(row) && row[0] === key));
  rows.push([
    key,
    {
      offsetSec: 0,
      state: 'incompatible',
      incompatibleCut: true,
      syncVersion: 3,
      updatedAt: Date.now(),
    },
  ]);
  writeFileSync(file, JSON.stringify(rows));
  return key;
}

function configureSyncIdentity(
  session: NonNullable<ReturnType<typeof muxRegistry.get>>,
  audioFilename: string
): void {
  session.videoFilename = 'video.mp4';
  session.videoDurationSec = 16;
  session.audioFilename = audioFilename;
  session.audioDurationSec = 16;
  session.audioTrackIndex = 0;
}

function createHlsPendingSession(videoUrl: string, audioUrl: string): string {
  const pair = {
    video: { url: videoUrl, filename: 'video.mp4' },
    audio: { url: audioUrl, filename: 'audio.m4a' },
    audioTrackIndex: 0,
  } as MuxPair;
  return muxRegistry.createPending(Promise.resolve(pair), true);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A follow-seek cache key only gets index.json once the session engine has
 * indexed the container, so failed openings (which still mkdir) are ignored.
 */
function readyFollowSessions(): number {
  const dir = join(cacheDir, 'follow-seek');
  return readdirSync(dir).filter((name) =>
    existsSync(join(dir, name, 'index.json'))
  ).length;
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'mux-follow-seek-test-'));
  cacheDir = join(root, 'cache');
  mkdirSync(cacheDir, { recursive: true });
  process.env.MUX_HLS_CACHE_DIR = cacheDir;
  const core = await import('@aiostreams/core');
  muxRegistry = core.muxRegistry;
  StreamMergeSchema = core.StreamMergeSchema;
  resolveStreamMergeHlsConfig = core.resolveStreamMergeHlsConfig;
  await core.initDb(`sqlite://${join(root, 'db.sqlite')}`);
  await core.initialiseConfig();
  ({
    default: muxRouter,
    closeAllHlsSessions,
    tryPromoteBackup,
    sweepIdleHlsSessions,
    activeHlsFollowSessionCount,
    activeHlsFollowOpeningCount,
    hlsFollowBackgroundReadRate,
    hlsFirstPlaySyncWaitMs,
    followSeekTuningForSession,
    buildFollowHlsCacheKey,
    followContentKey,
    sessionUsesAudioTranscode,
    listActiveHlsFollowSessions,
  } = await import('./mux.js'));

  const videoFile = join(root, 'video.mp4');
  const audioFile = join(root, 'audio.m4a');
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=12:duration=16',
    '-an',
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
    '-movflags',
    '+faststart',
    videoFile,
  ]);
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=16',
    '-vn',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    audioFile,
  ]);
  const combinedFile = join(root, 'combined.mp4');
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    videoFile,
    '-i',
    audioFile,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    combinedFile,
  ]);
  // httpReader refuses files under 16 MiB; trailing bytes are ignored by ffmpeg.
  const pad = Buffer.alloc(17 * 1024 * 1024);
  const bodies = new Map<string, Buffer>([
    ['/video.mp4', Buffer.concat([readFileSync(videoFile), pad])],
    ['/audio.m4a', Buffer.concat([readFileSync(audioFile), pad])],
    ['/audio-backup.m4a', Buffer.concat([readFileSync(audioFile), pad])],
    ['/combined.mp4', Buffer.concat([readFileSync(combinedFile), pad])],
  ]);
  rangedOrigin = await startOrigin(bodies, true);
  plainOrigin = await startOrigin(bodies, false);

  const app = express();
  app.use('/mux', muxRouter);
  server = createServer(app);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mux`;
});

after(async () => {
  await closeAllHlsSessions().catch(() => undefined);
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await rangedOrigin.close();
  await plainOrigin.close();
  const { closeDb } = await import('@aiostreams/core');
  await closeDb();
  rmSync(root, { recursive: true, force: true });
});

it(
  '?warm=1 returns 204 and opens the follow-seek session',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const warm = await fetch(`${baseUrl}/${id}/index.m3u8?warm=1`);
    assert.equal(warm.status, 204);
    assert.equal(await warm.text(), '');

    // The session engine was used: its own cache root holds the container index.
    assert.ok(
      readyFollowSessions() > 0,
      'follow-seek session did not persist an index'
    );

    // The warmed session is reused, not consumed, by the real playlist request.
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    assert.match(playlist.headers.get('content-type') ?? '', /mpegurl/i);
    const text = await playlist.text();
    assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(text, /#EXT-X-ENDLIST/);
    assert.match(text, /^segment\/0\.ts$/m);
  }
);

it(
  'exposes sanitized active-session diagnostics with sync offset and worker window',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const session = muxRegistry.get(id)!;
    session.videoFilename = '/private/library/Example.Film.2026.mkv';
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    await playlist.text();
    const segment = await fetch(`${baseUrl}/${id}/segment/0.ts`);
    assert.equal(segment.status, 200);
    await segment.arrayBuffer();

    const row = listActiveHlsFollowSessions().find(
      (entry) => entry.sessionId === id
    );
    assert.ok(row, 'active follow-seek session missing from diagnostics');
    assert.equal(row.videoFilename, 'Example.Film.2026.mkv');
    assert.ok(!row.videoFilename?.includes('/'));
    assert.equal(typeof row.audioOffsetSec, 'number');
    assert.ok(row.backgroundWindow, 'background worker window missing');
    assert.equal(row.backgroundWindow.startIndex, 0);
    assert.ok(row.backgroundWindow.lastIndex >= 0);
    assert.ok(row.backgroundWindow.nextIndex >= 0);
    assert.equal(typeof row.backgroundWindow.capped, 'boolean');
  }
);

it(
  'serves the playlist and segments from the follow-seek session',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    const text = await playlist.text();
    assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(text, /#EXT-X-ENDLIST/);
    const positions = [...text.matchAll(/^segment\/(\d+)\.ts$/gm)].map(
      (match) => Number(match[1])
    );
    assert.ok(positions.length >= 2, 'playlist has too few segments');
    const durations = [...text.matchAll(/#EXTINF:([0-9.]+),/g)].map((match) =>
      Number(match[1])
    );
    assert.equal(durations.length, positions.length);

    const index = positions[Math.floor(positions.length / 2)];
    const segment = await fetch(`${baseUrl}/${id}/segment/${index}.ts`);
    assert.equal(segment.status, 200);
    assert.match(segment.headers.get('content-type') ?? '', /^video\/mp2t/);
    assert.equal(segment.headers.get('accept-ranges'), 'bytes');
    assert.match(segment.headers.get('cache-control') ?? '', /immutable/);
    const body = Buffer.from(await segment.arrayBuffer());
    assert.ok(body.length > 0);
    assert.equal(body[0], 0x47);
    assert.equal(
      Number(segment.headers.get('content-length')),
      body.length,
      'content-length does not match the served segment'
    );

    // HLS players fetch segments with Range: bytes=0-; that is a full 200.
    const ranged = await fetch(`${baseUrl}/${id}/segment/${index}.ts`, {
      headers: { Range: 'bytes=0-' },
    });
    assert.equal(ranged.status, 200);
    const rangedBody = Buffer.from(await ranged.arrayBuffer());
    assert.equal(rangedBody.length, body.length);
    assert.equal(
      Number(ranged.headers.get('content-length')),
      rangedBody.length
    );

    // A resume after an interrupted download asks for the remaining bytes.
    const resumeFrom = body.length - 1024;
    const resumed = await fetch(`${baseUrl}/${id}/segment/${index}.ts`, {
      headers: { Range: `bytes=${resumeFrom}-` },
    });
    assert.equal(resumed.status, 206);
    assert.equal(
      resumed.headers.get('content-range'),
      `bytes ${resumeFrom}-${body.length - 1}/${body.length}`
    );
    assert.equal(Number(resumed.headers.get('content-length')), 1024);
    const resumedBody = Buffer.from(await resumed.arrayBuffer());
    assert.ok(resumedBody.equals(body.subarray(resumeFrom)));

    // A bounded range returns only that slice.
    const bounded = await fetch(`${baseUrl}/${id}/segment/${index}.ts`, {
      headers: { Range: 'bytes=128-511' },
    });
    assert.equal(bounded.status, 206);
    assert.equal(
      bounded.headers.get('content-range'),
      `bytes 128-511/${body.length}`
    );
    const boundedBody = Buffer.from(await bounded.arrayBuffer());
    assert.ok(boundedBody.equals(body.subarray(128, 512)));

    // Ranges past the end are rejected instead of silently restarting at 0.
    const unsatisfiable = await fetch(`${baseUrl}/${id}/segment/${index}.ts`, {
      headers: { Range: `bytes=${body.length}-` },
    });
    assert.equal(unsatisfiable.status, 416);
    assert.equal(
      unsatisfiable.headers.get('content-range'),
      `bytes */${body.length}`
    );
    await unsatisfiable.arrayBuffer();
  }
);

it(
  'serves a session whose video already carries the target audio',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/combined.mp4'),
      rangedOrigin.url('/combined.mp4')
    );
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    const text = await playlist.text();
    assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(text, /#EXT-X-ENDLIST/);
    const positions = [...text.matchAll(/^segment\/(\d+)\.ts$/gm)].map(
      (match) => Number(match[1])
    );
    assert.ok(positions.length >= 2, 'playlist has too few segments');
    for (const position of [positions[0]!, positions[1]!]) {
      const segment = await fetch(`${baseUrl}/${id}/segment/${position}.ts`);
      assert.equal(segment.status, 200);
      const body = Buffer.from(await segment.arrayBuffer());
      assert.ok(body.length > 0);
      assert.equal(body[0], 0x47);
    }
  }
);

it(
  'falls back to the stateless index when the session cannot be built',
  { timeout: 120_000 },
  async () => {
    // This origin answers Range with 200, so httpReader finds no ranged reads
    // and createHlsSession fails; the stateless index/segment path must serve.
    const followDir = join(cacheDir, 'follow-seek');
    const ready = readyFollowSessions();
    const id = createSession(
      plainOrigin.url('/video.mp4'),
      plainOrigin.url('/audio.m4a')
    );
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    assert.match(playlist.headers.get('content-type') ?? '', /mpegurl/i);
    const text = await playlist.text();
    assert.match(text, /#EXT-X-ENDLIST/);
    assert.match(text, /^segment\/0\.ts$/m);
    assert.ok(existsSync(followDir));
    assert.equal(
      readyFollowSessions(),
      ready,
      'fallback must not open a follow-seek session'
    );

    const segment = await fetch(`${baseUrl}/${id}/segment/0.ts`);
    assert.equal(segment.status, 200);
    assert.match(segment.headers.get('content-type') ?? '', /^video\/mp2t/);
    const body = Buffer.from(await segment.arrayBuffer());
    assert.ok(body.length > 0);
    assert.equal(body[0], 0x47);
  }
);

it(
  'promotes backup audio when the primary audio URL fails during follow-seek open',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/expired-audio.m4a')
    );
    muxRegistry.get(id)!.backupAudios = [
      { url: rangedOrigin.url('/audio.m4a'), trackIndex: 0 },
    ];
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    const text = await playlist.text();
    assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(text, /#EXT-X-ENDLIST/);
    const segment = await fetch(`${baseUrl}/${id}/segment/0.ts`);
    assert.equal(segment.status, 200);
    const body = Buffer.from(await segment.arrayBuffer());
    assert.ok(body.length > 0);
    assert.equal(body[0], 0x47);
    assert.equal(muxRegistry.get(id)?.audioUrl, rangedOrigin.url('/audio.m4a'));
  }
);

it(
  'rejects a cached incompatible donor with a retryable 503 instead of playing at offset 0',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const session = muxRegistry.get(id)!;
    configureSyncIdentity(session, 'primary-incompatible.m4a');
    seedIncompatibleSyncEntry(session.audioUrl, 'primary-incompatible.m4a');

    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 503);
    assert.equal(playlist.headers.get('retry-after'), '2');
    assert.match(playlist.headers.get('cache-control') ?? '', /no-store/);
    const body = (await playlist.json()) as {
      code?: string;
      retryable?: boolean;
    };
    assert.equal(body.code, 'MUX_SYNC_INCOMPATIBLE');
    assert.equal(body.retryable, true);
    assert.equal(
      muxRegistry.get(id)?.audioUrl,
      rangedOrigin.url('/audio.m4a'),
      'the incompatible donor must not be swapped or dropped silently'
    );
  }
);

it(
  'promotes a backup audio donor when the primary donor is sync-incompatible',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const session = muxRegistry.get(id)!;
    configureSyncIdentity(session, 'primary-incompatible.m4a');
    seedIncompatibleSyncEntry(session.audioUrl, 'primary-incompatible.m4a');
    session.backupAudios = [
      {
        url: rangedOrigin.url('/audio-backup.m4a'),
        trackIndex: 0,
        filename: 'backup-audio.m4a',
        durationSec: 16,
      },
    ];

    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    const text = await playlist.text();
    assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(text, /#EXT-X-ENDLIST/);
    assert.equal(
      session.audioUrl,
      rangedOrigin.url('/audio-backup.m4a'),
      'the incompatible primary donor must be replaced by the backup'
    );
    assert.equal(session.audioFilename, 'backup-audio.m4a');
    assert.equal(session.backupAudios?.length, 0);

    const segment = await fetch(`${baseUrl}/${id}/segment/0.ts`);
    assert.equal(segment.status, 200);
    const body = Buffer.from(await segment.arrayBuffer());
    assert.ok(body.length > 0);
    assert.equal(body[0], 0x47);
  }
);

it(
  'promotes backup video when the primary video URL fails during follow-seek open',
  { timeout: 120_000 },
  async () => {
    const id = createSession(
      rangedOrigin.url('/expired-video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    muxRegistry.get(id)!.backupVideos = [
      { url: rangedOrigin.url('/video.mp4') },
    ];
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    const text = await playlist.text();
    assert.match(text, /#EXT-X-PLAYLIST-TYPE:VOD/);
    assert.match(text, /#EXT-X-ENDLIST/);
    const segment = await fetch(`${baseUrl}/${id}/segment/0.ts`);
    assert.equal(segment.status, 200);
    const body = Buffer.from(await segment.arrayBuffer());
    assert.ok(body.length > 0);
    assert.equal(body[0], 0x47);
    assert.equal(muxRegistry.get(id)?.videoUrl, rangedOrigin.url('/video.mp4'));
  }
);

it(
  'promotes backup video when primary video URL fails mid-playback on segment delivery',
  { timeout: 120_000 },
  async () => {
    const pad = Buffer.alloc(17 * 1024 * 1024);
    const flakyBodies = new Map<string, Buffer>([
      [
        '/flaky-video.mp4',
        Buffer.concat([readFileSync(join(root, 'video.mp4')), pad]),
      ],
    ]);
    const flakyOrigin = await startOrigin(flakyBodies, true);
    try {
      const id = createSession(
        flakyOrigin.url('/flaky-video.mp4'),
        rangedOrigin.url('/audio.m4a')
      );
      muxRegistry.get(id)!.backupVideos = [
        { url: rangedOrigin.url('/video.mp4') },
      ];
      // Warm opens the session deferred without reading segments yet.
      const warm = await fetch(`${baseUrl}/${id}/index.m3u8?warm=1`);
      assert.equal(warm.status, 204);

      // Expire the primary video URL before requesting segment 1.
      flakyBodies.delete('/flaky-video.mp4');
      const segment = await fetch(`${baseUrl}/${id}/segment/1.ts`);
      assert.equal(segment.status, 200);
      const body = Buffer.from(await segment.arrayBuffer());
      assert.ok(body.length > 0);
      assert.equal(body[0], 0x47);
      assert.equal(
        muxRegistry.get(id)?.videoUrl,
        rangedOrigin.url('/video.mp4')
      );
    } finally {
      await flakyOrigin.close();
    }
  }
);

function createVideoOnlySession(videoUrl: string): string {
  return muxRegistry.create(
    videoUrl,
    undefined as unknown as string,
    undefined,
    undefined,
    0
  );
}

function countRequests(origin: Origin, pathname: string): number {
  return origin.requests.filter((entry) => entry.pathname === pathname).length;
}

async function waitUntil(predicate: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

it('promotes at most one backup per role per session and never touches the other role', () => {
  const id = createSession(
    'https://video.example/primary.mkv',
    'https://audio.example/primary.m4a'
  );
  const session = muxRegistry.get(id)!;
  session.backupVideos = [
    { url: 'https://cdn.example/video-2.mkv' },
    { url: 'https://cdn.example/video-3.mkv' },
  ];
  session.backupAudios = [
    { url: 'https://cdn.example/audio-2.m4a', trackIndex: 0 },
  ];
  const audioError = Object.assign(new Error('audio 404'), { role: 'audio' });
  assert.equal(tryPromoteBackup(session, audioError, id, 1), true);
  assert.equal(session.audioUrl, 'https://cdn.example/audio-2.m4a');
  assert.equal(session.videoUrl, 'https://video.example/primary.mkv');
  assert.equal(session.backupVideos.length, 2);
  assert.equal(
    tryPromoteBackup(
      session,
      Object.assign(new Error('audio 503 again'), { role: 'audio' }),
      id,
      1
    ),
    false
  );
  assert.equal(session.audioUrl, 'https://cdn.example/audio-2.m4a');

  const videoError = Object.assign(new Error('video 404'), { role: 'video' });
  assert.equal(tryPromoteBackup(session, videoError, id, 2), true);
  assert.equal(session.videoUrl, 'https://cdn.example/video-2.mkv');
  assert.equal(session.backupVideos.length, 1);
  assert.equal(
    tryPromoteBackup(
      session,
      Object.assign(new Error('video 503 again'), { role: 'video' }),
      id,
      2
    ),
    false
  );
  assert.equal(session.videoUrl, 'https://cdn.example/video-2.mkv');
  assert.equal(session.backupVideos.length, 1);
});

it('builds distinct follow-seek cache and content keys for audio layouts', () => {
  const id = createSession(
    'https://cdn.example/video.mkv',
    'https://cdn.example/audio.m4a'
  );
  const session = muxRegistry.get(id)!;
  configureSyncIdentity(session, 'audio.m4a');
  const baseCache = buildFollowHlsCacheKey(session);
  const baseContent = followContentKey(session);
  assert.ok(baseCache);

  const secondaryVariants = [
    undefined,
    { trackIndex: 1, language: 'eng' },
    { trackIndex: 2, language: 'eng' },
    { trackIndex: 1, language: 'spa' },
    { trackIndex: 1 },
  ];
  const cacheKeys: string[] = [];
  const contentKeys: string[] = [];
  for (const secondaryAudio of secondaryVariants) {
    session.secondaryAudio = secondaryAudio;
    session.audioTranscode = undefined;
    const cache = buildFollowHlsCacheKey(session);
    assert.ok(cache);
    cacheKeys.push(cache);
    contentKeys.push(followContentKey(session));
  }
  assert.equal(new Set(cacheKeys).size, cacheKeys.length);
  assert.equal(new Set(contentKeys).size, contentKeys.length);

  const transcodeVariants = [
    undefined,
    { codec: 'aac' as const, bitrate: '192k', channels: 2 },
    { codec: 'eac3' as const, bitrate: '448k', channels: 2 },
    { codec: 'aac' as const, bitrate: '256k', channels: 2 },
    { codec: 'aac' as const, bitrate: '192k', channels: 6 },
    { codec: 'aac' as const, bitrate: '192k' },
  ];
  const transcodeCacheKeys: string[] = [];
  const transcodeContentKeys: string[] = [];
  session.secondaryAudio = undefined;
  for (const audioTranscode of transcodeVariants) {
    session.audioTranscode = audioTranscode;
    const cache = buildFollowHlsCacheKey(session);
    assert.ok(cache);
    transcodeCacheKeys.push(cache);
    transcodeContentKeys.push(followContentKey(session));
  }
  assert.equal(new Set(transcodeCacheKeys).size, transcodeCacheKeys.length);
  assert.equal(new Set(transcodeContentKeys).size, transcodeContentKeys.length);
  assert.equal(transcodeCacheKeys[0], baseCache);
  assert.equal(transcodeContentKeys[0], baseContent);
});

it('recomputes audio transcode and validates secondary audio when backup audio is promoted', () => {
  const id = createSession(
    'https://cdn.example/video.mkv',
    'https://cdn.example/audio-old.flac'
  );
  const session = muxRegistry.get(id)!;
  session.audioTrackIndex = 0;
  session.audioTranscode = { codec: 'aac', bitrate: '192k', channels: 2 };
  session.secondaryAudio = { trackIndex: 1, language: 'eng' };
  session.streamMerge = { ...presetSnapshot({}), audioTranscode: true };
  session.backupAudios = [
    {
      url: 'https://cdn.example/audio-copy.m4a',
      trackIndex: 0,
      quality: { codec: 'aac', channels: 2, copyCompatible: true },
    },
  ];
  const audioError = Object.assign(new Error('audio 404'), { role: 'audio' });
  assert.equal(tryPromoteBackup(session, audioError, id, 1), true);
  assert.equal(session.audioTranscode, undefined);
  assert.equal(session.streamMerge?.audioTranscode, false);
  assert.deepEqual(session.secondaryAudio, { trackIndex: 1, language: 'eng' });

  const collisionId = createSession(
    'https://cdn.example/video.mkv',
    'https://cdn.example/audio-old.m4a'
  );
  const collision = muxRegistry.get(collisionId)!;
  collision.audioTrackIndex = 0;
  collision.secondaryAudio = { trackIndex: 1, language: 'eng' };
  collision.streamMerge = { ...presetSnapshot({}), audioTranscode: false };
  collision.backupAudios = [
    {
      url: 'https://cdn.example/video.mkv?token=rotated',
      trackIndex: 1,
      quality: { codec: 'flac', channels: 6, copyCompatible: false },
    },
  ];
  assert.equal(
    tryPromoteBackup(
      collision,
      Object.assign(new Error('audio 404'), { role: 'audio' }),
      collisionId,
      1
    ),
    true
  );
  assert.deepEqual(collision.audioTranscode, {
    codec: 'eac3',
    bitrate: '448k',
    channels: 6,
  });
  assert.equal(collision.streamMerge?.audioTranscode, true);
  assert.equal(collision.audioTrackIndex, 1);
  assert.equal(collision.audioUrl, 'https://cdn.example/video.mkv?token=rotated');
  assert.equal(collision.secondaryAudio, undefined);
});

it('clears secondary audio when the winning video is promoted', () => {
  const id = createSession(
    'https://cdn.example/video-old.mkv',
    'https://cdn.example/audio.m4a'
  );
  const session = muxRegistry.get(id)!;
  session.secondaryAudio = { trackIndex: 1, language: 'eng' };
  session.backupVideos = [
    { url: 'https://cdn.example/video-backup.mkv' },
  ];
  assert.equal(
    tryPromoteBackup(
      session,
      Object.assign(new Error('video 404'), { role: 'video' }),
      id,
      1
    ),
    true
  );
  assert.equal(session.videoUrl, 'https://cdn.example/video-backup.mkv');
  assert.equal(session.secondaryAudio, undefined);
});

it('accounts for secondary audio transcode across backup promotions', () => {
  // Backup primary donor is copy-compatible, but the original-language
  // secondary track still needs transcode: the guard must stay charged.
  const audioId = createSession(
    'https://cdn.example/video.mkv',
    'https://cdn.example/audio-old.flac'
  );
  const audioSession = muxRegistry.get(audioId)!;
  audioSession.audioTrackIndex = 0;
  audioSession.streamMerge = { ...presetSnapshot({}), audioTranscode: true };
  audioSession.secondaryAudio = {
    trackIndex: 1,
    language: 'eng',
    transcode: { codec: 'eac3', bitrate: '448k', channels: 6 },
  };
  audioSession.backupAudios = [
    {
      url: 'https://cdn.example/audio-copy.m4a',
      trackIndex: 0,
      quality: { codec: 'aac', channels: 2, copyCompatible: true },
    },
  ];
  assert.equal(
    tryPromoteBackup(
      audioSession,
      Object.assign(new Error('audio 404'), { role: 'audio' }),
      audioId,
      1
    ),
    true
  );
  assert.equal(audioSession.audioTranscode, undefined);
  assert.ok(audioSession.secondaryAudio?.transcode);
  assert.equal(audioSession.streamMerge?.audioTranscode, true);
  assert.equal(sessionUsesAudioTranscode(audioSession), true);

  // Promoting a video drops the old video's secondary track; with no primary
  // transcode left, the guard charge must clear too.
  const videoId = createSession(
    'https://cdn.example/video-old.mkv',
    'https://cdn.example/audio.m4a'
  );
  const videoSession = muxRegistry.get(videoId)!;
  videoSession.streamMerge = { ...presetSnapshot({}), audioTranscode: true };
  videoSession.secondaryAudio = {
    trackIndex: 1,
    language: 'eng',
    transcode: { codec: 'aac', bitrate: '192k', channels: 2 },
  };
  videoSession.backupVideos = [
    { url: 'https://cdn.example/video-backup.mkv' },
  ];
  assert.equal(
    tryPromoteBackup(
      videoSession,
      Object.assign(new Error('video 404'), { role: 'video' }),
      videoId,
      1
    ),
    true
  );
  assert.equal(videoSession.secondaryAudio, undefined);
  assert.equal(videoSession.streamMerge?.audioTranscode, false);
  assert.equal(sessionUsesAudioTranscode(videoSession), false);

  // If the primary audio donor still needs transcode after video promotion,
  // the charge remains.
  const bothId = createSession(
    'https://cdn.example/video-old2.mkv',
    'https://cdn.example/audio-old2.flac'
  );
  const bothSession = muxRegistry.get(bothId)!;
  bothSession.audioTranscode = {
    codec: 'eac3',
    bitrate: '448k',
    channels: 6,
  };
  bothSession.streamMerge = { ...presetSnapshot({}), audioTranscode: true };
  bothSession.secondaryAudio = {
    trackIndex: 1,
    language: 'eng',
    transcode: { codec: 'aac', bitrate: '192k', channels: 2 },
  };
  bothSession.backupVideos = [{ url: 'https://cdn.example/video-backup2.mkv' }];
  assert.equal(
    tryPromoteBackup(
      bothSession,
      Object.assign(new Error('video 404'), { role: 'video' }),
      bothId,
      1
    ),
    true
  );
  assert.equal(bothSession.secondaryAudio, undefined);
  assert.equal(bothSession.streamMerge?.audioTranscode, true);
  assert.equal(sessionUsesAudioTranscode(bothSession), true);

  // The lease helper sees a secondary-only transcode even without a primary
  // transcode plan or preset snapshot.
  assert.equal(
    sessionUsesAudioTranscode({
      audioTranscode: undefined,
      secondaryAudio: {
        trackIndex: 1,
        transcode: { codec: 'eac3', bitrate: '448k', channels: 6 },
      },
    }),
    true
  );
  assert.equal(sessionUsesAudioTranscode({ audioTranscode: undefined }), false);
});

it('walks the whole audio backup queue on sync-incompatible donors only', async () => {
  const { MUX_SYNC_INCOMPATIBLE_CODE } = await import('@aiostreams/core');
  const id = createSession(
    'https://video.example/primary.mkv',
    'https://audio.example/primary.m4a'
  );
  const session = muxRegistry.get(id)!;
  session.backupAudios = [
    { url: 'https://cdn.example/audio-2.m4a', trackIndex: 0, filename: 'd2.mkv' },
    { url: 'https://cdn.example/audio-3.m4a', trackIndex: 1, filename: 'd3.mkv' },
  ];
  session.audioFilename = 'd1.mkv';
  const incompatible = Object.assign(
    new Error('audio donor cut is incompatible with the video timeline'),
    { role: 'audio', code: MUX_SYNC_INCOMPATIBLE_CODE }
  );
  assert.equal(tryPromoteBackup(session, incompatible, id, 0), true);
  assert.equal(session.audioUrl, 'https://cdn.example/audio-2.m4a');
  assert.equal(session.audioFilename, 'd2.mkv');
  assert.equal(tryPromoteBackup(session, incompatible, id, 0), true);
  assert.equal(session.audioUrl, 'https://cdn.example/audio-3.m4a');
  assert.equal(session.audioFilename, 'd3.mkv');
  assert.equal(session.audioTrackIndex, 1);
  assert.equal(session.backupAudios?.length, 0);
  assert.equal(
    tryPromoteBackup(session, incompatible, id, 0),
    false,
    'an exhausted queue must fail instead of looping'
  );

  // Ordinary audio errors keep the one-promotion-per-role guard.
  const otherId = createSession(
    'https://video.example/primary.mkv',
    'https://audio.example/primary.m4a'
  );
  const other = muxRegistry.get(otherId)!;
  other.backupAudios = [
    { url: 'https://cdn.example/audio-2.m4a', trackIndex: 0 },
    { url: 'https://cdn.example/audio-3.m4a', trackIndex: 0 },
  ];
  const transient = Object.assign(new Error('audio 503'), { role: 'audio' });
  assert.equal(tryPromoteBackup(other, transient, otherId, 0), true);
  assert.equal(tryPromoteBackup(other, transient, otherId, 0), false);
  assert.equal(other.backupAudios?.length, 1);
});

it('never promotes or consumes backups on abort/disconnect errors', () => {
  const id = createSession(
    'https://video.example/primary.mkv',
    'https://audio.example/primary.m4a'
  );
  const session = muxRegistry.get(id)!;
  session.backupVideos = [{ url: 'https://cdn.example/video-2.mkv' }];
  session.backupAudios = [
    { url: 'https://cdn.example/audio-2.m4a', trackIndex: 0 },
  ];
  const aborts = [
    Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      role: 'video',
    }),
    Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
      role: 'audio',
    }),
    new DOMException('The operation was aborted', 'AbortError'),
  ];
  for (const error of aborts) {
    assert.equal(tryPromoteBackup(session, error, id, 0), false);
  }
  assert.equal(session.videoUrl, 'https://video.example/primary.mkv');
  assert.equal(session.audioUrl, 'https://audio.example/primary.m4a');
  assert.equal(session.backupVideos.length, 1);
  assert.equal(session.backupAudios.length, 1);
});

it('uses only an explicit final URL host for legacy role-less promotion', () => {
  const id = createSession(
    'https://cdn.example/final-video.mkv',
    'https://audio.example/audio.m4a'
  );
  const session = muxRegistry.get(id)!;
  session.backupVideos = [{ url: 'https://cdn.example/backup-video.mkv' }];
  session.backupAudios = [
    { url: 'https://audio.example/backup-audio.m4a', trackIndex: 0 },
  ];
  // Message mentions the session video host, but without an explicit final URL
  // property the legacy heuristic must not promote anything.
  const noFinal = new Error(
    'no ranged reads from video.example (206): invalid Content-Range'
  );
  assert.equal(tryPromoteBackup(session, noFinal, id, 0), false);
  assert.equal(session.videoUrl, 'https://cdn.example/final-video.mkv');
  assert.equal(session.backupVideos.length, 1);

  const withFinal = Object.assign(
    new Error('no ranged reads from video.example (404)'),
    { resolvedUrl: 'https://cdn.example/redirected-video.mkv' }
  );
  assert.equal(tryPromoteBackup(session, withFinal, id, 0), true);
  assert.equal(session.videoUrl, 'https://cdn.example/backup-video.mkv');
  assert.equal(session.audioUrl, 'https://audio.example/audio.m4a');
  assert.equal(session.backupAudios.length, 1);
});

it('reuses the stateless index by content identity across signed URLs and expires it by TTL', async () => {
  const previousTtl = process.env.MUX_STATELESS_INDEX_TTL_MS;
  process.env.MUX_STATELESS_INDEX_TTL_MS = '400';
  try {
    const path = '/video.mp4';
    const firstId = createVideoOnlySession(
      rangedOrigin.url(`${path}?token=one&sig=aaa`)
    );
    const before = countRequests(rangedOrigin, path);
    const first = await fetch(`${baseUrl}/${firstId}/index.m3u8`);
    assert.equal(first.status, 200);
    assert.match(await first.text(), /#EXT-X-ENDLIST/);
    const afterFirst = countRequests(rangedOrigin, path);
    assert.ok(afterFirst > before, 'first playlist must index the origin');

    const secondId = createVideoOnlySession(
      rangedOrigin.url(`${path}?token=two&sig=bbb`)
    );
    const second = await fetch(`${baseUrl}/${secondId}/index.m3u8`);
    assert.equal(second.status, 200);
    assert.match(await second.text(), /#EXT-X-ENDLIST/);
    assert.equal(
      countRequests(rangedOrigin, path),
      afterFirst,
      'a session with the same content identity must reuse the index'
    );

    await new Promise((resolve) => setTimeout(resolve, 500));
    const thirdId = createVideoOnlySession(
      rangedOrigin.url(`${path}?token=three&sig=ccc`)
    );
    const third = await fetch(`${baseUrl}/${thirdId}/index.m3u8`);
    assert.equal(third.status, 200);
    assert.match(await third.text(), /#EXT-X-ENDLIST/);
    assert.ok(
      countRequests(rangedOrigin, path) > afterFirst,
      'an expired index must be rebuilt'
    );
  } finally {
    if (previousTtl === undefined)
      delete process.env.MUX_STATELESS_INDEX_TTL_MS;
    else process.env.MUX_STATELESS_INDEX_TTL_MS = previousTtl;
  }
});

it('keeps stateless indexing single-flight when the first client aborts', async () => {
  const pad = Buffer.alloc(17 * 1024 * 1024);
  const body = Buffer.concat([readFileSync(join(root, 'video.mp4')), pad]);
  let probes = 0;
  let requests = 0;
  const slow = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== '/slow.mp4') {
      res.writeHead(404).end();
      return;
    }
    requests++;
    const range = String(req.headers.range ?? '');
    if (range === 'bytes=0-0') probes++;
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = match ? Number(match[1]) : 0;
    const end = match?.[2]
      ? Math.min(body.length - 1, Number(match[2]))
      : body.length - 1;
    setTimeout(() => {
      if (res.destroyed) return;
      if (!match) {
        res
          .writeHead(200, {
            'content-type': 'video/x-matroska',
            'content-length': String(body.length),
            'accept-ranges': 'bytes',
          })
          .end(body);
        return;
      }
      res
        .writeHead(206, {
          'content-type': 'video/x-matroska',
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${body.length}`,
          'accept-ranges': 'bytes',
        })
        .end(body.subarray(start, end + 1));
    }, 60);
  });
  await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
  const slowBase = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
  const controller = new AbortController();
  try {
    const firstId = createVideoOnlySession(`${slowBase}/slow.mp4?token=one`);
    const first = fetch(`${baseUrl}/${firstId}/index.m3u8`, {
      signal: controller.signal,
    }).catch(() => null);
    await waitUntil(() => requests > 0);
    controller.abort();
    await first;

    const secondId = createVideoOnlySession(`${slowBase}/slow.mp4?token=two`);
    const second = await fetch(`${baseUrl}/${secondId}/index.m3u8`);
    assert.equal(second.status, 200);
    assert.match(await second.text(), /#EXT-X-ENDLIST/);
    assert.equal(
      probes,
      1,
      'aborting the first client must not restart indexing'
    );
  } finally {
    slow.closeAllConnections();
    await new Promise<void>((resolve) => slow.close(() => resolve()));
  }
});

it(
  'idle-closes follow-seek sessions and reopens deferred on a direct segment',
  { timeout: 120_000 },
  async () => {
    await closeAllHlsSessions();
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    await playlist.text();
    assert.equal(activeHlsFollowSessionCount(), 1);
    await sleep(30);

    // A fresh activity timestamp survives a short idle sweep.
    await sweepIdleHlsSessions(Date.now() + 10_000);
    assert.equal(activeHlsFollowSessionCount(), 1);

    // Past the idle window the worker/session is closed and released.
    await sweepIdleHlsSessions(Date.now() + 120_000);
    assert.equal(activeHlsFollowSessionCount(), 0);

    // A follow-seek session known for this mux id reopens on a direct segment
    // request with deferred background so it starts at the requested index.
    const segment = await fetch(`${baseUrl}/${id}/segment/1.ts`);
    assert.equal(segment.status, 200);
    assert.ok((await segment.arrayBuffer()).byteLength > 0);
    assert.equal(
      activeHlsFollowSessionCount(),
      1,
      'known mux session must reopen follow-seek on segment request'
    );
    const playlistAgain = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlistAgain.status, 200);
    await playlistAgain.text();
    await closeAllHlsSessions();
  }
);

it(
  'returns retryable 504 when the selection wait expires and keeps work for retry',
  { timeout: 120_000 },
  async (t) => {
    const previous = process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS;
    process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS = '150';
    t.after(() => {
      if (previous === undefined)
        delete process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS;
      else process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS = previous;
    });
    let release!: (pair: MuxPair | null) => void;
    const pending = new Promise<MuxPair | null>((resolve) => {
      release = resolve;
    });
    const id = muxRegistry.createPending(pending, true);
    const first = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(first.status, 504);
    assert.equal(first.headers.get('retry-after'), '1');
    assert.match(first.headers.get('cache-control') ?? '', /no-store/);
    const body = (await first.json()) as {
      retryable?: boolean;
      error?: string;
    };
    assert.equal(body.retryable, true);
    assert.match(body.error ?? '', /still running|retry/i);

    // The request wait expired, not the selection: releasing the pair now
    // fills the same pending session for the next click.
    release({
      video: { url: rangedOrigin.url('/video.mp4'), filename: 'video.mp4' },
      audio: { url: rangedOrigin.url('/audio.m4a'), filename: 'audio.m4a' },
      audioTrackIndex: 0,
    } as MuxPair);
    await waitUntil(() => !!muxRegistry.peek(id)?.videoUrl);
    const second = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(second.status, 200);
    await second.text();
    await closeAllHlsSessions();
  }
);

it(
  'reports the configured selection deadline in seconds on deadline_exceeded',
  { timeout: 120_000 },
  async (t) => {
    const previous = process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS;
    process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS = '2000';
    t.after(() => {
      if (previous === undefined)
        delete process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS;
      else process.env.STREAM_MERGE_SELECTION_TIMEOUT_MS = previous;
    });
    const id = muxRegistry.createPending(async () => {
      throw new Error('deadline_exceeded');
    }, true);
    const response = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(response.status, 504);
    const body = (await response.json()) as {
      retryable?: boolean;
      error?: string;
    };
    assert.equal(body.retryable, true);
    assert.match(body.error ?? '', /2 second deadline/);
    assert.doesNotMatch(body.error ?? '', /45 second/);
  }
);

it(
  'cancels an in-flight follow-seek open when all HLS sessions close',
  { timeout: 120_000 },
  async () => {
    await closeAllHlsSessions();
    const id = createSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const responsePromise = fetch(`${baseUrl}/${id}/index.m3u8`);
    await waitUntil(() => activeHlsFollowOpeningCount() > 0);
    await closeAllHlsSessions();
    assert.equal(activeHlsFollowOpeningCount(), 0);
    const response = await responsePromise;
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(
      activeHlsFollowSessionCount(),
      0,
      'a closed in-flight open must not leave a live follow session'
    );
    await closeAllHlsSessions();
  }
);

it(
  'idle sweeper never renews the HLS registry TTL',
  { timeout: 120_000 },
  async (t) => {
    const baseNow = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: baseNow });
    t.after(() => t.mock.timers.reset());
    await closeAllHlsSessions();
    const id = createHlsPendingSession(
      rangedOrigin.url('/video.mp4'),
      rangedOrigin.url('/audio.m4a')
    );
    const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(playlist.status, 200);
    await playlist.text();
    assert.equal(activeHlsFollowSessionCount(), 1);

    for (let step = 0; step < 2; step++) {
      t.mock.timers.tick(2 * 60 * 60 * 1000);
      // Activity clock stays near the start, so only registry TTL could close it.
      await sweepIdleHlsSessions(baseNow);
      assert.equal(
        activeHlsFollowSessionCount(),
        1,
        'sweeper must not close or renew before the 6h TTL'
      );
    }
    t.mock.timers.tick(2 * 60 * 60 * 1000 + 1000);
    await sweepIdleHlsSessions(baseNow + 1000);
    assert.equal(
      activeHlsFollowSessionCount(),
      0,
      'sweeper must observe the fixed TTL instead of renewing it'
    );
    const expired = await fetch(`${baseUrl}/${id}/index.m3u8`);
    assert.equal(expired.status, 404);
  }
);

it('raises the background readrate only for best-of-both sessions', () => {
  const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
  const previousRate = process.env.MUX_HLS_BACKGROUND_READRATE;
  try {
    process.env.STREAM_MERGE_BEST_OF_BOTH = '0';
    delete process.env.MUX_HLS_BACKGROUND_READRATE;
    assert.equal(hlsFollowBackgroundReadRate(), 1.5);

    delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    assert.equal(hlsFollowBackgroundReadRate(), 4);

    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    assert.equal(hlsFollowBackgroundReadRate(), 4);

    process.env.MUX_HLS_BACKGROUND_READRATE = '2.5';
    assert.equal(hlsFollowBackgroundReadRate(), 2.5);

    process.env.MUX_HLS_BACKGROUND_READRATE = '9';
    assert.equal(hlsFollowBackgroundReadRate(), 4);

    process.env.STREAM_MERGE_BEST_OF_BOTH = 'false';
    delete process.env.MUX_HLS_BACKGROUND_READRATE;
    assert.equal(hlsFollowBackgroundReadRate(), 1.5);
  } finally {
    if (previousFlag === undefined)
      delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    if (previousRate === undefined)
      delete process.env.MUX_HLS_BACKGROUND_READRATE;
    else process.env.MUX_HLS_BACKGROUND_READRATE = previousRate;
  }
});

it('uses the long first-open sync wait only for best-of-both sessions', () => {
  const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
  const previousWait = process.env.MUX_HLS_SYNC_WAIT_MS;
  try {
    process.env.STREAM_MERGE_BEST_OF_BOTH = '0';
    delete process.env.MUX_HLS_SYNC_WAIT_MS;
    assert.equal(hlsFirstPlaySyncWaitMs(), undefined);

    delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    assert.equal(hlsFirstPlaySyncWaitMs(), 14_000);

    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    assert.equal(hlsFirstPlaySyncWaitMs(), 14_000);

    process.env.MUX_HLS_SYNC_WAIT_MS = '4000';
    assert.equal(hlsFirstPlaySyncWaitMs(), 4_000);

    process.env.MUX_HLS_SYNC_WAIT_MS = '0';
    assert.equal(hlsFirstPlaySyncWaitMs(), undefined);

    process.env.MUX_HLS_SYNC_WAIT_MS = '999999';
    assert.equal(hlsFirstPlaySyncWaitMs(), 14_000);

    process.env.MUX_HLS_SYNC_WAIT_MS = 'abc';
    assert.equal(hlsFirstPlaySyncWaitMs(), 14_000);

    process.env.STREAM_MERGE_BEST_OF_BOTH = 'false';
    delete process.env.MUX_HLS_SYNC_WAIT_MS;
    assert.equal(hlsFirstPlaySyncWaitMs(), undefined);
  } finally {
    if (previousFlag === undefined)
      delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    if (previousWait === undefined) delete process.env.MUX_HLS_SYNC_WAIT_MS;
    else process.env.MUX_HLS_SYNC_WAIT_MS = previousWait;
  }
});

const TEST_SERVER_HLS = {
  syncWaitMs: undefined as number | undefined,
  prefetch: false,
  prefetchAhead: 1,
  backgroundSeconds: 180,
  backgroundReadRate: 1.5,
  idleCloseMs: 20_000,
  cacheMaxBytes: 5 * 1024 ** 3,
};

function presetSnapshot(
  raw: Record<string, unknown>,
  server = TEST_SERVER_HLS
): StreamMergeSessionSnapshot {
  const config = StreamMergeSchema.parse({
    presets: [
      {
        id: 'pt',
        name: 'Portuguese',
        enabled: true,
        mode: 'hls',
        filters: {},
        hls: { profile: 'default' },
        ...raw,
      },
    ],
  });
  assert.ok(config);
  const preset: StreamMergePreset = config.presets[0]!;
  return {
    presetId: preset.id,
    presetName: preset.name,
    presetIndex: 0,
    addonName: `AIOMux · ${preset.name}`,
    onlyMerged: false,
    pinToTop: false,
    preset,
    hls: resolveStreamMergeHlsConfig(preset.hls, server),
  };
}

function pairForOrigin(): MuxPair {
  return {
    video: { url: rangedOrigin.url('/video.mp4'), filename: 'video.mp4' },
    audio: { url: rangedOrigin.url('/audio.m4a'), filename: 'audio.m4a' },
    audioTrackIndex: 0,
  } as MuxPair;
}

it('keeps legacy follow-seek tuning for sessions without a preset snapshot', () => {
  const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
  const previousWait = process.env.MUX_HLS_SYNC_WAIT_MS;
  try {
    process.env.STREAM_MERGE_BEST_OF_BOTH = '0';
    delete process.env.MUX_HLS_SYNC_WAIT_MS;
    const tuning = followSeekTuningForSession({});
    assert.equal(tuning.firstPlaySyncWaitMs, undefined);
    assert.equal(tuning.prefetch, false);
    assert.equal(tuning.prefetchAhead, 1);
    assert.equal(tuning.background, true);
    assert.equal(tuning.backgroundSeconds, 180);
    assert.equal(tuning.backgroundReadRate, 1.5);
    assert.equal(tuning.cacheMaxBytes, 5 * 1024 ** 3);
  } finally {
    if (previousFlag === undefined)
      delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    if (previousWait === undefined) delete process.env.MUX_HLS_SYNC_WAIT_MS;
    else process.env.MUX_HLS_SYNC_WAIT_MS = previousWait;
  }
});

it('uses a preset snapshot HLS tuning ahead of process env', () => {
  const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
  const previousWait = process.env.MUX_HLS_SYNC_WAIT_MS;
  try {
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    process.env.MUX_HLS_SYNC_WAIT_MS = '14000';
    const snapshot = presetSnapshot(
      {
        hls: {
          profile: 'custom',
          custom: {
            syncWaitSec: 9,
            prefetch: false,
            prefetchAhead: 4,
            background: false,
            backgroundSeconds: 60,
            backgroundReadRate: 1.5,
            idleCloseSec: 10,
            cacheMb: 512,
          },
        },
      },
      {
        syncWaitMs: 14_000,
        prefetch: true,
        prefetchAhead: 3,
        backgroundSeconds: 300,
        backgroundReadRate: 4,
        idleCloseMs: 60_000,
        cacheMaxBytes: 5 * 1024 ** 3,
      }
    );
    assert.deepEqual(followSeekTuningForSession({ streamMerge: snapshot }), {
      firstPlaySyncWaitMs: 9_000,
      cacheMaxBytes: 512 * 1024 * 1024,
      prefetch: false,
      prefetchAhead: 4,
      background: false,
      backgroundSeconds: 60,
      backgroundReadRate: 1.5,
    });
  } finally {
    if (previousFlag === undefined)
      delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    if (previousWait === undefined) delete process.env.MUX_HLS_SYNC_WAIT_MS;
    else process.env.MUX_HLS_SYNC_WAIT_MS = previousWait;
  }
});

it('does not let an undefined snapshot sync wait inherit the env default', () => {
  const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
  const previousWait = process.env.MUX_HLS_SYNC_WAIT_MS;
  try {
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    process.env.MUX_HLS_SYNC_WAIT_MS = '13000';
    const snapshot = presetSnapshot({ hls: { profile: 'default' } });
    assert.equal(snapshot.hls.syncWaitMs, undefined);
    assert.equal(
      followSeekTuningForSession({ streamMerge: snapshot }).firstPlaySyncWaitMs,
      undefined
    );
    assert.equal(hlsFirstPlaySyncWaitMs(), 13_000);
  } finally {
    if (previousFlag === undefined)
      delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    if (previousWait === undefined) delete process.env.MUX_HLS_SYNC_WAIT_MS;
    else process.env.MUX_HLS_SYNC_WAIT_MS = previousWait;
  }
});

it(
  'idle-closes each follow-seek session using its own preset idle close',
  { timeout: 120_000 },
  async () => {
    await closeAllHlsSessions();
    const short = muxRegistry.createPending(
      Promise.resolve(pairForOrigin()),
      true,
      presetSnapshot({
        id: 'short',
        name: 'Short',
        hls: { profile: 'custom', custom: { idleCloseSec: 10 } },
      })
    );
    const long = muxRegistry.createPending(
      Promise.resolve(pairForOrigin()),
      true,
      presetSnapshot({
        id: 'long',
        name: 'Long',
        hls: { profile: 'custom', custom: { idleCloseSec: 120 } },
      })
    );
    for (const id of [short, long]) {
      const playlist = await fetch(`${baseUrl}/${id}/index.m3u8`);
      assert.equal(playlist.status, 200);
      await playlist.text();
    }
    assert.equal(activeHlsFollowSessionCount(), 2);
    await sleep(30);
    await sweepIdleHlsSessions(Date.now() + 15_000);
    assert.equal(
      activeHlsFollowSessionCount(),
      1,
      'only the 10s session closes at +15s'
    );
    await sweepIdleHlsSessions(Date.now() + 130_000);
    assert.equal(
      activeHlsFollowSessionCount(),
      0,
      'the 120s session closes past its own idle window'
    );
    await closeAllHlsSessions();
  }
);

it('returns 404 JSON for missing or expired mux sessions', async () => {
  const res = await fetch(`${baseUrl}/does-not-exist/index.m3u8`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), {
    error: 'Mux session not found or expired',
  });
});

it(
  'does not double-count ?warm=1 request lease when playback promotes during waitForWarmOpen',
  { timeout: 60_000 },
  async (t) => {
    const { capacityGuard, resetCapacityGuardForTesting } = await import(
      '@aiostreams/core'
    );
    const prevGuard = process.env.AIOMUX_GUARD_ENABLED;
    t.after(async () => {
      if (prevGuard === undefined) delete process.env.AIOMUX_GUARD_ENABLED;
      else process.env.AIOMUX_GUARD_ENABLED = prevGuard;
      resetCapacityGuardForTesting();
      await closeAllHlsSessions();
    });
    process.env.AIOMUX_GUARD_ENABLED = '1';
    capacityGuard.setNowForTesting(5_000_000);
    // Tight CPU budget: fits 1 balanced lease (1.2 + 0.22 = 1.42 <= 1.6), rejects 2 (1.64 > 1.6).
    capacityGuard.setProbeForTesting({
      ts: 1_000_000,
      source: 'cgroup-v1',
      cpuCores: 2,
      cpuUsageCores: 1.2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryUsedBytes: 1 * 1024 ** 3,
      memoryCacheBytes: 512 * 1024 ** 2,
      memoryAvailableBytes: 11 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskTotalBytes: 97 * 1024 ** 3,
      diskFreeBytes: 56 * 1024 ** 3,
      bandwidthMbps: null,
      ffmpegAvailable: true,
      oomKillCount: 0,
      recentOom: false,
      oomCounterStatus: 'available',
      oomDetectedAt: null,
      oomCooldownMs: 10 * 60 * 1000,
    });
    const id = muxRegistry.createPending(
      Promise.resolve(pairForOrigin()),
      true,
      presetSnapshot({
        id: 'balanced-warm',
        name: 'Balanced',
        hls: { profile: 'balanced' },
      })
    );
    const [warmRes, playerRes] = await Promise.all([
      fetch(`${baseUrl}/${id}/index.m3u8?warm=1`),
      sleep(5).then(() => fetch(`${baseUrl}/${id}/index.m3u8`)),
    ]);
    assert.equal(warmRes.status, 204);
    assert.equal(playerRes.status, 200);
    assert.match(await playerRes.text(), /#EXTM3U/);
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 1);
  }
);

it('rate-limits /mux requests with 429 when enabled', async (t) => {
  const { resetMuxRateLimitForTesting } = await import('./mux.js');
  const prevTest = process.env.MUX_RATE_LIMIT_TEST;
  const prevMax = process.env.MUX_RATE_LIMIT_MAX;
  t.after(() => {
    if (prevTest === undefined) delete process.env.MUX_RATE_LIMIT_TEST;
    else process.env.MUX_RATE_LIMIT_TEST = prevTest;
    if (prevMax === undefined) delete process.env.MUX_RATE_LIMIT_MAX;
    else process.env.MUX_RATE_LIMIT_MAX = prevMax;
    resetMuxRateLimitForTesting();
  });
  process.env.MUX_RATE_LIMIT_TEST = '1';
  process.env.MUX_RATE_LIMIT_MAX = '2';
  resetMuxRateLimitForTesting();

  const r1 = await fetch(`${baseUrl}/does-not-exist-1/index.m3u8`);
  const r2 = await fetch(`${baseUrl}/does-not-exist-2/index.m3u8`);
  const r3 = await fetch(`${baseUrl}/does-not-exist-3/index.m3u8`);
  assert.equal(r1.status, 404);
  assert.equal(r2.status, 404);
  assert.equal(r3.status, 429);
  assert.ok(Number(r3.headers.get('retry-after')) >= 1);
  const body = (await r3.json()) as { code?: string; retryable?: boolean };
  assert.equal(body.code, 'RATE_LIMITED');
  assert.equal(body.retryable, true);
});
