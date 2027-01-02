import { after, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHlsSession } from './hls-session.js';
import {
  _audioSyncTestConstants,
  aggregateResults,
  buildDecodeCrossFileWindowArgs,
  buildDecodeWindowArgs,
  buildProbeStreamsArgs,
  buildSingleAudioStreamArgs,
  detectDubOffsetSec,
  detectReferenceAudioOffsetSec,
  hasStrictCrossFileConsensus,
  hasStrictReferenceAudioConsensus,
  normaliseLanguage,
  parseProbedStreams,
  pickReferenceStream,
  pickSharedReferenceStreams,
  pickVideoReferenceStream,
  planRefAudioCenters,
  probeFromSnapshot,
  probeSnapshotFromMediaInfo,
  refAudioCenterSliceBudgetMs,
  refAudioWindowConcurrency,
  refAudioWindowTimeoutCapMs,
  shouldRunExtraRefAudioRound,
  type StreamInfo,
  type SyncProbeSnapshot,
  type SyncSnapshotTrackInput,
} from './audio-sync.js';
import type { SyncCallDiagnostics } from './sync-diagnostics.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';

const SR = 16_000;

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

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Stereo {
  left: Float32Array;
  right: Float32Array;
}

/** Shared music/effects bed: changing panned chords + panned noise bursts. */
function makeMusicBed(durationSec: number, seed: number, mono = false): Stereo {
  const n = Math.round(durationSec * SR);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const rng = mulberry32(seed);
  const roots = [110, 130.81, 146.83, 164.81, 98, 123.47, 174.61, 92.5];
  const partials: Array<[number, number]> = [
    [0.25, 1],
    [0.18, 1.5],
    [0.12, 2],
    [0.2, 0.5],
  ];
  for (let seg = 0; seg * 4 < durationSec; seg++) {
    const a = seg * 4 * SR;
    const b = Math.min(n, (seg + 1) * 4 * SR);
    const root = roots[seg % roots.length];
    const envRate = 0.2 + 0.12 * (seg % 3);
    const envPhase = rng() * 6;
    for (let k = 0; k < partials.length; k++) {
      const [amp, mult] = partials[k];
      const pan = mono ? 0.5 : [0.15, 0.85, 0.35, 0.65][k];
      const phase = k * 0.3 + rng() * 3;
      const freq = root * mult;
      for (let i = a; i < b; i++) {
        const t = i / SR;
        const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * envRate * t + envPhase);
        const sig = amp * Math.sin(2 * Math.PI * freq * t + phase) * env * 0.9;
        left[i] += sig * (1 - pan);
        right[i] += sig * pan;
      }
    }
  }
  const burstCount = Math.round(durationSec * 0.7);
  for (let k = 0; k < burstCount; k++) {
    const start = Math.floor(rng() * Math.max(1, durationSec - 1.2) * SR);
    const len = Math.floor((0.08 + rng() * 0.42) * SR);
    const end = Math.min(n, start + len);
    const pan = mono ? 0.5 : 0.15 + rng() * 0.7;
    for (let i = start; i < end; i++) {
      const x = (i - start) / Math.max(1, end - start);
      const noise = (rng() * 2 - 1) * Math.exp(-4 * x) * 0.35;
      left[i] += noise * (1 - pan);
      right[i] += noise * pan;
    }
  }
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    left[i] += 0.06 * Math.sin(2 * Math.PI * 45 * t);
    right[i] += 0.06 * Math.sin(2 * Math.PI * (mono ? 45 : 47) * t);
  }
  return { left, right };
}

/** Voiced, syllable-modulated centre dialogue; different seeds/pitch are independent. */
function makeSpeech(
  durationSec: number,
  seed: number,
  pitchBase: number,
  amplitude: number
): Float32Array {
  const n = Math.round(durationSec * SR);
  const out = new Float32Array(n);
  const rng = mulberry32(seed);
  let pos = 0.2 + rng() * 0.8;
  while (pos < durationSec - 0.6) {
    const lenSec = Math.min(0.7 + rng() * 1.9, durationSec - pos - 0.15);
    if (lenSec < 0.3) break;
    const a = Math.floor(pos * SR);
    const b = Math.min(n, a + Math.floor(lenSec * SR));
    const syllables = 3 + rng() * 2;
    const phase = rng() * 3;
    const f0 = pitchBase * (0.85 + rng() * 0.3);
    for (let i = a; i < b; i++) {
      const t = (i - a) / SR;
      const edge = Math.min(1, t / 0.04, (b - i) / (0.04 * SR));
      const env =
        Math.pow(Math.abs(Math.sin(Math.PI * syllables * t + phase)), 1.6) *
        edge;
      const wobble = 1 + 0.05 * Math.sin(2 * Math.PI * 2.3 * t);
      const p = 2 * Math.PI * f0 * t * wobble;
      const voiced =
        Math.sin(p) +
        0.5 * Math.sin(2 * p + 0.4) +
        0.28 * Math.sin(3 * p + 1.1) +
        0.14 * Math.sin(5 * p + 0.2);
      const fric = (rng() * 2 - 1) * 0.12;
      out[i] += amplitude * env * (voiced * 0.3 + fric);
    }
    pos += lenSec + 0.25 + rng() * 1.1;
  }
  return out;
}

function addCenterDialogue(
  bed: Stereo,
  durationSec: number,
  seed: number,
  pitchBase: number,
  sideSpeech = 0.012
): void {
  const main = makeSpeech(durationSec, seed, pitchBase, 0.2);
  const bleed = makeSpeech(durationSec, seed + 100, pitchBase * 1.1, sideSpeech);
  for (let i = 0; i < bed.left.length; i++) {
    bed.left[i] += main[i] + bleed[i];
    bed.right[i] += main[i] - bleed[i];
  }
}

function shiftTracks(track: Stereo, delaySec: number): Stereo {
  const n = track.left.length;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  const d = Math.round(delaySec * SR);
  if (d >= 0) {
    left.set(track.left.subarray(0, n - d), d);
    right.set(track.right.subarray(0, n - d), d);
  } else {
    left.set(track.left.subarray(-d), 0);
    right.set(track.right.subarray(-d), 0);
  }
  return { left, right };
}

function writeStereoWav(file: string, track: Stereo): void {
  const frames = track.left.length;
  const dataBytes = frames * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, track.left[i]));
    const r = Math.max(-1, Math.min(1, track.right[i]));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 46 + i * 4);
  }
  writeFileSync(file, buf);
}

interface FixtureOptions {
  durationSec: number;
  delaySec: number;
  /** `independent` uses unrelated music/effects on each track (must not verify). */
  bed?: 'stereo' | 'mono' | 'independent';
  /** File contains only the target track; there is no reference to measure. */
  singleTrack?: boolean;
  containerStartDelaySec?: number;
  container?: 'mkv' | 'mp4';
  video?: 'black' | 'testsrc2';
}

