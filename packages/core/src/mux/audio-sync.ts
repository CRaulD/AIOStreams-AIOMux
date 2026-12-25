import { spawn } from 'node:child_process';
import { createLogger } from '../utils/index.js';

const logger = createLogger('mux');

const SAMPLE_RATE = 16_000;
const FFT_SIZE = 512;
const HOP_SIZE = 160; // 10 ms at 16 kHz
const MAX_LAG_SEC = 1.0;
const WINDOW_SEC = 10;
const BANDS = 24;
const MIN_FREQ_HZ = 80;
const MAX_FREQ_HZ = 3_800;
const INITIAL_WINDOW_FRACTIONS = [0.18, 0.5, 0.8];
const EXTRA_WINDOW_FRACTIONS = [0.08, 0.34, 0.66, 0.9];
/**
 * Both tracks of one window are decoded in one ffmpeg process (audio only,
 * negligible CPU); two windows overlap the remote seek latency so real
 * releases settle inside the initial round's share of the first-open wait.
 */
const WINDOW_CONCURRENCY = 2;
const MIN_WINDOW_SCORE = 0.16;
/**
 * Real dual-audio web releases can have a broad rival peak on top of a re-encoded
 * M&E bed (Dune 1080p peaked at 0.025 prominence with a 0.29 score while all
 * three windows agreed within 11ms), so prominence is a noise floor, not a
 * substitute for cross-window agreement.
 */
const MIN_WINDOW_PROMINENCE = 0.02;
const MIN_AGREEING_WINDOWS = 3;
const MAX_CLUSTER_SPREAD_SEC = 0.03;
/** Frames either side of the best lag that do not count as a rival peak. */
const PEAK_GUARD_FRAMES = 8;
const DEFAULT_DUB_SYNC_TIMEOUT_MS = 14_000;
/**
 * One window can hit a slow CDN seek and need more than the old 5s cap; keep
 * the per-window attempt bounded so a stalled window still leaves time for the
 * extra windows to supply the third agreeing result.
 */
const WINDOW_TIMEOUT_MS = 7_000;

export interface DetectDubOffsetOptions {
  /** Full release file containing the target-language audio track. */
  audioUrl: string;
  /** Relative index among the file's audio streams (`-map 0:a:N`). */
  audioTrackIndex: number;
  /** Optional separate file containing the original-language reference audio track. */
  referenceUrl?: string;
  /** Optional relative audio index in `referenceUrl`. */
  referenceTrackIndex?: number;
  /** Optional coarse offset center (`audioDuration - videoDuration`, seconds) for cross-file mode. */
  initialOffsetSec?: number;
  /** Force cross-file matching against `referenceUrl` even when `audioUrl` has its own reference track. */
  forceCrossFile?: boolean;
  durationSec: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DubSyncWindowResult {
  startSec: number;
  /** Lag of the target track relative to the reference track (positive = target late). */
  offsetSec: number;
  score: number;
  prominence: number;
  mode: 'side' | 'mid';
  sideToMidRatio: number;
}

export interface DubOffsetResult {
  /** targetAudioTime = referenceAudioTime + offsetSec (positive = dub track is late). */
  offsetSec: number;
  confidence: number;
  elapsedMs: number;
  /** Every valid (window, mode) candidate, including outliers, for diagnostics. */
  windows: DubSyncWindowResult[];
  agreeingWindows: number;
  spreadSec: number;
  referenceTrackIndex: number;
  targetTrackIndex: number;
  referenceLanguage?: string;
  targetLanguage?: string;
  /** Difference between the target audio and video stream start times reported by ffprobe. */
  containerStartDeltaSec?: number;
  /** True when correlation matched against a separate `referenceUrl` file. */
  crossFile?: boolean;
  /** Coarse offset center used in cross-file mode, when non-zero. */
  initialOffsetSec?: number;
}

/** Cross-file matching compares two different encodes, so it needs stronger evidence. */
export const CROSS_FILE_SYNC_MIN_CONFIDENCE = 0.35;

export function hasStrictCrossFileConsensus(
  result:
    | Pick<
        DubOffsetResult,
        'offsetSec' | 'confidence' | 'agreeingWindows' | 'spreadSec' | 'initialOffsetSec'
      >
    | null
    | undefined
): boolean {
  if (!result) return false;
  const baseOffset =
    typeof result.initialOffsetSec === 'number' &&
    Number.isFinite(result.initialOffsetSec)
      ? result.initialOffsetSec
      : 0;
  return (
    Number.isFinite(result.offsetSec) &&
    Math.abs(result.offsetSec - baseOffset) < MAX_LAG_SEC - HOP_SIZE / SAMPLE_RATE &&
    Number.isFinite(result.confidence) &&
    result.confidence >= CROSS_FILE_SYNC_MIN_CONFIDENCE &&
    result.agreeingWindows >= MIN_AGREEING_WINDOWS &&
    Number.isFinite(result.spreadSec) &&
    result.spreadSec <= MAX_CLUSTER_SPREAD_SEC + 1e-6
  );
}

interface FfprobeStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  channels?: number;
  bit_rate?: string;
  start_time?: string;
  tags?: Record<string, string | undefined>;
  disposition?: Record<string, number | undefined>;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string };
}

interface StreamInfo {
  index: number;
  relativeAudioIndex: number;
  codec?: string;
  language?: string;
  title?: string;
  channels?: number;
  bitrate?: number;
  startTime?: number;
  original: boolean;
  commentary: boolean;
  visualImpaired: boolean;
  forced: boolean;
  default: boolean;
}

interface WindowCandidates {
  startSec: number;
  candidates: DubSyncWindowResult[];
}

function runProcess(
  command: string,
  args: string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  maxBytes: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let total = 0;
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
      finish(new Error('dub-sync aborted'));
    };
    if (signal?.aborted) {
      child.kill('SIGKILL');
      finish(new Error('dub-sync aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('dub-sync ffmpeg timeout'));
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > maxBytes) {
        child.kill('SIGKILL');
        finish(new Error('dub-sync output limit exceeded'));
      }
    });
    // Drain stderr so a verbose failure cannot block the child.
    child.stderr?.on('data', () => undefined);
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (code === 0 && total > 0) finish();
      else finish(new Error(`${command} exited ${code} (${total} bytes)`));
    });
  });
}

/**
 * One ffmpeg input read, two raw PCM outputs (stdout and an extra pipe). This
 * halves HTTP seeks and processes compared with decoding each track separately,
 * and guarantees both tracks are sampled at the exact same container position.
 */
