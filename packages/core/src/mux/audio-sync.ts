import { spawn } from 'node:child_process';
import { createLogger } from '../utils/index.js';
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
/** Per-window cap for reference-audio alignment; leaves room for the third window. */
const REF_AUDIO_WINDOW_TIMEOUT_CAP_MS = 5_000;
/**
 * Single-center reference-audio runs (near-zero gap, e.g. large 4K remuxes)
 * have no second center competing for the budget, so each window may use the
 * full dub cap and all three initial windows can overlap.
 */
const REF_AUDIO_SINGLE_CENTER_CONCURRENCY = 3;
/** Do not open an extra reference-audio round when less than this remains. */
const REF_AUDIO_MIN_ROUND_MS = 2_500;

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
  durationSec: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional mutable sink filled even when detection returns null. */
  diagnostics?: SyncCallDiagnostics;
}

export interface DubSyncWindowResult {
  startSec: number;
  /** Lag of the target track relative to the reference track (positive = target late). */
  offsetSec: number;
  score: number;
  prominence: number;
  mode: 'side' | 'mid' | 'envelope';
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
}

/** Cross-file matching compares two different encodes, so it needs stronger evidence. */
export const CROSS_FILE_SYNC_MIN_CONFIDENCE = 0.35;

const REF_AUDIO_WINDOW_SEC = 10;
const REF_AUDIO_MAX_LAG_SEC = 2.5;
const REF_AUDIO_MIN_CONFIDENCE = 0.35;
const REF_AUDIO_CONFLICT_SPREAD_SEC = 0.05;
const REF_AUDIO_CONFLICT_MIN_SCORE = 0.35;
const REF_AUDIO_CONFLICT_MIN_PROMINENCE = 0.05;
const DEFAULT_REF_AUDIO_SYNC_TIMEOUT_MS = 8_000;

