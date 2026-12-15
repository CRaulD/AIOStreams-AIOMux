import { spawn } from 'node:child_process';
import { createLogger } from '../utils/index.js';
import type { HlsVideoProxy, HlsVideoSourceSegment } from './hls-video-index.js';

const logger = createLogger('mux');

const FRAME_W = 32;
const FRAME_H = 18;
const FRAME_BYTES = FRAME_W * FRAME_H;
const PAIR_GAP_SEC = 1.0;
const COARSE_FPS = 4;
const FINE_FPS = 24;
const MIN_STD = 8;
const MIN_COARSE_NCC = 0.78;
const MIN_FINE_NCC = 0.82;
const MIN_APPLY_OFFSET_SEC = 0.15;
const DEFAULT_SYNC_TIMEOUT_MS = 7_000;

export type AvSyncVideoSource =
  | {
      type: 'hls';
      segments: readonly HlsVideoSourceSegment[];
      proxy: HlsVideoProxy;
      durationSec: number;
    }
  | {
      type: 'url';
      url: string;
      durationSec: number;
    };

export interface DetectAvOffsetOptions {
  video: AvSyncVideoSource;
  audioUrl: string;
  audioDurationSec: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AvOffsetResult {
  /** Offset such that `audioTime = videoTime + offsetSec`. */
  offsetSec: number;
  confidence: number;
  elapsedMs: number;
}

function runFfmpegRaw(
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks, total));
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(new Error('av-sync aborted'));
    };
    if (signal?.aborted) {
      child.kill('SIGKILL');
      finish(new Error('av-sync aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('av-sync ffmpeg timeout'));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      // Guard against runaway output (~20 MiB cap; expected is <200 KiB).
      if (total > 20 * 1024 * 1024) {
        child.kill('SIGKILL');
        finish(new Error('av-sync output limit exceeded'));
      }
    });
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (code === 0 && total >= FRAME_BYTES) finish();
      else finish(new Error(`av-sync ffmpeg exited ${code} (${total} bytes)`));
    });
  });
}

interface NormalizedFrame {
  values: Float32Array;
  std: number;
}

function normalizeFrame(buf: Buffer, byteOffset: number): NormalizedFrame {
  let sum = 0;
  for (let i = 0; i < FRAME_BYTES; i++) sum += buf[byteOffset + i];
  const mean = sum / FRAME_BYTES;
  const values = new Float32Array(FRAME_BYTES);
  let varSum = 0;
  for (let i = 0; i < FRAME_BYTES; i++) {
    const d = buf[byteOffset + i] - mean;
    values[i] = d;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / FRAME_BYTES);
  if (std > 0) {
    const inv = 1 / (std * Math.sqrt(FRAME_BYTES));
    for (let i = 0; i < FRAME_BYTES; i++) values[i] *= inv;
  }
  return { values, std };
}

function splitFrames(buf: Buffer): NormalizedFrame[] {
  const count = Math.floor(buf.length / FRAME_BYTES);
  const frames: NormalizedFrame[] = [];
  for (let i = 0; i < count; i++) {
    frames.push(normalizeFrame(buf, i * FRAME_BYTES));
  }
  return frames;
}

function dotNcc(a: NormalizedFrame, b: NormalizedFrame): number {
  if (a.std < MIN_STD || b.std < MIN_STD) return -1;
  let sum = 0;
  const av = a.values;
  const bv = b.values;
  for (let i = 0; i < FRAME_BYTES; i++) sum += av[i] * bv[i];
  return sum;
}