function runDualAudioProcess(
  args: string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  maxBytesPerStream: number
): Promise<[Buffer, Buffer]> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    const firstChunks: Buffer[] = [];
    const secondChunks: Buffer[] = [];
    let firstTotal = 0;
    let secondTotal = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else {
        resolve([
          Buffer.concat(firstChunks, firstTotal),
          Buffer.concat(secondChunks, secondTotal),
        ]);
      }
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(new Error('dub-sync aborted'));
    };
    if (signal?.aborted) {
      child.kill('SIGKILL');
      finish(new Error('dub-sync aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('dub-sync ffmpeg timeout'));
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    const collect = (
      stream: NodeJS.ReadableStream | null | undefined,
      chunks: Buffer[],
      which: 'first' | 'second'
    ) => {
      stream?.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        if (which === 'first') firstTotal += chunk.length;
        else secondTotal += chunk.length;
        if (
          firstTotal > maxBytesPerStream ||
          secondTotal > maxBytesPerStream
        ) {
          child.kill('SIGKILL');
          finish(new Error('dub-sync output limit exceeded'));
        }
      });
    };
    collect(child.stdout, firstChunks, 'first');
    collect(child.stdio[3] as NodeJS.ReadableStream | null, secondChunks, 'second');
    // Drain stderr so a verbose failure cannot block the child.
    child.stderr?.on('data', () => undefined);
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (code === 0 && firstTotal > 0 && secondTotal > 0) finish();
      else {
        finish(
          new Error(
            `ffmpeg exited ${code} (${firstTotal}/${secondTotal} bytes)`
          )
        );
      }
    });
  });
}

function parseStartTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normaliseLanguage(value: string | undefined): string {
  const v = (value ?? '').trim().toLowerCase();
  // `und` is what many MP4 muxers write for an untagged track; treat it like
  // a missing language so one audio track is not mistaken for a duplicate dub.
  if (!v || v === 'und' || v === 'unknown') return '';
  if (/^en(?:g)?(?:[-_]|$)/.test(v) || v.startsWith('english')) return 'eng';
  if (/^hi(?:n)?(?:[-_]|$)/.test(v) || v.startsWith('hindi')) return 'hin';
  if (/^pt(?:[-_]|$)/.test(v) || v.startsWith('por') || v.startsWith('portugu')) {
    return 'por';
  }
  if (/^es(?:p)?(?:[-_]|$)/.test(v) || v.startsWith('spanish')) return 'spa';
  if (/^ja(?:p)?(?:[-_]|$)/.test(v) || v === 'jpn' || v.startsWith('japan')) return 'jpn';
  if (/^ko(?:r)?(?:[-_]|$)/.test(v) || v.startsWith('korean')) return 'kor';
  if (/^fr(?:e|a)?(?:[-_]|$)/.test(v) || v.startsWith('french')) return 'fra';
  if (/^de(?:u)?(?:[-_]|$)/.test(v) || v === 'ger' || v.startsWith('german')) return 'deu';
  if (/^it(?:a)?(?:[-_]|$)/.test(v) || v.startsWith('italian')) return 'ita';
  if (/^ru(?:s)?(?:[-_]|$)/.test(v) || v.startsWith('russian')) return 'rus';
  if (/^zh(?:o)?(?:[-_]|$)/.test(v) || v === 'chi' || v.startsWith('chinese')) return 'zho';
  return v;
}

function isOriginalCandidate(
  stream: StreamInfo,
  targetLanguage: string
): boolean {
  if (stream.commentary || stream.forced) return false;
  const lang = normaliseLanguage(stream.language);
  if (targetLanguage && lang && lang === targetLanguage) return false;
  if (targetLanguage && !lang && !stream.original) return false;
  return true;
}

function pickReferenceStream(
  streams: StreamInfo[],
  target: StreamInfo
): StreamInfo | undefined {
  const targetLanguage = normaliseLanguage(target.language);
  const candidates = streams
    .filter((stream) => stream !== target)
    .filter((stream) => isOriginalCandidate(stream, targetLanguage));
  if (candidates.length === 0) return undefined;
  return [...candidates].sort((a, b) => {
    const score = (stream: StreamInfo) => {
      const lang = normaliseLanguage(stream.language);
      let value = 0;
      if (stream.original) value += 100;
      if (targetLanguage !== 'eng' && lang === 'eng') value += 50;
      if (lang && lang !== targetLanguage) value += 20;
      if (stream.default) value += 5;
      value += Math.min(stream.channels ?? 0, 8);
      return value;
    };
    return score(b) - score(a);
  })[0];
}

async function probeStreams(
  audioUrl: string,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<{ streams: StreamInfo[]; videoStartTime?: number; durationSec?: number }> {
  const raw = await runProcess(
    'ffprobe',
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_streams',
      '-show_format',
      audioUrl,
    ],
    timeoutMs,
    signal,
    4 * 1024 * 1024
  );
  const parsed = JSON.parse(raw.toString('utf8')) as FfprobeOutput;
  let relativeAudioIndex = 0;
  const streams: StreamInfo[] = [];
  let videoStartTime: number | undefined;
  for (const stream of parsed.streams ?? []) {
    if (stream.codec_type === 'video') {
      const start = parseStartTime(stream.start_time);
      if (videoStartTime === undefined && start !== undefined) {
        videoStartTime = start;
      }
      continue;
    }
    if (stream.codec_type !== 'audio') continue;
    const title = stream.tags?.title;
    const isCommentOrAd = /\b(commentary|audio\s*desc|descriptive)\b/i.test(
      title ?? ''
    );
    streams.push({
      index: stream.index,
      relativeAudioIndex: relativeAudioIndex++,
      codec: stream.codec_name,
      language: stream.tags?.language,
      title,
      channels: stream.channels,
      bitrate: stream.bit_rate ? Number(stream.bit_rate) : undefined,
      startTime: parseStartTime(stream.start_time),
      original: stream.disposition?.original === 1,
      commentary:
        stream.disposition?.comment === 1 ||
        /\bcommentary\b/i.test(title ?? ''),
      visualImpaired:
        stream.disposition?.visual_impaired === 1 || isCommentOrAd,
      forced: stream.disposition?.forced === 1,
      default: stream.disposition?.default === 1,
    });
  }
  const formatDuration = parseStartTime(parsed.format?.duration);
  return { streams, videoStartTime, durationSec: formatDuration };
}

function decodeWindow(
  audioUrl: string,
  targetTrackIndex: number,
  referenceTrackIndex: number,
  startSec: number,
  durationSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<[Buffer, Buffer]> {
  const maxBytes = Math.ceil(durationSec * SAMPLE_RATE * 2 * 4) + 64 * 1024;
  return runDualAudioProcess(
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-ss',
      startSec.toFixed(3),
      '-t',
      durationSec.toFixed(3),
      '-i',
      audioUrl,
      '-map',
      `0:a:${targetTrackIndex}`,
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '2',
      '-ar',
      String(SAMPLE_RATE),
      '-threads',
      '1',
      '-f',
      'f32le',
      'pipe:1',
      '-map',
      `0:a:${referenceTrackIndex}`,
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '2',
      '-ar',
      String(SAMPLE_RATE),
      '-threads',
      '1',
      '-f',
      'f32le',
      'pipe:3',
    ],
    timeoutMs,
    signal,
    maxBytes
  );
}

