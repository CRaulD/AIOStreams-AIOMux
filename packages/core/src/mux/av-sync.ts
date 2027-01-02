import { spawn } from 'node:child_process';
import { createLogger } from '../utils/index.js';
import type { HlsVideoProxy, HlsVideoSourceSegment } from './hls-video-index.js';
import {
  appendStderrTail,
  isSyncTimeoutError,
  prepareSyncDiagnostics,
  recordSyncProcessFailure,
  syncDiagnosticsLogFields,
  syncProcessError,
  type SyncCallDiagnostics,
} from './sync-diagnostics.js';

const logger = createLogger('mux');

const FRAME_W = 32;
const FRAME_H = 14;
const FRAME_BYTES = FRAME_W * FRAME_H;
// Center-crop both inputs to a common 2.40:1 band before scaling so 2.39:1 cropped
// 4K releases (e.g. 3840x1606) match 16:9 letterboxed PT-BR donors (1920x1080 + bars).
const ASPECT_CROP_SCALE = `crop=iw:min(ih\\,iw/2.40):0:(ih-min(ih\\,iw/2.40))/2,scale=${FRAME_W}:${FRAME_H}:flags=fast_bilinear,format=gray`;
const PAIR_GAP_SEC = 1.0;
const COARSE_FPS = 4;
const FINE_FPS = 24;
const MIN_STD = 8;
const MIN_COARSE_NCC = 0.78;
const MIN_FINE_NCC = 0.82;
const MIN_APPLY_OFFSET_SEC = 0.15;
const DEFAULT_SYNC_TIMEOUT_MS = 8_000;
const FAST_DECODE_ARGS = ['-flags2', 'fast', '-skip_loop_filter', 'all'];

/** Skip B-frames only on Pass 1 coarse search; reference & Pass 2 fine keep full accuracy. */
export function avSyncDecodeArgs(fps?: number): string[] {
  return typeof fps === 'number' && fps <= COARSE_FPS
    ? [...FAST_DECODE_ARGS, '-skip_frame', 'bidir']
    : [...FAST_DECODE_ARGS];
}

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
  /** Audio speed multiplier (`videoCadence / audioCadence`, e.g. 23.976/25) when compensating PAL↔NTSC speedup. */
  audioTempoRatio?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Report a positive frame mismatch (valid frames compared, correlation below
   * threshold) as `{ mismatch: true }` instead of `null`. Timeouts, extraction
   * errors and blank frames remain `null` (inconclusive).
   */
  reportMismatch?: boolean;
  /** Optional mutable sink filled even when detection returns null. */
  diagnostics?: SyncCallDiagnostics;
}

export interface AvOffsetResult {
  /** Offset such that `audioTime = videoTime + offsetSec`. */
  offsetSec: number;
  confidence: number;
  elapsedMs: number;
  /** True when early and late checkpoints disagree (mid-stream cut or progressive drift). */
  incompatibleCut?: boolean;
  /** True when valid frames were compared and clearly did not match. */
  mismatch?: boolean;
}

function runFfmpegRaw(
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let total = 0;
    let stderrRaw = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks, total));
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(syncProcessError('av-sync aborted', stderrRaw, total, 'aborted'));
    };
    if (signal?.aborted) {
      child.kill('SIGKILL');
      finish(syncProcessError('av-sync aborted', stderrRaw, total, 'aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(
        syncProcessError('av-sync ffmpeg timeout', stderrRaw, total, 'timeout')
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      // Guard against runaway output (~20 MiB cap; expected is <200 KiB).
      if (total > 20 * 1024 * 1024) {
        child.kill('SIGKILL');
        finish(
          syncProcessError(
            'av-sync output limit exceeded',
            stderrRaw,
            total,
            'output_limit'
          )
        );
      }
    });
    // Keep a bounded stderr tail so failures can be classified and redacted.
    child.stderr.on('data', (chunk: Buffer) => {
      stderrRaw = appendStderrTail(stderrRaw, chunk);
    });
    child.once('error', (err) =>
      finish(syncProcessError(err.message, stderrRaw, total))
    );
    child.once('close', (code) => {
      if (code === 0 && total >= FRAME_BYTES) finish();
      else {
        finish(
          syncProcessError(
            `av-sync ffmpeg exited ${code} (${total} bytes)`,
            stderrRaw,
            total,
            code === 0 ? 'eof' : undefined
          )
        );
      }
    });
  });
}