function bestMatchIndex(
  refs: readonly NormalizedFrame[],
  candidates: readonly NormalizedFrame[],
  gapFrames: number
): { index: number; score: number } {
  const usePair = refs.length >= 2 && refs[1].std >= MIN_STD && gapFrames > 0;
  let bestIdx = -1;
  let bestScore = -1;
  const maxStart = usePair
    ? candidates.length - 1 - gapFrames
    : candidates.length - 1;
  for (let i = 0; i <= maxStart; i++) {
    const s0 = dotNcc(refs[0], candidates[i]);
    if (s0 < 0) continue;
    const score = usePair ? (s0 + dotNcc(refs[1], candidates[i + gapFrames])) / 2 : s0;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return { index: bestIdx, score: bestScore };
}

function pickProbeTime(videoDur: number, audioDur: number, fraction: number): number {
  const minDur = Math.min(videoDur, audioDur);
  if (minDur <= 30) return Math.max(2, minDur * fraction);
  const margin = Math.min(90, minDur * 0.15);
  return Math.max(margin, Math.min(minDur - margin, minDur * fraction));
}

function findSegmentAt(
  segments: readonly HlsVideoSourceSegment[],
  targetSec: number
): HlsVideoSourceSegment {
  for (const seg of segments) {
    if (seg.end > targetSec) return seg;
  }
  return segments[Math.max(0, segments.length - 1)];
}

async function extractVideoRefFrames(
  video: AvSyncVideoSource,
  targetSec: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ refTimeSec: number; frames: NormalizedFrame[] } | null> {
  // Use the exact same FINE_FPS filter as Pass 2 so ffmpeg's fps bucket rounding
  // cancels out to 0ms instead of introducing a +0.5s shift from fps=1.
  const vf = `fps=${FINE_FPS},scale=${FRAME_W}:${FRAME_H},format=gray`;
  const needFrames = Math.round(PAIR_GAP_SEC * FINE_FPS) + 1;
  const pickPair = (all: NormalizedFrame[]): NormalizedFrame[] | null => {
    if (all.length === 0 || all[0].std < MIN_STD) return null;
    const second = all[needFrames - 1];
    return second && second.std >= MIN_STD ? [all[0], second] : [all[0]];
  };
  if (video.type === 'hls') {
    const seg = findSegmentAt(video.segments, targetSec);
    // Include next segment if the first one is shorter than 2s so we get 2 reference frames.
    const endIdx =
      seg.duration < PAIR_GAP_SEC + 0.5 && seg.index + 1 < video.segments.length
        ? seg.index + 1
        : seg.index;
    const buf = await runFfmpegRaw(
      [
        '-hide_banner', '-nostdin', '-loglevel', 'error',
        '-fflags', '+discardcorrupt',
        '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
        '-allowed_extensions', 'ALL',
        '-i', video.proxy.windowUrl(seg.index, endIdx),
        '-an', '-sn', '-dn',
        '-vf', vf,
        '-frames:v', String(needFrames),
        '-f', 'rawvideo',
        'pipe:1',
      ],
      timeoutMs,
      signal
    );
    const frames = pickPair(splitFrames(buf));
    if (!frames) return null;
    return { refTimeSec: seg.start, frames };
  }

  const buf = await runFfmpegRaw(
    [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-ss', targetSec.toFixed(3),
      '-i', video.url,
      '-an', '-sn', '-dn',
      '-vf', vf,
      '-frames:v', String(needFrames),
      '-f', 'rawvideo',
      'pipe:1',
    ],
    timeoutMs,
    signal
  );
  const frames = pickPair(splitFrames(buf));
  if (!frames) return null;
  return { refTimeSec: targetSec, frames };
}

async function extractAudioCandidateFrames(
  audioUrl: string,
  startSec: number,
  durationSec: number,
  fps: number,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<NormalizedFrame[]> {
  const buf = await runFfmpegRaw(
    [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-ss', Math.max(0, startSec).toFixed(3),
      '-t', Math.max(0.5, durationSec).toFixed(3),
      '-i', audioUrl,
      '-an', '-sn', '-dn',
      '-vf', `fps=${fps},scale=${FRAME_W}:${FRAME_H},format=gray`,
      '-f', 'rawvideo',
      'pipe:1',
    ],
    timeoutMs,
    signal
  );
  return splitFrames(buf);
}

/**
 * Estimates the constant timeline offset (`audioTime = videoTime + offsetSec`)
 * between two releases of the same title when their durations differ (e.g. an
 * extra studio logo on one edition). Uses 2-pass coarse->fine normalized
 * grayscale frame correlation (HDR/SDR invariant) on the audio donor's video track.
 *
 * Returns `null` when detection cannot be confirmed confidently (audio-only
 * donor, dark frames, timeout, or weak correlation) so callers safely fall back
 * to `0`.
 */
export async function detectAvOffsetSec(
  options: DetectAvOffsetOptions
): Promise<AvOffsetResult | null> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const deadline = started + timeoutMs;
  const remainingMs = () => Math.max(250, deadline - Date.now());

  const videoDur = options.video.durationSec;
  const audioDur = options.audioDurationSec;
  if (
    !Number.isFinite(videoDur) ||
    !Number.isFinite(audioDur) ||
    videoDur < 6 ||
    audioDur < 6
  ) {
    return null;
  }

  const durDiff = Math.abs(videoDur - audioDur);
  const minDur = Math.min(videoDur, audioDur);
  const searchRadius = Math.min(
    45,
    Math.max(Math.min(12, minDur * 0.35), Math.ceil(durDiff) + 8)
  );

  // Try up to two probe positions in case the first lands on a dark/blank scene.
  for (const fraction of [0.22, 0.42]) {
    if (Date.now() >= deadline - 500 || options.signal?.aborted) return null;
    const targetSec = pickProbeTime(videoDur, audioDur, fraction);
    // For HLS, align search window around the exact segment start time.
    const refTimeEstimate =
      options.video.type === 'hls'
        ? findSegmentAt(options.video.segments, targetSec).start
        : targetSec;
    const coarseStart = Math.max(0, refTimeEstimate - searchRadius);
    const coarseDur =
      Math.min(audioDur, refTimeEstimate + searchRadius + PAIR_GAP_SEC + 1) -
      coarseStart;
    if (coarseDur < 2) continue;

    let refResult: { refTimeSec: number; frames: NormalizedFrame[] } | null;
    let coarseCandidates: NormalizedFrame[];
    try {
      [refResult, coarseCandidates] = await Promise.all([
        extractVideoRefFrames(options.video, targetSec, remainingMs(), options.signal),
        extractAudioCandidateFrames(
          options.audioUrl,
          coarseStart,
          coarseDur,
          COARSE_FPS,
          remainingMs(),
          options.signal
        ),
      ]);
    } catch {
      // Audio-only donor or transient read error; abort cleanly without delaying playback.
      return null;
    }

    if (!refResult || coarseCandidates.length === 0) continue;

    const coarse = bestMatchIndex(
      refResult.frames,
      coarseCandidates,
      Math.round(PAIR_GAP_SEC * COARSE_FPS)
    );
    if (coarse.index < 0 || coarse.score < MIN_COARSE_NCC) continue;

    const coarseAudioTime = coarseStart + coarse.index / COARSE_FPS;
    const coarseOffset = coarseAudioTime - refResult.refTimeSec;

    // Pass 2: 24fps refinement around coarse match for frame-accurate lip-sync.
    const finePad = 0.75;
    const fineStart = Math.max(0, coarseAudioTime - finePad);
    const fineDur = finePad * 2 + PAIR_GAP_SEC + 0.5;
    let finalOffset = coarseOffset;
    let finalScore = coarse.score;

    if (Date.now() < deadline - 300 && !options.signal?.aborted) {
      try {
        const fineCandidates = await extractAudioCandidateFrames(
          options.audioUrl,
          fineStart,
          fineDur,
          FINE_FPS,
          remainingMs(),
          options.signal
        );
        const fine = bestMatchIndex(
          refResult.frames,
          fineCandidates,
          Math.round(PAIR_GAP_SEC * FINE_FPS)
        );
        if (fine.index >= 0 && fine.score >= MIN_FINE_NCC) {
          finalOffset = fineStart + fine.index / FINE_FPS - refResult.refTimeSec;
          finalScore = fine.score;
        }
      } catch {
        // Keep coarse match if refinement times out.
      }
    }

    if (finalScore < MIN_FINE_NCC) continue;

    const rounded = Math.round(finalOffset * 1000) / 1000;
    const applied = Math.abs(rounded) < MIN_APPLY_OFFSET_SEC ? 0 : rounded;
    const elapsedMs = Date.now() - started;
    logger.info(
      {
        offsetSec: applied,
        rawOffsetSec: rounded,
        confidence: Math.round(finalScore * 1000) / 1000,
        videoDurationSec: Math.round(videoDur * 100) / 100,
        audioDurationSec: Math.round(audioDur * 100) / 100,
        elapsedMs,
      },
      'A/V auto-sync offset detected'
    );
    return { offsetSec: applied, confidence: finalScore, elapsedMs };
  }

  return null;
}