function splitStereo(buf: Buffer): { mid: Float32Array; side: Float32Array } {
  const samples = Math.floor(buf.length / 8);
  const mid = new Float32Array(samples);
  const side = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const offset = i * 8;
    const left = buf.readFloatLE(offset);
    const right = buf.readFloatLE(offset + 4);
    mid[i] = (left + right) * 0.5;
    side[i] = (left - right) * 0.5;
  }
  return { mid, side };
}

function rms(values: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i] * values[i];
  return values.length > 0 ? Math.sqrt(sum / values.length) : 0;
}

/** In-place iterative radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j;
        const b = a + len / 2;
        const xRe = re[b] * curRe - im[b] * curIm;
        const xIm = re[b] * curIm + im[b] * curRe;
        re[b] = re[a] - xRe;
        im[b] = im[a] - xIm;
        re[a] += xRe;
        im[a] += xIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

const WINDOW_FN = new Float64Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  WINDOW_FN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));
}

const BAND_EDGES = (() => {
  const minBin = Math.max(1, Math.round((MIN_FREQ_HZ * FFT_SIZE) / SAMPLE_RATE));
  const maxBin = Math.min(
    FFT_SIZE / 2,
    Math.round((MAX_FREQ_HZ * FFT_SIZE) / SAMPLE_RATE)
  );
  const edges: number[] = [];
  for (let i = 0; i <= BANDS; i++) {
    const ratio = i / BANDS;
    const bin = Math.round(minBin * Math.pow(maxBin / minBin, ratio));
    edges.push(Math.min(maxBin, Math.max(minBin, bin)));
  }
  return edges;
})();

interface FeatureMatrix {
  /** Row-major [feature][frame], normalised to zero mean and unit variance. */
  data: Float32Array;
  features: number;
  frames: number;
}

function extractFeatures(signal: Float32Array): FeatureMatrix | null {
  const frames = Math.floor((signal.length - FFT_SIZE) / HOP_SIZE) + 1;
  if (frames < 20) return null;
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const energies = new Float64Array(frames * BANDS);
  for (let f = 0; f < frames; f++) {
    const base = f * HOP_SIZE;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = signal[base + i] * WINDOW_FN[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let band = 0; band < BANDS; band++) {
      const from = BAND_EDGES[band];
      const to = Math.max(from + 1, BAND_EDGES[band + 1]);
      let sum = 0;
      for (let bin = from; bin < to; bin++) {
        sum += re[bin] * re[bin] + im[bin] * im[bin];
      }
      energies[f * BANDS + band] = Math.log(sum + 1e-8);
    }
  }
  // Log-band energy plus its positive temporal difference (onsets). Both are
  // normalised per feature so loudness/codec differences do not bias the lag.
  const features = BANDS * 2;
  const data = new Float32Array(features * frames);
  for (let band = 0; band < BANDS; band++) {
    let mean = 0;
    for (let f = 0; f < frames; f++) mean += energies[f * BANDS + band];
    mean /= frames;
    let varSum = 0;
    for (let f = 0; f < frames; f++) {
      const d = energies[f * BANDS + band] - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / frames) || 1;
    for (let f = 0; f < frames; f++) {
      data[band * frames + f] =
        (energies[f * BANDS + band] - mean) / std;
    }
    let onsetMean = 0;
    for (let f = 1; f < frames; f++) {
      const d = Math.max(
        0,
        energies[f * BANDS + band] - energies[(f - 1) * BANDS + band]
      );
      data[(BANDS + band) * frames + f] = d;
      onsetMean += d;
    }
    onsetMean /= Math.max(1, frames - 1);
    let onsetVar = 0;
    for (let f = 1; f < frames; f++) {
      const d = data[(BANDS + band) * frames + f] - onsetMean;
      onsetVar += d * d;
    }
    const onsetStd = Math.sqrt(onsetVar / Math.max(1, frames - 1)) || 1;
    for (let f = 0; f < frames; f++) {
      data[(BANDS + band) * frames + f] =
        (data[(BANDS + band) * frames + f] - onsetMean) / onsetStd;
    }
  }
  return { data, features, frames };
}

interface CorrelationResult {
  offsetSec: number;
  score: number;
  prominence: number;
}

function correlate(
  target: FeatureMatrix,
  reference: FeatureMatrix
): CorrelationResult | null {
  const frames = Math.min(target.frames, reference.frames);
  if (frames < 40) return null;
  const features = Math.min(target.features, reference.features);
  const maxLag = Math.min(
    Math.round(MAX_LAG_SEC * SAMPLE_RATE) / HOP_SIZE,
    Math.max(1, Math.floor(frames / 4))
  );
  const scores = new Float32Array(maxLag * 2 + 1);
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const start = Math.max(0, lag);
    const end = Math.min(frames, frames + lag);
    const overlap = end - start;
    if (overlap < 20) continue;
    let sum = 0;
    for (let feature = 0; feature < features; feature++) {
      const baseT = feature * target.frames;
      const baseR = feature * reference.frames;
      for (let i = start; i < end; i++) {
        sum += target.data[baseT + i] * reference.data[baseR + i - lag];
      }
    }
    scores[lag + maxLag] = sum / (overlap * features);
  }
  let bestIndex = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < scores.length; i++) {
    if (scores[i] > bestScore) {
      bestScore = scores[i];
      bestIndex = i;
    }
  }
  if (bestIndex < 0 || !Number.isFinite(bestScore)) return null;
  // A peak clamped at the search boundary may be a larger delay we cannot
  // verify; never turn it into a correction.
  if (bestIndex === 0 || bestIndex === scores.length - 1) return null;
  const bestLag = bestIndex - maxLag;
  // Parabolic interpolation around the winning bin gives sub-hop precision.
  const left = scores[bestIndex - 1];
  const right = scores[bestIndex + 1];
  const denom = left - 2 * bestScore + right;
  let subFrame = 0;
  if (denom < 0 && Number.isFinite(denom)) {
    subFrame = Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom));
  }
  // Second-best peak outside a short guard around the winner measures how
  // distinctive the alignment is (repetitive music can create twin peaks).
  let secondBest = -Infinity;
  for (let i = 0; i < scores.length; i++) {
    const lag = i - maxLag;
    if (Math.abs(lag - bestLag) <= PEAK_GUARD_FRAMES) continue;
    if (scores[i] > secondBest) secondBest = scores[i];
  }
  if (!Number.isFinite(secondBest)) secondBest = 0;
  return {
    offsetSec: ((bestLag + subFrame) * HOP_SIZE) / SAMPLE_RATE,
    score: bestScore,
    prominence: bestScore - secondBest,
  };
}