function buildFixture(dir: string, name: string, options: FixtureOptions): string {
  const { durationSec, delaySec } = options;
  const bedKind = options.bed ?? 'stereo';
  const refBed = makeMusicBed(durationSec, 42, bedKind === 'mono');
  addCenterDialogue(refBed, durationSec, 1, 190);
  const targetBed =
    bedKind === 'independent'
      ? makeMusicBed(durationSec, 99, false)
      : makeMusicBed(durationSec, 42, bedKind === 'mono');
  addCenterDialogue(targetBed, durationSec, 3, 130);
  const shiftedTarget = shiftTracks(targetBed, delaySec);
  const refWav = join(dir, `${name}-ref.wav`);
  const tgtWav = join(dir, `${name}-tgt.wav`);
  if (!options.singleTrack) writeStereoWav(refWav, refBed);
  writeStereoWav(tgtWav, shiftedTarget);
  const out = join(dir, `${name}.${options.container ?? 'mkv'}`);
  const containerArgs =
    options.container === 'mp4'
      ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']
      : ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'pcm_s16le'];
  const videoSource =
    options.video === 'testsrc2'
      ? `testsrc2=size=160x90:rate=24:duration=${durationSec}`
      : `color=c=black:s=160x90:r=10:d=${durationSec}`;
  const audioInputs = options.singleTrack
    ? ['-i', tgtWav]
    : options.containerStartDelaySec !== undefined
      ? [
          '-i',
          refWav,
          '-itsoffset',
          options.containerStartDelaySec.toFixed(3),
          '-i',
          tgtWav,
        ]
      : ['-i', refWav, '-i', tgtWav];
  const maps = options.singleTrack
    ? ['-map', '1:a:0']
    : ['-map', '1:a:0', '-map', '2:a:0'];
  execFileSync(
    'ffmpeg',
    [
      '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', videoSource,
      ...audioInputs,
      '-map', '0:v:0',
      ...maps,
      '-metadata:s:a:0', 'language=eng',
      ...(options.singleTrack ? [] : ['-metadata:s:a:1', 'language=por']),
      ...containerArgs,
      out,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return out;
}

function padForMinFile(buf: Buffer): Buffer {
  // httpReader rejects ranged files under 16 MiB as non-releases; trailing
  // zeros after a faststart moov atom are ignored by the readers.
  return Buffer.concat([buf, Buffer.alloc(17 * 1024 * 1024)]);
}

function serveRangedBuffer(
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

describe('dubbed audio track auto-sync', () => {
  let rootDir: string;
  let server: Server | undefined;
  let baseUrl = '';
  let donorDubMp4 = Buffer.alloc(0);
  let videoBodyMp4 = Buffer.alloc(0);
  let stallNextSeek = false;
  let stalledRequests = 0;
  let stallPathRequests = 0;

  before(async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    rootDir = mkdtempSync(join(tmpdir(), 'aiostreams-dub-sync-'));
    if (!HAVE_FFMPEG) return;

    donorDubMp4 = padForMinFile(
      readFileSync(
        buildFixture(rootDir, 'donor-dub', {
          durationSec: 12,
          delaySec: 0.2,
          container: 'mp4',
          video: 'testsrc2',
        })
      )
    );

    // Main video: 2s navy intro + 12s testsrc2 body. Donor video starts at the
    // body, so video alignment needs audioTime = videoTime - 2.0; the donor's
    // dub track is another +0.2s late, giving a total of -1.8s.
    const bodyPath = join(rootDir, 'body.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=12',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-keyint_min', '48',
        '-movflags', '+faststart',
        bodyPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const mainPath = join(rootDir, 'main.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'color=c=navy:size=160x90:rate=24:duration=2',
        '-i', bodyPath,
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
        '-map', '[v]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-keyint_min', '24',
        '-sc_threshold', '0', '-movflags', '+faststart',
        mainPath,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    videoBodyMp4 = padForMinFile(readFileSync(mainPath));

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (pathname === '/video-main.mp4') {
        serveRangedBuffer(req, res, videoBodyMp4, 'video/mp4');
        return;
      }
      if (pathname === '/donor-dub.mp4') {
        serveRangedBuffer(req, res, donorDubMp4, 'video/mp4');
        return;
      }
      if (pathname === '/donor-dub-stall.mp4') {
        stallPathRequests++;
        const range = String(req.headers.range ?? '');
        const seekMatch = /^bytes=(\d+)-/.exec(range);
        const start = seekMatch ? Number(seekMatch[1]) : 0;
        // The first three range requests belong to ffprobe probing the file;
        // only delay a later window seek so the probe itself still completes.
        if (stallNextSeek && stallPathRequests > 3 && start > 0) {
          stallNextSeek = false;
          stalledRequests++;
          setTimeout(() => {
            if (!res.destroyed) {
              serveRangedBuffer(req, res, donorDubMp4, 'video/mp4');
            }
          }, 5_500);
          return;
        }
        serveRangedBuffer(req, res, donorDubMp4, 'video/mp4');
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    rmSync(rootDir, { recursive: true, force: true });
    mock.restoreAll();
  });

  it('detects a late or early dub track across both stereo bed channels', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cases: Array<[string, number]> = [
      ['zero', 0],
      ['late', 0.2],
      ['early', -0.15],
      ['late-400', 0.4],
    ];
    for (const [name, delay] of cases) {
      const file = buildFixture(rootDir, `stereo-${name}`, {
        durationSec: 30,
        delaySec: delay,
      });
      const result = await detectDubOffsetSec({
        audioUrl: file,
        audioTrackIndex: 1,
        durationSec: 30,
        timeoutMs: 15_000,
      });
      assert.ok(result, `${name}: expected a verified dub offset`);
      assert.ok(
        Math.abs(result.offsetSec - delay) <= 0.02,
        `${name}: expected ${delay}s, got ${result.offsetSec}s`
      );
      assert.ok(result.agreeingWindows >= 3);
      assert.ok(result.spreadSec <= 0.03);
    }
  });

  it('reports dub diagnostics on a successful detection', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const file = buildFixture(rootDir, 'diagnostics-dub', {
      durationSec: 30,
      delaySec: 0.2,
    });
    const diagnostics: SyncCallDiagnostics = { caller: 'hls-parallel' };
    const result = await detectDubOffsetSec({
      audioUrl: file,
      audioTrackIndex: 1,
      durationSec: 30,
      timeoutMs: 15_000,
      diagnostics,
    });
    assert.ok(result, 'expected the diagnostics fixture to detect');
    assert.equal(diagnostics.caller, 'hls-parallel');
    assert.equal(diagnostics.timeoutMs, 15_000);
    assert.equal(typeof diagnostics.elapsedMs, 'number');
    assert.ok((diagnostics.elapsedMs ?? 0) > 0);
    assert.ok((diagnostics.probeMs ?? -1) >= 0);
    assert.ok((diagnostics.extractMs ?? 0) > 0);
    assert.ok((diagnostics.dspMs ?? 0) > 0);
    assert.equal(diagnostics.perWindowTimeoutMs, 7_000);
    assert.ok((diagnostics.windowsSucceeded ?? 0) >= 3);
    assert.equal(diagnostics.windowsTimedOut, 0);
    assert.ok((diagnostics.bestClusterSize ?? 0) >= 3);
    assert.ok(
      (diagnostics.bestClusterSpreadSec ?? Infinity) <= 0.03,
      `cluster spread ${diagnostics.bestClusterSpreadSec}`
    );
    assert.ok((diagnostics.bestClusterScore ?? 0) > 0);
    assert.equal(diagnostics.stderrClass, undefined);
    assert.equal(diagnostics.stderrTail, undefined);
    assert.equal(diagnostics.bytesRead, undefined);

    // Parity: enabling diagnostics must not change the detection result.
    const baseline = await detectDubOffsetSec({
      audioUrl: file,
      audioTrackIndex: 1,
      durationSec: 30,
      timeoutMs: 15_000,
    });
    assert.ok(baseline, 'expected the baseline call to detect');
    const sortWindows = (r: NonNullable<typeof result>): NonNullable<typeof result> => ({
      ...r,
      windows: [...r.windows].sort(
        (a, b) => a.startSec - b.startSec || a.mode.localeCompare(b.mode)
      ),
    });
    assert.deepEqual(withoutTiming(sortWindows(result)), withoutTiming(sortWindows(baseline)));
  });

  it('includes a per-track container start-time delay exactly once', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const file = buildFixture(rootDir, 'start-delay', {
      durationSec: 30,
      delaySec: 0,
      containerStartDelaySec: 0.25,
    });
    const result = await detectDubOffsetSec({
      audioUrl: file,
      audioTrackIndex: 1,
      durationSec: 30,
      timeoutMs: 15_000,
    });
    assert.ok(result);
    assert.ok(
      Math.abs(result.offsetSec - 0.25) <= 0.02,
      `expected 0.25s, got ${result.offsetSec}s`
    );
    assert.ok(
      result.containerStartDeltaSec !== undefined &&
        Math.abs(result.containerStartDeltaSec - 0.25) <= 0.01,
      `expected container delta 0.25s, got ${result.containerStartDeltaSec}`
    );
  });

  it('falls back to the mid channel when the music bed is mono', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const file = buildFixture(rootDir, 'mono-bed', {
      durationSec: 30,
      delaySec: 0.2,
      bed: 'mono',
    });
    const result = await detectDubOffsetSec({
      audioUrl: file,
      audioTrackIndex: 1,
      durationSec: 30,
      timeoutMs: 15_000,
    });
    assert.ok(result, 'expected mono music bed detection via mid channel');
    assert.ok(
      Math.abs(result.offsetSec - 0.2) <= 0.02,
      `expected 0.2s, got ${result.offsetSec}s`
    );
    assert.ok(result.windows.some((w) => w.mode === 'mid'));
  });

  it('stays inconclusive when tracks have unrelated music/effects or no reference', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const independent = buildFixture(rootDir, 'independent', {
      durationSec: 30,
      delaySec: 0.2,
      bed: 'independent',
    });
    assert.equal(
      await detectDubOffsetSec({
        audioUrl: independent,
        audioTrackIndex: 1,
        durationSec: 30,
        timeoutMs: 15_000,
      }),
      null,
      'unrelated beds must not produce a correction'
    );
    const single = buildFixture(rootDir, 'single-track', {
      durationSec: 30,
      delaySec: 0.2,
      singleTrack: true,
    });
    assert.equal(
      await detectDubOffsetSec({
        audioUrl: single,
        audioTrackIndex: 0,
        durationSec: 30,
        timeoutMs: 15_000,
      }),
      null,
      'a file without a reference track must stay unverified'
    );
  });

  it('detects the delay through lossy AAC audio', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const file = buildFixture(rootDir, 'lossy', {
      durationSec: 30,
      delaySec: 0.2,
      container: 'mp4',
    });
    const result = await detectDubOffsetSec({
      audioUrl: file,
      audioTrackIndex: 1,
      durationSec: 30,
      timeoutMs: 15_000,
    });
    assert.ok(result);
    assert.ok(
      Math.abs(result.offsetSec - 0.2) <= 0.03,
      `expected ~0.2s, got ${result.offsetSec}s`
    );
  });

  it('keeps verifying when one initial window stalls on a slow seek', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    stallNextSeek = true;
    stalledRequests = 0;
    stallPathRequests = 0;
    try {
      const result = await detectDubOffsetSec({
        audioUrl: `${baseUrl}/donor-dub-stall.mp4`,
        audioTrackIndex: 1,
        durationSec: 12,
        timeoutMs: 14_000,
      });
      assert.equal(stalledRequests, 1, 'expected the stalled seek request');
      assert.ok(result, 'expected a verified offset after the slow window');
      assert.ok(
        Math.abs(result.offsetSec - 0.2) <= 0.03,
        `expected ~0.2s, got ${result.offsetSec}s`
      );
    } finally {
      stallNextSeek = false;
    }
  });

  it('adds the dub delay to the video alignment in an HLS session', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const cacheRoot = join(rootDir, 'cache-integration');
    mkdirSync(cacheRoot, { recursive: true });
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/video-main.mp4`,
      audioUrl: `${baseUrl}/donor-dub.mp4`,
      audioTrackIndex: 1,
      audioDurationSec: 12,
      syncCacheKey: 'release-dub-integration',
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: false,
      deferBackground: true,
      autoSyncWaitMs: 15_000,
      autoSyncTimeoutMs: 15_000,
    });
    try {
      const dirs = execFileSync('ls', [cacheRoot], { encoding: 'utf8' })
        .trim()
        .split(/\s+/);
      const index = JSON.parse(
        readFileSync(join(cacheRoot, dirs[0], 'index.json'), 'utf8')
      ) as { audioOffsetSec?: number };
      assert.ok(
        typeof index.audioOffsetSec === 'number' &&
          Math.abs(index.audioOffsetSec + 1.8) <= 0.12,
        `expected video(-2.0) + dub(+0.2) ~ -1.8s, got ${index.audioOffsetSec}`
      );
      const rows = JSON.parse(
        readFileSync(join(cacheRoot, 'sync-offsets.json'), 'utf8')
      ) as Array<
        [
          string,
          {
            offsetSec: number;
            videoOffsetSec?: number;
            dubOffsetSec?: number;
            dubVerified?: boolean;
            syncVersion?: number;
            state?: string;
          },
        ]
      >;
      const cached = rows.find(([key]) => key === 'release-dub-integration')?.[1];
      assert.ok(cached, 'expected a persisted release sync entry');
      assert.equal(cached.dubVerified, true);
      assert.equal(cached.syncVersion, 3);
      assert.ok(
        typeof cached.videoOffsetSec === 'number' &&
          Math.abs(cached.videoOffsetSec + 2.0) <= 0.12,
        `expected videoOffsetSec ~ -2.0, got ${cached.videoOffsetSec}`
      );
      assert.ok(
        typeof cached.dubOffsetSec === 'number' &&
          Math.abs(cached.dubOffsetSec - 0.2) <= 0.03,
        `expected dubOffsetSec ~ 0.2, got ${cached.dubOffsetSec}`
      );
    } finally {
      await session.close();
    }
  });

  it('cross-file: detects offset between mono-track dub donor and separate reference file', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-cross-sync-'));
    try {
      const durationSec = 35;
      const refTrack = makeMusicBed(durationSec, 707);
      const dubBase = makeMusicBed(durationSec, 707);
      addCenterDialogue(refTrack, durationSec, 708, 125);
      addCenterDialogue(dubBase, durationSec, 709, 210);
      const dubTrack = shiftTracks(dubBase, 0.35);
      const refWav = join(tmp, 'cross-ref.wav');
      const dubWav = join(tmp, 'cross-dub.wav');
      const refMkv = join(tmp, 'cross-ref.mkv');
      const dubMkv = join(tmp, 'cross-dub.mkv');
      writeStereoWav(refWav, refTrack);
      writeStereoWav(dubWav, dubTrack);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', refWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', refMkv,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', dubWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=por', dubMkv,
      ]);

      const result = await detectDubOffsetSec({
        audioUrl: dubMkv,
        audioTrackIndex: 0,
        referenceUrl: refMkv,
        durationSec,
      });
      assert.ok(result, 'expected cross-file offset result');
      assert.equal(result.crossFile, true);
      assert.ok(result.agreeingWindows >= 3);
      assert.ok(
        Math.abs(result.offsetSec - 0.35) < 0.04,
        `expected ~0.35s, got ${result.offsetSec}`
      );

      // Pre-probed snapshots for donor and independent reference skip both ffprobes.
      const crossDiag: SyncCallDiagnostics = { caller: 'hls-cross-file' };
      const snapshotResult = await detectDubOffsetSec({
        audioUrl: dubMkv,
        audioTrackIndex: 0,
        referenceUrl: refMkv,
        durationSec,
        audioSnapshot: snapshotFromFfprobeFile(dubMkv),
        referenceSnapshot: snapshotFromFfprobeFile(refMkv),
        diagnostics: crossDiag,
      });
      assert.ok(snapshotResult, 'expected cross-file snapshot result');
      assert.equal(snapshotResult.crossFile, true);
      assert.equal(crossDiag.probeMs, 0, 'cross-file snapshots must skip both ffprobes');
      assert.ok(Math.abs(snapshotResult.offsetSec - result.offsetSec) <= 1e-9);
      assert.equal(snapshotResult.agreeingWindows, result.agreeingWindows);
      assert.equal(snapshotResult.referenceTrackIndex, result.referenceTrackIndex);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cross-file: returns null for unrelated audio files', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-cross-unrel-'));
    try {
      const durationSec = 35;
      const refTrack = makeMusicBed(durationSec, 801);
      const unrelatedTrack = makeMusicBed(durationSec, 999);
      addCenterDialogue(refTrack, durationSec, 802, 130);
      addCenterDialogue(unrelatedTrack, durationSec, 998, 220);
      const refWav = join(tmp, 'cross-unrel-ref.wav');
      const dubWav = join(tmp, 'cross-unrel-dub.wav');
      const refMkv = join(tmp, 'cross-unrel-ref.mkv');
      const dubMkv = join(tmp, 'cross-unrel-dub.mkv');
      writeStereoWav(refWav, refTrack);
      writeStereoWav(dubWav, unrelatedTrack);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', refWav, '-c:a', 'aac', '-b:a', '128k', refMkv,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', dubWav, '-c:a', 'aac', '-b:a', '128k', dubMkv,
      ]);

      const result = await detectDubOffsetSec({
        audioUrl: dubMkv,
        audioTrackIndex: 0,
        referenceUrl: refMkv,
        durationSec,
      });
      assert.equal(result, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('requires strict cross-file consensus thresholds', () => {
    const { CROSS_FILE_SYNC_MIN_CONFIDENCE, MIN_AGREEING_WINDOWS, MAX_CLUSTER_SPREAD_SEC } =
      _audioSyncTestConstants;
    const valid = {
      offsetSec: 0.35,
      confidence: CROSS_FILE_SYNC_MIN_CONFIDENCE,
      agreeingWindows: MIN_AGREEING_WINDOWS,
      spreadSec: MAX_CLUSTER_SPREAD_SEC,
    };
    assert.equal(hasStrictCrossFileConsensus(valid), true);
    assert.equal(hasStrictCrossFileConsensus(null), false);
    assert.equal(hasStrictCrossFileConsensus(undefined), false);
    for (const result of [
      { ...valid, confidence: CROSS_FILE_SYNC_MIN_CONFIDENCE - 0.001 },
      { ...valid, agreeingWindows: MIN_AGREEING_WINDOWS - 1 },
      { ...valid, spreadSec: MAX_CLUSTER_SPREAD_SEC + 0.001 },
      { ...valid, offsetSec: 0.995 },
      { ...valid, offsetSec: Number.NaN },
      { ...valid, confidence: Number.POSITIVE_INFINITY },
      { ...valid, spreadSec: Number.NaN },
    ]) {
      assert.equal(
        hasStrictCrossFileConsensus(result),
        false,
        JSON.stringify(result)
      );
    }
  });

  it('slices reference-audio budget per center and skips extra rounds below 2.5s', () => {
    const {
      REF_AUDIO_WINDOW_TIMEOUT_CAP_MS,
      REF_AUDIO_MIN_ROUND_MS,
    } = _audioSyncTestConstants;
    assert.equal(REF_AUDIO_WINDOW_TIMEOUT_CAP_MS, 5_000);
    assert.equal(REF_AUDIO_MIN_ROUND_MS, 2_500);
    assert.equal(refAudioCenterSliceBudgetMs(18_000, 2), 9_000);
    assert.equal(refAudioCenterSliceBudgetMs(18_000, 1), 18_000);
    assert.equal(refAudioCenterSliceBudgetMs(5_000, 2), 2_500);
    assert.equal(refAudioCenterSliceBudgetMs(4_999, 2), 2_499);
    assert.equal(refAudioCenterSliceBudgetMs(0, 2), 0);
    assert.equal(refAudioCenterSliceBudgetMs(18_000, 0), 0);
    assert.equal(refAudioCenterSliceBudgetMs(Number.NaN, 2), 0);
    assert.equal(shouldRunExtraRefAudioRound(2_500, 10_000), false);
    assert.equal(shouldRunExtraRefAudioRound(10_000, 2_500), false);
    assert.equal(shouldRunExtraRefAudioRound(2_499, 10_000), false);
    assert.equal(shouldRunExtraRefAudioRound(2_501, 2_501), true);
  });

  it('single-center ref-audio gets 7s windows and 3-way initial concurrency; multi-center stays 5s/2-way', () => {
    const {
      MIN_AGREEING_WINDOWS,
      WINDOW_TIMEOUT_MS,
      WINDOW_CONCURRENCY,
      CROSS_FILE_SYNC_MIN_CONFIDENCE,
      REF_AUDIO_MIN_CONFIDENCE,
      REF_AUDIO_WINDOW_TIMEOUT_CAP_MS,
      REF_AUDIO_SINGLE_CENTER_CONCURRENCY,
      REF_AUDIO_MIN_ROUND_MS,
    } = _audioSyncTestConstants;
    assert.equal(MIN_AGREEING_WINDOWS, 3);
    assert.equal(WINDOW_TIMEOUT_MS, 7_000);
    assert.equal(WINDOW_CONCURRENCY, 2);
    assert.equal(CROSS_FILE_SYNC_MIN_CONFIDENCE, 0.35);
    assert.equal(REF_AUDIO_MIN_CONFIDENCE, 0.35);
    assert.equal(REF_AUDIO_WINDOW_TIMEOUT_CAP_MS, 5_000);
    assert.equal(REF_AUDIO_SINGLE_CENTER_CONCURRENCY, 3);
    assert.equal(REF_AUDIO_MIN_ROUND_MS, 2_500);

    assert.equal(refAudioWindowTimeoutCapMs(1), 7_000);
    assert.equal(refAudioWindowTimeoutCapMs(2), 5_000);
    assert.equal(refAudioWindowTimeoutCapMs(3), 5_000);
    assert.equal(refAudioWindowTimeoutCapMs(0), 5_000);
    assert.equal(refAudioWindowConcurrency(1, true), 3);
    assert.equal(refAudioWindowConcurrency(1, false), 2);
    assert.equal(refAudioWindowConcurrency(2, true), 2);
    assert.equal(refAudioWindowConcurrency(2, false), 2);
    assert.equal(refAudioWindowConcurrency(0, true), 2);

    // Tight fallback budgets (< 7s) keep only the expectedOffset center so
    // windows get the full 5-6s budget instead of starving at ~2.5-3s each.
    assert.deepEqual(planRefAudioCenters(0.6, 5_000), [0.3]);
    assert.deepEqual(planRefAudioCenters(-2.13, 11_000), [-1.065]);
    assert.deepEqual(planRefAudioCenters(3.5, 11_000), [1.75]);
    assert.deepEqual(planRefAudioCenters(-3.5, 11_000), [-1.75]);
    assert.deepEqual(planRefAudioCenters(3.6, 11_000), [3.6, 0]);
    assert.deepEqual(planRefAudioCenters(-3.6, 11_000), [-3.6, 0]);
    assert.deepEqual(planRefAudioCenters(24, 11_000), [24, 0]);
    assert.deepEqual(planRefAudioCenters(24, 8_000), [24, 0]);
    assert.deepEqual(planRefAudioCenters(24, 7_000), [24, 0]);
    assert.deepEqual(planRefAudioCenters(24, 6_999), [24]);
    assert.deepEqual(planRefAudioCenters(24, 6_000), [24]);
    assert.deepEqual(planRefAudioCenters(-15, 5_000), [-15]);
    // Visual weak_fine hint takes priority, alone on tight budget or deduplicated first otherwise.
    assert.deepEqual(planRefAudioCenters(27, 6_000, 9.2), [9.2]);
    assert.deepEqual(planRefAudioCenters(27, 11_000, 9.2), [9.2, 27, 0]);
    assert.deepEqual(planRefAudioCenters(27, 11_000, 26.5), [26.5, 0]);

    // Exact [seed, seed + maxSpread] interval clustering finds valid clusters
    // even when no point sits near the midpoint, and allows up to 50ms spread
    // only for cross-language alignment.
    const edgeCluster = aggregateResults(
      [
        { startSec: 100, candidates: [{ startSec: 100, offsetSec: 0.0, score: 0.6, prominence: 0.3, mode: 'mid' }] },
        { startSec: 200, candidates: [{ startSec: 200, offsetSec: 0.004, score: 0.7, prominence: 0.3, mode: 'mid' }] },
        { startSec: 300, candidates: [{ startSec: 300, offsetSec: 0.025, score: 0.65, prominence: 0.3, mode: 'mid' }] },
      ],
      Infinity
    );
    assert.ok(edgeCluster, '25ms spread must match within 30ms cap without midpoint seed');
    assert.equal(edgeCluster.agreeing, 3);
    assert.equal(edgeCluster.spreadSec, 0.025);

    const crossLangWindows = [
      { startSec: 1454.8, candidates: [{ startSec: 1454.8, offsetSec: -1.971, score: 0.303, prominence: 0.048, mode: 'envelope' as const }] },
      { startSec: 4041.1, candidates: [{ startSec: 4041.1, offsetSec: -1.977, score: 0.975, prominence: 0.612, mode: 'envelope' as const }] },
      { startSec: 6465.8, candidates: [{ startSec: 6465.8, offsetSec: -2.012, score: 0.583, prominence: 0.518, mode: 'side' as const }] },
    ];
    assert.equal(aggregateResults(crossLangWindows, Infinity, 0.03), null);
    const crossLangCluster = aggregateResults(crossLangWindows, Infinity, 0.05);
    assert.ok(crossLangCluster);
    assert.equal(crossLangCluster.agreeing, 3);
    assert.equal(crossLangCluster.offsetSec, -1.977);
    assert.equal(crossLangCluster.spreadSec, 0.041);
    assert.equal(
      hasStrictReferenceAudioConsensus({
        ...crossLangCluster,
        agreeingWindows: crossLangCluster.agreeing,
        crossLanguage: false,
      }),
      false
    );
    assert.equal(
      hasStrictReferenceAudioConsensus({
        ...crossLangCluster,
        agreeingWindows: crossLangCluster.agreeing,
        crossLanguage: true,
      }),
      true
    );
  });

  it('returns null before starting and aborts an in-flight probe', async () => {
    const abortedDiagnostics: SyncCallDiagnostics = { caller: 'inject' };
    assert.equal(
      await detectDubOffsetSec({
        audioUrl: 'http://127.0.0.1:1/never-opened.mkv',
        audioTrackIndex: 0,
        durationSec: 60,
        signal: AbortSignal.abort(),
        diagnostics: abortedDiagnostics,
      }),
      null
    );
    assert.equal(abortedDiagnostics.caller, 'inject');
    assert.equal(abortedDiagnostics.probeMs, 0);
    assert.equal(abortedDiagnostics.extractMs, 0);
    assert.equal(abortedDiagnostics.dspMs, 0);
    assert.equal(abortedDiagnostics.perWindowTimeoutMs, 7_000);
    assert.equal(abortedDiagnostics.windowsSucceeded, 0);
    assert.equal(abortedDiagnostics.windowsTimedOut, 0);
    assert.equal(abortedDiagnostics.bestClusterSize, null);
    assert.equal(typeof abortedDiagnostics.elapsedMs, 'number');

    let markReceived!: () => void;
    const received = new Promise<void>((resolve) => {
      markReceived = resolve;
    });
    const server = createServer((_req, _res) => {
      markReceived();
      // Deliberately stall: the abort below must terminate ffprobe.
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const controller = new AbortController();
      const pending = detectDubOffsetSec({
        audioUrl: `http://127.0.0.1:${port}/stalled.mkv`,
        audioTrackIndex: 0,
        durationSec: 60,
        timeoutMs: 5_000,
        signal: controller.signal,
      });
      await Promise.race([
        received,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('ffprobe never connected')), 2_000)
        ),
      ]);
      const abortedAt = Date.now();
      controller.abort();
      assert.equal(await pending, null);
      assert.ok(
        Date.now() - abortedAt < 2_000,
        'in-flight abort must settle promptly'
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('bounds a stalled probe by timeoutMs', async () => {
    let markReceived!: () => void;
    const received = new Promise<void>((resolve) => {
      markReceived = resolve;
    });
    const server = createServer((_req, _res) => {
      markReceived();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const startedAt = Date.now();
      const diagnostics: SyncCallDiagnostics = { caller: 'hls-parallel' };
      const pending = detectDubOffsetSec({
        audioUrl: `http://127.0.0.1:${port}/stalled.mkv`,
        audioTrackIndex: 0,
        durationSec: 60,
        timeoutMs: 350,
        diagnostics,
      });
      await Promise.race([
        received,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('ffprobe never connected')), 2_000)
        ),
      ]);
      assert.equal(await pending, null);
      const elapsed = Date.now() - startedAt;
      assert.ok(elapsed >= 250, `timed out too early: ${elapsed}ms`);
      assert.ok(elapsed < 2_500, `timed out too late: ${elapsed}ms`);
      assert.equal(diagnostics.timeoutMs, 350);
      assert.ok((diagnostics.probeMs ?? 0) >= 250);
      assert.ok((diagnostics.elapsedMs ?? 0) >= (diagnostics.probeMs ?? 0));
      assert.equal(diagnostics.extractMs, 0);
      assert.equal(diagnostics.dspMs, 0);
      assert.equal(diagnostics.windowsSucceeded, 0);
      assert.equal(diagnostics.windowsTimedOut, 0);
      assert.equal(diagnostics.perWindowTimeoutMs, 7_000);
      assert.equal(diagnostics.bestClusterSize, null);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reference-audio: detects +2.5s offset between shared English tracks', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-ref-audio-'));
    try {
      const videoDurationSec = 40;
      const offsetSec = 2.5;
      const engA = makeMusicBed(videoDurationSec, 1201);
      addCenterDialogue(engA, videoDurationSec, 1202, 130);
      const engB = shiftTracks(engA, offsetSec);
      const itaBase = makeMusicBed(videoDurationSec, 1201);
      addCenterDialogue(itaBase, videoDurationSec, 1203, 210);
      const itaB = shiftTracks(itaBase, offsetSec);

      const engAWav = join(tmp, 'engA.wav');
      const engBWav = join(tmp, 'engB.wav');
      const itaBWav = join(tmp, 'itaB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(engAWav, engA);
      writeStereoWav(engBWav, engB);
      writeStereoWav(itaBWav, itaB);

      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engAWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engBWav, '-i', itaBWav,
        '-map', '0:a:0', '-map', '1:a:0',
        '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng',
        '-metadata:s:a:1', 'language=ita',
        releaseB,
      ]);

      const diagnostics: SyncCallDiagnostics = { caller: 'hls-ref-audio' };
      const result = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 1,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
        diagnostics,
      });
      assert.ok(result, 'expected reference-audio offset result');
      assert.equal(result.referenceLanguage, 'eng');
      assert.equal(result.videoReferenceTrackIndex, 0);
      assert.equal(result.donorReferenceTrackIndex, 0);
      assert.equal(hasStrictReferenceAudioConsensus(result), true);
      assert.ok(
        Math.abs(result.offsetSec - offsetSec) <= 0.03,
        `expected ~${offsetSec}s, got ${result.offsetSec}`
      );
      assert.equal(diagnostics.caller, 'hls-ref-audio');
      assert.equal(diagnostics.timeoutMs, 8_000);
      assert.equal(typeof diagnostics.elapsedMs, 'number');
      assert.ok((diagnostics.elapsedMs ?? 0) > 0);
      assert.ok((diagnostics.probeMs ?? -1) >= 0);
      assert.ok((diagnostics.extractMs ?? 0) > 0);
      assert.ok((diagnostics.dspMs ?? 0) > 0);
      assert.equal(diagnostics.centersPlanned, 1);
      assert.equal(diagnostics.centersAttempted, 1);
      assert.equal(diagnostics.perWindowTimeoutMs, 7_000);
      assert.ok((diagnostics.windowsSucceeded ?? 0) >= 3);
      assert.equal(diagnostics.windowsTimedOut, 0);
      assert.ok((diagnostics.bestClusterSize ?? 0) >= 3);
      assert.ok(
        (diagnostics.bestClusterSpreadSec ?? Infinity) <= 0.03,
        `cluster spread ${diagnostics.bestClusterSpreadSec}`
      );
      assert.ok((diagnostics.bestClusterScore ?? 0) > 0);

      // Parity: enabling diagnostics must not change the detection result.
      const baseline = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 1,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
      });
      assert.ok(baseline, 'expected the baseline reference-audio result');
      assert.deepEqual(withoutTiming(result), withoutTiming(baseline));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reference-audio: single-center run uses 7s window cap and opens 3 initial windows', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-ref-single-center-'));
    try {
      const videoDurationSec = 40;
      const offsetSec = 0.5;
      const engA = makeMusicBed(videoDurationSec, 1251);
      addCenterDialogue(engA, videoDurationSec, 1252, 130);
      const engB = shiftTracks(engA, offsetSec);
      const itaBase = makeMusicBed(videoDurationSec, 1251);
      addCenterDialogue(itaBase, videoDurationSec, 1253, 210);
      const itaB = shiftTracks(itaBase, offsetSec);

      const engAWav = join(tmp, 'engA.wav');
      const engBWav = join(tmp, 'engB.wav');
      const itaBWav = join(tmp, 'itaB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(engAWav, engA);
      writeStereoWav(engBWav, engB);
      writeStereoWav(itaBWav, itaB);

      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engAWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engBWav, '-i', itaBWav,
        '-map', '0:a:0', '-map', '1:a:0',
        '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng',
        '-metadata:s:a:1', 'language=ita',
        releaseB,
      ]);

      const diagnostics: SyncCallDiagnostics = { caller: 'hls-ref-audio' };
      const result = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 1,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
        diagnostics,
      });
      assert.ok(result, 'expected single-center reference-audio result');
      assert.equal(hasStrictReferenceAudioConsensus(result), true);
      assert.ok(
        Math.abs(result.offsetSec - offsetSec) <= 0.03,
        `expected ~${offsetSec}s, got ${result.offsetSec}`
      );
      assert.equal(diagnostics.centersPlanned, 1);
      assert.equal(diagnostics.centersAttempted, 1);
      assert.equal(diagnostics.perWindowTimeoutMs, 7_000);
      assert.ok(
        (diagnostics.windowsSucceeded ?? 0) >= 3,
        `expected >=3 succeeding windows, got ${diagnostics.windowsSucceeded}`
      );
      assert.equal(diagnostics.windowsTimedOut, 0);
      assert.ok((diagnostics.bestClusterSize ?? 0) >= 3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reference-audio: returns null fast when donor has no shared language track', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-ref-mono-'));
    try {
      const durationSec = 40;
      const engA = makeMusicBed(durationSec, 1301);
      const itaB = makeMusicBed(durationSec, 1301);
      addCenterDialogue(engA, durationSec, 1302, 125);
      addCenterDialogue(itaB, durationSec, 1303, 210);
      const engAWav = join(tmp, 'engA.wav');
      const itaBWav = join(tmp, 'itaB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(engAWav, engA);
      writeStereoWav(itaBWav, itaB);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engAWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', itaBWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=ita', releaseB,
      ]);

      const result = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 0,
        videoDurationSec: durationSec,
        audioDurationSec: durationSec,
      });
      assert.equal(result, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reference-audio: rejects drifting/mismatched timeline between releases', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-ref-drift-'));
    try {
      const durationSec = 40;
      const engA = makeMusicBed(durationSec, 1401);
      addCenterDialogue(engA, durationSec, 1402, 135);
      // Introduce a 1.2s jump halfway through so start and end windows disagree.
      const totalSamples = engA.left.length;
      const split = Math.floor(totalSamples / 2);
      const jump = Math.round(1.2 * SR);
      const driftLeft = new Float32Array(totalSamples + jump);
      const driftRight = new Float32Array(totalSamples + jump);
      driftLeft.set(engA.left.subarray(0, split), 0);
      driftRight.set(engA.right.subarray(0, split), 0);
      driftLeft.set(engA.left.subarray(split), split + jump);
      driftRight.set(engA.right.subarray(split), split + jump);
      const engB = { left: driftLeft, right: driftRight };
      const itaB = makeMusicBed(durationSec + 1.2, 1403);

      const engAWav = join(tmp, 'engA.wav');
      const engBWav = join(tmp, 'engB.wav');
      const itaBWav = join(tmp, 'itaB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(engAWav, engA);
      writeStereoWav(engBWav, engB);
      writeStereoWav(itaBWav, itaB);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engAWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engBWav, '-i', itaBWav,
        '-map', '0:a:0', '-map', '1:a:0',
        '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng',
        '-metadata:s:a:1', 'language=ita',
        releaseB,
      ]);

      const result = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 1,
        videoDurationSec: durationSec,
        audioDurationSec: durationSec + 1.2,
      });
      assert.equal(result, null);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reference-audio: runs on small-gap (gap === 0) dual-audio HLS session and persists offset', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-ref-smallgap-'));
    const cacheRoot = join(tmp, 'cache');
    mkdirSync(cacheRoot, { recursive: true });
    const durationSec = 40;
    const shiftSec = 0.5;
    const engA = makeMusicBed(durationSec, 1501);
    addCenterDialogue(engA, durationSec, 1502, 130);
    const engB = shiftTracks(engA, shiftSec);
    const itaBase = makeMusicBed(durationSec, 1501);
    addCenterDialogue(itaBase, durationSec, 1503, 210);
    const itaB = shiftTracks(itaBase, shiftSec);

    const engAWav = join(tmp, 'engA.wav');
    const engBWav = join(tmp, 'engB.wav');
    const itaBWav = join(tmp, 'itaB.wav');
    const releaseA = join(tmp, 'releaseA.mkv');
    const releaseB = join(tmp, 'releaseB.mkv');
    writeStereoWav(engAWav, engA);
    writeStereoWav(engBWav, engB);
    writeStereoWav(itaBWav, itaB);

    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `color=black:s=64x64:r=2:d=${durationSec}`,
      '-i', engAWav,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '4', '-pix_fmt', 'yuv420p',
      '-c:a', 'pcm_s16le',
      '-metadata:s:a:0', 'language=eng',
      '-t', String(durationSec),
      releaseA,
    ]);
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', engBWav, '-i', itaBWav,
      '-map', '0:a:0', '-map', '1:a:0',
      '-c:a', 'pcm_s16le',
      '-metadata:s:a:0', 'language=eng',
      '-metadata:s:a:1', 'language=ita',
      '-t', String(durationSec),
      releaseB,
    ]);

    const files: Record<string, Buffer> = {
      '/releaseA.mkv': padForMinFile(readFileSync(releaseA)),
      '/releaseB.mkv': padForMinFile(readFileSync(releaseB)),
    };
    const fileServer = createServer((req, res) => {
      const target = files[req.url ?? ''];
      if (!target) {
        res.writeHead(404).end();
        return;
      }
      serveRangedBuffer(req, res, target, 'video/x-matroska');
    });
    await new Promise<void>((resolve) => fileServer.listen(0, '127.0.0.1', resolve));
    const { port } = fileServer.address() as AddressInfo;
    const localBase = `http://127.0.0.1:${port}`;
    try {
      const session = await createHlsSession({
        videoUrl: `${localBase}/releaseA.mkv`,
        audioUrl: `${localBase}/releaseB.mkv`,
        audioTrackIndex: 1,
        audioDurationSec: durationSec,
        syncCacheKey: 'release-smallgap-ref-audio',
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
        deferBackground: true,
        autoSyncWaitMs: 12_000,
        autoSyncTimeoutMs: 12_000,
      });
      try {
        const rows = JSON.parse(
          readFileSync(join(cacheRoot, 'sync-offsets.json'), 'utf8')
        ) as Array<[string, { offsetSec: number; videoOffsetSec?: number; state?: string }]>;
        const cached = rows.find(([key]) => key === 'release-smallgap-ref-audio')?.[1];
        assert.ok(cached, 'expected persisted small-gap ref-audio sync entry');
        assert.equal(cached.state, 'ok');
        assert.ok(
          Math.abs(cached.offsetSec - shiftSec) <= 0.03,
          `expected ~${shiftSec}s, got ${cached.offsetSec}`
        );
      } finally {
        await session.close();
      }
    } finally {
      fileServer.closeAllConnections?.();
      await new Promise<void>((resolve) => fileServer.close(() => resolve()));
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cross-language: prefers eng over track 0 (cze) and detects +2.2s offset', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-cross-lang-'));
    try {
      const videoDurationSec = 40;
      const offsetSec = 2.2;
      const czeNoise = makeMusicBed(videoDurationSec, 2100);
      const engA = makeMusicBed(videoDurationSec, 2200);
      addCenterDialogue(engA, videoDurationSec, 2201, 125);
      const porBase = makeMusicBed(videoDurationSec, 2200);
      addCenterDialogue(porBase, videoDurationSec, 2202, 220);
      const porB = shiftTracks(porBase, offsetSec);

      const czeWav = join(tmp, 'cze.wav');
      const engAWav = join(tmp, 'engA.wav');
      const porBWav = join(tmp, 'porB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(czeWav, czeNoise);
      writeStereoWav(engAWav, engA);
      writeStereoWav(porBWav, porB);

      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', czeWav, '-i', engAWav,
        '-map', '0:a:0', '-map', '1:a:0',
        '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=cze',
        '-metadata:s:a:1', 'language=eng',
        releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', porBWav,
        '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=por',
        releaseB,
      ]);

      const result = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 0,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
        allowCrossLanguageFallback: true,
      });
      assert.ok(result, 'expected cross-language offset result');
      assert.equal(result.crossLanguage, true);
      assert.equal(result.videoReferenceTrackIndex, 1, 'must pick eng track 1, not cze track 0');
      assert.equal(result.referenceLanguage, 'eng');
      assert.equal(hasStrictReferenceAudioConsensus(result), true);
      assert.ok(
        Math.abs(result.offsetSec - offsetSec) <= 0.03,
        `expected ~${offsetSec}s, got ${result.offsetSec}`
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cross-language: aligns mono dialogue bursts via speech envelope (+1.8s)', { skip: !HAVE_FFMPEG }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-envelope-'));
    try {
      const videoDurationSec = 40;
      const offsetSec = 1.8;
      const makeBursts = (seed: number, pitchHz: number) => {
        const rand = mulberry32(seed);
        const samples = Math.round(videoDurationSec * SR);
        const mono = new Float32Array(samples);
        let t = 0.6;
        const rhythm = mulberry32(777);
        while (t < videoDurationSec - 1.2) {
          const burstDur = 0.35 + rhythm() * 0.9;
          const pauseDur = 0.4 + rhythm() * 1.1;
          const start = Math.floor(t * SR);
          const end = Math.min(samples, Math.floor((t + burstDur) * SR));
          for (let i = start; i < end; i++) {
            const p = i / SR;
            mono[i] =
              0.45 * Math.sin(2 * Math.PI * pitchHz * p) +
              0.2 * (rand() * 2 - 1);
          }
          t += burstDur + pauseDur;
        }
        return { left: mono, right: new Float32Array(mono) };
      };
      const engA = makeBursts(3001, 140);
      const porB = shiftTracks(makeBursts(3002, 290), offsetSec);
      const engAWav = join(tmp, 'engA.wav');
      const porBWav = join(tmp, 'porB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(engAWav, engA);
      writeStereoWav(porBWav, porB);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engAWav, '-c:a', 'pcm_s16le',
        '-metadata:s:a:0', 'language=eng', releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', porBWav, '-c:a', 'pcm_s16le',
        '-metadata:s:a:0', 'language=por', releaseB,
      ]);

      const result = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 0,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
        allowCrossLanguageFallback: true,
      });
      assert.ok(result, 'expected envelope cross-language offset result');
      assert.equal(result.crossLanguage, true);
      assert.ok(
        result.windows.some((w) => w.mode === 'envelope'),
        'expected at least one envelope candidate'
      );
      assert.ok(
        Math.abs(result.offsetSec - offsetSec) <= 0.05,
        `expected ~${offsetSec}s, got ${result.offsetSec}`
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

interface FfprobeJsonStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  channels?: number;
  bit_rate?: string;
  tags?: { language?: string; title?: string };
  disposition?: Record<string, number | undefined>;
}