async function runFfmpegObserved(
  args: string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  diagnostics: SyncCallDiagnostics | undefined
): Promise<Buffer> {
  const started = Date.now();
  try {
    const buf = await runFfmpegRaw(args, timeoutMs, signal);
    if (diagnostics) {
      diagnostics.extractMs =
        (diagnostics.extractMs ?? 0) + (Date.now() - started);
      // Keep bytesRead paired with a recorded failure when one occurred earlier.
      if (!diagnostics.stderrClass) diagnostics.bytesRead = buf.length;
    }
    return buf;
  } catch (error) {
    if (diagnostics) {
      diagnostics.extractMs =
        (diagnostics.extractMs ?? 0) + (Date.now() - started);
      recordSyncProcessFailure(diagnostics, error);
    }
    throw error;
  }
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
  signal?: AbortSignal,
  diagnostics?: SyncCallDiagnostics
): Promise<{ refTimeSec: number; frames: NormalizedFrame[] } | null> {
  // Use the exact same FINE_FPS filter as Pass 2 so ffmpeg's fps bucket rounding
  // cancels out to 0ms instead of introducing a +0.5s shift from fps=1.
  const vf = `fps=${FINE_FPS},${ASPECT_CROP_SCALE}`;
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
    const buf = await runFfmpegObserved(
      [
        '-hide_banner', '-nostdin', '-loglevel', 'error',
        ...FAST_DECODE_ARGS,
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
      signal,
      diagnostics
    );
    const frames = pickPair(splitFrames(buf));
    if (!frames) return null;
    return { refTimeSec: seg.start, frames };
  }

  const buf = await runFfmpegObserved(
    [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      ...FAST_DECODE_ARGS,
      '-ss', targetSec.toFixed(3),
      '-i', video.url,
      '-an', '-sn', '-dn',
      '-vf', vf,
      '-frames:v', String(needFrames),
      '-f', 'rawvideo',
      'pipe:1',
    ],
    timeoutMs,
    signal,
    diagnostics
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
  signal?: AbortSignal,
  tempoRatio = 1,
  diagnostics?: SyncCallDiagnostics
): Promise<NormalizedFrame[]> {
  const rawStart = Math.max(0, startSec * tempoRatio);
  const rawDur = Math.max(0.5, durationSec * tempoRatio);
  const sampleFps = tempoRatio !== 1 ? fps / tempoRatio : fps;
  const buf = await runFfmpegObserved(
    [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      ...avSyncDecodeArgs(fps),
      '-ss', rawStart.toFixed(3),
      '-t', rawDur.toFixed(3),
      '-i', audioUrl,
      '-an', '-sn', '-dn',
      '-vf', `fps=${tempoRatio !== 1 ? sampleFps.toFixed(6) : fps},${ASPECT_CROP_SCALE}`,
      '-f', 'rawvideo',
      'pipe:1',
    ],
    timeoutMs,
    signal,
    diagnostics
  );
  return splitFrames(buf);
}

interface SearchWindow {
  startSec: number;
  durationSec: number;
}

export function buildCoarseWindows(
  refTime: number,
  expectedOffset: number,
  audioDur: number
): SearchWindow[] {
  const clampWindow = (minOffset: number, maxOffset: number): SearchWindow | null => {
    const startSec = Math.max(0, refTime + minOffset);
    const endSec = Math.min(audioDur, refTime + maxOffset + PAIR_GAP_SEC + 1);
    const durationSec = endSec - startSec;
    return durationSec >= 2 ? { startSec, durationSec } : null;
  };
  // When duration diff is <= 36s (e.g. +24s/+27s TV intro + extra credits),
  // one continuous window covers 100% of [0, expectedOffset] with zero blind
  // gap and fewer total decoded seconds/HTTP seeks than two split 22s windows.
  if (Math.abs(expectedOffset) <= 36) {
    const pad =
      Math.abs(expectedOffset) <= 14
        ? Math.min(8, Math.max(4, audioDur * 0.2))
        : 4;
    const lo = Math.min(0, expectedOffset) - pad;
    const hi = Math.max(0, expectedOffset) + pad;
    const single = clampWindow(lo, hi);
    return single ? [single] : [];
  }
  // When duration diff is very large (e.g. +65s TV "Previously on..." recap), search
  // two small windows in parallel: around `expectedOffset` (intro/recap shift) and
  // around `0` (end-credits-only shift) instead of decoding 140s of HD video.
  const windows: SearchWindow[] = [];
  const expectedWin = clampWindow(expectedOffset - 10, expectedOffset + 10);
  if (expectedWin) windows.push(expectedWin);
  const zeroWin = clampWindow(-10, 10);
  if (zeroWin) windows.push(zeroWin);
  return windows;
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
  const diagnostics = prepareSyncDiagnostics(options.diagnostics, timeoutMs);
  try {
    return await detectAvOffsetSecInner(options, started, timeoutMs, diagnostics);
  } finally {
    if (diagnostics) diagnostics.elapsedMs = Date.now() - started;
  }
}

async function detectAvOffsetSecInner(
  options: DetectAvOffsetOptions,
  started: number,
  timeoutMs: number,
  diagnostics: SyncCallDiagnostics | undefined
): Promise<AvOffsetResult | null> {
  const deadline = started + timeoutMs;
  const remainingMs = () => Math.max(250, deadline - Date.now());
  if (diagnostics) {
    diagnostics.extractMs = 0;
    diagnostics.dspMs = 0;
  }
  const failures: string[] = [];
  let positiveMismatch = false;
  const fail = (reason: string) => {
    failures.push(`${reason}@${Date.now() - started}ms`);
    return null;
  };

  const tempoRatio =
    options.audioTempoRatio !== undefined &&
    Number.isFinite(options.audioTempoRatio) &&
    options.audioTempoRatio > 0
      ? options.audioTempoRatio
      : 1;
  const videoDur = options.video.durationSec;
  const audioDur = options.audioDurationSec / tempoRatio;
  if (
    !Number.isFinite(videoDur) ||
    !Number.isFinite(audioDur) ||
    videoDur < 6 ||
    audioDur < 6 ||
    (options.video.type === 'hls' && options.video.segments.length === 0)
  ) {
    return null;
  }

  const expectedOffset = audioDur - videoDur;
  let hadInconclusiveAbort = false;

  // Try up to two probe positions in case the first lands on a dark/blank scene.
  for (const fraction of [0.22, 0.42]) {
    if (Date.now() >= deadline - 500 || options.signal?.aborted) {
      hadInconclusiveAbort = true;
      fail('deadline');
      break;
    }
    const targetSec = pickProbeTime(videoDur, audioDur, fraction);
    // For HLS, align search window around the exact segment start time.
    const refTimeEstimate =
      options.video.type === 'hls'
        ? findSegmentAt(options.video.segments, targetSec).start
        : targetSec;
    const windows = buildCoarseWindows(refTimeEstimate, expectedOffset, audioDur);
    if (windows.length === 0) continue;

    let refResult: { refTimeSec: number; frames: NormalizedFrame[] } | null;
    let windowFrames: NormalizedFrame[][];
    const passController = new AbortController();
    const passSignal = options.signal
      ? AbortSignal.any([options.signal, passController.signal])
      : passController.signal;
    try {
      const [ref, ...candLists] = await Promise.all([
        extractVideoRefFrames(
          options.video,
          targetSec,
          remainingMs(),
          passSignal,
          diagnostics
        ),
        ...windows.map((win) =>
          extractAudioCandidateFrames(
            options.audioUrl,
            win.startSec,
            win.durationSec,
            COARSE_FPS,
            remainingMs(),
            passSignal,
            tempoRatio,
            diagnostics
          )
        ),
      ]);
      refResult = ref;
      windowFrames = candLists;
    } catch (error) {
      // Kill any still-running sibling ffmpeg processes immediately on early failure.
      passController.abort();
      hadInconclusiveAbort = true;
      // Audio-only donor or transient read error; abort cleanly without delaying playback.
      fail(`extract_error:${error instanceof Error ? error.message.slice(0, 80) : 'unknown'}`);
      break;
    }

    if (!refResult) {
      fail('no_ref_frames');
      continue;
    }

    let bestCoarseAudioTime = 0;
    let bestCoarseScore = -1;
    const coarseDspStartedAt = Date.now();
    for (let w = 0; w < windows.length; w++) {
      const cands = windowFrames[w];
      if (!cands || cands.length === 0) continue;
      const m = bestMatchIndex(
        refResult.frames,
        cands,
        Math.round(PAIR_GAP_SEC * COARSE_FPS)
      );
      if (m.index >= 0 && m.score > bestCoarseScore) {
        bestCoarseScore = m.score;
        bestCoarseAudioTime = windows[w].startSec + m.index / COARSE_FPS;
      }
    }
    if (diagnostics) {
      diagnostics.dspMs =
        (diagnostics.dspMs ?? 0) + (Date.now() - coarseDspStartedAt);
    }
    if (bestCoarseScore < MIN_COARSE_NCC) {
      // A score above the -1 sentinel means valid non-blank frames were
      // actually compared; the best match still failed the threshold.
      if (bestCoarseScore > -1) positiveMismatch = true;
      fail(`weak_coarse:${Math.round(bestCoarseScore * 1000) / 1000}`);
      continue;
    }

    const coarseAudioTime = bestCoarseAudioTime;
    const coarseOffset = coarseAudioTime - refResult.refTimeSec;

    // Pass 2: 24fps refinement around coarse match for frame-accurate lip-sync.
    const finePad = 0.85;
    const fineStart = Math.max(0, coarseAudioTime - finePad);
    const fineDur = finePad * 2 + PAIR_GAP_SEC + 0.5;
    let finalOffset = coarseOffset;
    let finalScore = bestCoarseScore;
    let fineScoreApplied = false;

    if (Date.now() < deadline - 300 && !options.signal?.aborted) {
      try {
        const fineCandidates = await extractAudioCandidateFrames(
          options.audioUrl,
          fineStart,
          fineDur,
          FINE_FPS,
          remainingMs(),
          options.signal,
          tempoRatio,
          diagnostics
        );
        const fineDspStartedAt = Date.now();
        const fine = bestMatchIndex(
          refResult.frames,
          fineCandidates,
          Math.round(PAIR_GAP_SEC * FINE_FPS)
        );
        if (diagnostics) {
          diagnostics.dspMs =
            (diagnostics.dspMs ?? 0) + (Date.now() - fineDspStartedAt);
        }
        if (fine.index >= 0 && fine.score >= MIN_FINE_NCC) {
          finalOffset = fineStart + fine.index / FINE_FPS - refResult.refTimeSec;
          finalScore = fine.score;
        } else if (fine.index >= 0) {
          // Frames were compared but did not match at fine resolution.
          finalOffset = fineStart + fine.index / FINE_FPS - refResult.refTimeSec;
          finalScore = fine.score;
          fineScoreApplied = true;
        }
      } catch {
        // Keep coarse match if refinement times out.
      }
    }

    if (finalScore < MIN_FINE_NCC) {
      // Coarse already passed; only treat this as positive mismatch if fine
      // frames were actually compared (a timeout keeps coarse and is not proof
      // of a wrong donor). Preserve a strong near-miss offset as a search-center
      // hint for reference-audio fallback (never applied directly).
      if (
        diagnostics &&
        diagnostics.hintOffsetSec === undefined &&
        finalScore >= MIN_COARSE_NCC &&
        Number.isFinite(finalOffset)
      ) {
        diagnostics.hintOffsetSec = Math.round(finalOffset * 1000) / 1000;
      }
      if (fineScoreApplied) positiveMismatch = true;
      fail(`weak_fine:${Math.round(finalScore * 1000) / 1000}`);
      continue;
    }

    // Dual-point verification (~75% of timeline): confirm the offset stays constant
    // near the end so mid-movie cuts (Extended vs Theatrical) or progressive drift
    // do not apply a misleading constant shift to the whole file.
    const minDur = Math.min(videoDur, audioDur);
    const maxSafeVideoTime =
      Math.min(videoDur, audioDur - finalOffset) - PAIR_GAP_SEC - 2.5;
    const rawLateTarget = pickProbeTime(videoDur, audioDur, 0.75);
    const lateTargetSec = Math.min(rawLateTarget, maxSafeVideoTime);
    if (
      minDur >= 18 &&
      lateTargetSec - refResult.refTimeSec >= Math.min(8, minDur * 0.25) &&
      Date.now() < deadline - 800 &&
      !options.signal?.aborted
    ) {
      const lateRefEstimate =
        options.video.type === 'hls'
          ? findSegmentAt(options.video.segments, lateTargetSec).start
          : lateTargetSec;
      const latePad = 1.6;
      const lateCenter = lateRefEstimate + finalOffset;
      const lateStart = Math.max(0, lateCenter - latePad);
      const lateDur = Math.min(
        audioDur - lateStart,
        lateCenter + latePad + PAIR_GAP_SEC + 0.5 - lateStart
      );
      if (
        lateRefEstimate - refResult.refTimeSec >= Math.min(6, minDur * 0.2) &&
        lateCenter >= 0 &&
        lateDur >= PAIR_GAP_SEC + 1
      ) {
        const lateController = new AbortController();
        const lateSignal = options.signal
          ? AbortSignal.any([options.signal, lateController.signal])
          : lateController.signal;
        // Isolate the fail-open late check so its timeout cannot overwrite the
        // stderr/bytes diagnostics of a successful early detection.
        const lateDiagnostics: SyncCallDiagnostics = {};
        try {
          const [lateRef, lateCands] = await Promise.all([
            extractVideoRefFrames(
              options.video,
              lateTargetSec,
              remainingMs(),
              lateSignal,
              lateDiagnostics
            ),
            extractAudioCandidateFrames(
              options.audioUrl,
              lateStart,
              lateDur,
              FINE_FPS,
              remainingMs(),
              lateSignal,
              tempoRatio,
              lateDiagnostics
            ),
          ]);
          if (diagnostics) {
            diagnostics.extractMs =
              (diagnostics.extractMs ?? 0) +
              (lateDiagnostics.extractMs ?? 0);
          }
          const richLateScene =
            lateRef !== null &&
            lateRef.frames.every((f) => f.std >= 14) &&
            lateCands.some((f) => f.std >= 14);
          if (richLateScene && lateRef) {
            const lateDspStartedAt = Date.now();
            const lateMatch = bestMatchIndex(
              lateRef.frames,
              lateCands,
              Math.round(PAIR_GAP_SEC * FINE_FPS)
            );
            if (diagnostics) {
              diagnostics.dspMs =
                (diagnostics.dspMs ?? 0) + (Date.now() - lateDspStartedAt);
            }
            const lateOffset =
              lateMatch.index >= 0
                ? lateStart + lateMatch.index / FINE_FPS - lateRef.refTimeSec
                : NaN;
            const drifted =
              lateMatch.index >= 0 &&
              lateMatch.score >= MIN_COARSE_NCC &&
              Math.abs(lateOffset - finalOffset) > 0.5;
            const cutBroken = lateMatch.score < 0.58;
            if (drifted || cutBroken) {
              const elapsedMs = Date.now() - started;
              if (diagnostics) diagnostics.elapsedMs = elapsedMs;
              logger.warn(
                {
                  earlyOffsetSec: Math.round(finalOffset * 1000) / 1000,
                  lateOffsetSec: Number.isFinite(lateOffset)
                    ? Math.round(lateOffset * 1000) / 1000
                    : null,
                  earlyConfidence: Math.round(finalScore * 1000) / 1000,
                  lateConfidence: Math.round(lateMatch.score * 1000) / 1000,
                  ...syncDiagnosticsLogFields(diagnostics),
                  elapsedMs,
                },
                'A/V auto-sync detected mid-stream cut or progressive drift; skipping constant offset'
              );
              return {
                offsetSec: 0,
                confidence: finalScore,
                elapsedMs,
                incompatibleCut: true,
              };
            }
          }
        } catch (error) {
          lateController.abort();
          // Fail-open: keep the confirmed early offset if the late check times out.
          if (diagnostics && isSyncTimeoutError(error)) {
            diagnostics.lateCheckTimedOut = true;
          }
        }
      }
    }

    const rounded = Math.round(finalOffset * 1000) / 1000;
    const applied = Math.abs(rounded) < MIN_APPLY_OFFSET_SEC ? 0 : rounded;
    const elapsedMs = Date.now() - started;
    if (diagnostics) diagnostics.elapsedMs = elapsedMs;
    logger.info(
      {
        offsetSec: applied,
        rawOffsetSec: rounded,
        confidence: Math.round(finalScore * 1000) / 1000,
        videoDurationSec: Math.round(videoDur * 100) / 100,
        audioDurationSec: Math.round(audioDur * 100) / 100,
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      'A/V auto-sync offset detected'
    );
    return { offsetSec: applied, confidence: finalScore, elapsedMs };
  }

  if (options.reportMismatch && positiveMismatch && !hadInconclusiveAbort) {
    const elapsedMs = Date.now() - started;
    if (diagnostics) diagnostics.elapsedMs = elapsedMs;
    logger.warn(
      {
        failures,
        timeoutMs,
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      'A/V auto-sync found a positive frame mismatch'
    );
    return { offsetSec: 0, confidence: 0, elapsedMs, mismatch: true };
  }
  const elapsedMs = Date.now() - started;
  if (diagnostics) diagnostics.elapsedMs = elapsedMs;
  logger.warn(
    {
      failures,
      timeoutMs,
      ...syncDiagnosticsLogFields(diagnostics),
      elapsedMs,
    },
    'A/V auto-sync could not confirm an offset'
  );
  return null;
}