function decodeCrossFileWindow(
  audioUrl: string,
  targetTrackIndex: number,
  referenceUrl: string,
  referenceTrackIndex: number,
  targetStartSec: number,
  refStartSec: number,
  durationSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<[Buffer, Buffer]> {
  const maxBytes = Math.ceil(durationSec * SAMPLE_RATE * 2 * 4) + 64 * 1024;
  return runDualAudioProcess(
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-ss',
      targetStartSec.toFixed(3),
      '-t',
      durationSec.toFixed(3),
      '-i',
      audioUrl,
      '-ss',
      refStartSec.toFixed(3),
      '-t',
      durationSec.toFixed(3),
      '-i',
      referenceUrl,
      '-map',
      `0:a:${targetTrackIndex}`,
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '2',
      '-ar',
      String(SAMPLE_RATE),
      '-threads',
      '1',
      '-f',
      'f32le',
      'pipe:1',
      '-map',
      `1:a:${referenceTrackIndex}`,
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '2',
      '-ar',
      String(SAMPLE_RATE),
      '-threads',
      '1',
      '-f',
      'f32le',
      'pipe:3',
    ],
    timeoutMs,
    signal,
    maxBytes
  );
}

async function analyzeWindow(
  audioUrl: string,
  targetTrackIndex: number,
  referenceTrackIndex: number,
  startSec: number,
  durationSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  crossFile?: { referenceUrl: string; initialOffsetSec: number }
): Promise<WindowCandidates> {
  const refStartSec = startSec;
  if (crossFile && startSec + crossFile.initialOffsetSec < -1e-6) {
    return { startSec, candidates: [] };
  }
  const targetStartSec = crossFile
    ? Math.max(0, startSec + crossFile.initialOffsetSec)
    : startSec;
  const baseOffsetSec = crossFile ? targetStartSec - refStartSec : 0;
  const [targetBuf, refBuf] = crossFile
    ? await decodeCrossFileWindow(
        audioUrl,
        targetTrackIndex,
        crossFile.referenceUrl,
        referenceTrackIndex,
        targetStartSec,
        refStartSec,
        durationSec,
        timeoutMs,
        signal
      )
    : await decodeWindow(
        audioUrl,
        targetTrackIndex,
        referenceTrackIndex,
        startSec,
        durationSec,
        timeoutMs,
        signal
      );
  const target = splitStereo(targetBuf);
  const reference = splitStereo(refBuf);
  const targetMidRms = rms(target.mid);
  const referenceMidRms = rms(reference.mid);
  const empty: WindowCandidates = { startSec, candidates: [] };
  if (targetMidRms < 1e-5 || referenceMidRms < 1e-5) return empty;
  const sideRatio =
    rms(reference.side) / Math.max(1e-9, referenceMidRms);
  const modes: Array<{
    mode: 'side' | 'mid';
    target: Float32Array;
    reference: Float32Array;
  }> = [];
  if (
    sideRatio > 0.02 &&
    rms(target.side) > 1e-5 &&
    rms(reference.side) > 1e-5
  ) {
    modes.push({ mode: 'side', target: target.side, reference: reference.side });
  }
  modes.push({ mode: 'mid', target: target.mid, reference: reference.mid });

  const candidates: DubSyncWindowResult[] = [];
  for (const mode of modes) {
    const targetFeatures = extractFeatures(mode.target);
    const referenceFeatures = extractFeatures(mode.reference);
    if (!targetFeatures || !referenceFeatures) continue;
    const result = correlate(targetFeatures, referenceFeatures);
    if (!result) continue;
    candidates.push({
      startSec,
      offsetSec: baseOffsetSec + result.offsetSec,
      score: result.score,
      prominence: result.prominence,
      mode: mode.mode,
      sideToMidRatio: sideRatio,
    });
  }
  return { startSec, candidates };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface AggregatedResult {
  offsetSec: number;
  confidence: number;
  agreeing: number;
  spreadSec: number;
}

function aggregateResults(
  windows: WindowCandidates[],
  baseOffsetSec = 0
): AggregatedResult | null {
  const usable = windows
    .map((window) => ({
      startSec: window.startSec,
      candidates: window.candidates.filter(
        (w) =>
          Number.isFinite(w.offsetSec) &&
          w.score >= MIN_WINDOW_SCORE &&
          w.prominence >= MIN_WINDOW_PROMINENCE &&
          Math.abs(w.offsetSec - baseOffsetSec) < MAX_LAG_SEC - HOP_SIZE / SAMPLE_RATE
      ),
    }))
    .filter((window) => window.candidates.length > 0);
  if (usable.length < MIN_AGREEING_WINDOWS) return null;

  const halfSpread = MAX_CLUSTER_SPREAD_SEC / 2;
  let bestCluster: DubSyncWindowResult[] = [];
  let bestClusterScore = -Infinity;
  const seeds = usable.flatMap((window) => window.candidates);
  for (const seed of seeds) {
    // Pick at most one candidate per window; a window where both mid and side
    // agree supports the cluster once, using its better-scoring mode.
    const cluster: DubSyncWindowResult[] = [];
    for (const window of usable) {
      let chosen: DubSyncWindowResult | undefined;
      for (const candidate of window.candidates) {
        if (Math.abs(candidate.offsetSec - seed.offsetSec) > halfSpread) {
          continue;
        }
        if (
          !chosen ||
          candidate.score + candidate.prominence >
            chosen.score + chosen.prominence
        ) {
          chosen = candidate;
        }
      }
      if (chosen) cluster.push(chosen);
    }
    if (cluster.length < MIN_AGREEING_WINDOWS) continue;
    const offsets = cluster.map((w) => w.offsetSec);
    if (Math.max(...offsets) - Math.min(...offsets) > MAX_CLUSTER_SPREAD_SEC + 1e-6) {
      continue;
    }
    const score = cluster.reduce((sum, w) => sum + w.score, 0);
    if (
      cluster.length > bestCluster.length ||
      (cluster.length === bestCluster.length && score > bestClusterScore)
    ) {
      bestCluster = cluster;
      bestClusterScore = score;
    }
  }
  if (bestCluster.length < MIN_AGREEING_WINDOWS) return null;
  const offsets = bestCluster.map((w) => w.offsetSec);
  const spreadSec = Math.max(...offsets) - Math.min(...offsets);
  if (spreadSec > MAX_CLUSTER_SPREAD_SEC + 1e-6) return null;
  return {
    offsetSec: Math.round(median(offsets) * 1000) / 1000,
    confidence: Math.round((bestClusterScore / bestCluster.length) * 1000) / 1000,
    agreeing: bestCluster.length,
    spreadSec: Math.round(spreadSec * 1000) / 1000,
  };
}

function compactWindow(w: DubSyncWindowResult) {
  return {
    startSec: Math.round(w.startSec * 10) / 10,
    offsetSec: Math.round(w.offsetSec * 1000) / 1000,
    score: Math.round(w.score * 1000) / 1000,
    prominence: Math.round(w.prominence * 1000) / 1000,
    mode: w.mode,
  };
}

/**
 * Estimates the delay of the selected dubbed audio track relative to another
 * (original-language) audio track in the same release. Compares short windows
 * of the shared music/effects bed; dialogue differs between languages and acts
 * as noise, while side-channel extraction suppresses centre-panned speech.
 *
 * Returns null when the file has no usable reference track or no consistent
 * alignment can be confirmed. A positive offsetSec means the target track is
 * late relative to the reference track.
 */
export async function detectDubOffsetSec(
  options: DetectDubOffsetOptions
): Promise<DubOffsetResult | null> {
  if (options.signal?.aborted) return null;
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_DUB_SYNC_TIMEOUT_MS;
  const deadline = started + timeoutMs;
  const remainingMs = () => deadline - Date.now();
  const probe = await probeStreams(
    options.audioUrl,
    Math.min(timeoutMs, 5_000),
    options.signal
  ).catch(() => null);
  if (!probe || options.signal?.aborted) return null;
  const target = probe.streams.find(
    (s) => s.relativeAudioIndex === options.audioTrackIndex
  );
  if (!target) return null;
  let reference = options.forceCrossFile
    ? undefined
    : pickReferenceStream(probe.streams, target);
  let crossFileConfig:
    | { referenceUrl: string; initialOffsetSec: number }
    | undefined;
  let refDurationSec = probe.durationSec;
  if (
    !reference &&
    options.referenceUrl &&
    options.referenceUrl !== options.audioUrl &&
    remainingMs() > 700 &&
    !options.signal?.aborted
  ) {
    const refProbe = await probeStreams(
      options.referenceUrl,
      Math.min(remainingMs(), 5_000),
      options.signal
    ).catch(() => null);
    if (refProbe && !options.signal?.aborted) {
      const explicitRef =
        options.referenceTrackIndex !== undefined
          ? refProbe.streams.find(
              (s) => s.relativeAudioIndex === options.referenceTrackIndex
            )
          : undefined;
      reference =
        explicitRef ??
        refProbe.streams.find((s) => !s.commentary && !s.forced) ??
        refProbe.streams[0];
      if (reference) {
        const initialOffsetSec =
          typeof options.initialOffsetSec === 'number' &&
          Number.isFinite(options.initialOffsetSec)
            ? options.initialOffsetSec
            : 0;
        crossFileConfig = {
          referenceUrl: options.referenceUrl,
          initialOffsetSec,
        };
        refDurationSec = refProbe.durationSec;
      }
    }
  }
  if (!reference) return null;
  const video = probe.videoStartTime;
  const containerStartDeltaSec =
    video !== undefined && target.startTime !== undefined
      ? Math.round((target.startTime - video) * 1000) / 1000
      : undefined;

  const usableDuration = Math.min(
    options.durationSec > 0 ? options.durationSec : Infinity,
    probe.durationSec !== undefined && probe.durationSec > 0
      ? probe.durationSec
      : Infinity,
    refDurationSec !== undefined && refDurationSec > 0
      ? refDurationSec
      : Infinity
  );
  if (!Number.isFinite(usableDuration) || usableDuration < WINDOW_SEC + 2) {
    return null;
  }
  const maxStart = Math.max(0, usableDuration - WINDOW_SEC - 0.5);
  const windows: WindowCandidates[] = [];
  const failedWindows: Array<{
    startSec: number;
    elapsedMs: number;
    reason: string;
  }> = [];
  const runRound = async (
    starts: number[],
    concurrency: number
  ): Promise<void> => {
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const index = cursor++;
        if (index >= starts.length) return;
        const left = remainingMs();
        if (left <= 250 || options.signal?.aborted) return;
        const windowStartedAt = Date.now();
        try {
          const result = await analyzeWindow(
            options.audioUrl,
            options.audioTrackIndex,
            reference.relativeAudioIndex,
            starts[index],
            WINDOW_SEC,
            Math.min(left, WINDOW_TIMEOUT_MS),
            options.signal,
            crossFileConfig
          );
          if (result.candidates.length > 0) windows.push(result);
          else {
            failedWindows.push({
              startSec: starts[index],
              elapsedMs: Date.now() - windowStartedAt,
              reason: 'no_candidates',
            });
          }
        } catch (error) {
          // Transient window failure: other windows still contribute.
          failedWindows.push({
            startSec: starts[index],
            elapsedMs: Date.now() - windowStartedAt,
            reason:
              error instanceof Error
                ? error.message.slice(0, 80)
                : 'window_failed',
          });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, starts.length) }, () => worker())
    );
  };

  // First round: three well-spaced windows. Extra windows are only paid for
  // when these do not agree on one offset.
  await runRound(
    INITIAL_WINDOW_FRACTIONS.map((f) => maxStart * f),
    WINDOW_CONCURRENCY
  );
  const baseOffsetSec = crossFileConfig?.initialOffsetSec ?? 0;
  let aggregated = aggregateResults(windows, baseOffsetSec);
  if (!aggregated && remainingMs() > 700 && !options.signal?.aborted) {
    await runRound(
      EXTRA_WINDOW_FRACTIONS.map((f) => maxStart * f),
      WINDOW_CONCURRENCY
    );
    aggregated = aggregateResults(windows, baseOffsetSec);
  }
  if (options.signal?.aborted) return null;
  if (
    aggregated &&
    crossFileConfig &&
    !hasStrictCrossFileConsensus({
      ...aggregated,
      agreeingWindows: aggregated.agreeing,
      initialOffsetSec: crossFileConfig.initialOffsetSec,
    })
  ) {
    aggregated = null;
  }
  const allCandidates = windows.flatMap((window) => window.candidates);
  const failedLog =
    failedWindows.length > 0
      ? {
          failedWindows: failedWindows.map((f) => ({
            startSec: Math.round(f.startSec * 10) / 10,
            elapsedMs: f.elapsedMs,
            reason: f.reason,
          })),
        }
      : {};
  if (!aggregated) {
    logger.info(
      {
        targetTrackIndex: options.audioTrackIndex,
        referenceTrackIndex: reference.relativeAudioIndex,
        containerStartDeltaSec,
        windows: allCandidates.map(compactWindow),
        ...failedLog,
        elapsedMs: Date.now() - started,
      },
      'A/V dub auto-sync inconclusive'
    );
    return null;
  }
  const elapsedMs = Date.now() - started;
  logger.info(
    {
      offsetSec: aggregated.offsetSec,
      confidence: aggregated.confidence,
      agreeingWindows: aggregated.agreeing,
      spreadSec: aggregated.spreadSec,
      targetTrackIndex: options.audioTrackIndex,
      referenceTrackIndex: reference.relativeAudioIndex,
      targetLanguage: target.language,
      referenceLanguage: reference.language,
      containerStartDeltaSec,
      windows: allCandidates.map(compactWindow),
      ...failedLog,
      elapsedMs,
    },
    'A/V dub auto-sync detected'
  );
  return {
    offsetSec: aggregated.offsetSec,
    confidence: aggregated.confidence,
    elapsedMs,
    windows: allCandidates,
    agreeingWindows: aggregated.agreeing,
    spreadSec: aggregated.spreadSec,
    referenceTrackIndex: reference.relativeAudioIndex,
    targetTrackIndex: options.audioTrackIndex,
    ...(target.language ? { targetLanguage: target.language } : {}),
    ...(reference.language ? { referenceLanguage: reference.language } : {}),
    ...(containerStartDeltaSec !== undefined ? { containerStartDeltaSec } : {}),
    ...(crossFileConfig
      ? { crossFile: true, initialOffsetSec: crossFileConfig.initialOffsetSec }
      : {}),
  };
}