interface FfprobeJson {
  streams?: FfprobeJsonStream[];
  format?: { duration?: string };
}

function ffprobeMediaJson(file: string): FfprobeJson {
  return JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v', 'error', '-print_format', 'json',
        '-show_streams', '-show_format', file,
      ],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
    )
  ) as FfprobeJson;
}

function mediaTracksFromFfprobe(
  json: FfprobeJson
): SyncSnapshotTrackInput[] {
  return (json.streams ?? []).map((stream) => ({
    type: stream.codec_type ?? '',
    index: stream.index,
    ...(stream.codec_name !== undefined ? { codec: stream.codec_name } : {}),
    ...(stream.tags?.language !== undefined
      ? { language: stream.tags.language }
      : {}),
    ...(stream.tags?.title !== undefined ? { title: stream.tags.title } : {}),
    ...(stream.codec_type === 'audio' && stream.channels !== undefined
      ? { channels: stream.channels }
      : {}),
    ...(stream.bit_rate ? { bitrate: Number(stream.bit_rate) } : {}),
    default: stream.disposition?.default === 1,
    forced: stream.disposition?.forced === 1,
    original: stream.disposition?.original === 1,
    commentary: stream.disposition?.comment === 1,
  }));
}

function snapshotFromFfprobeFile(file: string): SyncProbeSnapshot {
  const json = ffprobeMediaJson(file);
  const snapshot = probeSnapshotFromMediaInfo({
    duration: Number(json.format?.duration),
    tracks: mediaTracksFromFfprobe(json),
  });
  assert.ok(snapshot, `expected a complete snapshot for ${file}`);
  return snapshot;
}

