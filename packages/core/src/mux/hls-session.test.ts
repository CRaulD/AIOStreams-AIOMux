import { after, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backgroundInputPacingArgs,
  buildReleaseSyncCacheKey,
  capBackgroundWindowLastIndex,
  cacheKey,
  createHlsSession,
  hlsMetadataWriteCount,
  muxHlsBackground,
  muxHlsBackgroundSeconds,
  muxHlsPrefetchAhead,
  readPersistedSyncOffset,
  withAutoSyncSlot,
  writePersistedSyncOffset,
  type HlsSession,
  type HlsSessionOptions,
} from './hls-session.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { setLogLevel } from '../logging/logger.js';

const TOKEN = 'top-secret-token';
const AUTH_A = 'user-a-secret';
const AUTH_B = 'user-b-secret';
const BEARERS = new Set([AUTH_A, AUTH_B]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAVE_FFMPEG = hasBinary('ffmpeg') && hasBinary('ffprobe');

async function captureLogsDuring<T>(
  run: () => Promise<T>
): Promise<{ result: T; lines: Record<string, unknown>[] }> {
  const previous = process.env.LOG_LEVEL;
  setLogLevel('info');
  const lines: Record<string, unknown>[] = [];
  const onLine = ({ line }: { line: string }) => {
    try {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // ignore non-JSON lines
    }
  };
  logRingBuffer.bus.on('line', onLine);
  try {
    const result = await run();
    await new Promise<void>((resolve) => setImmediate(resolve));
    return { result, lines };
  } finally {
    logRingBuffer.bus.removeListener('line', onLine);
    setLogLevel(previous ?? 'error');
  }
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition timed out');
    await sleep(20);
  }
}

interface Origin {
  url: (path: string) => string;
  token: string;
  failNextVideoRange: () => void;
  holdNextVideoRange: () => void;
  held: () => number;
  releaseHeld: () => void;
  delayVideoRange: (ms: number) => void;
  holdVideoRanges: () => void;
  heldVideoRanges: () => number;
  releaseVideoRanges: (fail?: boolean) => void;
  close: () => Promise<void>;
}