export interface DetectCrossFileAudioOffsetOptions {
  videoUrl: string;
  videoDurationSec: number;
  audioUrl: string;
  audioDurationSec: number;
  /** Relative audio track index of the selected target language in `audioUrl`. */
  audioTrackIndex: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CrossFileAudioOffsetResult {
  /** Constant timeline offset (`audioTime = videoTime + offsetSec`) between donor and video. */
  offsetSec: number;
  confidence: number;
  elapsedMs: number;
  /** True when correlation matched a different reference track on the donor (caller adds internal dub offset). */
  matchedReferenceTrack: boolean;
  /** True when early and late checkpoints both matched strongly at conflicting offsets (mid-stream cut). */
  incompatibleCut?: boolean;
  videoTrackIndex: number;
  donorTrackIndex: number;
  language?: string;
}

const CROSS_ENV_SR = 8_000;
const CROSS_ENV_HOP = 80; // 10 ms => 100 Hz envelope
const CROSS_ENV_FPS = CROSS_ENV_SR / CROSS_ENV_HOP;
const CROSS_ENV_CLIP_SEC = 10;
const CROSS_ENV_MIN_STD = 0.35;
const CROSS_ENV_MIN_SCORE = 0.65;
const CROSS_ENV_MIN_PROMINENCE = 0.15;
const CROSS_ENV_GUARD_FRAMES = 35; // 350 ms around peak
const CROSS_ENV_MAX_AGREE_SPREAD_SEC = 0.15;
const CROSS_ENV_CUT_CONFLICT_SEC = 0.5;
const CROSS_ENV_MIN_APPLY_SEC = 0.15;
const CROSS_ENV_WINDOW_TIMEOUT_MS = 10_000;

function pickMatchingAudioTracks(
  videoStreams: StreamInfo[],
  donorStreams: StreamInfo[],
  audioTrackIndex: number
): {
  videoTrack: StreamInfo;
  donorTrack: StreamInfo;
  language: string;
  matchedReferenceTrack: boolean;
} | null {
  const usable = (list: StreamInfo[]) =>
    list.filter((s) => !s.commentary && !s.forced && !s.visualImpaired);
  const rank = (list: StreamInfo[]) =>
    [...list].sort((a, b) => {
      const score = (s: StreamInfo) =>
        (s.original ? 100 : 0) +
        (s.default ? 20 : 0) +
        Math.min(s.channels ?? 0, 8) -
        s.relativeAudioIndex * 0.1;
      return score(b) - score(a);
    });
  const vList = rank(usable(videoStreams));
  const dList = rank(usable(donorStreams));
  if (vList.length === 0 || dList.length === 0) return null;

  for (const vTrack of vList) {
    const vLang = normaliseLanguage(vTrack.language);
    if (!vLang) continue;
    const match = dList.find((d) => normaliseLanguage(d.language) === vLang);
    if (match) {
      return {
        videoTrack: vTrack,
        donorTrack: match,
        language: vLang,
        matchedReferenceTrack: match.relativeAudioIndex !== audioTrackIndex,
      };
    }
  }
  // Fallback when video audio track is untagged (`und`) and donor has an explicit
  // English/original track distinct from the dubbed target track.
  const vPrimary = vList[0];
  if (!normaliseLanguage(vPrimary.language)) {
    const dOriginal = dList.find(
      (d) =>
        d.relativeAudioIndex !== audioTrackIndex &&
        (d.original || normaliseLanguage(d.language) === 'eng')
    );
    if (dOriginal) {
      return {
        videoTrack: vPrimary,
        donorTrack: dOriginal,
        language: normaliseLanguage(dOriginal.language) || 'und',
        matchedReferenceTrack: true,
      };
    }
  }
  return null;
}

function buildCrossAudioSearchWindows(
  refTime: number,
  expectedOffset: number,
  donorDur: number,
  clipSec: number
): Array<{ startSec: number; durationSec: number }> {
  const clamp = (minOff: number, maxOff: number) => {
    const startSec = Math.max(0, refTime + minOff);
    const endSec = Math.min(donorDur, refTime + maxOff + clipSec + 0.5);
    const durationSec = endSec - startSec;
    return durationSec >= clipSec + 1.5 ? { startSec, durationSec } : null;
  };
  if (Math.abs(expectedOffset) <= 18) {
    const pad = 6;
    const lo = Math.min(0, expectedOffset) - pad;
    const hi = Math.max(0, expectedOffset) + pad;
    const single = clamp(lo, hi);
    return single ? [single] : [];
  }
  const windows: Array<{ startSec: number; durationSec: number }> = [];
  const expectedWin = clamp(expectedOffset - 8, expectedOffset + 8);
  if (expectedWin) windows.push(expectedWin);
  const zeroWin = clamp(-8, 8);
  if (zeroWin) windows.push(zeroWin);
  return windows;
}

function computeLogRmsEnvelope(buf: Buffer): { values: Float32Array; std: number } | null {
  const sampleCount = Math.floor(buf.length / 4);
  const frames = Math.floor(sampleCount / CROSS_ENV_HOP);
  if (frames < 50) return null;
  const raw = new Float32Array(frames);
  let mean = 0;
  for (let f = 0; f < frames; f++) {
    const base = f * CROSS_ENV_HOP * 4;
    let sumSq = 0;
    for (let i = 0; i < CROSS_ENV_HOP; i++) {
      const x = buf.readFloatLE(base + i * 4);
      sumSq += x * x;
    }
    const v = Math.log(sumSq / CROSS_ENV_HOP + 1e-8);
    raw[f] = v;
    mean += v;
  }
  mean /= frames;
  let varSum = 0;
  for (let f = 0; f < frames; f++) {
    const d = raw[f] - mean;
    raw[f] = d;
    varSum += d * d;
  }
  const std = Math.sqrt(varSum / frames);
  if (!Number.isFinite(std) || std < CROSS_ENV_MIN_STD) return null;
  return { values: raw, std };
}

function correlateEnvelope(
  videoEnv: { values: Float32Array; std: number },
  donorEnv: { values: Float32Array; std: number },
  videoStartSec: number,
  donorStartSec: number
): { offsetSec: number; score: number; prominence: number } | null {
  const nv = videoEnv.values.length;
  const nd = donorEnv.values.length;
  const maxShift = nd - nv;
  if (maxShift < 4) return null;
  const v = videoEnv.values;
  const d = donorEnv.values;
  let vSq = 0;
  for (let i = 0; i < nv; i++) vSq += v[i] * v[i];
  const vNorm = Math.sqrt(vSq);
  if (vNorm <= 0) return null;

  // Prefix sums for O(1) sliding window mean & variance of donor envelope.
  const pref = new Float64Array(nd + 1);
  const prefSq = new Float64Array(nd + 1);
  for (let i = 0; i < nd; i++) {
    pref[i + 1] = pref[i] + d[i];
    prefSq[i + 1] = prefSq[i] + d[i] * d[i];
  }

  const scores = new Float32Array(maxShift + 1);
  let bestIdx = -1;
  let bestScore = -Infinity;
  for (let shift = 0; shift <= maxShift; shift++) {
    const sumD = pref[shift + nv] - pref[shift];
    const sumD2 = prefSq[shift + nv] - prefSq[shift];
    const meanD = sumD / nv;
    const varD = sumD2 - nv * meanD * meanD;
    if (varD <= 1e-6) {
      scores[shift] = -1;
      continue;
    }
    let dot = 0;
    for (let i = 0; i < nv; i++) dot += v[i] * d[shift + i];
    // Since v is zero-mean, sum(v[i] * (d[shift+i] - meanD)) === sum(v[i] * d[shift+i]).
    const corr = dot / (vNorm * Math.sqrt(varD));
    scores[shift] = corr;
    if (corr > bestScore) {
      bestScore = corr;
      bestIdx = shift;
    }
  }
  if (bestIdx <= 0 || bestIdx >= maxShift || !Number.isFinite(bestScore)) {
    return null;
  }
  const left = scores[bestIdx - 1];
  const right = scores[bestIdx + 1];
  const denom = left - 2 * bestScore + right;
  let sub = 0;
  if (denom < 0 && Number.isFinite(denom)) {
    sub = Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom));
  }
  let secondBest = -Infinity;
  for (let i = 0; i <= maxShift; i++) {
    if (Math.abs(i - bestIdx) <= CROSS_ENV_GUARD_FRAMES) continue;
    if (scores[i] > secondBest) secondBest = scores[i];
  }
  if (!Number.isFinite(secondBest)) secondBest = 0;
  const offsetSec = donorStartSec + (bestIdx + sub) / CROSS_ENV_FPS - videoStartSec;
  return {
    offsetSec,
    score: bestScore,
    prominence: bestScore - secondBest,
  };
}