function streamProjection(stream: StreamInfo) {
  return {
    index: stream.index,
    relativeAudioIndex: stream.relativeAudioIndex,
    codec: stream.codec,
    language: stream.language,
    title: stream.title,
    channels: stream.channels,
    bitrate: stream.bitrate,
    original: stream.original,
    commentary: stream.commentary,
    forced: stream.forced,
    default: stream.default,
  };
}

describe('PR3 ffmpeg input probe limits', () => {
  const countFlag = (args: string[], flag: string): number =>
    args.filter((arg) => arg === flag).length;
  const positions = (args: string[], value: string): number[] =>
    args.flatMap((arg, index) => (arg === value ? [index] : []));

  it('limits ffprobe input probing for MKV/MP4 and leaves HLS/TS defaults alone', () => {
    for (const url of [
      'https://cdn.example/movie.mkv',
      'https://cdn.example/movie.mp4',
      'https://cdn.example/movie.mkv?token=abc',
    ]) {
      const args = buildProbeStreamsArgs(url);
      assert.equal(countFlag(args, '-probesize'), 1, url);
      assert.equal(countFlag(args, '-analyzeduration'), 1, url);
      assert.equal(args[args.indexOf('-probesize') + 1], '1000000', url);
      assert.equal(args[args.indexOf('-analyzeduration') + 1], '1000000', url);
      assert.equal(args[args.length - 1], url);
      assert.ok(!args.includes('-noaccurate_seek'), url);
    }
    for (const url of [
      'https://cdn.example/live.m3u8',
      'https://cdn.example/live.m3u',
      'https://cdn.example/segment.ts',
      'https://cdn.example/segment.m2ts',
      'https://cdn.example/segment.mts',
      'https://cdn.example/master.M3U8?token=1',
      'https://cdn.example/stream?playlist=abc',
      'https://cdn.example/stream?foo=1&hls=1',
    ]) {
      const args = buildProbeStreamsArgs(url);
      assert.equal(countFlag(args, '-probesize'), 0, url);
      assert.equal(countFlag(args, '-analyzeduration'), 0, url);
      assert.equal(args[args.length - 1], url);
    }
  });

  it('repeats probe limits before every non-HLS/TS -i (cross-file included)', () => {
    const single = buildDecodeWindowArgs(
      'https://cdn.example/movie.mkv',
      1,
      0,
      12.5,
      10
    );
    assert.equal(countFlag(single, '-probesize'), 1);
    assert.equal(countFlag(single, '-analyzeduration'), 1);
    assert.equal(single[single.indexOf('-probesize') + 1], '1000000');
    assert.ok(single.indexOf('-probesize') < single.indexOf('-i'));
    assert.ok(single.indexOf('-analyzeduration') < single.indexOf('-i'));
    assert.ok(!single.includes('-noaccurate_seek'));

    const bothRegular = buildDecodeCrossFileWindowArgs(
      'https://cdn.example/donor.mp4',
      1,
      'https://cdn.example/video.mkv',
      0,
      10,
      12,
      8
    );
    assert.equal(countFlag(bothRegular, '-probesize'), 2);
    assert.equal(countFlag(bothRegular, '-analyzeduration'), 2);
    const inputPositions = positions(bothRegular, '-i');
    assert.equal(inputPositions.length, 2);
    const probePositions = positions(bothRegular, '-probesize');
    const analyzePositions = positions(bothRegular, '-analyzeduration');
    assert.ok(probePositions[0] < inputPositions[0]);
    assert.ok(probePositions[1] > inputPositions[0] && probePositions[1] < inputPositions[1]);
    assert.ok(analyzePositions[0] < inputPositions[0]);
    assert.ok(analyzePositions[1] > inputPositions[0] && analyzePositions[1] < inputPositions[1]);
    assert.ok(!bothRegular.includes('-noaccurate_seek'));

    const mixed = buildDecodeCrossFileWindowArgs(
      'https://cdn.example/live.m3u8',
      1,
      'https://cdn.example/video.mkv',
      0,
      10,
      12,
      8
    );
    assert.equal(countFlag(mixed, '-probesize'), 1);
    assert.equal(countFlag(mixed, '-analyzeduration'), 1);
    const mixedInputs = positions(mixed, '-i');
    assert.ok(mixed.indexOf('-probesize') > mixedInputs[0]);

    const singleRegular = buildSingleAudioStreamArgs(
      'https://cdn.example/video.mkv',
      0,
      12,
      8
    );
    assert.equal(countFlag(singleRegular, '-probesize'), 1);
    assert.equal(countFlag(singleRegular, '-analyzeduration'), 1);
    assert.ok(singleRegular.indexOf('-probesize') < singleRegular.indexOf('-i'));
    assert.ok(!singleRegular.includes('-noaccurate_seek'));
    assert.equal(singleRegular[singleRegular.length - 1], 'pipe:1');

    const singleHls = buildSingleAudioStreamArgs(
      'https://cdn.example/live.m3u8',
      0,
      12,
      8
    );
    assert.equal(countFlag(singleHls, '-probesize'), 0);
    assert.equal(countFlag(singleHls, '-analyzeduration'), 0);
    assert.ok(mixed.indexOf('-probesize') < mixedInputs[1]);

    for (const [donor, ref] of [
      ['https://cdn.example/live.m3u8', 'https://cdn.example/other.ts'],
      ['https://cdn.example/a.ts', 'https://cdn.example/b.m2ts'],
      ['https://cdn.example/play?playlist=1', 'https://cdn.example/play?hls=1'],
    ]) {
      const args = buildDecodeCrossFileWindowArgs(donor, 0, ref, 0, 0, 0, 5);
      assert.equal(countFlag(args, '-probesize'), 0, `${donor} / ${ref}`);
      assert.equal(countFlag(args, '-analyzeduration'), 0, `${donor} / ${ref}`);
      assert.ok(!args.includes('-noaccurate_seek'));
    }
  });
});