function hasConflictingRefWindow(
  windows: WindowCandidates[],
  targetOffsetSec: number
): boolean {
  for (const w of windows) {
    for (const c of w.candidates) {
      if (
        Number.isFinite(c.offsetSec) &&
        c.score >= REF_AUDIO_CONFLICT_MIN_SCORE &&
        c.prominence >= REF_AUDIO_CONFLICT_MIN_PROMINENCE &&
        Math.abs(c.offsetSec - targetOffsetSec) > REF_AUDIO_CONFLICT_SPREAD_SEC
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface DetectReferenceAudioOffsetOptions {
  /** Video release file (Release A) used as the timing reference. */
  videoUrl: string;
  /** Audio donor release file (Release B) containing the target dubbed track. */
  audioUrl: string;
  /** Relative index among the donor file's audio streams (`-map 0:a:N`). */
  audioTrackIndex: number;
  videoDurationSec: number;
  audioDurationSec: number;
  /** When true, fall back to cross-language matching (target dub vs video original) if no shared language exists. */
  allowCrossLanguageFallback?: boolean;
  /** Optional window duration override (seconds) for reference-audio correlation. */
  windowSec?: number;
  /** Optional maximum lag search override (seconds) around each center. */
  maxLagSec?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional mutable sink filled even when detection returns null. */
  diagnostics?: SyncCallDiagnostics;
}

export interface ReferenceAudioOffsetResult {
  /** donorRefTime = videoRefTime + offsetSec (matches `av-sync` convention). */
  offsetSec: number;
  confidence: number;
  elapsedMs: number;
  windows: DubSyncWindowResult[];
  agreeingWindows: number;
  spreadSec: number;
  videoReferenceTrackIndex: number;
  donorReferenceTrackIndex: number;
  referenceLanguage: string;
  /** Difference between donor target audio and video stream start times reported by ffprobe. */
  containerStartDeltaSec?: number;
  /** True when matched directly across different languages (target dub vs video original). */
  crossLanguage?: boolean;
}

export function hasStrictReferenceAudioConsensus(
  result:
    | Pick<
        ReferenceAudioOffsetResult,
        'offsetSec' | 'confidence' | 'agreeingWindows' | 'spreadSec'
      >
    | null
    | undefined
): boolean {
  if (!result) return false;
  return (
    Number.isFinite(result.offsetSec) &&
    Number.isFinite(result.confidence) &&
    result.confidence >= REF_AUDIO_MIN_CONFIDENCE &&
    result.agreeingWindows >= MIN_AGREEING_WINDOWS &&
    Number.isFinite(result.spreadSec) &&
    result.spreadSec <= MAX_CLUSTER_SPREAD_SEC + 1e-6
  );
}

export function hasStrictCrossFileConsensus(
  result:
    | Pick<
        DubOffsetResult,
        'offsetSec' | 'confidence' | 'agreeingWindows' | 'spreadSec'
      >
    | null
    | undefined
): boolean {
  if (!result) return false;
  return (
    Number.isFinite(result.offsetSec) &&
    Math.abs(result.offsetSec) < MAX_LAG_SEC - HOP_SIZE / SAMPLE_RATE &&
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
  channels?: number;
  bitrate?: number;
  startTime?: number;
  original: boolean;
  commentary: boolean;
  forced: boolean;
  default: boolean;
}

interface WindowCandidates {
  startSec: number;
  candidates: DubSyncWindowResult[];
  /** Time spent decoding/reading the window's audio, when observed. */
  decodeMs?: number;
  /** Time spent on feature extraction and correlation, when observed. */
  dspMs?: number;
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
      finish(syncProcessError('dub-sync aborted', stderrRaw, total, 'aborted'));
    };
    if (signal?.aborted) {
      child.kill('SIGKILL');
      finish(syncProcessError('dub-sync aborted', stderrRaw, total, 'aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(
        syncProcessError('dub-sync ffmpeg timeout', stderrRaw, total, 'timeout')
      );
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > maxBytes) {
        child.kill('SIGKILL');
        finish(
          syncProcessError(
            'dub-sync output limit exceeded',
            stderrRaw,
            total,
            'output_limit'
          )
        );
      }
    });
    // Keep only a bounded tail so failures can be classified and redacted.
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrRaw = appendStderrTail(stderrRaw, chunk);
    });
    child.once('error', (err) =>
      finish(syncProcessError(err.message, stderrRaw, total))
    );
    child.once('close', (code) => {
      if (code === 0 && total > 0) finish();
      else {
        finish(
          syncProcessError(
            `${command} exited ${code} (${total} bytes)`,
            stderrRaw,
            total,
            code === 0 ? 'eof' : undefined
          )
        );
      }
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
    let stderrRaw = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bytesRead = () => firstTotal + secondTotal;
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
      finish(
        syncProcessError('dub-sync aborted', stderrRaw, bytesRead(), 'aborted')
      );
    };
    if (signal?.aborted) {
      child.kill('SIGKILL');
      finish(
        syncProcessError('dub-sync aborted', stderrRaw, bytesRead(), 'aborted')
      );
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(
        syncProcessError(
          'dub-sync ffmpeg timeout',
          stderrRaw,
          bytesRead(),
          'timeout'
        )
      );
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
          finish(
            syncProcessError(
              'dub-sync output limit exceeded',
              stderrRaw,
              bytesRead(),
              'output_limit'
            )
          );
        }
      });
    };
    collect(child.stdout, firstChunks, 'first');
    collect(child.stdio[3] as NodeJS.ReadableStream | null, secondChunks, 'second');
    // Keep only a bounded tail so failures can be classified and redacted.
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrRaw = appendStderrTail(stderrRaw, chunk);
    });
    child.once('error', (err) =>
      finish(syncProcessError(err.message, stderrRaw, bytesRead()))
    );
    child.once('close', (code) => {
      if (code === 0 && firstTotal > 0 && secondTotal > 0) finish();
      else {
        finish(
          syncProcessError(
            `ffmpeg exited ${code} (${firstTotal}/${secondTotal} bytes)`,
            stderrRaw,
            bytesRead(),
            code === 0 ? 'eof' : undefined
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
  if (/^pt(?:[-_]|$)/.test(v) || v.startsWith('por') || v.startsWith('portugu')) {
    return 'por';
  }
  if (/^es(?:p)?(?:[-_]|$)/.test(v) || v.startsWith('spanish')) return 'spa';
  if (/^it(?:a)?(?:[-_]|$)/.test(v) || v.startsWith('italian')) return 'ita';
  if (/^fr(?:e|a)?(?:[-_]|$)/.test(v) || v.startsWith('french')) return 'fra';
  if (/^de(?:u)?(?:[-_]|$)/.test(v) || v.startsWith('ger') || v.startsWith('german')) {
    return 'deu';
  }
  if (/^ja(?:p|n)?(?:[-_]|$)/.test(v) || v.startsWith('jpn') || v.startsWith('japan')) {
    return 'jpn';
  }
  if (/^ko(?:r)?(?:[-_]|$)/.test(v) || v.startsWith('korean')) return 'kor';
  return v;
}

function pickSharedReferenceStreams(
  videoStreams: StreamInfo[],
  donorStreams: StreamInfo[],
  target: StreamInfo
): { videoRef: StreamInfo; donorRef: StreamInfo; language: string } | undefined {
  const targetLanguage = normaliseLanguage(target.language);
  const videoCandidates = videoStreams.filter(
    (s) => !s.commentary && !s.forced && normaliseLanguage(s.language) !== ''
  );
  const donorCandidates = donorStreams.filter((s) => {
    if (s === target || s.commentary || s.forced) return false;
    const lang = normaliseLanguage(s.language);
    return lang !== '' && lang !== targetLanguage;
  });
  let best:
    | { videoRef: StreamInfo; donorRef: StreamInfo; language: string; score: number }
    | undefined;
  for (const donorRef of donorCandidates) {
    const lang = normaliseLanguage(donorRef.language);
    for (const videoRef of videoCandidates) {
      if (normaliseLanguage(videoRef.language) !== lang) continue;
      let score = 0;
      if (videoRef.original || donorRef.original) score += 100;
      if (lang === 'eng') score += 50;
      if (videoRef.default || donorRef.default) score += 5;
      score += Math.min(videoRef.channels ?? 0, 8) + Math.min(donorRef.channels ?? 0, 8);
      if (!best || score > best.score) {
        best = { videoRef, donorRef, language: lang, score };
      }
    }
  }
  if (!best) return undefined;
  return {
    videoRef: best.videoRef,
    donorRef: best.donorRef,
    language: best.language,
  };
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

function pickVideoReferenceStream(
  streams: StreamInfo[],
  targetLanguage: string
): StreamInfo | undefined {
  const candidates = streams.filter((s) => !s.commentary && !s.forced);
  const pool = candidates.length > 0 ? candidates : streams;
  if (pool.length === 0) return undefined;
  return [...pool].sort((a, b) => {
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
    streams.push({
      index: stream.index,
      relativeAudioIndex: relativeAudioIndex++,
      codec: stream.codec_name,
      language: stream.tags?.language,
      channels: stream.channels,
      bitrate: stream.bit_rate ? Number(stream.bit_rate) : undefined,
      startTime: parseStartTime(stream.start_time),
      original: stream.disposition?.original === 1,
      commentary: stream.disposition?.comment === 1,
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

function extractEnvelopeFeatures(signal: Float32Array): FeatureMatrix | null {
  const frames = Math.floor((signal.length - FFT_SIZE) / HOP_SIZE) + 1;
  if (frames < 20) return null;
  const rawEnv = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const base = f * HOP_SIZE;
    let sumSq = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const s = signal[base + i];
      sumSq += s * s;
    }
    rawEnv[f] = Math.log(Math.sqrt(sumSq / FFT_SIZE) + 1e-5);
  }
  // 5-frame (50 ms) moving average captures syllable/pause rhythm across languages.
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, f - 2); k <= Math.min(frames - 1, f + 2); k++) {
      sum += rawEnv[k];
      count++;
    }
    env[f] = sum / count;
  }
  const features = 2;
  const data = new Float32Array(features * frames);
  let mean = 0;
  for (let f = 0; f < frames; f++) mean += env[f];
  mean /= frames;
  let varSum = 0;
  for (let f = 0; f < frames; f++) {
    const d = env[f] - mean;
    varSum += d * d;
  }
  if (varSum / frames < 1e-12) return null;
  const std = Math.sqrt(varSum / frames);
  for (let f = 0; f < frames; f++) {
    data[f] = (env[f] - mean) / std;
  }
  let onsetMean = 0;
  for (let f = 1; f < frames; f++) {
    const d = Math.max(0, env[f] - env[f - 1]);
    data[frames + f] = d;
    onsetMean += d;
  }
  onsetMean /= Math.max(1, frames - 1);
  let onsetVar = 0;
  for (let f = 1; f < frames; f++) {
    const d = data[frames + f] - onsetMean;
    onsetVar += d * d;
  }
  if (onsetVar / Math.max(1, frames - 1) < 1e-12) return null;
  const onsetStd = Math.sqrt(onsetVar / Math.max(1, frames - 1));
  for (let f = 0; f < frames; f++) {
    data[frames + f] = (data[frames + f] - onsetMean) / onsetStd;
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
  reference: FeatureMatrix,
  maxLagSec = MAX_LAG_SEC
): CorrelationResult | null {
  const frames = Math.min(target.frames, reference.frames);
  if (frames < 40) return null;
  const features = Math.min(target.features, reference.features);
  const maxLag = Math.min(
    Math.round((maxLagSec * SAMPLE_RATE) / HOP_SIZE),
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
  crossFile?: { referenceUrl: string; initialOffsetSec: number },
  maxLagSec = MAX_LAG_SEC,
  monoOnly = false,
  includeEnvelope = false
): Promise<WindowCandidates> {
  const refStartSec = startSec;
  if (crossFile && startSec + crossFile.initialOffsetSec < -1e-6) {
    return { startSec, candidates: [], decodeMs: 0, dspMs: 0 };
  }
  const targetStartSec = crossFile
    ? Math.max(0, startSec + crossFile.initialOffsetSec)
    : startSec;
  const baseOffsetSec = crossFile ? targetStartSec - refStartSec : 0;
  const decodeStartedAt = Date.now();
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
  const decodeMs = Date.now() - decodeStartedAt;
  const dspStartedAt = Date.now();
  const target = splitStereo(targetBuf);
  const reference = splitStereo(refBuf);
  const targetMidRms = rms(target.mid);
  const referenceMidRms = rms(reference.mid);
  const empty: WindowCandidates = {
    startSec,
    candidates: [],
    decodeMs,
    dspMs: Date.now() - dspStartedAt,
  };
  if (targetMidRms < 1e-5 || referenceMidRms < 1e-5) return empty;
  const sideRatio =
    rms(reference.side) / Math.max(1e-9, referenceMidRms);
  const modes: Array<{
    mode: 'side' | 'mid';
    target: Float32Array;
    reference: Float32Array;
  }> = [];
  if (
    !monoOnly &&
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
    const result = correlate(targetFeatures, referenceFeatures, maxLagSec);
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
  if (includeEnvelope && !monoOnly) {
    const targetEnv = extractEnvelopeFeatures(target.mid);
    const referenceEnv = extractEnvelopeFeatures(reference.mid);
    if (targetEnv && referenceEnv) {
      const envResult = correlate(targetEnv, referenceEnv, maxLagSec);
      if (envResult && envResult.prominence >= 0.04) {
        candidates.push({
          startSec,
          offsetSec: baseOffsetSec + envResult.offsetSec,
          score: envResult.score,
          prominence: envResult.prominence,
          mode: 'envelope',
          sideToMidRatio: sideRatio,
        });
      }
    }
  }
  return { startSec, candidates, decodeMs, dspMs: Date.now() - dspStartedAt };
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
  maxAbsOffsetSec = MAX_LAG_SEC - HOP_SIZE / SAMPLE_RATE
): AggregatedResult | null {
  const usable = windows
    .map((window) => ({
      startSec: window.startSec,
      candidates: window.candidates.filter(
        (w) =>
          Number.isFinite(w.offsetSec) &&
          w.score >= MIN_WINDOW_SCORE &&
          w.prominence >= MIN_WINDOW_PROMINENCE &&
          Math.abs(w.offsetSec) < maxAbsOffsetSec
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

interface BestClusterSummary {
  size: number;
  offsetSec: number | null;
  spreadSec: number | null;
  score: number | null;
}

/**
 * Diagnostics-only mirror of aggregateResults' clustering without the
 * MIN_AGREEING_WINDOWS gate, so a 2-window near-miss is visible in logs.
 */
function summarizeBestCluster(
  windows: WindowCandidates[],
  maxAbsOffsetSec = MAX_LAG_SEC - HOP_SIZE / SAMPLE_RATE
): BestClusterSummary {
  const usable = windows
    .map((window) => ({
      startSec: window.startSec,
      candidates: window.candidates.filter(
        (w) =>
          Number.isFinite(w.offsetSec) &&
          w.score >= MIN_WINDOW_SCORE &&
          w.prominence >= MIN_WINDOW_PROMINENCE &&
          Math.abs(w.offsetSec) < maxAbsOffsetSec
      ),
    }))
    .filter((window) => window.candidates.length > 0);
  if (usable.length === 0) {
    return { size: 0, offsetSec: null, spreadSec: null, score: null };
  }
  const halfSpread = MAX_CLUSTER_SPREAD_SEC / 2;
  let bestCluster: DubSyncWindowResult[] = [];
  let bestClusterScore = -Infinity;
  for (const seed of usable.flatMap((window) => window.candidates)) {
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
    if (cluster.length === 0) continue;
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
  if (bestCluster.length === 0) {
    return { size: 0, offsetSec: null, spreadSec: null, score: null };
  }
  const offsets = bestCluster.map((w) => w.offsetSec);
  return {
    size: bestCluster.length,
    offsetSec: Math.round(median(offsets) * 1000) / 1000,
    spreadSec:
      Math.round((Math.max(...offsets) - Math.min(...offsets)) * 1000) / 1000,
    score: Math.round((bestClusterScore / bestCluster.length) * 1000) / 1000,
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
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_DUB_SYNC_TIMEOUT_MS;
  const diagnostics = prepareSyncDiagnostics(options.diagnostics, timeoutMs);
  try {
    return await detectDubOffsetSecInner(
      options,
      started,
      timeoutMs,
      diagnostics
    );
  } finally {
    if (diagnostics) diagnostics.elapsedMs = Date.now() - started;
  }
}

async function detectDubOffsetSecInner(
  options: DetectDubOffsetOptions,
  started: number,
  timeoutMs: number,
  diagnostics: SyncCallDiagnostics | undefined
): Promise<DubOffsetResult | null> {
  if (diagnostics) {
    diagnostics.probeMs = 0;
    diagnostics.extractMs = 0;
    diagnostics.dspMs = 0;
    diagnostics.perWindowTimeoutMs = WINDOW_TIMEOUT_MS;
    diagnostics.windowsSucceeded = 0;
    diagnostics.windowsTimedOut = 0;
    diagnostics.bestClusterSize = null;
    diagnostics.bestClusterSpreadSec = null;
    diagnostics.bestClusterScore = null;
  }
  if (options.signal?.aborted) return null;
  const deadline = started + timeoutMs;
  const remainingMs = () => deadline - Date.now();
  const probeStartedAt = Date.now();
  const probe = await probeStreams(
    options.audioUrl,
    Math.min(timeoutMs, 5_000),
    options.signal
  ).catch(() => null);
  if (diagnostics) {
    diagnostics.probeMs =
      (diagnostics.probeMs ?? 0) + (Date.now() - probeStartedAt);
  }
  if (!probe || options.signal?.aborted) return null;
  const target = probe.streams.find(
    (s) => s.relativeAudioIndex === options.audioTrackIndex
  );
  if (!target) return null;
  let reference = pickReferenceStream(probe.streams, target);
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
    const refProbeStartedAt = Date.now();
    const refProbe = await probeStreams(
      options.referenceUrl,
      Math.min(remainingMs(), 5_000),
      options.signal
    ).catch(() => null);
    if (diagnostics) {
      diagnostics.probeMs =
        (diagnostics.probeMs ?? 0) + (Date.now() - refProbeStartedAt);
    }
    if (refProbe && !options.signal?.aborted) {
      const explicitRef =
        options.referenceTrackIndex !== undefined
          ? refProbe.streams.find(
              (s) => s.relativeAudioIndex === options.referenceTrackIndex
            )
          : undefined;
      reference =
        explicitRef ??
        pickVideoReferenceStream(
          refProbe.streams,
          normaliseLanguage(target.language)
        );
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
          if (diagnostics) {
            diagnostics.extractMs =
              (diagnostics.extractMs ?? 0) + (result.decodeMs ?? 0);
            diagnostics.dspMs =
              (diagnostics.dspMs ?? 0) + (result.dspMs ?? 0);
            if (result.candidates.length > 0) {
              diagnostics.windowsSucceeded =
                (diagnostics.windowsSucceeded ?? 0) + 1;
            }
          }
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
          if (diagnostics) {
            diagnostics.extractMs =
              (diagnostics.extractMs ?? 0) +
              (Date.now() - windowStartedAt);
            if (isSyncTimeoutError(error)) {
              diagnostics.windowsTimedOut =
                (diagnostics.windowsTimedOut ?? 0) + 1;
            }
            recordSyncProcessFailure(diagnostics, error);
          }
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
  let aggregated = aggregateResults(windows);
  if (!aggregated && remainingMs() > 700 && !options.signal?.aborted) {
    await runRound(
      EXTRA_WINDOW_FRACTIONS.map((f) => maxStart * f),
      WINDOW_CONCURRENCY
    );
    aggregated = aggregateResults(windows);
  }
  const clusterSummary = summarizeBestCluster(windows);
  if (diagnostics) {
    diagnostics.bestClusterSize = clusterSummary.size;
    diagnostics.bestClusterSpreadSec = clusterSummary.spreadSec;
    diagnostics.bestClusterScore = clusterSummary.score;
  }
  if (options.signal?.aborted) return null;
  if (
    aggregated &&
    crossFileConfig &&
    !hasStrictCrossFileConsensus({
      ...aggregated,
      agreeingWindows: aggregated.agreeing,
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
    const elapsedMs = Date.now() - started;
    if (diagnostics) diagnostics.elapsedMs = elapsedMs;
    logger.info(
      {
        targetTrackIndex: options.audioTrackIndex,
        referenceTrackIndex: reference.relativeAudioIndex,
        containerStartDeltaSec,
        windows: allCandidates.map(compactWindow),
        ...failedLog,
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      'A/V dub auto-sync inconclusive'
    );
    return null;
  }
  const elapsedMs = Date.now() - started;
  if (diagnostics) diagnostics.elapsedMs = elapsedMs;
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
      ...syncDiagnosticsLogFields(diagnostics),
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
    ...(crossFileConfig ? { crossFile: true } : {}),
  };
}

/**
 * Estimates the release-to-release offset (`donorRefTime = videoRefTime + offsetSec`)
 * by matching a shared original-language audio track (preferring English) between
 * Release A (`videoUrl`) and Release B (`audioUrl`). Because both tracks share the
 * same dialogue and effects waveform, matching is far lighter, faster, and immune
 * to HDR/crop differences compared with video-to-video correlation.
 *
 * Returns null immediately when no shared reference track exists, when correlation
 * is inconclusive, or when windows disagree (e.g. different cut or PAL/NTSC drift).
 */
export async function detectReferenceAudioOffsetSec(
  options: DetectReferenceAudioOffsetOptions
): Promise<ReferenceAudioOffsetResult | null> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REF_AUDIO_SYNC_TIMEOUT_MS;
  const diagnostics = prepareSyncDiagnostics(options.diagnostics, timeoutMs);
  try {
    return await detectReferenceAudioOffsetSecInner(
      options,
      started,
      timeoutMs,
      diagnostics
    );
  } finally {
    if (diagnostics) diagnostics.elapsedMs = Date.now() - started;
  }
}

async function detectReferenceAudioOffsetSecInner(
  options: DetectReferenceAudioOffsetOptions,
  started: number,
  timeoutMs: number,
  diagnostics: SyncCallDiagnostics | undefined
): Promise<ReferenceAudioOffsetResult | null> {
  if (diagnostics) {
    diagnostics.probeMs = 0;
    diagnostics.extractMs = 0;
    diagnostics.dspMs = 0;
    diagnostics.centersPlanned = 0;
    diagnostics.centersAttempted = 0;
    diagnostics.perWindowTimeoutMs = REF_AUDIO_WINDOW_TIMEOUT_CAP_MS;
    diagnostics.windowsSucceeded = 0;
    diagnostics.windowsTimedOut = 0;
    diagnostics.bestClusterSize = null;
    diagnostics.bestClusterSpreadSec = null;
    diagnostics.bestClusterScore = null;
  }
  if (options.signal?.aborted) return null;
  if (!options.videoUrl || !options.audioUrl || options.videoUrl === options.audioUrl) {
    return null;
  }
  const deadline = started + timeoutMs;
  const remainingMs = () => deadline - Date.now();

  const probeStartedAt = Date.now();
  const [videoProbe, donorProbe] = await Promise.all([
    probeStreams(options.videoUrl, Math.min(timeoutMs, 4_000), options.signal).catch(
      () => null
    ),
    probeStreams(options.audioUrl, Math.min(timeoutMs, 4_000), options.signal).catch(
      () => null
    ),
  ]);
  if (diagnostics) diagnostics.probeMs = Date.now() - probeStartedAt;
  if (options.signal?.aborted) return null;
  if (!videoProbe || !donorProbe) {
    const elapsedMs = Date.now() - started;
    if (diagnostics) diagnostics.elapsedMs = elapsedMs;
    logger.info(
      {
        reason: 'probe_failed',
        videoProbeOk: Boolean(videoProbe),
        donorProbeOk: Boolean(donorProbe),
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      'A/V reference-audio auto-sync skipped'
    );
    return null;
  }

  const target = donorProbe.streams.find(
    (s) => s.relativeAudioIndex === options.audioTrackIndex
  );
  if (!target) {
    const elapsedMs = Date.now() - started;
    if (diagnostics) diagnostics.elapsedMs = elapsedMs;
    logger.info(
      {
        reason: 'target_track_missing',
        audioTrackIndex: options.audioTrackIndex,
        donorStreamCount: donorProbe.streams.length,
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      'A/V reference-audio auto-sync skipped'
    );
    return null;
  }

  const shared = pickSharedReferenceStreams(
    videoProbe.streams,
    donorProbe.streams,
    target
  );
  let donorRef = shared?.donorRef;
  let videoRef = shared?.videoRef;
  let referenceLanguage = shared?.language ?? '';
  let isCrossLanguage = false;

  if (!shared && options.allowCrossLanguageFallback) {
    const targetLang = normaliseLanguage(target.language);
    const fallbackVideoRef = pickVideoReferenceStream(
      videoProbe.streams,
      targetLang
    );
    if (fallbackVideoRef) {
      donorRef = target;
      videoRef = fallbackVideoRef;
      referenceLanguage =
        normaliseLanguage(fallbackVideoRef.language) ||
        fallbackVideoRef.language ||
        'und';
      isCrossLanguage = true;
    }
  }

  if (!donorRef || !videoRef) {
    const elapsedMs = Date.now() - started;
    if (diagnostics) diagnostics.elapsedMs = elapsedMs;
    logger.info(
      {
        reason: 'no_shared_reference',
        targetTrackIndex: options.audioTrackIndex,
        targetLanguage: target.language,
        videoLanguages: videoProbe.streams.map((s) => s.language ?? 'und'),
        donorLanguages: donorProbe.streams.map((s) => s.language ?? 'und'),
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      'A/V reference-audio auto-sync skipped'
    );
    return null;
  }

  const video = donorProbe.videoStartTime;
  const containerStartDeltaSec =
    video !== undefined && target.startTime !== undefined
      ? Math.round((target.startTime - video) * 1000) / 1000
      : undefined;

  const usableDuration = Math.min(
    options.videoDurationSec > 0 ? options.videoDurationSec : Infinity,
    options.audioDurationSec > 0 ? options.audioDurationSec : Infinity,
    videoProbe.durationSec !== undefined && videoProbe.durationSec > 0
      ? videoProbe.durationSec
      : Infinity,
    donorProbe.durationSec !== undefined && donorProbe.durationSec > 0
      ? donorProbe.durationSec
      : Infinity
  );
  const windowSec = options.windowSec ?? REF_AUDIO_WINDOW_SEC;
  const maxLagSec = options.maxLagSec ?? REF_AUDIO_MAX_LAG_SEC;
  if (
    !Number.isFinite(usableDuration) ||
    usableDuration < Math.max(36, windowSec * 2)
  ) {
    const elapsedMs = Date.now() - started;
    if (diagnostics) diagnostics.elapsedMs = elapsedMs;
    logger.info(
      {
        reason: 'duration_too_short',
        usableDuration,
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      'A/V reference-audio auto-sync skipped'
    );
    return null;
  }

  const maxStart = Math.max(0, usableDuration - windowSec - 0.5);
  const expectedOffset = options.audioDurationSec - options.videoDurationSec;
  const centers =
    Math.abs(expectedOffset) <= 2.0 ? [expectedOffset / 2] : [expectedOffset, 0];
  const windowTimeoutCapMs = refAudioWindowTimeoutCapMs(centers.length);
  if (diagnostics) {
    diagnostics.centersPlanned = centers.length;
    diagnostics.perWindowTimeoutMs = windowTimeoutCapMs;
  }

  const allCandidates: DubSyncWindowResult[] = [];
  const allWindowCandidates: WindowCandidates[] = [];
  const failedWindows: Array<{
    startSec: number;
    elapsedMs: number;
    reason: string;
  }> = [];
  let bestAggregated: AggregatedResult | null = null;

  for (const [centerIndex, center] of centers.entries()) {
    const remainingAtCenter = remainingMs();
    if (remainingAtCenter <= 500 || options.signal?.aborted) break;
    // Share the remaining budget fairly across the planned centers so a slow
    // first probe cannot starve the 0-offset (credits-only) center.
    const centersLeft = centers.length - centerIndex;
    const sliceBudgetMs = refAudioCenterSliceBudgetMs(
      remainingAtCenter,
      centersLeft
    );
    const centerDeadline = Date.now() + sliceBudgetMs;
    if (diagnostics) {
      diagnostics.centersAttempted =
        (diagnostics.centersAttempted ?? 0) + 1;
    }
    const windows: WindowCandidates[] = [];
    const runRound = async (
      starts: number[],
      concurrency: number
    ): Promise<void> => {
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const index = cursor++;
          if (index >= starts.length) return;
          const left = Math.min(remainingMs(), centerDeadline - Date.now());
          if (left <= 250 || options.signal?.aborted) return;
          const windowStartedAt = Date.now();
          try {
            const result = await analyzeWindow(
              options.audioUrl,
              donorRef.relativeAudioIndex,
              videoRef.relativeAudioIndex,
              starts[index],
              windowSec,
              Math.min(left, windowTimeoutCapMs),
              options.signal,
              { referenceUrl: options.videoUrl, initialOffsetSec: center },
              maxLagSec,
              !isCrossLanguage,
              isCrossLanguage
            );
            if (diagnostics) {
              diagnostics.extractMs =
                (diagnostics.extractMs ?? 0) + (result.decodeMs ?? 0);
              diagnostics.dspMs =
                (diagnostics.dspMs ?? 0) + (result.dspMs ?? 0);
              if (result.candidates.length > 0) {
                diagnostics.windowsSucceeded =
                  (diagnostics.windowsSucceeded ?? 0) + 1;
              }
            }
            if (result.candidates.length > 0) windows.push(result);
            else {
              failedWindows.push({
                startSec: starts[index],
                elapsedMs: Date.now() - windowStartedAt,
                reason: 'no_candidates',
              });
            }
          } catch (error) {
            if (diagnostics) {
              diagnostics.extractMs =
                (diagnostics.extractMs ?? 0) +
                (Date.now() - windowStartedAt);
              if (isSyncTimeoutError(error)) {
                diagnostics.windowsTimedOut =
                  (diagnostics.windowsTimedOut ?? 0) + 1;
              }
              recordSyncProcessFailure(diagnostics, error);
            }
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
        Array.from({ length: Math.min(concurrency, starts.length) }, () =>
          worker()
        )
      );
    };

    await runRound(
      INITIAL_WINDOW_FRACTIONS.map((f) => maxStart * f),
      refAudioWindowConcurrency(centers.length, true)
    );
    let aggregated = aggregateResults(windows, Infinity);
    if (
      !aggregated &&
      shouldRunExtraRefAudioRound(remainingMs(), centerDeadline - Date.now()) &&
      !options.signal?.aborted
    ) {
      await runRound(
        EXTRA_WINDOW_FRACTIONS.map((f) => maxStart * f),
        refAudioWindowConcurrency(centers.length, false)
      );
      aggregated = aggregateResults(windows, Infinity);
    }
    allCandidates.push(...windows.flatMap((w) => w.candidates));
    allWindowCandidates.push(...windows);
    if (
      aggregated &&
      hasStrictReferenceAudioConsensus({
        ...aggregated,
        agreeingWindows: aggregated.agreeing,
      }) &&
      !hasConflictingRefWindow(windows, aggregated.offsetSec)
    ) {
      bestAggregated = aggregated;
      break;
    }
  }

  const clusterSummary = summarizeBestCluster(allWindowCandidates, Infinity);
  if (diagnostics) {
    diagnostics.bestClusterSize = clusterSummary.size;
    diagnostics.bestClusterSpreadSec = clusterSummary.spreadSec;
    diagnostics.bestClusterScore = clusterSummary.score;
  }
  if (options.signal?.aborted) return null;
  const elapsedMs = Date.now() - started;
  if (diagnostics) diagnostics.elapsedMs = elapsedMs;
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
  if (!bestAggregated) {
    logger.info(
      {
        referenceLanguage,
        videoReferenceTrackIndex: videoRef.relativeAudioIndex,
        donorReferenceTrackIndex: donorRef.relativeAudioIndex,
        ...(isCrossLanguage ? { crossLanguage: true, targetLanguage: target.language } : {}),
        containerStartDeltaSec,
        windows: allCandidates.map(compactWindow),
        ...failedLog,
        ...syncDiagnosticsLogFields(diagnostics),
        elapsedMs,
      },
      isCrossLanguage
        ? 'A/V cross-language audio auto-sync inconclusive'
        : 'A/V reference-audio auto-sync inconclusive'
    );
    return null;
  }

  logger.info(
    {
      offsetSec: bestAggregated.offsetSec,
      confidence: bestAggregated.confidence,
      agreeingWindows: bestAggregated.agreeing,
      spreadSec: bestAggregated.spreadSec,
      referenceLanguage,
      videoReferenceTrackIndex: videoRef.relativeAudioIndex,
      donorReferenceTrackIndex: donorRef.relativeAudioIndex,
      ...(isCrossLanguage ? { crossLanguage: true, targetLanguage: target.language } : {}),
      containerStartDeltaSec,
      windows: allCandidates.map(compactWindow),
      ...failedLog,
      ...syncDiagnosticsLogFields(diagnostics),
      elapsedMs,
    },
    isCrossLanguage
      ? 'A/V cross-language audio auto-sync detected'
      : 'A/V reference-audio auto-sync detected'
  );
  return {
    offsetSec: bestAggregated.offsetSec,
    confidence: bestAggregated.confidence,
    elapsedMs,
    windows: allCandidates,
    agreeingWindows: bestAggregated.agreeing,
    spreadSec: bestAggregated.spreadSec,
    videoReferenceTrackIndex: videoRef.relativeAudioIndex,
    donorReferenceTrackIndex: donorRef.relativeAudioIndex,
    referenceLanguage,
    ...(containerStartDeltaSec !== undefined ? { containerStartDeltaSec } : {}),
    ...(isCrossLanguage ? { crossLanguage: true } : {}),
  };
}

/** Per-window timeout cap: single-center runs may use the full dub window cap. */
export function refAudioWindowTimeoutCapMs(centersCount: number): number {
  return centersCount === 1
    ? WINDOW_TIMEOUT_MS
    : REF_AUDIO_WINDOW_TIMEOUT_CAP_MS;
}

/**
 * Initial-round concurrency for reference-audio windows: a single-center run
 * opens its three initial windows together; multi-center runs keep the fair
 * per-center slicing at WINDOW_CONCURRENCY.
 */
export function refAudioWindowConcurrency(
  centersCount: number,
  initialRound: boolean
): number {
  return initialRound && centersCount === 1
    ? REF_AUDIO_SINGLE_CENTER_CONCURRENCY
    : WINDOW_CONCURRENCY;
}

/** Fair per-center budget slice for the reference-audio search. */
export function refAudioCenterSliceBudgetMs(
  remainingMs: number,
  centersLeft: number
): number {
  if (
    !Number.isFinite(remainingMs) ||
    remainingMs <= 0 ||
    !Number.isFinite(centersLeft) ||
    centersLeft <= 0
  ) {
    return 0;
  }
  return Math.floor(remainingMs / centersLeft);
}

/** Never spend a new extra window round when the center/global budget is nearly gone. */
export function shouldRunExtraRefAudioRound(
  remainingMs: number,
  sliceRemainingMs: number
): boolean {
  return (
    remainingMs > REF_AUDIO_MIN_ROUND_MS &&
    sliceRemainingMs > REF_AUDIO_MIN_ROUND_MS
  );
}

export const _audioSyncTestConstants = {
  SAMPLE_RATE,
  WINDOW_SEC,
  INITIAL_WINDOW_FRACTIONS,
  EXTRA_WINDOW_FRACTIONS,
  MIN_AGREEING_WINDOWS,
  WINDOW_TIMEOUT_MS,
  WINDOW_CONCURRENCY,
  MAX_CLUSTER_SPREAD_SEC,
  CROSS_FILE_SYNC_MIN_CONFIDENCE,
  REF_AUDIO_WINDOW_SEC,
  REF_AUDIO_MAX_LAG_SEC,
  REF_AUDIO_MIN_CONFIDENCE,
  REF_AUDIO_WINDOW_TIMEOUT_CAP_MS,
  REF_AUDIO_SINGLE_CENTER_CONCURRENCY,
  REF_AUDIO_MIN_ROUND_MS,
};