function decodeSingleMonoEnvelope(
  url: string,
  trackIndex: number,
  startSec: number,
  durSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<Buffer> {
  const maxBytes = Math.ceil(durSec * CROSS_ENV_SR * 4) + 64 * 1024;
  return runProcess(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-ss',
      startSec.toFixed(3),
      '-t',
      durSec.toFixed(3),
      '-i',
      url,
      '-map',
      `0:a:${trackIndex}`,
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '1',
      '-ar',
      String(CROSS_ENV_SR),
      '-threads',
      '1',
      '-f',
      'f32le',
      'pipe:1',
    ],
    timeoutMs,
    signal,
    maxBytes
  );
}

/**
 * Decode video and donor tracks in two parallel single-input ffmpeg processes
 * so remote CDN HTTP transfers overlap instead of serializing inside one mux loop.
 */
function decodeCrossAudioEnvelopePair(
  videoUrl: string,
  videoTrackIndex: number,
  videoStartSec: number,
  videoDurSec: number,
  audioUrl: string,
  donorTrackIndex: number,
  donorStartSec: number,
  donorDurSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<[Buffer, Buffer]> {
  return Promise.all([
    decodeSingleMonoEnvelope(
      videoUrl,
      videoTrackIndex,
      videoStartSec,
      videoDurSec,
      timeoutMs,
      signal
    ),
    decodeSingleMonoEnvelope(
      audioUrl,
      donorTrackIndex,
      donorStartSec,
      donorDurSec,
      timeoutMs,
      signal
    ),
  ]);
}

/**
 * Fast audio-only timeline alignment between the 4K video and a dual-audio donor
 * that shares an original-language track (e.g. English vs English). Decodes
 * 8 kHz mono envelopes (`-vn`, zero HEVC video decode) across early & late
 * checkpoints over a wide offset window, solving cases where the audio donor
 * is itself 4K HEVC or has an HDR/crop mismatch that slows or defeats visual sync.
 */
export async function detectCrossFileAudioOffsetSec(
  options: DetectCrossFileAudioOffsetOptions
): Promise<CrossFileAudioOffsetResult | null> {
  if (options.signal?.aborted) return null;
  const minDur = Math.min(options.videoDurationSec, options.audioDurationSec);
  if (!Number.isFinite(minDur) || minDur < 45) return null;

  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_DUB_SYNC_TIMEOUT_MS;
  const deadline = started + timeoutMs;
  const remainingMs = () => deadline - Date.now();

  const [videoProbe, donorProbe] = await Promise.all([
    probeStreams(options.videoUrl, Math.min(timeoutMs, 5_000), options.signal).catch(
      () => null
    ),
    probeStreams(options.audioUrl, Math.min(timeoutMs, 5_000), options.signal).catch(
      () => null
    ),
  ]);
  if (!videoProbe || !donorProbe || options.signal?.aborted) return null;
  const matched = pickMatchingAudioTracks(
    videoProbe.streams,
    donorProbe.streams,
    options.audioTrackIndex
  );
  if (!matched) return null;

  const expectedOffset = options.audioDurationSec - options.videoDurationSec;
  const clipSec = Math.min(CROSS_ENV_CLIP_SEC, Math.max(8, minDur * 0.15));
  const pickPoint = (fraction: number): number => {
    const margin = Math.min(90, minDur * 0.12);
    return Math.max(margin, Math.min(minDur - margin - clipSec, minDur * fraction));
  };

  interface CheckpointMatch {
    timeSec: number;
    offsetSec: number;
    score: number;
    prominence: number;
  }

  const measureCheckpoint = async (
    fraction: number,
    narrowCenterOffsetSec?: number
  ): Promise<CheckpointMatch | null> => {
    if (options.signal?.aborted || remainingMs() < 600) return null;
    const refTime = pickPoint(fraction);
    const windows =
      narrowCenterOffsetSec !== undefined
        ? (() => {
            const pad = 2.5;
            const startSec = Math.max(0, refTime + narrowCenterOffsetSec - pad);
            const endSec = Math.min(
              options.audioDurationSec,
              refTime + narrowCenterOffsetSec + pad + clipSec + 0.5
            );
            const durationSec = endSec - startSec;
            return durationSec >= clipSec + 1.5 ? [{ startSec, durationSec }] : [];
          })()
        : buildCrossAudioSearchWindows(
            refTime,
            expectedOffset,
            options.audioDurationSec,
            clipSec
          );
    if (windows.length === 0) return null;

    let best: CheckpointMatch | null = null;
    for (const win of windows) {
      const left = remainingMs();
      if (options.signal?.aborted || left < 500) break;
      try {
        const [vBuf, dBuf] = await decodeCrossAudioEnvelopePair(
          options.videoUrl,
          matched.videoTrack.relativeAudioIndex,
          refTime,
          clipSec,
          options.audioUrl,
          matched.donorTrack.relativeAudioIndex,
          win.startSec,
          win.durationSec,
          Math.min(left, CROSS_ENV_WINDOW_TIMEOUT_MS),
          options.signal
        );
        const vEnv = computeLogRmsEnvelope(vBuf);
        const dEnv = computeLogRmsEnvelope(dBuf);
        if (!vEnv || !dEnv) continue;
        const corr = correlateEnvelope(vEnv, dEnv, refTime, win.startSec);
        if (!corr) continue;
        if (!best || corr.score > best.score) {
          best = {
            timeSec: refTime,
            offsetSec: corr.offsetSec,
            score: corr.score,
            prominence: corr.prominence,
          };
        }
        if (corr.score >= 0.85 && corr.prominence >= 0.25) {
          break;
        }
      } catch {
        // Transient read/seek timeout on one window; continue to next if any.
      }
    }
    return best &&
      best.score >= CROSS_ENV_MIN_SCORE &&
      best.prominence >= CROSS_ENV_MIN_PROMINENCE
      ? best
      : null;
  };

  // Stage 1: wide search at early checkpoint (22%, falling back to 45% if silent/weak).
  let early = await measureCheckpoint(0.22);
  if (!early && !options.signal?.aborted && remainingMs() > 1500) {
    early = await measureCheckpoint(0.45);
  }
  if (!early || options.signal?.aborted) return null;

  // Stage 2: fast narrow verification at late checkpoint (75%) centered on `early.offsetSec`.
  // Falls back to a second late point (82%) if 75% lands on silence, or wide search if drifted.
  let late = await measureCheckpoint(0.75, early.offsetSec);
  if (!late && !options.signal?.aborted && remainingMs() > 1500) {
    late = await measureCheckpoint(0.82, early.offsetSec);
  }
  if (!late && !options.signal?.aborted && remainingMs() > 2000) {
    late = await measureCheckpoint(0.75);
  }
  if (!late || options.signal?.aborted) return null;

  const valid: CheckpointMatch[] = [early, late];

  valid.sort((a, b) => a.timeSec - b.timeSec);
  const first = valid[0];
  const last = valid[valid.length - 1];
  if (last.timeSec - first.timeSec < Math.min(8, minDur * 0.18)) return null;

  const spread = Math.abs(last.offsetSec - first.offsetSec);
  const meanConf =
    Math.round(((first.score + last.score) / 2) * 1000) / 1000;
  const elapsedMs = Date.now() - started;

  if (
    spread > CROSS_ENV_CUT_CONFLICT_SEC &&
    first.score >= 0.75 &&
    last.score >= 0.75 &&
    first.prominence >= 0.2 &&
    last.prominence >= 0.2
  ) {
    logger.warn(
      {
        earlyOffsetSec: Math.round(first.offsetSec * 1000) / 1000,
        lateOffsetSec: Math.round(last.offsetSec * 1000) / 1000,
        earlyScore: Math.round(first.score * 1000) / 1000,
        lateScore: Math.round(last.score * 1000) / 1000,
        language: matched.language,
        elapsedMs,
      },
      'A/V cross-file audio sync detected mid-stream cut or progressive drift'
    );
    return {
      offsetSec: 0,
      confidence: meanConf,
      elapsedMs,
      matchedReferenceTrack: matched.matchedReferenceTrack,
      incompatibleCut: true,
      videoTrackIndex: matched.videoTrack.relativeAudioIndex,
      donorTrackIndex: matched.donorTrack.relativeAudioIndex,
      language: matched.language,
    };
  }

  if (spread > CROSS_ENV_MAX_AGREE_SPREAD_SEC) return null;

  const avgOffset = (first.offsetSec + last.offsetSec) / 2;
  const rounded = Math.round(avgOffset * 1000) / 1000;
  const applied = Math.abs(rounded) < CROSS_ENV_MIN_APPLY_SEC ? 0 : rounded;
  logger.info(
    {
      offsetSec: applied,
      rawOffsetSec: rounded,
      confidence: meanConf,
      spreadSec: Math.round(spread * 1000) / 1000,
      language: matched.language,
      videoTrackIndex: matched.videoTrack.relativeAudioIndex,
      donorTrackIndex: matched.donorTrack.relativeAudioIndex,
      matchedReferenceTrack: matched.matchedReferenceTrack,
      checkpoints: valid.map((c) => ({
        timeSec: Math.round(c.timeSec * 10) / 10,
        offsetSec: Math.round(c.offsetSec * 1000) / 1000,
        score: Math.round(c.score * 1000) / 1000,
        prominence: Math.round(c.prominence * 1000) / 1000,
      })),
      elapsedMs,
    },
    'A/V cross-file audio sync offset detected'
  );
  return {
    offsetSec: applied,
    confidence: meanConf,
    elapsedMs,
    matchedReferenceTrack: matched.matchedReferenceTrack,
    videoTrackIndex: matched.videoTrack.relativeAudioIndex,
    donorTrackIndex: matched.donorTrack.relativeAudioIndex,
    language: matched.language,
  };
}

export const _audioSyncTestConstants = {
  SAMPLE_RATE,
  WINDOW_SEC,
  INITIAL_WINDOW_FRACTIONS,
  EXTRA_WINDOW_FRACTIONS,
  MIN_AGREEING_WINDOWS,
  MAX_CLUSTER_SPREAD_SEC,
  CROSS_FILE_SYNC_MIN_CONFIDENCE,
};