async function startOrigin(bodies: Map<string, Buffer>): Promise<Origin> {
  let failNextCount = 0;
  let failAll = false;
  let holdNext = false;
  let delayMs = 0;
  let holdAll = false;
  let failHeld = false;
  const waiting: Array<() => void> = [];
  const heldAll: Array<() => void> = [];
  const server: Server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const authorized = req.headers['x-token'] === TOKEN || (bearer !== undefined && BEARERS.has(bearer.trim()));
    if (!authorized) {
      res.writeHead(403).end();
      return;
    }
    const body = bodies.get(pathname);
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'accept-ranges': 'bytes',
        'content-length': String(body.length),
      }).end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
    const start = match ? Number(match[1]) : -1;
    const end = match ? Number(match[2]) : -1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= body.length) {
      res.writeHead(416, { 'content-range': `bytes */${body.length}` }).end();
      return;
    }
    const serve = async () => {
      res.writeHead(206, {
        'accept-ranges': 'bytes',
        'content-length': String(end - start + 1),
        'content-range': `bytes ${start}-${end}/${body.length}`,
      });
      res.end(body.subarray(start, end + 1));
    };
    if (pathname.startsWith('/video')) {
      if (delayMs > 0) await sleep(delayMs);
      if (holdAll) {
        heldAll.push(() => {
          if (res.destroyed) return;
          if (failHeld || failAll || failNextCount > 0) {
            if (!failAll && failNextCount > 0) failNextCount--;
            res.writeHead(403).end();
            return;
          }
          serve();
        });
        return;
      }
      if (failAll || failNextCount > 0) {
        if (!failAll && failNextCount > 0) failNextCount--;
        res.writeHead(403).end();
        return;
      }
      if (holdNext) {
        holdNext = false;
        waiting.push(serve);
        return;
      }
    }
    serve();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    token: TOKEN,
    failNextVideoRange: (n = 3) => { failNextCount = n; },
    holdNextVideoRange: () => { holdNext = true; },
    held: () => waiting.length,
    releaseHeld: () => {
      while (waiting.length) waiting.shift()?.();
    },
    delayVideoRange: (ms) => { delayMs = ms; },
    holdVideoRanges: () => { holdAll = true; },
    heldVideoRanges: () => heldAll.length,
    releaseVideoRanges: (fail = false) => {
      holdAll = false;
      failHeld = fail;
      failAll = fail;
      if (!fail) failNextCount = 0;
      while (heldAll.length) heldAll.shift()?.();
      failHeld = false;
    },
    close: async () => {
      failAll = false;
      failNextCount = 0;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function jsonProbe(args: string[]): Record<string, unknown> {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', ...args], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  ) as Record<string, unknown>;
}

interface SegmentProbe {
  duration: number;
  videoCodec: string;
  audioCodec: string;
  videoStart: number;
  audioStart: number;
  keyframe: boolean;
}

function probeSegment(file: string): SegmentProbe {
  const meta = jsonProbe(['-show_streams', '-show_format', file]);
  const streams = meta.streams as {
    codec_type: string;
    codec_name: string;
  }[];
  const video = streams.filter((s) => s.codec_type === 'video');
  const audio = streams.filter((s) => s.codec_type === 'audio');
  assert.equal(video.length, 1, `${file}: expected one video stream`);
  assert.equal(audio.length, 1, `${file}: expected one audio stream`);
  const first = (stream: string) => {
    const data = jsonProbe([
      '-select_streams', stream,
      '-show_packets', '-read_intervals', '%+#1',
      '-show_entries', 'packet=pts_time,flags', file,
    ]);
    return data.packets as { pts_time: string; flags: string }[];
  };
  const v = first('v:0')[0];
  const a = first('a:0')[0];
  assert.ok(v && a, `${file}: missing first packets`);
  return {
    duration: Number((meta.format as { duration: string }).duration),
    videoCodec: video[0].codec_name,
    audioCodec: audio[0].codec_name,
    videoStart: Number(v.pts_time),
    audioStart: Number(a.pts_time),
    keyframe: (v.flags ?? '').includes('K'),
  };
}

/** Uses the controller's canonical key so tests can inspect cache dirs. */
function keyOf(options: HlsSessionOptions): string {
  return cacheKey(
    options,
    { ...options.headers, ...options.videoHeaders },
    { ...options.headers, ...options.audioHeaders }
  );
}

let dir: string;
let origin: Origin;
let fixtureDuration = 0;
let cacheIndex = 0;

function newCacheRoot(): string {
  cacheIndex++;
  const root = join(dir, `cache-${cacheIndex}`);
  mkdirSync(root, { recursive: true });
  return root;
}

function optionsFor(cacheRoot: string, overrides: Partial<HlsSessionOptions> = {}): HlsSessionOptions {
  return {
    videoUrl: origin.url('/video.mp4'),
    audioUrl: origin.url('/audio.mp4'),
    headers: { 'x-token': TOKEN },
    audioTrackIndex: 0,
    cacheRoot,
    cacheMaxBytes: 128 * 1024 * 1024,
    prefetch: false,
    readTimeoutMs: 15_000,
    jobTimeoutMs: 60_000,
    ...overrides,
  };
}

/** Eight ~5s segments so a seek can still have a following segment in its window. */
function longOptionsFor(cacheRoot: string, overrides: Partial<HlsSessionOptions> = {}): HlsSessionOptions {
  return optionsFor(cacheRoot, {
    videoUrl: origin.url('/video-long.mp4'),
    audioUrl: origin.url('/long-audio.mp4'),
    ...overrides,
  });
}

async function withSession<T>(
  options: HlsSessionOptions,
  run: (session: HlsSession) => Promise<T>
): Promise<T> {
  const session = await createHlsSession(options);
  try {
    return await run(session);
  } finally {
    await session.close();
  }
}

describe('HLS VOD controller (fase 8B)', () => {
  before(async () => {
    if (!HAVE_FFMPEG) return;
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    dir = mkdtempSync(join(tmpdir(), 'aiostreams-hls-'));
    const videoFile = join(dir, 'video.mp4');
    const mkvFile = join(dir, 'video.mkv');
    const audioFile = join(dir, 'audio.mp4');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=16',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32',
      '-g', '12', '-keyint_min', '12', '-sc_threshold', '0',
      '-bf', '2', '-pix_fmt', 'yuv420p', '-an',
      '-movflags', '+faststart', videoFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=16',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32',
      '-g', '12', '-keyint_min', '12', '-sc_threshold', '0',
      '-bf', '2', '-pix_fmt', 'yuv420p', '-an', mkvFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=16',
      '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', audioFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const longVideoFile = join(dir, 'long-video.mp4');
    const longAudioFile = join(dir, 'long-audio.mp4');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=40',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32',
      '-g', '12', '-keyint_min', '12', '-sc_threshold', '0',
      '-bf', '2', '-pix_fmt', 'yuv420p', '-an',
      '-movflags', '+faststart', longVideoFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=40',
      '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', longAudioFile,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    fixtureDuration = Number(
      (jsonProbe(['-show_entries', 'format=duration', videoFile]).format as { duration: string }).duration
    );
    assert.ok(fixtureDuration > 15 && fixtureDuration < 17);
    // httpReader refuses files under 16 MiB; trailing bytes are ignored by ffmpeg.
    const pad = Buffer.alloc(17 * 1024 * 1024);
    const video = Buffer.concat([readFileSync(videoFile), pad]);
    const mkv = Buffer.concat([readFileSync(mkvFile), pad]);
    const audio = Buffer.concat([readFileSync(audioFile), pad]);
    const longVideo = Buffer.concat([readFileSync(longVideoFile), pad]);
    const longAudio = Buffer.concat([readFileSync(longAudioFile), pad]);
    const unknown = Buffer.concat([Buffer.from('not a supported container'), pad]);
    origin = await startOrigin(new Map([
      ['/video.mp4', video],
      ['/video2.mp4', video],
      ['/video.mkv', mkv],
      ['/unknown.bin', unknown],
      ['/audio.mp4', audio],
      ['/video-long.mp4', longVideo],
      ['/long-audio.mp4', longAudio],
    ]));
  });

  after(async () => {
    await origin?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('paces the background worker only when it starts at the file head', () => {
    const head = backgroundInputPacingArgs(0, 4);
    assert.deepEqual(head, [
      '-readrate', '4.00', '-readrate_initial_burst', '12', '-threads', '1',
    ]);
    for (const start of [0.001, 5, 106.231]) {
      const seeked = backgroundInputPacingArgs(start, 4);
      assert.equal(seeked.includes('-readrate'), false, `seek ${start}s must not readrate-pace`);
      assert.equal(seeked.includes('-readrate_initial_burst'), false);
      assert.deepEqual(seeked.filter((arg) => arg === '-threads'), ['-threads']);
    }
    assert.deepEqual(backgroundInputPacingArgs(0, 0), ['-threads', '1']);
  });

  it('caps un-paced seeked background windows and respects 60% cache budget', () => {
    const GIB = 1024 * 1024 * 1024;
    const MB = 1024 * 1024;
    // Un-paced seeked worker: 44-segment horizon clamped to 10 segments (107..116).
    assert.equal(
      capBackgroundWindowLastIndex({
        startIndex: 107,
        requestedLastIndex: 150,
        maxIndex: 1623,
        cacheMaxBytes: GIB,
        unpaced: true,
      }),
      116
    );
    // Budget cap: 1 GiB * 0.6 / 60 MB = 10 segments.
    assert.equal(
      capBackgroundWindowLastIndex({
        startIndex: 0,
        requestedLastIndex: 44,
        maxIndex: 1623,
        cacheMaxBytes: GIB,
        avgSegmentBytes: 60 * MB,
        unpaced: false,
      }),
      9
    );
    // Tight cache: 256 MB * 0.6 / 60 MB = 2 segments.
    assert.equal(
      capBackgroundWindowLastIndex({
        startIndex: 107,
        requestedLastIndex: 150,
        maxIndex: 1623,
        cacheMaxBytes: 256 * MB,
        avgSegmentBytes: 60 * MB,
        unpaced: true,
      }),
      108
    );
    // Always emits at least 1 segment even if a single segment exceeds budget.
    assert.equal(
      capBackgroundWindowLastIndex({
        startIndex: 5,
        requestedLastIndex: 20,
        maxIndex: 30,
        cacheMaxBytes: 10 * MB,
        avgSegmentBytes: 60 * MB,
        unpaced: true,
      }),
      5
    );
    // Paced head worker with small segments keeps full requested horizon.
    assert.equal(
      capBackgroundWindowLastIndex({
        startIndex: 0,
        requestedLastIndex: 44,
        maxIndex: 1623,
        cacheMaxBytes: GIB,
        avgSegmentBytes: 10 * MB,
        unpaced: false,
      }),
      44
    );
  });

  it('delivers a complete VOD playlist and decodable arbitrary seeks', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    await withSession(optionsFor(newCacheRoot()), async (session) => {
      const playlist = session.playlist;
      assert.match(playlist, /^#EXTM3U\n#EXT-X-VERSION:3\n/);
      assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
      assert.match(playlist, /#EXT-X-INDEPENDENT-SEGMENTS/);
      assert.ok(playlist.endsWith('#EXT-X-ENDLIST\n'));
      const extinf = [...playlist.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]));
      assert.ok(extinf.length >= 4, `only ${extinf.length} segments`);
      assert.equal(extinf.length, session.segments.length);
      const names = [...playlist.matchAll(/^segment\/(\d+)\.ts$/gm)].map((m) => Number(m[1]));
      assert.deepEqual(names, session.segments.map((s) => s.index));
      assert.ok(Math.abs(extinf.reduce((a, b) => a + b, 0) - fixtureDuration) <= 0.01);
      const longest = Math.max(...extinf);
      const target = Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(playlist)?.[1]);
      assert.ok(target >= Math.ceil(longest - 1e-6) && target <= longest + 1);
      assert.equal(session.targetDuration, target);
      await assert.rejects(session.getSegment(-1), /out of range/);
      await assert.rejects(session.getSegment(session.segments.length), /out of range/);
      await assert.rejects(session.getSegment(1.5), /out of range/);
      assert.deepEqual(session.stats().jobs, {});

      const files = new Map<number, string>();
      for (const index of [0, 2, 3, 1]) {
        const segment = await session.getSegment(index);
        assert.deepEqual(Object.keys(segment).sort(), ['end', 'file', 'index', 'size', 'start']);
        assert.equal('bytes' in segment, false);
        assert.ok(segment.size > 0);
        const contents = readFileSync(segment.file);
        assert.equal(segment.size, contents.length);
        assert.equal(session.stats().jobs[index], 1);
        files.set(index, join(dir, `served-${index}.ts`));
        writeFileSync(files.get(index)!, contents);
        const probe = probeSegment(segment.file);
        assert.equal(probe.videoCodec, 'h264');
        assert.equal(probe.audioCodec, 'aac');
        assert.ok(probe.keyframe, `seg${index} did not start on a keyframe`);
        assert.ok(Math.abs(probe.duration - (segment.end - segment.start)) <= 1,
          `seg${index} duration ${probe.duration} != ${segment.end - segment.start}`);
        assert.ok(Math.abs(probe.audioStart - probe.videoStart) <= 0.35,
          `seg${index} A/V delta ${probe.audioStart - probe.videoStart}`);
      }
      const concat = Buffer.concat([0, 1, 2].map((i) => readFileSync(files.get(i)!)));
      const joined = join(dir, 'concat.ts');
      writeFileSync(joined, concat);
      const decoded = spawnSync('ffmpeg', [
        '-v', 'error', '-i', joined, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-',
      ], { encoding: 'utf8' });
      assert.equal(decoded.status, 0, decoded.stderr);
      assert.equal(decoded.stderr.trim(), '');
    });
  });

  it('cuts a shorter first segment (2 s target) while later segments keep 5 s', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    await withSession(optionsFor(newCacheRoot()), async (session) => {
      const first = session.segments[0];
      const firstDuration = first.end - first.start;
      assert.ok(firstDuration >= 1.9 && firstDuration <= 2.1, `first segment was ${firstDuration}s`);
      const rest = session.segments.slice(1, -1).map((segment) => segment.end - segment.start);
      assert.ok(rest.length > 0);
      assert.ok(rest.every((duration) => duration >= 4.9), `later segments: ${rest.join(',')}`);
    });
  });

  it('reuses the index and segments through a stable cacheDirKey when URLs rotate', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const stableKey = 'a'.repeat(64);
    await withSession(
      optionsFor(cacheRoot, {
        cacheDirKey: stableKey,
        videoUrl: `${origin.url('/video.mp4')}?token=first`,
        audioUrl: `${origin.url('/audio.mp4')}?token=first`,
      }),
      async (session) => {
        assert.ok(existsSync(join(cacheRoot, stableKey)), 'cache dir uses the stable key');
        await session.getSegment(0);
      }
    );
    await withSession(
      optionsFor(cacheRoot, {
        cacheDirKey: stableKey,
        videoUrl: `${origin.url('/video.mp4')}?token=rotated`,
        audioUrl: `${origin.url('/audio.mp4')}?token=rotated`,
      }),
      async (session) => {
        const cached = await session.getSegment(0);
        assert.ok(cached.size > 0);
        assert.ok(session.stats().cacheHits > 0, 'segment came from the shared cache dir');
        assert.equal(session.stats().jobs[0], undefined, 'the cached segment is not regenerated');
      }
    );
  });

  it('single-flights a double fetch with identical bytes', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    await withSession(optionsFor(newCacheRoot()), async (session) => {
      const [first, second] = await Promise.all([
        session.getSegment(1),
        session.getSegment(1),
      ]);
      assert.equal(first.file, second.file);
      assert.ok(readFileSync(first.file).equals(readFileSync(second.file)));
      assert.equal(session.stats().jobs[1], 1);
    });
  });

  it('prefetches only N+1, and only advances when the player asks for it', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    await withSession(optionsFor(cacheRoot), async (session) => {
      await session.getSegment(0);
      await waitFor(() => Object.keys(session.stats().jobs).length > 0);
      await sleep(150);
      assert.deepEqual(session.stats().jobs, { 0: 1 }, 'prefetch off must not generate extra jobs');
    });
    await withSession(optionsFor(newCacheRoot(), { prefetch: true }), async (session) => {
      await session.getSegment(0);
      await waitFor(() => (session.stats().jobs[1] ?? 0) === 1);
      assert.equal(session.stats().jobs[2], undefined, 'prefetch must not chain');
      await session.getSegment(1);
      await waitFor(() => (session.stats().jobs[2] ?? 0) === 1);
      assert.equal(session.stats().jobs[3], undefined);
    });
  });

  it('prefetches two ahead without chaining and lets an explicit seek extend the window', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    await withSession(optionsFor(newCacheRoot(), { prefetch: true, prefetchAhead: 2 }), async (session) => {
      await session.getSegment(0);
      await waitFor(() => (session.stats().jobs[1] ?? 0) === 1 && (session.stats().jobs[2] ?? 0) === 1);
      await sleep(250);
      assert.equal(session.stats().jobs[3], undefined, 'prefetch must not chain past N+2');
      assert.equal(session.stats().jobs[4], undefined);
      await session.getSegment(1);
      await waitFor(() => (session.stats().jobs[3] ?? 0) === 1);
      assert.equal(session.stats().jobs[2], 1, 'explicit seek must not duplicate an active prefetch');
    });
  });

  it('does not sweep an entirely cached sequence after one explicit request', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const options = optionsFor(newCacheRoot());
    await withSession(options, async (session) => {
      assert.ok(session.segments.length >= 4, 'fixture needs at least four segments');
      for (let index = 0; index < session.segments.length; index++) {
        await session.getSegment(index);
      }
    });
    await withSession(optionsFor(options.cacheRoot, { prefetch: true, prefetchAhead: 2 }), async (session) => {
      await session.getSegment(0);
      await waitFor(() => session.stats().cacheHits >= 3);
      await sleep(250);
      assert.equal(session.stats().cacheHits, 3, 'cache hits must stop at the requested window');
      assert.deepEqual(session.stats().jobs, {});
    });
  });

  it('reuses index and complete segments on reopen, and regenerates after a miss', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const options = optionsFor(newCacheRoot());
    const key = keyOf(options);
    let original: Buffer;
    await withSession(options, async (session) => {
      await session.getSegment(0);
      original = readFileSync((await session.getSegment(1)).file);
      assert.deepEqual(session.stats().jobs, { 0: 1, 1: 1 });
    });
    await withSession(options, async (session) => {
      const again = await session.getSegment(1);
      assert.ok(readFileSync(again.file).equals(original));
      assert.equal(session.stats().cacheHits, 1);
      assert.equal(session.stats().cacheMisses, 0);
      assert.deepEqual(session.stats().jobs, {});
      assert.equal(statSync(join(options.cacheRoot, key)).mode & 0o777, 0o700);
      assert.equal(statSync(join(options.cacheRoot, key, 'index.json')).mode & 0o777, 0o600);
      assert.equal(statSync(join(options.cacheRoot, key, 'segments', '1.ts')).mode & 0o777, 0o600);
    });
    rmSync(join(options.cacheRoot, key, 'segments', '1.ts'));
    await withSession(options, async (session) => {
      const regenerated = await session.getSegment(1);
      assert.ok(regenerated.size > 0);
      assert.equal(session.stats().jobs[1], 1);
      assert.equal(session.stats().cacheMisses, 1);
    });
  });

  it('separates cache by effective Authorization headers without storing tokens', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const userA = optionsFor(cacheRoot, { headers: { Authorization: `Bearer ${AUTH_A}` } });
    const userB = optionsFor(cacheRoot, { headers: { Authorization: `Bearer ${AUTH_B}` } });
    assert.notEqual(keyOf(userA), keyOf(userB));
    const denied = await fetch(userA.videoUrl);
    assert.equal(denied.status, 403, 'origin must require a token');
    await denied.body?.cancel();

    await withSession(userA, async (session) => {
      assert.ok((await session.getSegment(0)).size > 0);
    });
    await withSession(userB, async (session) => {
      assert.ok((await session.getSegment(0)).size > 0);
      assert.equal(session.stats().cacheHits, 0, 'different token must not hit user A cache');
      assert.equal(session.stats().cacheMisses, 1);
      assert.equal(session.stats().jobs[0], 1);
    });
    await withSession(userA, async (session) => {
      await session.getSegment(0);
      assert.equal(session.stats().cacheHits, 1);
      assert.equal(session.stats().jobs[0], undefined);
    });
    const dirs = readdirSync(cacheRoot).filter((name) => /^[0-9a-f]{64}$/.test(name));
    assert.equal(dirs.length, 2, 'expected one cache dir per effective header set');
    for (const name of dirs) {
      assert.doesNotMatch(name, /user-a-secret|user-b-secret/i);
      assert.doesNotMatch(
        readFileSync(join(cacheRoot, name, 'index.json'), 'utf8'),
        /authorization|user-a-secret|user-b-secret/i
      );
    }
  });

  it('enforces the global limit with real LRU eviction inside cacheRoot only', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const options = optionsFor(cacheRoot);
    const options2 = optionsFor(cacheRoot, { videoUrl: origin.url('/video2.mp4') });
    const sentinel = join(dir, 'outside-root.txt');
    writeFileSync(sentinel, 'keep');
    const sizes: number[] = [];
    const inactiveDir = join(cacheRoot, keyOf(options2), 'segments');
    const activeDir = join(cacheRoot, keyOf(options), 'segments');
    await withSession(options, async (session) => {
      for (const index of [0, 1, 2]) sizes.push((await session.getSegment(index)).size);
    });
    // Force one real miss in the active content while its old byte count stays in metadata.
    rmSync(join(activeDir, '2.ts'));
    await withSession(options2, async (session) => {
      sizes.push((await session.getSegment(0)).size);
    });
    const limited = sizes[0] + sizes[1] + sizes[2] - 1;
    await withSession(optionsFor(cacheRoot, { cacheMaxBytes: limited }), async (session) => {
      await session.getSegment(2);
      const stats = session.stats();
      assert.ok(stats.evictions >= 2, `expected inactive + own-segment evictions, got ${stats.evictions}`);
      assert.ok(stats.bytesEvicted > 0);
      assert.deepEqual(readdirSync(inactiveDir), [], 'inactive content was not evicted');
      assert.equal(existsSync(join(activeDir, '0.ts')), false, 'oldest active segment was not evicted');
      assert.ok(existsSync(join(activeDir, '1.ts')));
      assert.ok(existsSync(join(activeDir, '2.ts')));
      const regenerated = await session.getSegment(0);
      assert.ok(regenerated.size > 0);
      assert.equal(session.stats().jobs[0], 1);
    });
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
    assert.ok(existsSync(cacheRoot));
  });

  it('pins a cached segment against eviction until released idempotently', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const options = optionsFor(cacheRoot);
    const activeDir = join(cacheRoot, keyOf(options), 'segments');
    const sizes: number[] = [];
    await withSession(options, async (session) => {
      for (const index of [0, 1, 2]) sizes.push((await session.getSegment(index)).size);
    });
    const limited = sizes[0]! + sizes[1]! + sizes[2]! - 1;
    rmSync(join(activeDir, '2.ts'));
    await withSession(optionsFor(cacheRoot, { cacheMaxBytes: limited }), async (session) => {
      assert.equal(typeof session.pinSegment, 'function');
      const release = session.pinSegment!(0);
      await session.getSegment(2);
      assert.ok(existsSync(join(activeDir, '0.ts')), 'pinned segment must survive eviction');
      assert.equal(existsSync(join(activeDir, '1.ts')), false, 'oldest unpinned segment should be evicted');
      assert.ok(existsSync(join(activeDir, '2.ts')));
      release();
      release();
      // Regenerating the evicted segment must now be free to evict the released pin.
      await session.getSegment(1);
      assert.equal(existsSync(join(activeDir, '0.ts')), false, 'released pin must no longer block eviction');
      assert.ok(existsSync(join(activeDir, '1.ts')));
    });
  });

  it('raises the shared cache limit when a larger session opens after a smaller one', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const sizes: number[] = [];
    await withSession(optionsFor(newCacheRoot()), async (session) => {
      for (const index of [0, 1, 2]) {
        sizes.push((await session.getSegment(index)).size);
      }
    });
    const cacheRoot = newCacheRoot();
    const low = sizes[0]! + sizes[1]! - 1;
    const high = sizes[0]! + sizes[1]! + sizes[2]! + 1024 * 1024;
    await withSession(optionsFor(cacheRoot, { cacheMaxBytes: low }), async (session) => {
      await session.getSegment(0);
    });
    await withSession(optionsFor(cacheRoot, { cacheMaxBytes: high }), async (session) => {
      await session.getSegment(1);
      await session.getSegment(2);
      assert.equal(session.stats().evictions, 0, 'larger session was capped by the old limit');
      const segmentsDir = join(cacheRoot, keyOf(optionsFor(cacheRoot)), 'segments');
      for (const index of [0, 1, 2]) {
        assert.ok(existsSync(join(segmentsDir, `${index}.ts`)));
      }
    });
  });

  it('keeps the largest active cache ceiling and drops it on close', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const sizes: number[] = [];
    await withSession(optionsFor(newCacheRoot()), async (session) => {
      for (const index of [0, 1, 2]) {
        sizes.push((await session.getSegment(index)).size);
      }
    });
    const cacheRoot = newCacheRoot();
    const lowOptions = optionsFor(cacheRoot, {
      cacheMaxBytes: sizes[0]! + sizes[1]! - 1,
    });
    const highOptions = optionsFor(cacheRoot, {
      cacheMaxBytes: sizes[0]! + sizes[1]! + sizes[2]! + 1024 * 1024,
    });
    const low = await createHlsSession(lowOptions);
    try {
      await low.getSegment(0);
      const high = await createHlsSession(highOptions);
      try {
        await high.getSegment(1);
        await high.getSegment(2);
        assert.equal(high.stats().evictions, 0);
      } finally {
        await high.close();
      }
      // Only the smaller session remains: the next write enforces its limit.
      rmSync(join(cacheRoot, keyOf(lowOptions), 'segments', '2.ts'));
      assert.ok((await low.getSegment(2)).size > 0);
      assert.ok(low.stats().evictions >= 1);
    } finally {
      await low.close();
    }
  });

  it('sanitizes failures, removes partials and allows a retry', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const options = optionsFor(cacheRoot);
    let error: unknown;
    await withSession(options, async (session) => {
      origin.failNextVideoRange();
      try {
        await session.getSegment(1);
        assert.fail('expected the job to fail');
      } catch (caught) {
        error = caught;
      }
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /https?:\/\//);
      assert.doesNotMatch(error.message, new RegExp(TOKEN));
      assert.deepEqual(readdirSync(join(cacheRoot, keyOf(options), 'jobs')), []);
      const retry = await session.getSegment(1);
      assert.ok(retry.size > 0);
      assert.equal(session.stats().jobs[1], 2);
    });
  });

  it('uses a per-Range timeout without killing the session', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    await withSession(optionsFor(newCacheRoot(), { readTimeoutMs: 150 }), async (session) => {
      origin.holdNextVideoRange();
      assert.ok((await session.getSegment(0).then(() => false, () => true)), 'expected timeout');
      await waitFor(() => origin.held() > 0);
      origin.releaseHeld();
      // The same session still works once the stalled origin is released.
      const next = await session.getSegment(0);
      assert.ok(next.size > 0);
    });
  });

  it('closes idempotently during a job, killing children and removing partials', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const options = optionsFor(newCacheRoot());
    const session = await createHlsSession(options);
    const key = keyOf(options);
    origin.holdNextVideoRange();
    const job = session.getSegment(2);
    await waitFor(() => origin.held() > 0);
    await Promise.all([session.close(), session.close()]);
    await assert.rejects(job, /HLS session closed|ffmpeg seg2/);
    await assert.rejects(session.getSegment(0), /HLS session is closed/);
    origin.releaseHeld();
    const jobsDir = join(options.cacheRoot, key, 'jobs');
    assert.deepEqual(readdirSync(jobsDir), []);
    const processes = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
    assert.equal(processes.includes(key), false, 'ffmpeg child still running after close');
  });

  it('serves an MKV VOD playlist with decodable arbitrary seeks', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const duration = Number(
      (jsonProbe(['-show_entries', 'format=duration', join(dir, 'video.mkv')]).format as { duration: string }).duration
    );
    await withSession(optionsFor(newCacheRoot(), { videoUrl: origin.url('/video.mkv') }), async (session) => {
      const playlist = session.playlist;
      assert.match(playlist, /^#EXTM3U\n#EXT-X-VERSION:3\n/);
      assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
      assert.match(playlist, /#EXT-X-INDEPENDENT-SEGMENTS/);
      assert.ok(playlist.endsWith('#EXT-X-ENDLIST\n'));
      const extinf = [...playlist.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]));
      assert.ok(extinf.length >= 4, `only ${extinf.length} segments`);
      assert.equal(extinf.length, session.segments.length);
      assert.ok(Math.abs(extinf.reduce((a, b) => a + b, 0) - duration) <= 0.01);

      const served = new Map<number, string>();
      for (const index of [0, 2, 3, 1]) {
        const segment = await session.getSegment(index);
        assert.ok(segment.size > 0);
        const contents = readFileSync(segment.file);
        assert.equal(segment.size, contents.length);
        served.set(index, join(dir, `mkv-served-${index}.ts`));
        writeFileSync(served.get(index)!, contents);
        const probe = probeSegment(segment.file);
        assert.equal(probe.videoCodec, 'h264');
        assert.equal(probe.audioCodec, 'aac');
        assert.ok(probe.keyframe, `mkv seg${index} did not start on a keyframe`);
        assert.ok(Math.abs(probe.duration - (segment.end - segment.start)) <= 1);
        assert.ok(Math.abs(probe.audioStart - probe.videoStart) <= 0.35);
      }
      const joined = join(dir, 'mkv-concat.ts');
      writeFileSync(joined, Buffer.concat([0, 1, 2].map((i) => readFileSync(served.get(i)!))));
      const decoded = spawnSync('ffmpeg', [
        '-v', 'error', '-i', joined, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-',
      ], { encoding: 'utf8' });
      assert.equal(decoded.status, 0, decoded.stderr);
      assert.equal(decoded.stderr.trim(), '');
    });
  });

  it('keeps single-flight, cache and prefetch on MKV sessions', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const options = optionsFor(newCacheRoot(), {
      videoUrl: origin.url('/video.mkv'),
      prefetch: true,
    });
    await withSession(options, async (session) => {
      const [first, second] = await Promise.all([session.getSegment(0), session.getSegment(0)]);
      assert.equal(first.file, second.file);
      assert.equal(session.stats().jobs[0], 1, 'single-flight must reuse one job');
      await waitFor(() => (session.stats().jobs[1] ?? 0) === 1);
      assert.equal(session.stats().jobs[2], undefined, 'prefetch must not chain');
      await session.getSegment(1);
      await waitFor(() => (session.stats().jobs[2] ?? 0) === 1);
    });
    await withSession(options, async (session) => {
      await session.getSegment(0);
      assert.equal(session.stats().cacheHits, 1);
      assert.deepEqual(session.stats().jobs, {});
    });
  });

  it('rejects an unknown container without downloading it', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const options = optionsFor(newCacheRoot(), { videoUrl: origin.url('/unknown.bin') });
    let error: unknown;
    try {
      await createHlsSession(options);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof Error);
    assert.match(error.message, /unsupported container; expected MP4 or Matroska/);
    assert.doesNotMatch(error.message, new RegExp(TOKEN));
    assert.doesNotMatch(error.message, /https?:\/\//);
  });

  it('waits the continuous worker and decodes the complete published window', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const options = optionsFor(newCacheRoot(), {
      background: true,
      backgroundSeconds: 11,
    });
    try {
      const session = await createHlsSession(options);
      try {
        const pending = session.getSegment(0);
        await sleep(30);
        assert.equal(session.stats().jobs[0], 1, 'worker is one job at the first gap');
        const first = await pending;
        const second = await session.getSegment(1);
        assert.ok(first.size > 0 && second.size > 0);
        await waitFor(
          () => readdirSync(join(options.cacheRoot, keyOf(options), 'jobs')).length === 0,
          20_000
        );
        assert.deepEqual(session.stats().jobs, { 0: 1 }, 'no cold duplicate job');
        const files = [first, second].map((seg) => {
          const file = join(dir, `bg-${seg.index}.ts`);
          writeFileSync(file, readFileSync(seg.file));
          return file;
        });
        const joined = join(dir, 'bg-concat.ts');
        writeFileSync(joined, Buffer.concat(files.map((file) => readFileSync(file))));
        const decoded = spawnSync('ffmpeg', [
          '-v', 'error', '-i', joined, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-',
        ], { encoding: 'utf8' });
        assert.equal(decoded.status, 0, decoded.stderr);
        assert.equal(decoded.stderr.trim(), '');
      } finally {
        await session.close();
      }
    } finally {
      origin.delayVideoRange(0);
    }
  });

  it('paces the background worker to the configured read rate', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const options = longOptionsFor(newCacheRoot(), {
      background: true,
      backgroundSeconds: 30,
      backgroundReadRate: 2.5,
    });
    const startedAt = Date.now();
    try {
      await withSession(options, async (session) => {
        const first = await session.getSegment(0);
        assert.ok(first.size > 0);
        await waitFor(
          () => readdirSync(join(options.cacheRoot, keyOf(options), 'jobs')).length === 0,
          30_000
        );
        const elapsed = Date.now() - startedAt;
        // 12s initial burst + the rest of the ~30s window at 2.5x => ~5-7s.
        assert.ok(elapsed >= 4_000, `worker finished too fast (${elapsed}ms); readrate not applied`);
        assert.ok(session.stats().bytesGenerated > 0);
      });
    } finally {
      origin.delayVideoRange(0);
    }
  });

  it('hits the cache inside the window and uses a cold job outside it', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const options = optionsFor(newCacheRoot(), {
      background: true,
      backgroundSeconds: 11,
    });
    try {
      await withSession(options, async (session) => {
        await session.getSegment(0);
        await session.getSegment(1);
        await waitFor(
          () => readdirSync(join(options.cacheRoot, keyOf(options), 'jobs')).length === 0,
          20_000
        );
        assert.deepEqual(session.stats().jobs, { 0: 1 });
      });
      await withSession(options, async (session) => {
        await session.getSegment(0);
        await session.getSegment(1);
        const stats = session.stats();
        assert.equal(stats.cacheHits, 2);
        assert.deepEqual(stats.jobs, {}, 'cache hits open no worker');
        const outside = await session.getSegment(2);
        assert.ok(outside.size > 0);
        assert.equal(session.stats().jobs[2], 1, 'outside the window stays cold');
      });
    } finally {
      origin.delayVideoRange(0);
    }
  });

  it('does not prefetch when the background worker is enabled', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const options = optionsFor(newCacheRoot(), {
      background: true,
      backgroundSeconds: 11,
      prefetch: true,
      prefetchAhead: 2,
    });
    try {
      await withSession(options, async (session) => {
        await session.getSegment(0);
        await session.getSegment(1);
        await sleep(300);
        assert.deepEqual(session.stats().jobs, { 0: 1 }, 'prefetch must not duplicate the worker');
      });
    } finally {
      origin.delayVideoRange(0);
    }
  });

  it('starts at the first gap on reopen and opens no worker for a full window', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const cacheRoot = newCacheRoot();
    const options = optionsFor(cacheRoot, { background: true, backgroundSeconds: 11 });
    try {
      await withSession(optionsFor(cacheRoot), async (session) => {
        await session.getSegment(0);
      });
      await withSession(options, async (session) => {
        assert.deepEqual(
          session.stats().jobs,
          { 1: 1 },
          'worker starts at the first gap, not at the cached prefix'
        );
        assert.ok((await session.getSegment(1)).size > 0);
        await waitFor(
          () => readdirSync(join(cacheRoot, keyOf(options), 'jobs')).length === 0,
          20_000
        );
      });
      await withSession(options, async (session) => {
        await sleep(200);
        assert.deepEqual(session.stats().jobs, {}, 'complete window opens no worker');
        await session.getSegment(0);
        await session.getSegment(1);
        assert.equal(session.stats().cacheHits, 2);
      });
    } finally {
      origin.delayVideoRange(0);
    }
  });

  it('rejects waiters on worker failure and allows a cold fallback', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(20);
    const cacheRoot = newCacheRoot();
    const options = optionsFor(cacheRoot, { background: true, backgroundSeconds: 11 });
    const session = await createHlsSession(options);
    try {
      origin.holdVideoRanges();
      const pending = session.getSegment(1);
      await waitFor(() => origin.heldVideoRanges() > 0);
      let settled = false;
      pending.then(() => { settled = true; }, () => { settled = true; });
      assert.equal(settled, false, 'waiter must stay pending while the worker is stalled');
      origin.releaseVideoRanges(true);
      const failure = await pending.then(() => null, (error: unknown) => error);
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /background/);
      assert.doesNotMatch(failure.message, /https?:\/\//);
      assert.doesNotMatch(failure.message, new RegExp(TOKEN));
      origin.releaseVideoRanges(); // clear sticky fail mode; origin recovers for cold fallback
      const retry = await session.getSegment(1);
      assert.ok(retry.size > 0);
      assert.equal(session.stats().jobs[1], 1, 'cold fallback job');
      assert.deepEqual(readdirSync(join(cacheRoot, keyOf(options), 'jobs')), []);
    } finally {
      origin.releaseVideoRanges();
      await session.close();
      origin.delayVideoRange(0);
    }
  });

  it('closes idempotently during the worker without leaving a child behind', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(20);
    const options = optionsFor(newCacheRoot(), { background: true, backgroundSeconds: 11 });
    const session = await createHlsSession(options);
    const key = keyOf(options);
    try {
      origin.holdVideoRanges();
      const pending = session.getSegment(1);
      await waitFor(() => origin.heldVideoRanges() > 0);
      await Promise.all([session.close(), session.close()]);
      await assert.rejects(pending, /HLS session closed|background/);
      await assert.rejects(session.getSegment(0), /HLS session is closed/);
      assert.deepEqual(readdirSync(join(options.cacheRoot, key, 'jobs')), []);
      const processes = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
      assert.equal(processes.includes(key), false, 'worker still running after close');
    } finally {
      origin.releaseVideoRanges();
      origin.delayVideoRange(0);
    }
  });

  it('follows a distant seek with the same restarted worker', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(25);
    const cacheRoot = newCacheRoot();
    const options = longOptionsFor(cacheRoot, { background: true, backgroundSeconds: 11 });
    const session = await createHlsSession(options);
    try {
      assert.equal(session.stats().backgroundStarts, 1);
      assert.equal(session.stats().backgroundRestarts, 0);
      origin.holdVideoRanges();
      const oldWaiter = session.getSegment(0);
      await waitFor(() => origin.heldVideoRanges() > 0);
      const target = session.getSegment(4);
      await waitFor(() => session.stats().backgroundRestarts === 1 && session.stats().backgroundStarts === 2);
      await assert.rejects(oldWaiter, /superseded/);
      origin.releaseVideoRanges();
      const first = await target;
      const next = await session.getSegment(5);
      assert.ok(first.size > 0 && next.size > 0);
      const stats = session.stats();
      assert.equal(stats.backgroundStarts, 2);
      assert.equal(stats.backgroundRestarts, 1);
      assert.equal(stats.jobs[0], 1, 'initial worker only');
      assert.equal(stats.jobs[4], 1, 'restart is one worker, not a cold job');
      assert.equal(stats.jobs[5], undefined, 'next segment waits on the same worker');
      await waitFor(() => readdirSync(join(cacheRoot, keyOf(options), 'jobs')).length === 0, 20_000);
    } finally {
      origin.releaseVideoRanges();
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('lets only the newest of two quick seeks win', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(25);
    const cacheRoot = newCacheRoot();
    const options = longOptionsFor(cacheRoot, { background: true, backgroundSeconds: 11 });
    const session = await createHlsSession(options);
    try {
      origin.holdVideoRanges();
      const a = session.getSegment(2);
      const b = session.getSegment(4);
      await waitFor(() => session.stats().backgroundRestarts === 2);
      await assert.rejects(a, /superseded/);
      origin.releaseVideoRanges();
      const winner = await b;
      assert.equal(winner.index, 4);
      const stats = session.stats();
      assert.equal(stats.backgroundStarts, 3);
      assert.equal(stats.backgroundRestarts, 2);
      assert.equal(stats.jobs[2], 1, 'seek A spawned a worker, not a cold job');
      assert.equal(stats.jobs[4], 1);
      assert.equal(
        existsSync(join(cacheRoot, keyOf(options), 'segments', '2.ts')),
        false,
        'superseded worker must not publish its segment'
      );
      await waitFor(() => readdirSync(join(cacheRoot, keyOf(options), 'jobs')).length === 0, 20_000);
    } finally {
      origin.releaseVideoRanges();
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('does not restart the worker on a cache hit in an older region', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(25);
    const cacheRoot = newCacheRoot();
    await withSession(longOptionsFor(cacheRoot), async (session) => {
      await session.getSegment(0);
    });
    const options = longOptionsFor(cacheRoot, { background: true, backgroundSeconds: 11 });
    const session = await createHlsSession(options);
    try {
      assert.deepEqual(session.stats().jobs, { 1: 1 }, 'worker starts at the first gap');
      origin.holdVideoRanges();
      const workerWaiter = session.getSegment(1);
      await waitFor(() => origin.heldVideoRanges() > 0);
      const hit = await session.getSegment(0);
      assert.equal(hit.index, 0);
      const stats = session.stats();
      assert.equal(stats.cacheHits, 1);
      assert.equal(stats.backgroundStarts, 1);
      assert.equal(stats.backgroundRestarts, 0);
      assert.deepEqual(stats.jobs, { 1: 1 });
      origin.releaseVideoRanges();
      await workerWaiter;
    } finally {
      origin.releaseVideoRanges();
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('opens a new window at the next index after the previous window ends', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(25);
    const options = longOptionsFor(newCacheRoot(), { background: true, backgroundSeconds: 11 });
    try {
      await withSession(options, async (session) => {
        const first = await session.getSegment(0);
        const second = await session.getSegment(1);
        assert.ok(first.size > 0 && second.size > 0);
        await waitFor(
          () => readdirSync(join(options.cacheRoot, keyOf(options), 'jobs')).length === 0,
          20_000
        );
        assert.equal(session.stats().backgroundStarts, 1);
        assert.equal(session.stats().backgroundRestarts, 0);
        const third = await session.getSegment(2);
        assert.ok(third.size > 0);
        const stats = session.stats();
        assert.equal(stats.backgroundStarts, 2);
        assert.equal(stats.backgroundRestarts, 1);
        assert.equal(stats.jobs[2], 1);
        assert.equal(stats.jobs[3], undefined);
      });
    } finally {
      origin.delayVideoRange(0);
    }
  });

  it('serves the initial segment-1 probe cold without spawning a worker', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const options = longOptionsFor(newCacheRoot(), {
      background: true,
      backgroundSeconds: 11,
      deferBackground: true,
    });
    const session = await createHlsSession(options);
    try {
      // Nuvio's HlsParameterSetInit asks for segment 1 before the resume seek.
      const probe = await session.getSegment(1);
      assert.ok(probe.size > 0);
      let stats = session.stats();
      assert.equal(stats.backgroundStarts, 0, 'probe must not spawn a worker');
      assert.equal(stats.backgroundRestarts, 0);
      assert.equal(stats.jobs[1], 1, 'probe runs as a single cold job');
      // The first real playback request opens the worker at its own index.
      const resume = await session.getSegment(4);
      assert.ok(resume.size > 0);
      stats = session.stats();
      assert.equal(stats.backgroundStarts, 1);
      assert.equal(stats.backgroundRestarts, 1);
      assert.equal(stats.jobs[4], 1, 'resume spawns only the worker at its index');
      const next = await session.getSegment(5);
      assert.ok(next.size > 0);
      stats = session.stats();
      assert.equal(stats.backgroundStarts, 1);
      assert.equal(stats.jobs[5], undefined, 'next segment belongs to the same worker');
    } finally {
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('serves a reload probe behind the worker with a cold job and keeps the worker', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const options = longOptionsFor(newCacheRoot(), {
      background: true,
      backgroundSeconds: 11,
      deferBackground: true,
    });
    const session = await createHlsSession(options);
    try {
      // Resume deep in the movie: the first real request opens the window there.
      const first = await session.getSegment(4);
      assert.ok(first.size > 0);
      const initial = session.stats();
      assert.equal(initial.backgroundStarts, 1);
      // Nuvio HlsParameterSetInit probes segment 1 right after a playlist reload.
      const probe = await session.getSegment(1);
      assert.ok(probe.size > 0);
      let stats = session.stats();
      assert.equal(stats.backgroundStarts, 1, 'probe must not spawn a second worker');
      assert.equal(
        stats.backgroundRestarts,
        initial.backgroundRestarts,
        'probe must not restart the worker'
      );
      assert.equal(stats.jobs[1], 1, 'probe is a single cold job');
      // The original worker is still alive and publishes the next segment.
      const next = await session.getSegment(5);
      assert.ok(next.size > 0);
      stats = session.stats();
      assert.equal(stats.backgroundStarts, 1);
      assert.equal(stats.backgroundRestarts, initial.backgroundRestarts);
      assert.equal(stats.jobs[5], undefined, 'next segment belongs to the same worker');
    } finally {
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('waits on near forward skips inside the window and restarts only on sustained rewind', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const options = longOptionsFor(newCacheRoot(), {
      background: true,
      backgroundSeconds: 30,
      deferBackground: true,
    });
    const session = await createHlsSession(options);
    try {
      const start = await session.getSegment(2);
      assert.ok(start.size > 0);
      const initial = session.stats();
      assert.equal(initial.backgroundStarts, 1);
      // A skip to the very next segment stays inside the current worker.
      const skipped = await session.getSegment(3);
      assert.ok(skipped.size > 0);
      assert.equal(session.stats().backgroundRestarts, initial.backgroundRestarts);
      assert.equal(session.stats().backgroundStarts, 1);
      assert.equal(session.stats().jobs[3], undefined, 'worker-owned, not cold');
      // One isolated read behind the window stays cold and leaves the worker alone.
      const lone = await session.getSegment(0);
      assert.ok(lone.size > 0);
      assert.equal(session.stats().backgroundRestarts, initial.backgroundRestarts);
      assert.equal(session.stats().backgroundStarts, 1);
      assert.equal(session.stats().jobs[0], 1, 'isolated rewind read is cold');
      // A sequential backward read is real backward playback: the window moves.
      const rewind = await session.getSegment(1);
      assert.ok(rewind.size > 0);
      let stats = session.stats();
      assert.equal(stats.backgroundRestarts, initial.backgroundRestarts + 1);
      assert.equal(stats.backgroundStarts, 2);
      const after = await session.getSegment(2);
      assert.ok(after.size > 0);
      stats = session.stats();
      assert.equal(stats.backgroundRestarts, initial.backgroundRestarts + 1);
      assert.equal(stats.jobs[2], 1, 'segment 2 came from the first worker only');
    } finally {
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('restarts the worker on a distant forward seek inside the window', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(15);
    const cacheRoot = newCacheRoot();
    const options = longOptionsFor(cacheRoot, {
      background: true,
      backgroundSeconds: 40,
      deferBackground: true,
    });
    const session = await createHlsSession(options);
    try {
      origin.holdVideoRanges();
      const first = session.getSegment(2);
      await waitFor(() => origin.heldVideoRanges() > 0);
      const initial = session.stats();
      assert.equal(initial.backgroundStarts, 1);
      const far = session.getSegment(6);
      await waitFor(
        () => session.stats().backgroundRestarts === initial.backgroundRestarts + 1
      );
      await assert.rejects(first, /superseded/);
      origin.releaseVideoRanges();
      const target = await far;
      assert.equal(target.index, 6);
      const stats = session.stats();
      assert.equal(stats.backgroundStarts, 2);
      assert.equal(stats.backgroundRestarts, initial.backgroundRestarts + 1);
      assert.equal(stats.jobs[6], 1, 'restart is one worker, not a cold job');
      await waitFor(
        () => readdirSync(join(cacheRoot, keyOf(options), 'jobs')).length === 0,
        20_000
      );
    } finally {
      origin.releaseVideoRanges();
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('falls back cold only after a real worker failure, then allows a fresh worker', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(25);
    const cacheRoot = newCacheRoot();
    const options = longOptionsFor(cacheRoot, { background: true, backgroundSeconds: 11 });
    const session = await createHlsSession(options);
    try {
      assert.equal(session.stats().backgroundStarts, 1);
      origin.holdVideoRanges();
      const pending = session.getSegment(1);
      await waitFor(() => origin.heldVideoRanges() > 0);
      origin.releaseVideoRanges(true);
      const failure = await pending.then(() => null, (error: unknown) => error);
      assert.ok(failure instanceof Error);
      assert.match(failure.message, /background/);
      assert.doesNotMatch(failure.message, /https?:\/\//);
      assert.doesNotMatch(failure.message, new RegExp(TOKEN));
      origin.releaseVideoRanges(); // clear sticky fail mode; origin recovers for cold fallback
      const retry = await session.getSegment(1);
      assert.ok(retry.size > 0);
      const afterRetry = session.stats();
      assert.equal(afterRetry.jobs[1], 1, 'cold fallback job');
      assert.equal(afterRetry.backgroundStarts, 1, 'failure does not spawn a new worker');
      assert.equal(afterRetry.backgroundRestarts, 0);
      const later = await session.getSegment(4);
      assert.ok(later.size > 0);
      const stats = session.stats();
      assert.equal(stats.backgroundStarts, 2);
      assert.equal(stats.backgroundRestarts, 1);
      await waitFor(() => readdirSync(join(cacheRoot, keyOf(options), 'jobs')).length === 0, 20_000);
    } finally {
      origin.releaseVideoRanges();
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('closes idempotently during a restart without children or temp dirs', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    origin.delayVideoRange(25);
    const cacheRoot = newCacheRoot();
    const options = longOptionsFor(cacheRoot, { background: true, backgroundSeconds: 11 });
    const session = await createHlsSession(options);
    const key = keyOf(options);
    try {
      origin.holdVideoRanges();
      const oldWaiter = session.getSegment(0);
      await waitFor(() => origin.heldVideoRanges() > 0);
      const seek = session.getSegment(4);
      await Promise.all([session.close(), session.close()]);
      await assert.rejects(oldWaiter, /superseded|HLS session( is)? closed/);
      await assert.rejects(seek, /superseded|HLS session( is)? closed/);
      assert.deepEqual(readdirSync(join(cacheRoot, key, 'jobs')), []);
      const processes = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
      assert.equal(processes.includes(key), false, 'worker still running after close');
    } finally {
      origin.releaseVideoRanges();
      origin.delayVideoRange(0);
      await session.close();
    }
  });

  it('shares one worker across concurrent startup ensureBackground and seg 0/1 reads', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const options = longOptionsFor(cacheRoot, {
      background: true,
      backgroundSeconds: 15,
      deferBackground: true,
    });
    const session = await createHlsSession(options);
    try {
      const [, seg0, seg1] = await Promise.all([
        session.ensureBackground(),
        session.getSegment(0),
        session.getSegment(1),
      ]);
      assert.equal(seg0.index, 0);
      assert.equal(seg1.index, 1);
      assert.ok(seg0.size > 0 && seg1.size > 0);
      assert.equal(session.stats().backgroundStarts, 1);
      assert.equal(session.stats().backgroundRestarts, 0);
    } finally {
      await session.close();
    }
  });

  it('does not inflate initial container probe to 12 MiB during session open', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const videoBuf = readFileSync(join(dir, 'video.mkv'));
    const audioBuf = readFileSync(join(dir, 'audio.mp4'));
    // Pad virtual Content-Length beyond 16 MiB (MIN_PLAUSIBLE_FILE_SIZE) so a 12 MiB head inflation is observable.
    const virtualSize = 20 * 1024 * 1024;
    const videoRanges: string[] = [];
    const srv = createServer((req, res) => {
      const range = req.headers.range ?? '';
      const isVideo = req.url?.startsWith('/video.mkv');
      const buf = isVideo ? videoBuf : audioBuf;
      const total = virtualSize;
      if (isVideo) videoRanges.push(range);
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) {
        res.writeHead(200, { 'Content-Length': total, 'Accept-Ranges': 'bytes' }).end(buf);
        return;
      }
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      const slice = Buffer.alloc(end - start + 1);
      if (start < buf.length) buf.copy(slice, 0, start, Math.min(buf.length, end + 1));
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': slice.length,
        'Accept-Ranges': 'bytes',
      });
      res.end(slice);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address() as AddressInfo;
    try {
      const session = await createHlsSession({
        videoUrl: `http://127.0.0.1:${port}/video.mkv`,
        audioUrl: `http://127.0.0.1:${port}/audio.mp4`,
        cacheRoot: newCacheRoot(),
        cacheMaxBytes: 50 * 1024 * 1024,
        background: true,
        deferBackground: true,
      });
      await session.close();
      const headProbe = videoRanges.find((r) => r.startsWith('bytes=0-') && r !== 'bytes=0-0');
      assert.ok(headProbe, `expected initial video head range read, got ${JSON.stringify(videoRanges)}`);
      const endByte = Number(headProbe!.split('-')[1]);
      assert.ok(endByte <= 1024 * 1024, `initial video head range inflated to ${headProbe}`);
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('evicts cached segments when free disk space is below MUX_HLS_MIN_FREE_BYTES', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const savedMinFree = process.env.MUX_HLS_MIN_FREE_BYTES;
    process.env.MUX_HLS_MIN_FREE_BYTES = String(100 * 1024 ** 4); // 100 TiB: guaranteed above free disk
    try {
      const cacheRoot = newCacheRoot();
      await withSession(longOptionsFor(cacheRoot, { cacheMaxBytes: 5 * 1024 ** 3 }), async (session) => {
        await session.getSegment(0);
        await session.getSegment(1);
        assert.ok(session.stats().evictions > 0, 'expected low-disk guard to trigger eviction');
      });
    } finally {
      if (savedMinFree === undefined) delete process.env.MUX_HLS_MIN_FREE_BYTES;
      else process.env.MUX_HLS_MIN_FREE_BYTES = savedMinFree;
    }
  });

  it('writes index.json atomically with .bak and recovers a corrupt primary', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const options = optionsFor(newCacheRoot());
    const dir = join(options.cacheRoot, keyOf(options));
    const indexPath = join(dir, 'index.json');
    await withSession(options, async () => undefined);
    assert.ok(existsSync(indexPath));
    // A real metadata mutation + close flush rotates the previous primary to .bak.
    await withSession(options, async (session) => {
      assert.ok((await session.getSegment(0)).size > 0);
    });
    const backupPath = `${indexPath}.bak`;
    assert.ok(existsSync(backupPath), 'rewrite must preserve the previous JSON as .bak');
    const primary = readFileSync(indexPath, 'utf8');
    const good = readFileSync(backupPath, 'utf8');
    assert.doesNotThrow(() => JSON.parse(primary));
    assert.doesNotThrow(() => JSON.parse(good));

    // Startup recovery reads disk on a fresh cache root.
    const recoveryRoot = newCacheRoot();
    const recoveryDir = join(recoveryRoot, keyOf(options));
    cpSync(dir, recoveryDir, { recursive: true });
    const recoveryIndex = join(recoveryDir, 'index.json');
    const recoveryBackup = `${recoveryIndex}.bak`;
    writeFileSync(recoveryIndex, '{corrupt', 'utf8');
    await withSession(optionsFor(recoveryRoot), async (session) => {
      assert.ok(session.segments.length > 0);
    });
    const recovered = JSON.parse(readFileSync(recoveryIndex, 'utf8'));
    assert.equal(recovered.version, 2);
    assert.ok(Array.isArray(recovered.segments) && recovered.segments.length > 0);
    assert.ok(existsSync(recoveryBackup));
    assert.equal(statSync(recoveryIndex).mode & 0o777, 0o600);
    assert.ok(
      !readdirSync(recoveryDir).some((name) => name.startsWith('.tmp-')),
      'no leftover temporary files after recovery'
    );
  });

  it('debounces index.json writes for cache hits and flushes on close', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const savedDebounce = process.env.MUX_HLS_PERSIST_DEBOUNCE_MS;
    process.env.MUX_HLS_PERSIST_DEBOUNCE_MS = '60000';
    try {
      const options = optionsFor(newCacheRoot());
      const dir = join(options.cacheRoot, keyOf(options));
      const indexPath = join(dir, 'index.json');
      const first = await createHlsSession(options);
      try {
        assert.ok((await first.getSegment(0)).size > 0);
      } finally {
        await first.close();
      }
      const closedRaw = readFileSync(indexPath, 'utf8');
      const closedMeta = JSON.parse(closedRaw);
      assert.ok(closedMeta.segments[0].bytes > 0);
      await sleep(5);

      const second = await createHlsSession(options);
      try {
        const hit = await second.getSegment(0);
        assert.ok(hit.size > 0);
        assert.equal(second.stats().cacheHits, 1);
        assert.equal(
          readFileSync(indexPath, 'utf8'),
          closedRaw,
          'a cache hit must not rewrite index.json synchronously'
        );
        await sleep(25);
        assert.equal(
          readFileSync(indexPath, 'utf8'),
          closedRaw,
          'debounced metadata writer must not fire before its interval'
        );
      } finally {
        await second.close();
      }
      const flushed = JSON.parse(readFileSync(indexPath, 'utf8'));
      assert.ok(flushed.segments[0].lastAccess >= closedMeta.segments[0].lastAccess);
      assert.notEqual(readFileSync(indexPath, 'utf8'), closedRaw);
    } finally {
      if (savedDebounce === undefined) delete process.env.MUX_HLS_PERSIST_DEBOUNCE_MS;
      else process.env.MUX_HLS_PERSIST_DEBOUNCE_MS = savedDebounce;
    }
  });

  it('evicts several segments with one debounced metadata write for the key', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const savedDebounce = process.env.MUX_HLS_PERSIST_DEBOUNCE_MS;
    process.env.MUX_HLS_PERSIST_DEBOUNCE_MS = '150';
    try {
      const cacheRoot = newCacheRoot();
      const options = optionsFor(cacheRoot);
      const sizes: number[] = [];
      await withSession(options, async (session) => {
        for (const index of [0, 1, 2]) {
          sizes.push((await session.getSegment(index)).size);
        }
      });
      const dir = join(cacheRoot, keyOf(options));
      const indexPath = join(dir, 'index.json');
      rmSync(join(dir, 'segments', '0.ts'));
      const writesBefore = hlsMetadataWriteCount();
      const limited = sizes[0] + 1;
      await withSession(
        optionsFor(cacheRoot, { cacheMaxBytes: limited }),
        async (session) => {
          const regenerated = await session.getSegment(0);
          assert.ok(regenerated.size > 0);
          assert.ok(session.stats().evictions >= 1);
          assert.ok(session.stats().bytesEvicted >= sizes[1] + sizes[2]);
          assert.equal(existsSync(join(dir, 'segments', '1.ts')), false);
          assert.equal(existsSync(join(dir, 'segments', '2.ts')), false);
          await sleep(400);
          assert.equal(
            hlsMetadataWriteCount() - writesBefore,
            1,
            'evicting multiple segments must coalesce into one metadata write'
          );
        }
      );
      assert.equal(
        hlsMetadataWriteCount() - writesBefore,
        1,
        'close after a flushed debounce must not rewrite metadata'
      );
      const saved = JSON.parse(readFileSync(indexPath, 'utf8'));
      assert.ok(saved.segments[0].bytes > 0);
      assert.equal(saved.segments[1].bytes, 0);
      assert.equal(saved.segments[2].bytes, 0);
    } finally {
      if (savedDebounce === undefined) delete process.env.MUX_HLS_PERSIST_DEBOUNCE_MS;
      else process.env.MUX_HLS_PERSIST_DEBOUNCE_MS = savedDebounce;
    }
  });

  it('preserves audioOffsetSec across a fresh scan and reuses cached segments', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const overrides: Partial<HlsSessionOptions> = {
      syncCacheKey: 'release-key-offset-persist',
      audioDurationSec: fixtureDuration + 3,
    };
    writeFileSync(
      join(cacheRoot, 'sync-offsets.json'),
      JSON.stringify([
        [
          'release-key-offset-persist',
          { offsetSec: 1.25, state: 'ok', syncVersion: 3, updatedAt: Date.now() },
        ],
      ])
    );
    await withSession(optionsFor(cacheRoot, overrides), async (session) => {
      assert.ok((await session.getSegment(0)).size > 0);
    });
    const key = keyOf(optionsFor(cacheRoot, overrides));
    const persisted = JSON.parse(
      readFileSync(join(cacheRoot, key, 'index.json'), 'utf8')
    );
    assert.equal(persisted.audioOffsetSec, 1.25);

    const copiedRoot = newCacheRoot();
    cpSync(cacheRoot, copiedRoot, { recursive: true });
    const { lines } = await captureLogsDuring(() =>
      withSession(optionsFor(copiedRoot, overrides), async (session) => {
        const hit = await session.getSegment(0);
        assert.ok(hit.size > 0);
        assert.ok(session.stats().cacheHits >= 1, 'cached segment must match the preserved offset');
        assert.equal(session.stats().jobs[0], undefined, 'preserved offset must avoid a cold job');
      })
    );
    const indexCacheLog = lines.find(
      (line) => line.msg === 'HLS auto-sync reused from index cache'
    );
    assert.ok(indexCacheLog, 'expected the index cache sync log');
    assert.deepEqual(
      {
        cacheHit: indexCacheLog.cacheHit,
        waitOutcome: indexCacheLog.waitOutcome,
        waitSource: indexCacheLog.waitSource,
        effectiveWaitMs: indexCacheLog.effectiveWaitMs,
        detectionLimitMs: indexCacheLog.detectionLimitMs,
        warmAudioHead: indexCacheLog.warmAudioHead,
        abortedBy: indexCacheLog.abortedBy,
      },
      {
        cacheHit: true,
        waitOutcome: 'index-cache',
        waitSource: 'default',
        effectiveWaitMs: 2_000,
        detectionLimitMs: 15_000,
        warmAudioHead: false,
        abortedBy: 'none',
      }
    );
  });

  it('recovers a corrupt sync-offsets.json from .bak without clobbering it', async (t) => {
    if (!HAVE_FFMPEG) { t.skip('ffmpeg/ffprobe not available'); return; }
    const cacheRoot = newCacheRoot();
    const options = optionsFor(cacheRoot, {
      syncCacheKey: 'release-key-recover',
      audioDurationSec: fixtureDuration + 3,
    });
    const primary = join(cacheRoot, 'sync-offsets.json');
    const backup = `${primary}.bak`;
    const good = JSON.stringify([
      [
        'release-key-recover',
        { offsetSec: 1.25, state: 'ok', syncVersion: 3, updatedAt: Date.now() },
      ],
    ]);
    writeFileSync(primary, '{corrupt', 'utf8');
    writeFileSync(backup, good, 'utf8');
    await withSession(options, async (session) => {
      assert.ok(session.segments.length > 0);
    });
    assert.equal(readFileSync(primary, 'utf8'), good);
    assert.equal(readFileSync(backup, 'utf8'), good);
    assert.ok(
      !readdirSync(cacheRoot).some((name) => name.startsWith('.tmp-')),
      'no leftover temporary files after recovery'
    );
  });
});

describe('MUX_HLS_BACKGROUND', () => {
  const savedFlag = process.env.MUX_HLS_BACKGROUND;
  const savedSeconds = process.env.MUX_HLS_BACKGROUND_SECONDS;
  after(() => {
    if (savedFlag === undefined) delete process.env.MUX_HLS_BACKGROUND;
    else process.env.MUX_HLS_BACKGROUND = savedFlag;
    if (savedSeconds === undefined) delete process.env.MUX_HLS_BACKGROUND_SECONDS;
    else process.env.MUX_HLS_BACKGROUND_SECONDS = savedSeconds;
  });

  it('defaults to off and 120 seconds and accepts 10..600', () => {
    delete process.env.MUX_HLS_BACKGROUND;
    delete process.env.MUX_HLS_BACKGROUND_SECONDS;
    assert.equal(muxHlsBackground(), false);
    assert.equal(muxHlsBackgroundSeconds(), 120);
    process.env.MUX_HLS_BACKGROUND = '1';
    assert.equal(muxHlsBackground(), true);
    for (const value of ['10', '120', '600']) {
      process.env.MUX_HLS_BACKGROUND_SECONDS = value;
      assert.equal(muxHlsBackgroundSeconds(), Number(value));
    }
  });

  it('falls back to 120 for invalid values', () => {
    process.env.MUX_HLS_BACKGROUND = 'yes';
    assert.equal(muxHlsBackground(), false);
    for (const value of ['0', '5', '9', '601', '1.5', 'NaN', '12abc', '  ']) {
      process.env.MUX_HLS_BACKGROUND_SECONDS = value;
      assert.equal(muxHlsBackgroundSeconds(), 120);
    }
  });
});

describe('MUX_HLS_PREFETCH_AHEAD', () => {
  const saved = process.env.MUX_HLS_PREFETCH_AHEAD;
  after(() => {
    if (saved === undefined) delete process.env.MUX_HLS_PREFETCH_AHEAD;
    else process.env.MUX_HLS_PREFETCH_AHEAD = saved;
  });

  it('defaults to 1 and accepts 2', () => {
    delete process.env.MUX_HLS_PREFETCH_AHEAD;
    assert.equal(muxHlsPrefetchAhead(), 1);
    process.env.MUX_HLS_PREFETCH_AHEAD = '2';
    assert.equal(muxHlsPrefetchAhead(), 2);
  });

  it('falls back to 1 for invalid values', () => {
    for (const value of ['0', '5', '1.5', 'NaN', '12abc', '  ']) {
      process.env.MUX_HLS_PREFETCH_AHEAD = value;
      assert.equal(muxHlsPrefetchAhead(), 1);
    }
  });
});

describe('release sync offset cache', () => {
  it('reuses persisted syncCacheKey offset without running auto-sync again', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'hls-sync-cache-'));
    try {
      const videoFile = join(dir, 'video.mp4');
      const audioFile = join(dir, 'audio.m4a');
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12:duration=8',
        '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart', videoFile,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
        '-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', audioFile,
      ]);
      const cacheRoot = join(dir, 'cache');
      mkdirSync(cacheRoot, { recursive: true });
      writeFileSync(
        join(cacheRoot, 'sync-offsets.json'),
        JSON.stringify([
          [
            'release-key-1',
            { offsetSec: 1.75, state: 'ok', syncVersion: 3, updatedAt: Date.now() },
          ],
        ])
      );
      const pad = Buffer.alloc(17 * 1024 * 1024);
      const srv = createServer((req, res) => {
        const body = req.url?.includes('audio')
          ? Buffer.concat([readFileSync(audioFile), pad])
          : Buffer.concat([readFileSync(videoFile), pad]);
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
        if (!m) {
          res.writeHead(200, { 'content-length': String(body.length), 'accept-ranges': 'bytes' });
          res.end(body);
          return;
        }
        const s = Number(m[1]);
        const e = m[2] ? Math.min(body.length - 1, Number(m[2])) : body.length - 1;
        res.writeHead(206, {
          'accept-ranges': 'bytes',
          'content-length': String(e - s + 1),
          'content-range': `bytes ${s}-${e}/${body.length}`,
        });
        res.end(body.subarray(s, e + 1));
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const { result: session, lines } = await captureLogsDuring(() =>
        createHlsSession({
          videoUrl: `${base}/video.mp4?token=abc`,
          audioUrl: `${base}/audio.m4a?token=xyz`,
          audioDurationSec: 12,
          syncCacheKey: 'release-key-1',
          cacheRoot,
          cacheMaxBytes: 64 * 1024 * 1024,
          background: false,
          deferBackground: true,
          autoSyncWaitMs: 9_000,
          syncWaitSource: 'preset',
          autoSyncTimeoutMs: 12_000,
        })
      );
      try {
        const releaseCacheLog = lines.find(
          (line) => line.msg === 'HLS auto-sync reused from release cache'
        );
        assert.ok(releaseCacheLog, 'expected the release cache sync log');
        assert.deepEqual(
          {
            cacheHit: releaseCacheLog.cacheHit,
            waitOutcome: releaseCacheLog.waitOutcome,
            waitSource: releaseCacheLog.waitSource,
            effectiveWaitMs: releaseCacheLog.effectiveWaitMs,
            detectionLimitMs: releaseCacheLog.detectionLimitMs,
            warmAudioHead: releaseCacheLog.warmAudioHead,
            abortedBy: releaseCacheLog.abortedBy,
          },
          {
            cacheHit: true,
            waitOutcome: 'cache-hit',
            waitSource: 'preset',
            effectiveWaitMs: 9_000,
            detectionLimitMs: 12_000,
            warmAudioHead: false,
            abortedBy: 'none',
          }
        );
        const seg = await session.getSegment(0);
        assert.ok(seg.size > 0);
      } finally {
        await session.close();
        srv.closeAllConnections();
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preempts background auto-sync slot for interactive playback and persists release offsets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hls-slot-'));
    try {
      const key = buildReleaseSyncCacheKey({
        videoFilename: 'Movie.2160p.REMUX.mkv',
        videoDurationSec: 8094.84,
        audioUrl: 'https://stream.fenixhub.online/ff/r/token1',
        audioFilename: '1080p',
        audioDurationSec: 8092.71,
        audioTrackIndex: 0,
      });
      assert.ok(key);
      // Same release with rotated token hashes to the exact same key.
      assert.equal(
        buildReleaseSyncCacheKey({
          videoFilename: 'Movie.2160p.REMUX.mkv',
          videoDurationSec: 8094.84,
          audioUrl: 'https://stream.fenixhub.online/ff/r/token2',
          audioFilename: '1080p',
          audioDurationSec: 8092.71,
          audioTrackIndex: 0,
        }),
        key
      );

      let bgAborted = false;
      let bgStarted!: () => void;
      const bgStartedPromise = new Promise<void>((r) => {
        bgStarted = r;
      });
      const bgJob = withAutoSyncSlot('background', undefined, async (sig) => {
        bgStarted();
        await new Promise<void>((resolve) => {
          sig.addEventListener(
            'abort',
            () => {
              bgAborted = true;
              resolve();
            },
            { once: true }
          );
        });
        return 'bg-aborted';
      });
      await bgStartedPromise;
      const interactiveRes = await withAutoSyncSlot(
        'interactive',
        undefined,
        async (sig) => {
          assert.equal(sig.aborted, false);
          return 'interactive-ok';
        }
      );
      assert.equal(interactiveRes, 'interactive-ok');
      assert.equal(await bgJob, 'bg-aborted');
      assert.equal(bgAborted, true);

      await writePersistedSyncOffset(dir, key, -1.977, 0.62);
      const readBack = await readPersistedSyncOffset(dir, key);
      assert.deepEqual(readBack, { offsetSec: -1.977, confidence: 0.62 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