describe('PR3 sync probe snapshot reuse', () => {
  const sampleStreams: FfprobeJsonStream[] = [
    { index: 0, codec_type: 'video', codec_name: 'h264' },
    {
      index: 1,
      codec_type: 'audio',
      codec_name: 'dts',
      channels: 6,
      bit_rate: '768000',
      tags: { language: 'eng', title: 'English 5.1' },
      disposition: { default: 1, original: 1 },
    },
    {
      index: 2,
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      tags: { language: 'por' },
      disposition: { default: 0 },
    },
    {
      index: 3,
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      tags: { language: 'eng' },
      disposition: { comment: 1 },
    },
    {
      index: 4,
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      tags: { language: 'spa' },
      disposition: { forced: 1 },
    },
    {
      index: 5,
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      tags: { language: 'jpn' },
      disposition: { original: 1 },
    },
    { index: 6, codec_type: 'subtitle', codec_name: 'subrip' },
  ];
  const sampleJson: FfprobeJson = {
    streams: sampleStreams,
    format: { duration: '42.5' },
  };

  it('matches ffprobe stream parsing and every reference picker', () => {
    const probed = parseProbedStreams(JSON.stringify(sampleJson));
    const snapshot = probeSnapshotFromMediaInfo({
      duration: 42.5,
      tracks: mediaTracksFromFfprobe(sampleJson),
    });
    assert.ok(snapshot);
    const fromSnapshot = probeFromSnapshot(snapshot);
    assert.ok(fromSnapshot);
    assert.equal(fromSnapshot.durationSec, probed.durationSec);
    assert.deepEqual(
      fromSnapshot.streams.map(streamProjection),
      probed.streams.map(streamProjection)
    );

    for (let i = 0; i < probed.streams.length; i++) {
      const ff = pickReferenceStream(probed.streams, probed.streams[i]);
      const sn = pickReferenceStream(fromSnapshot.streams, fromSnapshot.streams[i]);
      assert.equal(
        sn?.relativeAudioIndex,
        ff?.relativeAudioIndex,
        `pickReferenceStream target ${i}`
      );
    }
    for (const language of ['eng', 'por', 'spa', 'ita', 'jpn', 'und', '']) {
      const ff = pickVideoReferenceStream(probed.streams, language);
      const sn = pickVideoReferenceStream(fromSnapshot.streams, language);
      assert.equal(
        sn?.relativeAudioIndex,
        ff?.relativeAudioIndex,
        `pickVideoReferenceStream ${language}`
      );
    }

    const donorStreams: FfprobeJsonStream[] = [
      { index: 0, codec_type: 'video', codec_name: 'h264' },
      {
        index: 1,
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 2,
        tags: { language: 'por' },
        disposition: { default: 1 },
      },
      {
        index: 2,
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 2,
        tags: { language: 'eng' },
        disposition: { original: 1 },
      },
      {
        index: 3,
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 6,
        tags: { language: 'spa' },
      },
    ];
    const donorJson: FfprobeJson = {
      streams: donorStreams,
      format: { duration: '43' },
    };
    const donorProbed = parseProbedStreams(JSON.stringify(donorJson));
    const donorSnapshot = probeSnapshotFromMediaInfo({
      duration: 43,
      tracks: mediaTracksFromFfprobe(donorJson),
    });
    assert.ok(donorSnapshot);
    const donorFromSnapshot = probeFromSnapshot(donorSnapshot);
    assert.ok(donorFromSnapshot);
    for (let i = 0; i < donorProbed.streams.length; i++) {
      const ff = pickSharedReferenceStreams(
        probed.streams,
        donorProbed.streams,
        donorProbed.streams[i]
      );
      const sn = pickSharedReferenceStreams(
        fromSnapshot.streams,
        donorFromSnapshot.streams,
        donorFromSnapshot.streams[i]
      );
      assert.equal(sn?.language, ff?.language, `shared language target ${i}`);
      assert.equal(
        sn?.videoRef.relativeAudioIndex,
        ff?.videoRef.relativeAudioIndex,
        `shared video target ${i}`
      );
      assert.equal(
        sn?.donorRef.relativeAudioIndex,
        ff?.donorRef.relativeAudioIndex,
        `shared donor target ${i}`
      );
    }
  });

  it('normalises language tags like the pickers expect', () => {
    assert.equal(normaliseLanguage(undefined), '');
    assert.equal(normaliseLanguage('und'), '');
    assert.equal(normaliseLanguage('unknown'), '');
    assert.equal(normaliseLanguage('English'), 'eng');
    assert.equal(normaliseLanguage('en-US'), 'eng');
    assert.equal(normaliseLanguage('pt-BR'), 'por');
    assert.equal(normaliseLanguage('por'), 'por');
    assert.equal(normaliseLanguage('es-419'), 'spa');
    assert.equal(normaliseLanguage('jpn'), 'jpn');
  });

  it('accepts optional flags as false and rejects missing fields when converting', () => {
    const snapshot = probeSnapshotFromMediaInfo({
      duration: 10,
      tracks: [{ type: 'audio', index: 0, channels: 2, language: 'eng' }],
    });
    assert.ok(snapshot);
    assert.deepEqual(
      {
        original: snapshot.streams[0].original,
        commentary: snapshot.streams[0].commentary,
        forced: snapshot.streams[0].forced,
        default: snapshot.streams[0].default,
      },
      { original: false, commentary: false, forced: false, default: false }
    );
    assert.ok(probeFromSnapshot(snapshot));

    const convert = (record: unknown) =>
      probeSnapshotFromMediaInfo(
        record as Parameters<typeof probeSnapshotFromMediaInfo>[0]
      );
    const base = () => [
      {
        type: 'audio',
        index: 1,
        channels: 2,
        language: 'eng',
        default: true,
        forced: false,
        original: false,
        commentary: false,
      },
    ];
    const invalid: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['empty tracks', { duration: 10, tracks: [] }],
      ['missing tracks', { duration: 10 }],
      ['zero duration', { duration: 0, tracks: base() }],
      ['NaN duration', { duration: Number.NaN, tracks: base() }],
      ['infinite duration', { duration: Number.POSITIVE_INFINITY, tracks: base() }],
      [
        'no audio tracks',
        {
          duration: 10,
          tracks: [
            {
              type: 'video',
              index: 0,
              default: true,
              forced: false,
              original: false,
              commentary: false,
            },
          ],
        },
      ],
      [
        'missing channels',
        { duration: 10, tracks: [{ ...base()[0], channels: undefined }] },
      ],
      ['zero channels', { duration: 10, tracks: [{ ...base()[0], channels: 0 }] }],
      ['NaN channels', { duration: 10, tracks: [{ ...base()[0], channels: Number.NaN }] }],
      [
        'non-boolean flag',
        { duration: 10, tracks: [{ ...base()[0], default: 'yes' }] },
      ],
      [
        'duplicate index',
        {
          duration: 10,
          tracks: [
            base()[0],
            { ...base()[0], index: 1 },
          ],
        },
      ],
      [
        'non-ascending index',
        {
          duration: 10,
          tracks: [
            { ...base()[0], index: 2 },
            { ...base()[0], index: 1 },
          ],
        },
      ],
      [
        'fast-mp4 record missing dispositions',
        {
          duration: 10,
          reportedBy: 'fast-mp4',
          tracks: base(),
        },
      ],
      ['negative index', { duration: 10, tracks: [{ ...base()[0], index: -1 }] }],
      ['fractional index', { duration: 10, tracks: [{ ...base()[0], index: 1.5 }] }],
      ['non-string language', { duration: 10, tracks: [{ ...base()[0], language: 7 }] }],
      ['missing language', { duration: 10, tracks: [{ ...base()[0], language: undefined }] }],
      ['empty language', { duration: 10, tracks: [{ ...base()[0], language: '  ' }] }],
      ['non-string title', { duration: 10, tracks: [{ ...base()[0], title: 7 }] }],
      ['non-string codec', { duration: 10, tracks: [{ ...base()[0], codec: 7 }] }],
      ['negative bitrate', { duration: 10, tracks: [{ ...base()[0], bitrate: -1 }] }],
      ['NaN bitrate', { duration: 10, tracks: [{ ...base()[0], bitrate: Number.NaN }] }],
    ];
    for (const [name, record] of invalid) {
      assert.equal(convert(record), undefined, name);
    }
  });

  it('validates snapshots and rejects incomplete shapes (ffprobe fallback)', () => {
    const stream: StreamInfo = {
      index: 1,
      relativeAudioIndex: 0,
      language: 'eng',
      channels: 2,
      original: false,
      commentary: false,
      forced: false,
      default: true,
    };
    const valid: SyncProbeSnapshot = {
      durationSec: 30,
      streams: [
        {
          index: stream.index,
          relativeAudioIndex: 0,
          language: 'eng',
          channels: 2,
          original: false,
          commentary: false,
          forced: false,
          default: true,
        },
      ],
    };
    assert.ok(probeFromSnapshot(valid));
    const check = (snapshot: unknown) =>
      probeFromSnapshot(snapshot as SyncProbeSnapshot);
    const bad: Array<[string, unknown]> = [
      ['undefined', undefined],
      ['empty streams', { durationSec: 30, streams: [] }],
      ['zero duration', { ...valid, durationSec: 0 }],
      ['NaN duration', { ...valid, durationSec: Number.NaN }],
      [
        'non-contiguous relative index',
        {
          durationSec: 30,
          streams: [
            valid.streams[0],
            { ...valid.streams[0], index: 2, relativeAudioIndex: 2 },
          ],
        },
      ],
      [
        'relative index starts at 1',
        { durationSec: 30, streams: [{ ...valid.streams[0], relativeAudioIndex: 1 }] },
      ],
      ['duplicate index', { durationSec: 30, streams: [valid.streams[0], { ...valid.streams[0], relativeAudioIndex: 1 }] }],
      [
        'non-ascending index',
        {
          durationSec: 30,
          streams: [
            { ...valid.streams[0], index: 2, relativeAudioIndex: 0 },
            { ...valid.streams[0], index: 1, relativeAudioIndex: 1 },
          ],
        },
      ],
      ['negative index', { durationSec: 30, streams: [{ ...valid.streams[0], index: -1 }] }],
      ['zero channels', { durationSec: 30, streams: [{ ...valid.streams[0], channels: 0 }] }],
      ['non-boolean flag', { durationSec: 30, streams: [{ ...valid.streams[0], forced: 'no' }] }],
      ['non-string language', { durationSec: 30, streams: [{ ...valid.streams[0], language: 3 }] }],
      ['missing language', { durationSec: 30, streams: [{ ...valid.streams[0], language: undefined }] }],
      ['empty language', { durationSec: 30, streams: [{ ...valid.streams[0], language: '' }] }],
      ['negative bitrate', { durationSec: 30, streams: [{ ...valid.streams[0], bitrate: -5 }] }],
    ];
    for (const [name, snapshot] of bad) {
      assert.equal(check(snapshot), null, name);
    }
  });

  it('skips donor ffprobe when a complete snapshot is provided and falls back otherwise', {
    skip: !HAVE_FFMPEG,
  }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-snap-dub-'));
    try {
      const file = buildFixture(tmp, 'snap-dub', {
        durationSec: 30,
        delaySec: 0.2,
      });
      const snapshot = snapshotFromFfprobeFile(file);

      const diagnostics: SyncCallDiagnostics = { caller: 'hls-parallel' };
      const withSnapshot = await detectDubOffsetSec({
        audioUrl: file,
        audioTrackIndex: 1,
        durationSec: 30,
        timeoutMs: 15_000,
        audioSnapshot: snapshot,
        diagnostics,
      });
      assert.ok(withSnapshot, 'expected snapshot-driven detection to succeed');
      assert.equal(diagnostics.probeMs, 0, 'snapshot path must not spend probeMs');
      assert.ok(Math.abs(withSnapshot.offsetSec - 0.2) <= 0.02);

      const baseline = await detectDubOffsetSec({
        audioUrl: file,
        audioTrackIndex: 1,
        durationSec: 30,
        timeoutMs: 15_000,
      });
      assert.ok(baseline);
      assert.ok(Math.abs(withSnapshot.offsetSec - baseline.offsetSec) <= 1e-9);
      assert.equal(withSnapshot.agreeingWindows, baseline.agreeingWindows);
      assert.equal(withSnapshot.referenceTrackIndex, baseline.referenceTrackIndex);
      assert.equal(withSnapshot.targetTrackIndex, baseline.targetTrackIndex);
      assert.equal(withSnapshot.referenceLanguage, baseline.referenceLanguage);

      // Incomplete snapshot (missing channels) must fall back to ffprobe.
      const broken: SyncProbeSnapshot = {
        ...snapshot,
        streams: snapshot.streams.map((stream, index) =>
          index === 0 ? { ...stream, channels: 0 } : stream
        ),
      };
      const fallbackDiag: SyncCallDiagnostics = { caller: 'hls-parallel' };
      const fallback = await detectDubOffsetSec({
        audioUrl: file,
        audioTrackIndex: 1,
        durationSec: 30,
        timeoutMs: 15_000,
        audioSnapshot: broken,
        diagnostics: fallbackDiag,
      });
      assert.ok(fallback, 'expected ffprobe fallback to succeed');
      assert.ok(Math.abs(fallback.offsetSec - baseline.offsetSec) <= 1e-9);
      assert.equal(fallback.agreeingWindows, baseline.agreeingWindows);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reference-audio reuses video and donor snapshots independently with fallback', {
    skip: !HAVE_FFMPEG,
  }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-snap-ref-'));
    try {
      const videoDurationSec = 37;
      const offsetSec = 2.5;
      const engA = makeMusicBed(videoDurationSec, 2201);
      addCenterDialogue(engA, videoDurationSec, 2202, 130);
      const engB = shiftTracks(engA, offsetSec);
      const itaBase = makeMusicBed(videoDurationSec, 2201);
      addCenterDialogue(itaBase, videoDurationSec, 2203, 210);
      const itaB = shiftTracks(itaBase, offsetSec);
      const engAWav = join(tmp, 'engA.wav');
      const engBWav = join(tmp, 'engB.wav');
      const itaBWav = join(tmp, 'itaB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(engAWav, engA);
      writeStereoWav(engBWav, engB);
      writeStereoWav(itaBWav, itaB);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engAWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engBWav, '-i', itaBWav,
        '-map', '0:a:0', '-map', '1:a:0',
        '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng',
        '-metadata:s:a:1', 'language=ita',
        releaseB,
      ]);
      const videoSnapshot = snapshotFromFfprobeFile(releaseA);
      const donorSnapshot = snapshotFromFfprobeFile(releaseB);

      const diagnostics: SyncCallDiagnostics = { caller: 'hls-ref-audio' };
      const withSnapshots = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 1,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
        videoSnapshot,
        audioSnapshot: donorSnapshot,
        diagnostics,
      });
      assert.ok(withSnapshots, 'expected snapshot-driven reference-audio result');
      assert.equal(diagnostics.probeMs, 0);
      assert.equal(withSnapshots.referenceLanguage, 'eng');
      assert.equal(withSnapshots.videoReferenceTrackIndex, 0);
      assert.equal(withSnapshots.donorReferenceTrackIndex, 0);
      assert.equal(hasStrictReferenceAudioConsensus(withSnapshots), true);
      assert.ok(Math.abs(withSnapshots.offsetSec - offsetSec) <= 0.03);

      const baseline = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 1,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
      });
      assert.ok(baseline);
      assert.ok(Math.abs(withSnapshots.offsetSec - baseline.offsetSec) <= 1e-9);
      assert.equal(withSnapshots.agreeingWindows, baseline.agreeingWindows);
      assert.equal(
        withSnapshots.videoReferenceTrackIndex,
        baseline.videoReferenceTrackIndex
      );
      assert.equal(
        withSnapshots.donorReferenceTrackIndex,
        baseline.donorReferenceTrackIndex
      );

      // Only the donor snapshot is incomplete: video still skips ffprobe, the
      // donor falls back to ffprobe and the detection still succeeds.
      const brokenDonor: SyncProbeSnapshot = { ...donorSnapshot, durationSec: 0 };
      const fallback = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 1,
        videoDurationSec,
        audioDurationSec: videoDurationSec + offsetSec,
        videoSnapshot,
        audioSnapshot: brokenDonor,
      });
      assert.ok(fallback, 'expected per-side fallback result');
      assert.equal(hasStrictReferenceAudioConsensus(fallback), true);
      assert.ok(Math.abs(fallback.offsetSec - baseline.offsetSec) <= 1e-9);
      assert.equal(fallback.videoReferenceTrackIndex, baseline.videoReferenceTrackIndex);
      assert.equal(fallback.donorReferenceTrackIndex, baseline.donorReferenceTrackIndex);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('asymmetric wide-lag rescue detects an intermediate offset (+9.2s) inside a +27s total duration gap', {
    skip: !HAVE_FFMPEG,
  }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiomux-widelag-'));
    try {
      // Simulate From S01E01: video is 55s, donor has +9.2s extra intro AND +17.8s
      // extra outro (+27.0s total duration gap), so the real offset (+9.2s) is
      // outside both 0±2.5s and +27±2.5s.
      const videoDurationSec = 55;
      const realOffsetSec = 9.2;
      const extraOutroSec = 17.8;
      const audioDurationSec = videoDurationSec + realOffsetSec + extraOutroSec;
      const engA = makeMusicBed(videoDurationSec, 3301);
      addCenterDialogue(engA, videoDurationSec, 3302, 145);
      // Shift by +9.2s and extend tail with extra credits bed (+17.8s).
      const shifted = shiftTracks(engA, realOffsetSec);
      const totalSamples = Math.round(
        audioDurationSec * _audioSyncTestConstants.SAMPLE_RATE
      );
      const engB = {
        left: new Float32Array(totalSamples),
        right: new Float32Array(totalSamples),
      };
      engB.left.set(shifted.left.subarray(0, Math.min(shifted.left.length, totalSamples)));
      engB.right.set(shifted.right.subarray(0, Math.min(shifted.right.length, totalSamples)));
      const porB = makeMusicBed(audioDurationSec, 3399);

      const engAWav = join(tmp, 'engA.wav');
      const engBWav = join(tmp, 'engB.wav');
      const porBWav = join(tmp, 'porB.wav');
      const releaseA = join(tmp, 'releaseA.mkv');
      const releaseB = join(tmp, 'releaseB.mkv');
      writeStereoWav(engAWav, engA);
      writeStereoWav(engBWav, engB);
      writeStereoWav(porBWav, porB);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', engAWav, '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', releaseA,
      ]);
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', porBWav, '-i', engBWav,
        '-map', '0:a:0', '-map', '1:a:0',
        '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=por',
        '-metadata:s:a:1', 'language=eng',
        releaseB,
      ]);

      const diagnostics: SyncCallDiagnostics = { caller: 'hls-ref-audio' };
      const result = await detectReferenceAudioOffsetSec({
        videoUrl: releaseA,
        audioUrl: releaseB,
        audioTrackIndex: 0,
        videoDurationSec,
        audioDurationSec,
        videoSnapshot: snapshotFromFfprobeFile(releaseA),
        audioSnapshot: snapshotFromFfprobeFile(releaseB),
        wideLagFirst: true,
        timeoutMs: 8_500,
        diagnostics,
      });
      assert.ok(result, 'expected asymmetric wide-lag rescue to detect intermediate offset');
      assert.equal(diagnostics.probeMs, 0);
      assert.equal(diagnostics.centersAttempted, 1, 'wideLagFirst must confirm in 1 center');
      assert.equal(hasStrictReferenceAudioConsensus(result), true);
      assert.ok(
        Math.abs(result.offsetSec - realOffsetSec) <= 0.04,
        `expected ~${realOffsetSec}s, got ${result.offsetSec}`
      );
      assert.equal(
        result.windows.length >= 3,
        true,
        'parallel cross-file decode must preserve >=3 agreeing windows'
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
