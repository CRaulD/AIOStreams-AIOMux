import { after, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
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
import {
  canAttemptCrossFileSync,
  createHlsSession,
  isSyncIncompatibleError,
  MUX_SYNC_INCOMPATIBLE_CODE,
} from './hls-session.js';
import {
  avSyncDecodeArgs,
  buildCoarseWindows,
  detectAvOffsetSec,
} from './av-sync.js';
import type { SyncCallDiagnostics } from './sync-diagnostics.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { setLogLevel } from '../logging/logger.js';

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAVE_FFMPEG = hasBinary('ffmpeg') && hasBinary('ffprobe');

/** Drop wall-clock timing so diagnostics and baseline results can be compared. */
function withoutTiming<T extends { elapsedMs: number }>(
  result: T
): Omit<T, 'elapsedMs'> {
  const copy: Record<string, unknown> = { ...result };
  delete copy.elapsedMs;
  return copy as Omit<T, 'elapsedMs'>;
}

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

describe('avSyncDecodeArgs', () => {
  it('skips bidir frames only on coarse pass and keeps full decode for reference/fine pass', () => {
    assert.deepEqual(avSyncDecodeArgs(4), [
      '-flags2', 'fast', '-skip_loop_filter', 'all', '-skip_frame', 'bidir',
    ]);
    assert.deepEqual(avSyncDecodeArgs(24), [
      '-flags2', 'fast', '-skip_loop_filter', 'all',
    ]);
    assert.deepEqual(avSyncDecodeArgs(), [
      '-flags2', 'fast', '-skip_loop_filter', 'all',
    ]);
  });
});

function padForMinFile(buf: Buffer): Buffer {
  // httpReader rejects ranged files under 16 MiB as non-releases; trailing zeros after faststart moov are ignored.
  return Buffer.concat([buf, Buffer.alloc(17 * 1024 * 1024)]);
}

function serveRangedFile(
  req: { headers: Record<string, string | string[] | undefined> },
  res: { writeHead: Function; end: Function },
  buf: Buffer,
  contentType: string
): void {
  const range = String(req.headers.range ?? '');
  const m = /^bytes=(\d+)-(\d*)$/.exec(range);
  if (!m) {
    res
      .writeHead(200, {
        'accept-ranges': 'bytes',
        'content-type': contentType,
        'content-length': String(buf.length),
      })
      .end(buf);
    return;
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
  if (start > end || start >= buf.length) {
    res.writeHead(416, { 'content-range': `bytes */${buf.length}` }).end();
    return;
  }
  const slice = buf.subarray(start, end + 1);
  res
    .writeHead(206, {
      'accept-ranges': 'bytes',
      'content-type': contentType,
      'content-length': String(slice.length),
      'content-range': `bytes ${start}-${end}/${buf.length}`,
    })
    .end(slice);
}

describe('A/V auto-sync and exact HLS audio seek', () => {
  let rootDir: string;
  let server: Server;
  let baseUrl: string;
  let hlsDir: string;
  let videoLongMp4: Buffer;
  let videoMidCutMp4: Buffer;
  let audioDonorMp4: Buffer;
  let audioMismatchMp4: Buffer;
  let audioRecapMp4: Buffer;
  let audioOnlyMp4: Buffer;
  let videoBlankMp4: Buffer;

  before(async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    rootDir = mkdtempSync(join(tmpdir(), 'aiostreams-av-sync-'));
    hlsDir = join(rootDir, 'hls');
    mkdirSync(hlsDir, { recursive: true });
    videoLongMp4 = Buffer.alloc(0);
    videoMidCutMp4 = Buffer.alloc(0);
    audioDonorMp4 = Buffer.alloc(0);
    audioMismatchMp4 = Buffer.alloc(0);
    audioRecapMp4 = Buffer.alloc(0);
    audioOnlyMp4 = Buffer.alloc(0);
    videoBlankMp4 = Buffer.alloc(0);

    if (HAVE_FFMPEG) {
      // Base 20s rich-texture video (testsrc2 moves continuously so every frame is unique).
      // Donor MP4: [0..20s] of testsrc2 + 440Hz sine audio.
      const donorPath = join(rootDir, 'donor.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=20',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-keyint_min', '48',
          '-c:a', 'aac', '-b:a', '64k',
          '-movflags', '+faststart',
          donorPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      audioDonorMp4 = padForMinFile(readFileSync(donorPath));

      // Unrelated 20s video (different colour bars) used to prove a positive
      // frame mismatch is distinguished from an inconclusive timeout.
      const mismatchPath = join(rootDir, 'donor-mismatch.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'smptehdbars=size=320x180:rate=24:duration=20',
          '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=20',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-keyint_min', '48',
          '-c:a', 'aac', '-b:a', '64k',
          '-movflags', '+faststart',
          mismatchPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      audioMismatchMp4 = padForMinFile(readFileSync(mismatchPath));

      // TV-recap donor MP4 (45s): 25s extra intro recap + exact same 20s testsrc2 body.
      // Compared against 20s video (donor.mp4), audioTime = videoTime + 25.0s (offsetSec = +25.0).
      const recapPath = join(rootDir, 'donor-recap.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'color=c=maroon:size=320x180:rate=24:duration=25',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=20',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=45',
          '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
          '-map', '[v]', '-map', '2:a:0',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-keyint_min', '48',
          '-c:a', 'aac', '-b:a', '64k',
          '-movflags', '+faststart',
          recapPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      audioRecapMp4 = padForMinFile(readFileSync(recapPath));

      // Audio-only donor (no video track) to verify safe fallback to offset=0.
      const audioOnlyPath = join(rootDir, 'audio-only.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20',
          '-c:a', 'aac', '-b:a', '64k',
          '-movflags', '+faststart',
          audioOnlyPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      audioOnlyMp4 = padForMinFile(readFileSync(audioOnlyPath));

      // Long video (24s): 4s extra dark/color intro + exact same 20s testsrc2 body.
      // Therefore audioTime = videoTime - 4.0s (offsetSec = -4.0).
      const longMp4Path = join(rootDir, 'long.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'color=c=navy:size=320x180:rate=24:duration=4',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=20',
          '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
          '-map', '[v]',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0',
          '-movflags', '+faststart',
          longMp4Path,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      videoLongMp4 = padForMinFile(readFileSync(longMp4Path));

      // Blank 24s video: frame extraction sees only flat frames (inconclusive A/V sync)
      // while the file itself remains a valid video container.
      const blankPath = join(rootDir, 'blank.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'color=c=black:size=320x180:rate=24:duration=24',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-keyint_min', '24',
          '-movflags', '+faststart',
          blankPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      videoBlankMp4 = padForMinFile(readFileSync(blankPath));

      // Incompatible mid-stream cut (24.2s): 3s intro + donor[0..10s] + 1.2s inserted mid-scene + donor[10..20s].
      // Early checkpoint (~4.4s) sees offset=-3.0s; late checkpoint (~15s) sees offset=-4.2s.
      const midCutPath = join(rootDir, 'midcut.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'color=c=navy:size=320x180:rate=24:duration=3',
          '-t', '10', '-i', donorPath,
          '-f', 'lavfi', '-i', 'color=c=crimson:size=320x180:rate=24:duration=1.2',
          '-ss', '10', '-t', '10', '-i', donorPath,
          '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]',
          '-map', '[v]',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0',
          '-movflags', '+faststart',
          midCutPath,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      videoMidCutMp4 = padForMinFile(readFileSync(midCutPath));

      // Also package the exact same 24s video as a 4s-segment VOD HLS stream.
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-i', longMp4Path,
          '-c:v', 'copy',
          '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod',
          '-hls_segment_filename', join(hlsDir, 'v%d.ts'),
          join(hlsDir, 'media.m3u8'),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
    }

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (pathname === '/hls/media.m3u8' && HAVE_FFMPEG) {
        res
          .writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
          .end(readFileSync(join(hlsDir, 'media.m3u8')));
        return;
      }
      const segMatch = /^\/hls\/(v\d+\.ts)$/.exec(pathname);
      if (segMatch && HAVE_FFMPEG) {
        const body = readFileSync(join(hlsDir, segMatch[1]));
        res
          .writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(body.length) })
          .end(body);
        return;
      }
      if (pathname === '/video-long.mp4' && HAVE_FFMPEG) {
        serveRangedFile(req, res, videoLongMp4, 'video/mp4');
        return;
      }
      if (pathname === '/video-midcut.mp4' && HAVE_FFMPEG) {
        serveRangedFile(req, res, videoMidCutMp4, 'video/mp4');
        return;
      }
      if (pathname === '/video-blank.mp4' && HAVE_FFMPEG) {
        serveRangedFile(req, res, videoBlankMp4, 'video/mp4');
        return;
      }
      if (pathname === '/donor.mp4' && HAVE_FFMPEG) {
        serveRangedFile(req, res, audioDonorMp4, 'video/mp4');
        return;
      }
      if (pathname === '/donor-mismatch.mp4' && HAVE_FFMPEG) {
        serveRangedFile(req, res, audioMismatchMp4, 'video/mp4');
        return;
      }
      if (pathname === '/donor-recap.mp4' && HAVE_FFMPEG) {
        serveRangedFile(req, res, audioRecapMp4, 'video/mp4');
        return;
      }
      if (pathname === '/audio-only.mp4' && HAVE_FFMPEG) {
        serveRangedFile(req, res, audioOnlyMp4, 'audio/mp4');
        return;
      }
      if (pathname === '/forbidden.mkv') {
        res
          .writeHead(403, { 'content-type': 'text/plain' })
          .end('forbidden');
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(rootDir, { recursive: true, force: true });
    mock.restoreAll();
  });

  it('auto-detects a -4.0s intro offset on HLS video and aligns video/audio PTS on seek', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-hls-sync');
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/hls/media.m3u8`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: true,
      backgroundSeconds: 24,
      deferBackground: true,
      autoSyncWaitMs: 12_000,
    });
    try {
      // Check persisted index.json recorded the detected ~ -4.0s offset.
      const subdirs = execFileSync('ls', [cacheRoot], { encoding: 'utf8' }).trim().split(/\s+/);
      const indexJson = JSON.parse(
        readFileSync(join(cacheRoot, subdirs[0], 'index.json'), 'utf8')
      ) as { audioOffsetSec?: number };
      assert.equal(typeof indexJson.audioOffsetSec, 'number');
      assert.ok(
        Math.abs((indexJson.audioOffsetSec ?? 0) - -4.0) <= 0.15,
        `expected detected offset ~ -4.0s, got ${indexJson.audioOffsetSec}`
      );

      // Seg 0 (0..4s intro before audio begins) succeeds without missing-audio error.
      const seg0 = await session.getSegment(0);
      assert.ok(seg0.size > 0);

      // Seg 3 (12..16s) has tightly aligned video and audio start_time (within 0.15s).
      const seg3 = await session.getSegment(3);
      assert.ok(seg3.size > 0);
      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-print_format', 'json', '-show_entries', 'stream=codec_type,start_time', seg3.file],
          { encoding: 'utf8' }
        )
      ) as { streams: { codec_type: string; start_time: string }[] };
      const vStart = Number(probe.streams.find((s) => s.codec_type === 'video')?.start_time);
      const aStart = Number(probe.streams.find((s) => s.codec_type === 'audio')?.start_time);
      assert.ok(Number.isFinite(vStart) && Number.isFinite(aStart));
      assert.ok(
        Math.abs(vStart - aStart) <= 0.15,
        `expected video/audio PTS aligned within 0.15s, got video=${vStart} audio=${aStart}`
      );
    } finally {
      await session.close();
    }
  });

  it('auto-detects a -4.0s intro offset on MP4 video and aligns video/audio PTS', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-mp4-sync');
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/video-long.mp4`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: true,
      backgroundSeconds: 24,
      deferBackground: true,
      autoSyncWaitMs: 12_000,
    });
    try {
      const subdirs = execFileSync('ls', [cacheRoot], { encoding: 'utf8' }).trim().split(/\s+/);
      const indexJson = JSON.parse(
        readFileSync(join(cacheRoot, subdirs[0], 'index.json'), 'utf8')
      ) as { audioOffsetSec?: number };
      assert.ok(
        Math.abs((indexJson.audioOffsetSec ?? 0) - -4.0) <= 0.15,
        `expected MP4 detected offset ~ -4.0s, got ${indexJson.audioOffsetSec}`
      );
      const seg2 = await session.getSegment(2);
      assert.ok(seg2.size > 0);
      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-print_format', 'json', '-show_entries', 'stream=codec_type,start_time', seg2.file],
          { encoding: 'utf8' }
        )
      ) as { streams: { codec_type: string; start_time: string }[] };
      const vStart = Number(probe.streams.find((s) => s.codec_type === 'video')?.start_time);
      const aStart = Number(probe.streams.find((s) => s.codec_type === 'audio')?.start_time);
      assert.ok(Number.isFinite(vStart) && Number.isFinite(aStart));
      assert.ok(
        Math.abs(vStart - aStart) <= 0.25,
        `expected MP4 video/audio PTS aligned within 0.25s, got video=${vStart} audio=${aStart}`
      );
    } finally {
      await session.close();
    }
  });

  it('auto-detects a large +25.0s TV recap offset via dual-window search and aligns PTS', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-recap-sync');
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/donor.mp4`,
      audioUrl: `${baseUrl}/donor-recap.mp4`,
      audioDurationSec: 45,
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: true,
      backgroundSeconds: 20,
      deferBackground: true,
      autoSyncWaitMs: 12_000,
    });
    try {
      const subdirs = execFileSync('ls', [cacheRoot], { encoding: 'utf8' }).trim().split(/\s+/);
      const indexJson = JSON.parse(
        readFileSync(join(cacheRoot, subdirs[0], 'index.json'), 'utf8')
      ) as { audioOffsetSec?: number };
      assert.ok(
        Math.abs((indexJson.audioOffsetSec ?? 0) - 25.0) <= 0.2,
        `expected recap detected offset ~ +25.0s, got ${indexJson.audioOffsetSec}`
      );
      const seg1 = await session.getSegment(1);
      assert.ok(seg1.size > 0);
      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-print_format', 'json', '-show_entries', 'stream=codec_type,start_time', seg1.file],
          { encoding: 'utf8' }
        )
      ) as { streams: { codec_type: string; start_time: string }[] };
      const vStart = Number(probe.streams.find((s) => s.codec_type === 'video')?.start_time);
      const aStart = Number(probe.streams.find((s) => s.codec_type === 'audio')?.start_time);
      assert.ok(Number.isFinite(vStart) && Number.isFinite(aStart));
      assert.ok(
        Math.abs(vStart - aStart) <= 0.25,
        `expected recap video/audio PTS aligned within 0.25s, got video=${vStart} audio=${aStart}`
      );
    } finally {
      await session.close();
    }
  });

  it('reports A/V extraction diagnostics on a successful detection', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const diagnostics: SyncCallDiagnostics = { caller: 'hls-av' };
    const result = await detectAvOffsetSec({
      video: { type: 'url', url: `${baseUrl}/video-long.mp4`, durationSec: 24 },
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      timeoutMs: 8_000,
      diagnostics,
    });
    assert.ok(result);
    assert.ok(
      Math.abs(result.offsetSec + 4.0) <= 0.2,
      `expected ~ -4.0s, got ${result.offsetSec}`
    );
    assert.equal(diagnostics.caller, 'hls-av');
    assert.equal(diagnostics.timeoutMs, 8_000);
    assert.ok((diagnostics.elapsedMs ?? 0) > 0);
    assert.ok((diagnostics.extractMs ?? 0) > 0);
    assert.equal(typeof diagnostics.dspMs, 'number');
    assert.ok((diagnostics.dspMs ?? -1) >= 0);
    assert.ok((diagnostics.bytesRead ?? 0) > 0);
    assert.equal(diagnostics.stderrClass, undefined);
    assert.equal(diagnostics.stderrTail, undefined);

    // Parity: enabling diagnostics must not change the detection result.
    const baseline = await detectAvOffsetSec({
      video: { type: 'url', url: `${baseUrl}/video-long.mp4`, durationSec: 24 },
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      timeoutMs: 8_000,
    });
    assert.ok(baseline);
    assert.deepEqual(withoutTiming(result), withoutTiming(baseline));
  });

  it('captures sanitized stderr diagnostics when audio extraction fails', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const diagnostics: SyncCallDiagnostics = {
      caller: 'hls-av',
      probeMs: 99,
      bytesRead: 999,
    };
    const result = await detectAvOffsetSec({
      video: { type: 'url', url: `${baseUrl}/video-long.mp4`, durationSec: 24 },
      audioUrl: `${baseUrl}/forbidden.mkv?token=super-secret-token&sig=abc123`,
      audioDurationSec: 20,
      timeoutMs: 4_000,
      diagnostics,
    });
    assert.equal(result, null);
    assert.equal(diagnostics.caller, 'hls-av');
    assert.equal(diagnostics.timeoutMs, 4_000);
    assert.equal(diagnostics.probeMs, undefined);
    assert.equal(diagnostics.stderrClass, 'http_4xx');
    assert.equal(diagnostics.bytesRead, 0);
    assert.equal(typeof diagnostics.stderrTail, 'string');
    assert.ok((diagnostics.stderrTail ?? '').length <= 400);
    assert.ok(!(diagnostics.stderrTail ?? '').includes('super-secret-token'));
    assert.ok(!(diagnostics.stderrTail ?? '').includes('abc123'));
    assert.ok((diagnostics.extractMs ?? 0) > 0);

    // Parity: the same failing input stays null without diagnostics.
    const baseline = await detectAvOffsetSec({
      video: { type: 'url', url: `${baseUrl}/video-long.mp4`, durationSec: 24 },
      audioUrl: `${baseUrl}/forbidden.mkv?token=super-secret-token&sig=abc123`,
      audioDurationSec: 20,
      timeoutMs: 4_000,
    });
    assert.equal(baseline, null);
  });

  it('safely returns null when the audio donor has no video track', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const result = await detectAvOffsetSec({
      video: { type: 'url', url: `${baseUrl}/video-long.mp4`, durationSec: 24 },
      audioUrl: `${baseUrl}/audio-only.mp4`,
      audioDurationSec: 20,
      timeoutMs: 4_000,
    });
    assert.equal(result, null);
  });

  it('reports a positive frame mismatch only when requested', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const base = {
      video: { type: 'url' as const, url: `${baseUrl}/video-long.mp4`, durationSec: 24 },
      audioUrl: `${baseUrl}/donor-mismatch.mp4`,
      audioDurationSec: 20,
      timeoutMs: 8_000,
    };
    const inconclusive = await detectAvOffsetSec(base);
    assert.equal(inconclusive, null);

    const mismatch = await detectAvOffsetSec({ ...base, reportMismatch: true });
    assert.ok(mismatch);
    assert.equal(mismatch.mismatch, true);
    assert.equal(mismatch.offsetSec, 0);
  });

  it('rejects a suspicious pair on a positive mismatch and caches it incompatible', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-suspicious-mismatch');
    mkdirSync(cacheRoot, { recursive: true });
    await assert.rejects(
      createHlsSession({
        videoUrl: `${baseUrl}/video-long.mp4`,
        audioUrl: `${baseUrl}/donor-mismatch.mp4`,
        audioDurationSec: 20,
        requireSyncConfirm: true,
        syncCacheKey: 'release-suspicious-mismatch',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
        deferBackground: true,
        autoSyncWaitMs: 10_000,
        autoSyncTimeoutMs: 10_000,
      }),
      (error: unknown) =>
        isSyncIncompatibleError(error) &&
        error.code === MUX_SYNC_INCOMPATIBLE_CODE &&
        (error as { role?: string }).role === 'audio'
    );
    const cached = readSyncCacheRows(cacheRoot).find(
      ([key]) => key === 'release-suspicious-mismatch'
    )?.[1];
    assert.ok(cached, 'expected the mismatch result to be persisted');
    assert.equal(cached.state, 'incompatible');
    assert.equal(cached.offsetSec, 0);
  });

  it('does not reject a suspicious pair when auto-sync is inconclusive', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-suspicious-timeout');
    mkdirSync(cacheRoot, { recursive: true });
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/video-long.mp4`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      requireSyncConfirm: true,
      syncCacheKey: 'release-suspicious-timeout',
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: false,
      deferBackground: true,
      autoSyncWaitMs: 5_000,
      autoSyncTimeoutMs: 1,
    });
    try {
      const cached = readSyncCacheRows(cacheRoot).find(
        ([key]) => key === 'release-suspicious-timeout'
      )?.[1];
      assert.ok(cached, 'expected the inconclusive result to be cached');
      assert.equal(cached.state, 'timeout');
    } finally {
      await session.close();
    }
  });

  it('detects a mid-stream cut between early and late checkpoints and skips applying a constant offset', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const result = await detectAvOffsetSec({
      video: { type: 'url', url: `${baseUrl}/video-midcut.mp4`, durationSec: 24.2 },
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      timeoutMs: 8_000,
    });
    assert.ok(result);
    assert.equal(result.incompatibleCut, true);
    assert.equal(result.offsetSec, 0);
  });

  type CachedSyncEntry = {
    offsetSec: number;
    state?: 'ok' | 'timeout' | 'incompatible';
    incompatibleCut?: boolean;
    updatedAt: number;
  };

  const delay = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  function sessionCacheDir(cacheRoot: string): string {
    const dirs = readdirSync(cacheRoot).filter((name) => /^[0-9a-f]{64}$/.test(name));
    assert.equal(dirs.length, 1, `expected one session cache dir, got ${dirs.join(', ')}`);
    return join(cacheRoot, dirs[0]);
  }

  function readSyncCacheRows(cacheRoot: string): [string, CachedSyncEntry][] {
    try {
      return JSON.parse(
        readFileSync(join(cacheRoot, 'sync-offsets.json'), 'utf8')
      ) as [string, CachedSyncEntry][];
    } catch {
      return [];
    }
  }

  async function waitForSyncCacheEntry(
    cacheRoot: string,
    key: string,
    predicate: (entry: CachedSyncEntry) => boolean,
    timeoutMs = 15_000
  ): Promise<CachedSyncEntry> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const entry = readSyncCacheRows(cacheRoot).find(([k]) => k === key)?.[1];
      if (entry && predicate(entry)) return entry;
      if (Date.now() > deadline) {
        assert.fail(
          `timed out waiting for cached sync entry ${key}; rows=${JSON.stringify(readSyncCacheRows(cacheRoot))}`
        );
      }
      await delay(100);
    }
  }

  it('rejects a live incompatible cut with a typed error and caches the donor as incompatible', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-incompatible-live');
    mkdirSync(cacheRoot, { recursive: true });
    const options = {
      videoUrl: `${baseUrl}/video-midcut.mp4`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      syncCacheKey: 'release-live-incompatible',
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: false,
      deferBackground: true,
      autoSyncWaitMs: 10_000,
      autoSyncTimeoutMs: 10_000,
    };
    await assert.rejects(
      createHlsSession(options),
      (error: unknown) =>
        isSyncIncompatibleError(error) &&
        error.code === MUX_SYNC_INCOMPATIBLE_CODE &&
        (error as { role?: string }).role === 'audio',
      'an incompatible cut must fail explicitly instead of playing at offset 0'
    );
    const cached = readSyncCacheRows(cacheRoot).find(
      ([key]) => key === 'release-live-incompatible'
    )?.[1];
    assert.ok(cached, 'expected the incompatible result to be persisted');
    assert.equal(cached.state, 'incompatible');
    assert.equal(cached.incompatibleCut, true);
    assert.equal(cached.offsetSec, 0);
    assert.equal(cached.syncVersion, 3);
    const index = JSON.parse(
      readFileSync(join(sessionCacheDir(cacheRoot), 'index.json'), 'utf8')
    ) as { audioOffsetSec?: number };
    assert.equal(
      index.audioOffsetSec,
      undefined,
      'an incompatible donor must never be persisted as a confirmed offset'
    );
  });

  it('rejects a cached incompatible donor immediately with a typed error', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-incompatible-cached');
    mkdirSync(cacheRoot, { recursive: true });
    writeFileSync(
      join(cacheRoot, 'sync-offsets.json'),
      JSON.stringify([
        [
          'release-cached-incompatible',
          {
            offsetSec: 0,
            state: 'incompatible',
            incompatibleCut: true,
            syncVersion: 3,
            updatedAt: Date.now(),
          },
        ],
      ])
    );
    const startedAt = Date.now();
    await assert.rejects(
      createHlsSession({
        videoUrl: `${baseUrl}/video-long.mp4`,
        audioUrl: `${baseUrl}/donor.mp4`,
        audioDurationSec: 20,
        syncCacheKey: 'release-cached-incompatible',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
        deferBackground: true,
        autoSyncWaitMs: 6_000,
        autoSyncTimeoutMs: 12_000,
      }),
      (error: unknown) =>
        isSyncIncompatibleError(error) &&
        error.code === MUX_SYNC_INCOMPATIBLE_CODE &&
        (error as { role?: string }).role === 'audio'
    );
    assert.ok(
      Date.now() - startedAt < 5_000,
      'cached incompatible state must skip re-running detection'
    );
  });

  it('blocks the first open until auto-sync confirms and applies the offset', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-blocking-sync');
    mkdirSync(cacheRoot, { recursive: true });
    const startedAt = Date.now();
    const { result: session, lines } = await captureLogsDuring(() =>
      createHlsSession({
        videoUrl: `${baseUrl}/video-long.mp4`,
        audioUrl: `${baseUrl}/donor.mp4`,
        audioDurationSec: 20,
        syncCacheKey: 'release-blocking',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: true,
        deferBackground: true,
        autoSyncWaitMs: 12_000,
        autoSyncTimeoutMs: 12_000,
      })
    );
    const openedMs = Date.now() - startedAt;
    try {
      assert.ok(
        openedMs < 12_000,
        `confirmed offset should settle before the wait budget, took ${openedMs}ms`
      );
      const resultLog = lines.find(
        (line) => line.msg === 'HLS auto-sync result'
      );
      assert.ok(resultLog, 'expected the HLS auto-sync result log');
      assert.equal(resultLog.waitSource, 'configured');
      assert.equal(resultLog.effectiveWaitMs, 12_000);
      assert.equal(resultLog.detectionLimitMs, 12_000);
      assert.equal(resultLog.warmAudioHead, false);
      assert.equal(resultLog.cacheHit, false);
      assert.equal(resultLog.waitOutcome, 'settled');
      assert.equal(resultLog.abortedBy, 'none');
      const calls = resultLog.calls as Array<Record<string, unknown>>;
      assert.ok(Array.isArray(calls), 'expected per-call diagnostics');
      const avCall = calls.find((call) => call.caller === 'hls-av');
      assert.ok(avCall, 'expected the hls-av call diagnostics');
      assert.equal(avCall.caller, 'hls-av');
      assert.ok(
        typeof avCall.timeoutMs === 'number' &&
          avCall.timeoutMs > 0 &&
          avCall.timeoutMs <= 12_000
      );
      assert.ok(typeof avCall.elapsedMs === 'number' && avCall.elapsedMs > 0);
      assert.ok(typeof avCall.extractMs === 'number' && avCall.extractMs > 0);
      assert.ok(typeof avCall.dspMs === 'number' && avCall.dspMs >= 0);
      assert.ok(typeof avCall.bytesRead === 'number' && avCall.bytesRead > 0);
      assert.ok(
        calls.some((call) => call.caller === 'hls-parallel'),
        'expected the parallel dub call diagnostics'
      );
      const index = JSON.parse(
        readFileSync(join(sessionCacheDir(cacheRoot), 'index.json'), 'utf8')
      ) as {
        audioOffsetSec?: number;
        segments: { offsetSec?: number }[];
      };
      assert.ok(
        typeof index.audioOffsetSec === 'number' &&
          Math.abs(index.audioOffsetSec - -4.0) <= 0.2,
        `expected -4.0s offset applied before the session is exposed, got ${index.audioOffsetSec}`
      );
      const cached = readSyncCacheRows(cacheRoot).find(
        ([key]) => key === 'release-blocking'
      )?.[1];
      assert.ok(cached);
      assert.equal(cached.state, 'ok');
      assert.ok(Math.abs(cached.offsetSec - -4.0) <= 0.2);
    } finally {
      await session.close();
    }
  });

  it('defers auto-sync to background, caches the offset and reuses it aligned on reopen', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-deferred-sync');
    mkdirSync(cacheRoot, { recursive: true });
    const options = {
      videoUrl: `${baseUrl}/video-long.mp4`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      syncCacheKey: 'release-deferred',
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: false,
      deferBackground: true,
      autoSyncWaitMs: 0,
      autoSyncTimeoutMs: 12_000,
    };
    const first = await createHlsSession(options);
    try {
      const seg0 = await first.getSegment(0);
      assert.ok(seg0.size > 0);
      const cached = await waitForSyncCacheEntry(
        cacheRoot,
        'release-deferred',
        (entry) =>
          entry.state === 'ok' && Math.abs(entry.offsetSec - -4.0) <= 0.2
      );
      assert.ok(Math.abs(cached.offsetSec - -4.0) <= 0.2);
    } finally {
      await first.close();
    }
    const indexAfterFirst = JSON.parse(
      readFileSync(join(sessionCacheDir(cacheRoot), 'index.json'), 'utf8')
    ) as {
      audioOffsetSec?: number;
      bytes: number;
      segments: { bytes: number; offsetSec?: number }[];
    };
    assert.equal(indexAfterFirst.audioOffsetSec, undefined);
    assert.equal(indexAfterFirst.segments[0].offsetSec, 0);
    assert.ok(indexAfterFirst.segments[0].bytes > 0);

    const second = await createHlsSession(options);
    const indexOnReopen = JSON.parse(
      readFileSync(join(sessionCacheDir(cacheRoot), 'index.json'), 'utf8')
    ) as {
      audioOffsetSec?: number;
      bytes: number;
      segments: { bytes: number; offsetSec?: number }[];
    };
    assert.ok(
      typeof indexOnReopen.audioOffsetSec === 'number' &&
        Math.abs(indexOnReopen.audioOffsetSec - -4.0) <= 0.2,
      `expected cached ~ -4.0s offset, got ${indexOnReopen.audioOffsetSec}`
    );
    assert.equal(indexOnReopen.bytes, 0, 'stale offset-0 segments must be dropped');
    assert.equal(indexOnReopen.segments[0].bytes, 0);

    let seg2: { file: string; size: number };
    try {
      seg2 = await second.getSegment(2);
      assert.ok(seg2.size > 0);
    } finally {
      await second.close();
    }
    const indexAfterSeg = JSON.parse(
      readFileSync(join(sessionCacheDir(cacheRoot), 'index.json'), 'utf8')
    ) as { segments: { offsetSec?: number }[] };
    assert.equal(
      indexAfterSeg.segments[2].offsetSec,
      indexOnReopen.audioOffsetSec
    );
    const probe = JSON.parse(
      execFileSync(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_entries', 'stream=codec_type,start_time', seg2.file],
        { encoding: 'utf8' }
      )
    ) as { streams: { codec_type: string; start_time: string }[] };
    const vStart = Number(probe.streams.find((s) => s.codec_type === 'video')?.start_time);
    const aStart = Number(probe.streams.find((s) => s.codec_type === 'audio')?.start_time);
    assert.ok(Number.isFinite(vStart) && Number.isFinite(aStart));
    assert.ok(
      Math.abs(vStart - aStart) <= 0.3,
      `expected aligned PTS after cached reopen, got video=${vStart} audio=${aStart}`
    );
  });

  it('reports only the background re-run calls after a deferred auto-sync', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-deferred-rerun-sync');
    mkdirSync(cacheRoot, { recursive: true });
    const { lines } = await captureLogsDuring(async () => {
      const session = await createHlsSession({
        videoUrl: `${baseUrl}/video-long.mp4`,
        audioUrl: `${baseUrl}/donor.mp4`,
        audioDurationSec: 20,
        syncCacheKey: 'release-deferred-rerun',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: true,
        deferBackground: true,
        autoSyncWaitMs: 0,
        autoSyncTimeoutMs: 12_000,
      });
      try {
        const seg0 = await session.getSegment(0);
        assert.ok(seg0.size > 0);
        const cached = await waitForSyncCacheEntry(
          cacheRoot,
          'release-deferred-rerun',
          (entry) =>
            entry.state === 'ok' && Math.abs(entry.offsetSec - -4.0) <= 0.2
        );
        assert.ok(Math.abs(cached.offsetSec - -4.0) <= 0.2);
      } finally {
        await session.close();
      }
    });
    const deferredLog = lines.find(
      (line) => line.msg === 'HLS auto-sync deferred to background'
    );
    assert.ok(deferredLog, 'expected the deferred auto-sync log');
    assert.equal(deferredLog.waitOutcome, 'deferred');
    assert.equal(deferredLog.abortedBy, 'critical-wait');
    const resultLogs = lines.filter(
      (line) => line.msg === 'HLS auto-sync result'
    );
    assert.ok(resultLogs.length >= 1, 'expected the background result log');
    const resultLog = resultLogs[resultLogs.length - 1];
    const calls = resultLog.calls as Array<{ caller?: string }>;
    assert.ok(Array.isArray(calls) && calls.length > 0);
    const callers = calls.map((call) => call.caller);
    assert.equal(
      new Set(callers).size,
      callers.length,
      `background result must not retain cancelled first-attempt calls: ${callers.join(', ')}`
    );
  });

  it('skips auto-sync during the 90 second cached timeout', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-timeout-sync');
    mkdirSync(cacheRoot, { recursive: true });
    const updatedAt = Date.now();
    writeFileSync(
      join(cacheRoot, 'sync-offsets.json'),
      JSON.stringify([
        ['release-timeout', { offsetSec: 0, state: 'timeout', updatedAt }],
      ])
    );
    const startedAt = Date.now();
    const { result: session, lines } = await captureLogsDuring(() =>
      createHlsSession({
        videoUrl: `${baseUrl}/video-long.mp4`,
        audioUrl: `${baseUrl}/donor.mp4`,
        audioDurationSec: 20,
        syncCacheKey: 'release-timeout',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
        deferBackground: true,
        autoSyncWaitMs: 6_000,
        autoSyncTimeoutMs: 12_000,
      })
    );
    const openedMs = Date.now() - startedAt;
    try {
      assert.ok(openedMs < 5_000, `cached timeout should skip waiting, took ${openedMs}ms`);
      const index = JSON.parse(
        readFileSync(join(sessionCacheDir(cacheRoot), 'index.json'), 'utf8')
      ) as { audioOffsetSec?: number };
      assert.equal(index.audioOffsetSec, undefined);
      const cached = readSyncCacheRows(cacheRoot).find(
        ([key]) => key === 'release-timeout'
      )?.[1];
      assert.ok(cached);
      assert.equal(cached.state, 'timeout');
      assert.equal(cached.updatedAt, updatedAt);
      const skippedLog = lines.find(
        (line) => line.msg === 'HLS auto-sync skipped (cached timeout)'
      );
      assert.ok(skippedLog, 'expected the cached-timeout skip log');
      assert.equal(skippedLog.retryAfterMs, 90_000);
      assert.ok(
        typeof skippedLog.waitMs !== 'number' || skippedLog.waitMs === 0,
        'cached timeout must skip detection without waiting'
      );
      assert.deepEqual(skippedLog.calls, undefined);
    } finally {
      await session.close();
    }
  });

  it('expires the cached auto-sync timeout after 91 seconds and retries detection', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-expired-timeout');
    mkdirSync(cacheRoot, { recursive: true });
    writeFileSync(
      join(cacheRoot, 'sync-offsets.json'),
      JSON.stringify([
        [
          'release-expired',
          {
            offsetSec: 0,
            state: 'timeout',
            updatedAt: Date.now() - 91_000,
          },
        ],
      ])
    );
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/video-long.mp4`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      syncCacheKey: 'release-expired',
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: false,
      deferBackground: true,
      autoSyncWaitMs: 0,
      autoSyncTimeoutMs: 12_000,
    });
    try {
      const cached = await waitForSyncCacheEntry(
        cacheRoot,
        'release-expired',
        (entry) =>
          entry.state === 'ok' && Math.abs(entry.offsetSec - -4.0) <= 0.2
      );
      assert.ok(Math.abs(cached.offsetSec - -4.0) <= 0.2);
    } finally {
      await session.close();
    }
  });

  it('re-evaluates a legacy ok offset entry without dub-track alignment', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-legacy-ok');
    mkdirSync(cacheRoot, { recursive: true });
    const updatedAt = Date.now() - 20 * 24 * 60 * 60 * 1000;
    writeFileSync(
      join(cacheRoot, 'sync-offsets.json'),
      JSON.stringify([
        ['release-legacy', { offsetSec: 1.75, updatedAt }],
      ])
    );
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/video-long.mp4`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      syncCacheKey: 'release-legacy',
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: false,
      deferBackground: true,
      autoSyncWaitMs: 12_000,
      autoSyncTimeoutMs: 12_000,
    });
    try {
      const index = JSON.parse(
        readFileSync(join(sessionCacheDir(cacheRoot), 'index.json'), 'utf8')
      ) as { audioOffsetSec?: number };
      assert.ok(
        typeof index.audioOffsetSec === 'number' &&
          Math.abs(index.audioOffsetSec + 4.0) <= 0.2,
        `legacy entry should be re-detected, got ${index.audioOffsetSec}`
      );
      const cached = readSyncCacheRows(cacheRoot).find(
        ([key]) => key === 'release-legacy'
      )?.[1];
      assert.ok(cached && Math.abs(cached.offsetSec + 4.0) <= 0.2);
    } finally {
      await session.close();
    }
  });

  it('syncs a pure PAL 25fps donor with +2s intro offset and rejects a PAL donor with a 2s mid-episode cut', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const palRatio = 24000 / 1001 / 25;
    const ntscFile = join(rootDir, 'pal-test-ntsc.mp4');
    const palIntroFile = join(rootDir, 'pal-test-intro.mp4');
    const palCutFile = join(rootDir, 'pal-test-cut.mp4');
    // 30s 23.976fps scene-rich video (testsrc2 guarantees high contrast & motion at every probe point).
    execFileSync(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24000/1001:duration=30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        ntscFile,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    // Pure PAL speedup (25fps) with a 2.0s intro prepended at the start.
    execFileSync(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'color=c=blue:size=320x180:rate=25:duration=2',
        '-i', ntscFile,
        '-filter_complex',
        `[1:v]setpts=${palRatio.toFixed(6)}*PTS,fps=25[main];[0:v][main]concat=n=2:v=1:a=0[v]`,
        '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        palIntroFile,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    // PAL speedup (25fps) with a 2.0s regional cut removed from the middle (12s..14s in NTSC time).
    execFileSync(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', ntscFile,
        '-filter_complex',
        `[0:v]trim=0:12,setpts=PTS-STARTPTS[a];[0:v]trim=14:30,setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1:a=0,setpts=${palRatio.toFixed(6)}*PTS,fps=25[v]`,
        '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        palCutFile,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const probeDur = (file: string) =>
      Number(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
          { encoding: 'utf8' }
        ).trim()
      );
    const ntscDur = probeDur(ntscFile);
    const palIntroDur = probeDur(palIntroFile);
    const palCutDur = probeDur(palCutFile);

    const pureResult = await detectAvOffsetSec({
      video: { type: 'url', url: ntscFile, durationSec: ntscDur },
      audioUrl: palIntroFile,
      audioDurationSec: palIntroDur,
      audioTempoRatio: palRatio,
      reportMismatch: true,
      timeoutMs: 12_000,
    });
    assert.ok(pureResult, 'expected pure PAL speedup sync result');
    assert.equal(pureResult.incompatibleCut, undefined);
    assert.equal(pureResult.mismatch, undefined);
    const expectedVideoTimelineOffset = 2.0 / palRatio;
    assert.ok(
      Math.abs(pureResult.offsetSec - expectedVideoTimelineOffset) <= 0.35,
      `expected PAL intro offset ~${expectedVideoTimelineOffset.toFixed(3)}s, got ${pureResult.offsetSec}`
    );

    const cutResult = await detectAvOffsetSec({
      video: { type: 'url', url: ntscFile, durationSec: ntscDur },
      audioUrl: palCutFile,
      audioDurationSec: palCutDur,
      audioTempoRatio: palRatio,
      reportMismatch: true,
      timeoutMs: 12_000,
    });
    assert.equal(cutResult?.incompatibleCut, true);
  });

  it('gates cross-file fallback on the 2.5s floor and the suspicious gap window', () => {
    assert.equal(canAttemptCrossFileSync(1500, 1430, 2_499), false);
    assert.equal(canAttemptCrossFileSync(1500, 1430, 2_500), true);
    assert.equal(canAttemptCrossFileSync(1500, 1430, 10_000, true), false);
    assert.equal(canAttemptCrossFileSync(1500, 1500, 10_000), false);
    assert.equal(canAttemptCrossFileSync(1500, 1400, 10_000), false);
  });

  it('runs suspicious direct A/V before dub with a 12s cap and bounded sequential dub', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-suspicious-order');
    mkdirSync(cacheRoot, { recursive: true });
    const { result: session, lines } = await captureLogsDuring(() =>
      createHlsSession({
        videoUrl: `${baseUrl}/video-long.mp4`,
        audioUrl: `${baseUrl}/donor.mp4`,
        audioDurationSec: 20,
        requireSyncConfirm: true,
        syncCacheKey: 'release-suspicious-order',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
        deferBackground: true,
        autoSyncWaitMs: 12_000,
        autoSyncTimeoutMs: 12_000,
      })
    );
    try {
      const resultLog = lines.find((line) => line.msg === 'HLS auto-sync result');
      assert.ok(resultLog, 'expected the HLS auto-sync result log');
      const calls = resultLog.calls as Array<{ caller?: string; timeoutMs?: number }>;
      const callers = calls.map((call) => call.caller);
      const avIndex = callers.indexOf('hls-av');
      const dubIndex = callers.indexOf('hls-parallel');
      assert.ok(avIndex >= 0, 'expected the hls-av call');
      assert.ok(dubIndex > avIndex, `expected hls-av before hls-parallel, got ${callers.join(',')}`);
      assert.equal(calls[avIndex].timeoutMs, 12_000);
      assert.ok(
        typeof calls[dubIndex].timeoutMs === 'number' &&
          calls[dubIndex].timeoutMs! > 0 &&
          calls[dubIndex].timeoutMs! <= 14_000
      );
      assert.equal(callers.includes('hls-ref-audio'), false);
      assert.equal(resultLog.detected, true);
      assert.ok(
        Math.abs((resultLog.offsetSec as number) + 4.0) <= 0.2,
        `expected ~ -4.0s offset, got ${resultLog.offsetSec}`
      );
    } finally {
      await session.close();
    }
  });

  it('falls back to bounded reference-audio after suspicious A/V returns null', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-suspicious-ref-fallback');
    mkdirSync(cacheRoot, { recursive: true });
    const { result: session, lines } = await captureLogsDuring(() =>
      createHlsSession({
        videoUrl: `${baseUrl}/video-blank.mp4`,
        audioUrl: `${baseUrl}/donor.mp4`,
        audioDurationSec: 24,
        requireSyncConfirm: true,
        syncCacheKey: 'release-suspicious-ref-fallback',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
        deferBackground: true,
        autoSyncWaitMs: 12_000,
        autoSyncTimeoutMs: 12_000,
      })
    );
    try {
      const resultLog = lines.find((line) => line.msg === 'HLS auto-sync result');
      assert.ok(resultLog, 'expected the HLS auto-sync result log');
      const calls = resultLog.calls as Array<{ caller?: string; timeoutMs?: number }>;
      const callers = calls.map((call) => call.caller);
      const avIndex = callers.indexOf('hls-av');
      const refIndex = callers.indexOf('hls-ref-audio');
      assert.ok(avIndex >= 0, 'expected the hls-av call');
      assert.ok(refIndex > avIndex, `expected hls-ref-audio after hls-av, got ${callers.join(',')}`);
      assert.equal(callers.includes('hls-parallel'), false);
      assert.equal(calls[refIndex].timeoutMs, 5_000);
      assert.equal(resultLog.detected, false);
      const cached = readSyncCacheRows(cacheRoot).find(
        ([key]) => key === 'release-suspicious-ref-fallback'
      )?.[1];
      assert.ok(cached, 'expected the symmetric timeout outcome to be cached');
      assert.equal(cached.state, 'timeout');
    } finally {
      await session.close();
    }
  });

  it('isolates a late-check timeout from successful early detection diagnostics', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const stallServer = createServer((req, res) => {
      const match = /^\/window\/(\d+)\/(\d+)\.m3u8$/.exec(req.url ?? '');
      if (match && Number(match[1]) < 3) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        const lines = [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-TARGETDURATION:4',
          `#EXT-X-MEDIA-SEQUENCE:${start}`,
        ];
        for (let i = start; i <= end; i++) {
          lines.push('#EXTINF:4.000,', `${baseUrl}/hls/v${i}.ts`);
        }
        lines.push('#EXT-X-ENDLIST');
        res
          .writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
          .end(lines.join('\n'));
        return;
      }
      // Late-check windows (segment index >= 3) stall until ffmpeg times out.
    });
    await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', resolve));
    const stallPort = (stallServer.address() as AddressInfo).port;
    const segments = Array.from({ length: 6 }, (_, index) => ({
      index,
      start: index * 4,
      end: (index + 1) * 4,
      duration: 4,
      url: `${baseUrl}/hls/v${index}.ts`,
    }));
    try {
      const diagnostics: SyncCallDiagnostics = { caller: 'hls-av' };
      const result = await detectAvOffsetSec({
        video: {
          type: 'hls',
          durationSec: 24,
          segments,
          proxy: {
            buildWindowPlaylist: () => '',
            windowUrl: (startIndex, lastIndex) =>
              `http://127.0.0.1:${stallPort}/window/${startIndex}/${lastIndex}.m3u8`,
          },
        },
        audioUrl: `${baseUrl}/donor.mp4`,
        audioDurationSec: 20,
        timeoutMs: 3_000,
        diagnostics,
      });
      assert.ok(result, 'expected early detection to survive the late-check timeout');
      assert.ok(Math.abs(result.offsetSec + 4.0) <= 0.2);
      assert.equal(result.incompatibleCut, undefined);
      assert.equal(diagnostics.stderrClass, undefined);
      assert.equal(diagnostics.stderrTail, undefined);
      assert.ok((diagnostics.bytesRead ?? 0) > 0);
      assert.ok((diagnostics.extractMs ?? 0) > 0);
      assert.equal(diagnostics.lateCheckTimedOut, true);
    } finally {
      stallServer.closeAllConnections?.();
      await new Promise<void>((resolve) => stallServer.close(() => resolve()));
    }
  });

  it('does not persist a timeout outcome when auto-sync is aborted before settling', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-abort-sync');
    mkdirSync(cacheRoot, { recursive: true });
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/video-long.mp4`,
      audioUrl: `${baseUrl}/donor.mp4`,
      audioDurationSec: 20,
      syncCacheKey: 'release-abort',
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: false,
      deferBackground: true,
      autoSyncWaitMs: 0,
      autoSyncTimeoutMs: 12_000,
    });
    await session.close();
    await delay(500);
    const cached = readSyncCacheRows(cacheRoot).find(
      ([key]) => key === 'release-abort'
    );
    assert.equal(cached, undefined, 'aborted auto-sync must not write a timeout cache');
  });

  it('uses one continuous coarse window up to 36s gap (no blind middle gap) and splits very large gaps', () => {
    const refTime = 700;
    const audioDur = 3170;

    // +27s gap (e.g. From S01E01): single window covers [-4, +31] with zero blind gap around +10..+17s.
    const medium = buildCoarseWindows(refTime, 27, audioDur);
    assert.equal(medium.length, 1);
    assert.ok(medium[0].startSec <= refTime - 4);
    assert.ok(medium[0].startSec + medium[0].durationSec >= refTime + 31);
    assert.ok(
      refTime + 13 >= medium[0].startSec &&
        refTime + 13 <= medium[0].startSec + medium[0].durationSec
    );

    // Negative -24s gap also gets one continuous window covering [-28, +4].
    const neg = buildCoarseWindows(refTime, -24, audioDur);
    assert.equal(neg.length, 1);
    assert.ok(neg[0].startSec <= refTime - 28);
    assert.ok(neg[0].startSec + neg[0].durationSec >= refTime + 4);

    // Very large +65s recap still splits into two bounded windows.
    const large = buildCoarseWindows(refTime, 65, audioDur);
    assert.equal(large.length, 2);
  });
});
