import { spawn } from 'node:child_process';
import { hlsHeaders } from '../media-info/hls.js';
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

/**
 * Conservative ffmpeg/ffprobe input probe limits for ranged MKV/MP4 inputs.
 * The defaults (5 MB / 5 s) scan far past the headers/Cues already indexed by
 * the session, which dominates the pre-PCM sync window on slow origins.
 */
const INPUT_PROBE_LIMIT = 1_000_000;

function isHlsOrTsInputUrl(url: string): boolean {
  if (!url) return false;
  if (hlsHeaders(url)) return true;
  if (/\.(?:m3u8?|ts|m2ts|mts)(?:$|[?#])/i.test(url)) return true;
  return /[?&](?:playlist|hls)=/i.test(url);
}

function shouldLimitInputProbe(url: string, override?: boolean): boolean {
  return override ?? !isHlsOrTsInputUrl(url);
}

function inputProbeLimitArgs(limit: boolean): string[] {
  return limit
    ? [
        '-probesize',
        String(INPUT_PROBE_LIMIT),
        '-analyzeduration',
        String(INPUT_PROBE_LIMIT),
      ]
    : [];
}

function inputProbeArgsForUrl(url: string): string[] {
  return inputProbeLimitArgs(shouldLimitInputProbe(url));
}

/** Build one ffmpeg input segment, repeating per-input probe limits before `-i`. */
function ffmpegInputArgs(url: string, inputOptions: string[]): string[] {
  return [...inputProbeArgsForUrl(url), ...inputOptions, '-i', url];
}

export function buildDecodeWindowArgs(
  audioUrl: string,
  targetTrackIndex: number,
  referenceTrackIndex: number,
  startSec: number,
  durationSec: number
): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    ...ffmpegInputArgs(audioUrl, [
      '-ss',
      startSec.toFixed(3),
      '-t',
      durationSec.toFixed(3),
    ]),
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
  ];
}

export function buildSingleAudioStreamArgs(
  url: string,
  trackIndex: number,
  startSec: number,
  durationSec: number
): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    ...ffmpegInputArgs(url, [
      '-ss',
      startSec.toFixed(3),
      '-t',
      durationSec.toFixed(3),
    ]),
    '-map',
    `0:a:${trackIndex}`,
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
  ];
}

export function buildDecodeCrossFileWindowArgs(
  audioUrl: string,
  targetTrackIndex: number,
  referenceUrl: string,
  referenceTrackIndex: number,
  targetStartSec: number,
  refStartSec: number,
  durationSec: number,
  targetDurationSec = durationSec
): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    ...ffmpegInputArgs(audioUrl, [
      '-ss',
      targetStartSec.toFixed(3),
      '-t',
      targetDurationSec.toFixed(3),
    ]),
    ...ffmpegInputArgs(referenceUrl, [
      '-ss',
      refStartSec.toFixed(3),
      '-t',
      durationSec.toFixed(3),
    ]),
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
  ];
}

export interface SyncAudioStreamSnapshot {
  index: number;
  relativeAudioIndex: number;
  codec?: string;
  language?: string;
  title?: string;
  channels?: number;
  bitrate?: number;
  original: boolean;
  commentary: boolean;
  forced: boolean;
  default: boolean;
}

/**
 * Pre-probed container metadata sufficient to replace `probeStreams()` when
 * every stream field used by the reference pickers is present.
 */
export interface SyncProbeSnapshot {
  durationSec: number;
  streams: SyncAudioStreamSnapshot[];
}

/**
 * Convert a probed MediaInfoRecord into a sync snapshot. Returns undefined
 * when any field required by `pickReferenceStream`/`pickSharedReferenceStreams`
 * is missing so callers fall back to ffprobe.
 */
function optionalBoolean(value: unknown): boolean | undefined {
  return value === undefined ? false : typeof value === 'boolean' ? value : undefined;
}

/** Minimal track shape accepted from probed records and the MKV index. */
export interface SyncSnapshotTrackInput {
  type: string;
  index: number;
  codec?: string;
  language?: string;
  title?: string;
  channels?: number;
  bitrate?: number;
  default?: boolean;
  forced?: boolean;
  commentary?: boolean;
  original?: boolean;
}

export function probeSnapshotFromMediaInfo(
  record:
    | {
        duration?: number;
        tracks?: readonly SyncSnapshotTrackInput[];
        reportedBy?: string;
      }
    | null
    | undefined
): SyncProbeSnapshot | undefined {
  if (!record || !Array.isArray(record.tracks) || record.tracks.length === 0) {
    return undefined;
  }
  // fast-mp4 does not parse track dispositions (default/forced/original/commentary),
  // so it cannot guarantee picker parity with ffprobe; fall back to ffprobe.
  if (record.reportedBy?.trim().toLowerCase() === 'fast-mp4') {
    return undefined;
  }
  if (
    typeof record.duration !== 'number' ||
    !Number.isFinite(record.duration) ||
    record.duration <= 0
  ) {
    return undefined;
  }
  const streams: SyncAudioStreamSnapshot[] = [];
  let prevIndex = -1;
  let relativeAudioIndex = 0;
  for (const track of record.tracks) {
    if (track.type !== 'audio') continue;
    if (!Number.isInteger(track.index) || track.index < 0) return undefined;
    if (track.index <= prevIndex) return undefined;
    prevIndex = track.index;
    if (
      typeof track.channels !== 'number' ||
      !Number.isFinite(track.channels) ||
      track.channels <= 0
    ) {
      return undefined;
    }
    // Language is consumed by every reference picker. A missing value may be a
    // stale stored probe from before the Matroska "eng" default was honoured,
    // so reject the snapshot and let ffprobe supply complete metadata.
    if (
      typeof track.language !== 'string' ||
      track.language.trim().length === 0
    ) {
      return undefined;
    }
    if (track.title !== undefined && typeof track.title !== 'string') {
      return undefined;
    }
    if (track.codec !== undefined && typeof track.codec !== 'string') {
      return undefined;
    }
    if (
      track.bitrate !== undefined &&
      (typeof track.bitrate !== 'number' ||
        !Number.isFinite(track.bitrate) ||
        track.bitrate < 0)
    ) {
      return undefined;
    }
    const original = optionalBoolean(track.original);
    const commentary = optionalBoolean(track.commentary);
    const forced = optionalBoolean(track.forced);
    const isDefault = optionalBoolean(track.default);
    if (
      original === undefined ||
      commentary === undefined ||
      forced === undefined ||
      isDefault === undefined
    ) {
      return undefined;
    }
    streams.push({
      index: track.index,
      relativeAudioIndex: relativeAudioIndex++,
      ...(track.codec !== undefined ? { codec: track.codec } : {}),
      language: track.language,
      ...(track.title !== undefined ? { title: track.title } : {}),
      channels: track.channels,
      ...(track.bitrate !== undefined ? { bitrate: track.bitrate } : {}),
      original,
      commentary,
      forced,
      default: isDefault,
    });
  }
  if (streams.length === 0) return undefined;
  return { durationSec: record.duration, streams };
}

/**
 * Validate a sync snapshot and expand it into the stream shape used by the
 * reference pickers. Returns null when any field needed by the pickers is
 * missing or malformed so callers fall back to ffprobe.
 */
export function probeFromSnapshot(
  snapshot: SyncProbeSnapshot | undefined
): { streams: StreamInfo[]; durationSec: number } | null {
  if (!snapshot || !Array.isArray(snapshot.streams)) return null;
  if (
    typeof snapshot.durationSec !== 'number' ||
    !Number.isFinite(snapshot.durationSec) ||
    snapshot.durationSec <= 0
  ) {
    return null;
  }
  if (snapshot.streams.length === 0) return null;
  const streams: StreamInfo[] = [];
  let prevIndex = -1;
  for (let i = 0; i < snapshot.streams.length; i++) {
    const stream = snapshot.streams[i];
    if (
      !stream ||
      stream.relativeAudioIndex !== i ||
      !Number.isInteger(stream.index) ||
      stream.index < 0 ||
      stream.index <= prevIndex ||
      typeof stream.channels !== 'number' ||
      !Number.isFinite(stream.channels) ||
      stream.channels <= 0 ||
      typeof stream.original !== 'boolean' ||
      typeof stream.commentary !== 'boolean' ||
      typeof stream.forced !== 'boolean' ||
      typeof stream.default !== 'boolean'
    ) {
      return null;
    }
    if (
      typeof stream.language !== 'string' ||
      stream.language.trim().length === 0
    ) {
      return null;
    }
    if (stream.title !== undefined && typeof stream.title !== 'string') {
      return null;
    }
    if (stream.codec !== undefined && typeof stream.codec !== 'string') {
      return null;
    }
    if (
      stream.bitrate !== undefined &&
      (typeof stream.bitrate !== 'number' ||
        !Number.isFinite(stream.bitrate) ||
        stream.bitrate < 0)
    ) {
      return null;
    }
    prevIndex = stream.index;
    streams.push({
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
    });
  }
  return { streams, durationSec: snapshot.durationSec };
}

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
/**
 * Slightly wider cluster spread for cross-language alignment (dubbed track vs
 * original-language reference), where dub timing and AAC frame boundaries
 * naturally vary by 20-45ms (below the 45ms ITU-R BT.1359 audibility floor).
 */
const MAX_CROSS_LANGUAGE_CLUSTER_SPREAD_SEC = 0.05;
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
/**
 * Maximum `|expectedOffset|` covered by a single center at `expectedOffset / 2`
 * while keeping both `0` and `expectedOffset` inside `±REF_AUDIO_MAX_LAG_SEC`
 * (`2.5s`) with at least `0.75s` of margin on each side.
 */
const REF_AUDIO_SINGLE_CENTER_MAX_OFFSET_SEC = 3.5;
/**
 * Short completion grace when a cross-file window hits its timeout while BOTH
 * donor (`pipe1`) and reference (`pipe3`) pipes have already delivered PCM
 * bytes (prevents discarding 90%-complete windows on slow 4K REMUX seeks).
 */
const ACTIVE_STREAM_GRACE_MS = 2_000;
/** Do not open an extra reference-audio round when less than this remains. */
const REF_AUDIO_MIN_ROUND_MS = 2_500;
/** Minimum remaining budget required to split reference-audio across 2 centers (>=3.5s/center). */
const REF_AUDIO_MIN_TWO_CENTER_BUDGET_MS = 7_000;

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
  /** Pre-probed donor metadata; skips donor ffprobe when complete. */
  audioSnapshot?: SyncProbeSnapshot;
  /** Pre-probed reference file metadata for cross-file mode; skips its ffprobe when complete. */
  referenceSnapshot?: SyncProbeSnapshot;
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
  /** Pre-probed video-release metadata; skips video ffprobe when complete. */
  videoSnapshot?: SyncProbeSnapshot;
  /** Pre-probed donor-release metadata; skips donor ffprobe when complete. */
  audioSnapshot?: SyncProbeSnapshot;
  /** Optional unconfirmed offset hint (e.g. from visual weak_fine) to prioritize as search center. */
  hintOffsetSec?: number;
  /** When true and |gap| > 2s with a shared language, run asymmetric wide-lag FFT scan before standard centers. */
  wideLagFirst?: boolean;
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
    | (Pick<
        ReferenceAudioOffsetResult,
        'offsetSec' | 'confidence' | 'agreeingWindows' | 'spreadSec'
      > & { crossLanguage?: boolean })
    | null
    | undefined
): boolean {
  if (!result) return false;
  const maxSpread = result.crossLanguage
    ? MAX_CROSS_LANGUAGE_CLUSTER_SPREAD_SEC
    : MAX_CLUSTER_SPREAD_SEC;
  return (
    Number.isFinite(result.offsetSec) &&
    Number.isFinite(result.confidence) &&
    result.confidence >= REF_AUDIO_MIN_CONFIDENCE &&
    result.agreeingWindows >= MIN_AGREEING_WINDOWS &&
    Number.isFinite(result.spreadSec) &&
    result.spreadSec <= maxSpread + 1e-6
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

export interface StreamInfo {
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
  forced: boolean;
  default: boolean;
}

/** First decoded PCM byte latency per ffmpeg output pipe, ms since spawn. */
export interface PipeFirstByteMs {
  /** pipe:1 — target/donor track. */
  pipe1?: number;
  /** pipe:3 — reference track (video in reference-audio windows). */
  pipe3?: number;
}

interface DualAudioTiming {
  firstByteMs: PipeFirstByteMs;
}

interface DecodedWindow {
  targetBuf: Buffer;
  referenceBuf: Buffer;
  timing: DualAudioTiming;
}

interface WindowCandidates {
  startSec: number;
  candidates: DubSyncWindowResult[];
  /** Time spent decoding/reading the window's audio, when observed. */
  decodeMs?: number;
  /** Time spent on feature extraction and correlation, when observed. */
  dspMs?: number;
  /** First-byte timing per pipe for this decode window, when observed. */
  firstByteMs?: PipeFirstByteMs;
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
): Promise<{
  first: Buffer;
  second: Buffer;
  timing: DualAudioTiming;
}> {
  return new Promise((resolve, reject) => {
    const spawnedAt = Date.now();
    const firstByteMs: PipeFirstByteMs = {};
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
    const timing = (): DualAudioTiming => ({ firstByteMs: { ...firstByteMs } });
    const processError = (
      message: string,
      fallback?: 'timeout' | 'aborted' | 'output_limit' | 'eof'
    ) => {
      const error = syncProcessError(message, stderrRaw, bytesRead(), fallback);
      error.firstByteMs = timing().firstByteMs;
      return error;
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else {
        resolve({
          first: Buffer.concat(firstChunks, firstTotal),
          second: Buffer.concat(secondChunks, secondTotal),
          timing: timing(),
        });
      }
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(processError('dub-sync aborted', 'aborted'));
    };
    if (signal?.aborted) {
      child.kill('SIGKILL');
      finish(processError('dub-sync aborted', 'aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(processError('dub-sync ffmpeg timeout', 'timeout'));
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    const collect = (
      stream: NodeJS.ReadableStream | null | undefined,
      chunks: Buffer[],
      which: 'first' | 'second'
    ) => {
      stream?.on('data', (chunk: Buffer) => {
        if (which === 'first') {
          if (chunk.length > 0 && firstByteMs.pipe1 === undefined) {
            firstByteMs.pipe1 = Date.now() - spawnedAt;
          }
          firstTotal += chunk.length;
        } else {
          if (chunk.length > 0 && firstByteMs.pipe3 === undefined) {
            firstByteMs.pipe3 = Date.now() - spawnedAt;
          }
          secondTotal += chunk.length;
        }
        chunks.push(chunk);
        if (
          firstTotal > maxBytesPerStream ||
          secondTotal > maxBytesPerStream
        ) {
          child.kill('SIGKILL');
          finish(processError('dub-sync output limit exceeded', 'output_limit'));
        }
      });
    };
    collect(child.stdout, firstChunks, 'first');
    collect(child.stdio[3] as NodeJS.ReadableStream | null, secondChunks, 'second');
    // Keep only a bounded tail so failures can be classified and redacted.
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrRaw = appendStderrTail(stderrRaw, chunk);
    });
    child.once('error', (err) => finish(processError(err.message)));
    child.once('close', (code) => {
      if (code === 0 && firstTotal > 0 && secondTotal > 0) finish();
      else {
        finish(
          processError(
            `ffmpeg exited ${code} (${firstTotal}/${secondTotal} bytes)`,
            code === 0 ? 'eof' : undefined
          )
        );
      }
    });
  });
}

function runSingleAudioProcess(
  args: string[],
  signal: AbortSignal,
  maxBytes: number,
  onFirstByte: () => void,
  onBytes: (total: number) => void
): Promise<{ buffer: Buffer; stderrRaw: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let firstRecorded = false;
    let stderrRaw = '';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ buffer: Buffer.concat(chunks, total), stderrRaw });
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(syncProcessError('dub-sync aborted', stderrRaw, total, 'aborted'));
    };
    if (signal.aborted) {
      child.kill('SIGKILL');
      finish(syncProcessError('dub-sync aborted', stderrRaw, total, 'aborted'));
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0 && !firstRecorded) {
        firstRecorded = true;
        onFirstByte();
      }
      total += chunk.length;
      onBytes(total);
      chunks.push(chunk);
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
            `ffmpeg exited ${code} (${total} bytes)`,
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
 * Decode donor (`pipe1`) and reference video (`pipe3`) in two parallel
 * single-input ffmpeg processes so HTTP open/seek latency is `max(A, B)`
 * instead of `A + B` and `firstByteMs` is measured independently per side.
 */
async function runParallelDualAudioProcess(
  firstArgs: string[],
  secondArgs: string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  maxBytesFirst: number,
  maxBytesSecond = maxBytesFirst,
  activeGraceMs = 0
): Promise<{
  first: Buffer;
  second: Buffer;
  timing: DualAudioTiming;
}> {
  const spawnedAt = Date.now();
  const firstByteMs: PipeFirstByteMs = {};
  let firstTotal = 0;
  let secondTotal = 0;
  const peerAbort = new AbortController();
  let timedOut = false;
  let callerAborted = false;

  const onCallerAbort = () => {
    callerAborted = true;
    peerAbort.abort();
  };
  if (signal?.aborted) {
    callerAborted = true;
    peerAbort.abort();
  } else {
    signal?.addEventListener('abort', onCallerAbort, { once: true });
  }
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    if (
      activeGraceMs > 0 &&
      firstByteMs.pipe1 !== undefined &&
      firstByteMs.pipe3 !== undefined
    ) {
      graceTimer = setTimeout(() => {
        timedOut = true;
        peerAbort.abort();
      }, activeGraceMs);
      graceTimer.unref?.();
      return;
    }
    timedOut = true;
    peerAbort.abort();
  }, Math.max(100, timeoutMs));
  timer.unref?.();

  try {
    const firstPromise = runSingleAudioProcess(
      firstArgs,
      peerAbort.signal,
      maxBytesFirst,
      () => {
        if (firstByteMs.pipe1 === undefined) {
          firstByteMs.pipe1 = Date.now() - spawnedAt;
        }
      },
      (n) => {
        firstTotal = n;
      }
    ).catch((err) => {
      peerAbort.abort();
      throw err;
    });
    const secondPromise = runSingleAudioProcess(
      secondArgs,
      peerAbort.signal,
      maxBytesSecond,
      () => {
        if (firstByteMs.pipe3 === undefined) {
          firstByteMs.pipe3 = Date.now() - spawnedAt;
        }
      },
      (n) => {
        secondTotal = n;
      }
    ).catch((err) => {
      peerAbort.abort();
      throw err;
    });

    const [r1, r2] = await Promise.allSettled([firstPromise, secondPromise]);
    if (r1.status === 'fulfilled' && r2.status === 'fulfilled') {
      return {
        first: r1.value.buffer,
        second: r2.value.buffer,
        timing: { firstByteMs: { ...firstByteMs } },
      };
    }

    const totalBytes = firstTotal + secondTotal;
    const rawErrors = [
      r1.status === 'rejected' ? r1.reason : null,
      r2.status === 'rejected' ? r2.reason : null,
    ].filter(Boolean) as Array<Error & { stderrTail?: string; stderrClass?: string }>;
    const stderrTail = rawErrors.find((e) => e.stderrTail)?.stderrTail ?? '';
    let err: ReturnType<typeof syncProcessError>;
    if (timedOut) {
      err = syncProcessError(
        'dub-sync ffmpeg timeout',
        stderrTail,
        totalBytes,
        'timeout'
      );
    } else if (callerAborted) {
      err = syncProcessError(
        'dub-sync aborted',
        stderrTail,
        totalBytes,
        'aborted'
      );
    } else {
      const primary =
        rawErrors.find((e) => e.stderrClass !== 'aborted') ?? rawErrors[0];
      err = syncProcessError(
        primary?.message ?? 'dub-sync failed',
        stderrTail,
        totalBytes,
        primary?.stderrClass as
          | 'timeout'
          | 'aborted'
          | 'output_limit'
          | 'eof'
          | undefined
      );
    }
    err.firstByteMs = { ...firstByteMs };
    throw err;
  } finally {
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

function parseStartTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function normaliseLanguage(value: string | undefined): string {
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

export function pickSharedReferenceStreams(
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

export function pickVideoReferenceStream(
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

export function pickReferenceStream(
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

export function hasSharedReferenceLanguage(
  videoSnapshot: SyncProbeSnapshot | undefined,
  audioSnapshot: SyncProbeSnapshot | undefined,
  audioTrackIndex: number
): boolean {
  const videoProbe = probeFromSnapshot(videoSnapshot);
  const donorProbe = probeFromSnapshot(audioSnapshot);
  if (!videoProbe || !donorProbe) return false;
  const target = donorProbe.streams.find(
    (s) => s.relativeAudioIndex === audioTrackIndex
  );
  if (!target) return false;
  return Boolean(
    pickSharedReferenceStreams(videoProbe.streams, donorProbe.streams, target)
  );
}

export interface ProbedStreams {
  streams: StreamInfo[];
  videoStartTime?: number;
  durationSec?: number;
}

export function buildProbeStreamsArgs(audioUrl: string): string[] {
  return [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_streams',
    '-show_format',
    ...inputProbeArgsForUrl(audioUrl),
    audioUrl,
  ];
}

export function parseProbedStreams(json: string): ProbedStreams {
  const parsed = JSON.parse(json) as FfprobeOutput;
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
      title: stream.tags?.title,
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

async function probeStreams(
  audioUrl: string,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<ProbedStreams> {
  const raw = await runProcess(
    'ffprobe',
    buildProbeStreamsArgs(audioUrl),
    timeoutMs,
    signal,
    4 * 1024 * 1024
  );
  return parseProbedStreams(raw.toString('utf8'));
}

/**
 * Resolve stream metadata from a complete pre-probed snapshot, falling back to
 * ffprobe when the snapshot is missing or incomplete. Each side of a detection
 * uses this independently so one missing snapshot never discards the other.
 */
async function resolveProbedStreams(
  url: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  snapshot: SyncProbeSnapshot | undefined
): Promise<{ probe: ProbedStreams | null; usedSnapshot: boolean }> {
  const fromSnapshot = probeFromSnapshot(snapshot);
  if (fromSnapshot) {
    return {
      probe: {
        streams: fromSnapshot.streams,
        durationSec: fromSnapshot.durationSec,
      },
      usedSnapshot: true,
    };
  }
  const probe = await probeStreams(url, timeoutMs, signal).catch(() => null);
  return { probe, usedSnapshot: false };
}

async function decodeWindow(
  audioUrl: string,
  targetTrackIndex: number,
  referenceTrackIndex: number,
  startSec: number,
  durationSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<DecodedWindow> {
  const maxBytes = Math.ceil(durationSec * SAMPLE_RATE * 2 * 4) + 64 * 1024;
  const { first, second, timing } = await runDualAudioProcess(
    buildDecodeWindowArgs(
      audioUrl,
      targetTrackIndex,
      referenceTrackIndex,
      startSec,
      durationSec
    ),
    timeoutMs,
    signal,
    maxBytes
  );
  return { targetBuf: first, referenceBuf: second, timing };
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

const WIDE_LAG_MAX_SPAN_SEC = 65;
const WIDE_LAG_MIN_SCORE = 0.2;
const WIDE_LAG_MIN_PROMINENCE = 0.05;
const WIDE_LAG_MIN_BUDGET_MS = 4_500;

/**
 * FFT-accelerated asymmetric cross-correlation: locates a short reference
 * feature matrix (e.g. 10s from a 4K video) inside a longer donor feature
 * matrix (e.g. 45-75s from a lighter WEB-DL donor), returning the exact
 * cosine-similarity peak offset in seconds.
 */
export function correlateAsymmetric(
  target: FeatureMatrix,
  reference: FeatureMatrix,
  baseOffsetSec: number
): CorrelationResult | null {
  const N = target.frames;
  const M = reference.frames;
  const features = Math.min(target.features, reference.features);
  if (M < 40 || N < M + 20 || features <= 0) return null;
  const numLags = N - M + 1;
  let fftLen = 1;
  while (fftLen < N + M) fftLen <<= 1;

  const accRe = new Float64Array(fftLen);
  const accIm = new Float64Array(fftLen);
  const tRe = new Float64Array(fftLen);
  const tIm = new Float64Array(fftLen);
  const rRe = new Float64Array(fftLen);
  const rIm = new Float64Array(fftLen);
  const localEnergy = new Float64Array(numLags);
  const sqPrefix = new Float64Array(N + 1);
  let refEnergy = 0;

  for (let f = 0; f < features; f++) {
    const baseT = f * N;
    const baseR = f * M;
    tRe.fill(0);
    tIm.fill(0);
    rRe.fill(0);
    rIm.fill(0);
    sqPrefix[0] = 0;
    for (let i = 0; i < N; i++) {
      const v = target.data[baseT + i];
      tRe[i] = v;
      sqPrefix[i + 1] = sqPrefix[i] + v * v;
    }
    for (let i = 0; i < M; i++) {
      const v = reference.data[baseR + i];
      rRe[i] = v;
      refEnergy += v * v;
    }
    for (let k = 0; k < numLags; k++) {
      localEnergy[k] += sqPrefix[k + M] - sqPrefix[k];
    }
    fft(tRe, tIm);
    fft(rRe, rIm);
    // Cross-correlation: FFT(T) * conj(FFT(R))
    for (let i = 0; i < fftLen; i++) {
      accRe[i] += tRe[i] * rRe[i] + tIm[i] * rIm[i];
      accIm[i] += tIm[i] * rRe[i] - tRe[i] * rIm[i];
    }
  }
  if (refEnergy <= 1e-9) return null;

  // Inverse FFT via conjugation: IFFT(X) = conj(FFT(conj(X))) / fftLen
  for (let i = 0; i < fftLen; i++) accIm[i] = -accIm[i];
  fft(accRe, accIm);

  const scores = new Float32Array(numLags);
  let bestK = -1;
  let bestScore = -Infinity;
  for (let k = 0; k < numLags; k++) {
    const denom = Math.sqrt(refEnergy * Math.max(1e-9, localEnergy[k]));
    const score = accRe[k] / fftLen / denom;
    scores[k] = score;
    if (score > bestScore) {
      bestScore = score;
      bestK = k;
    }
  }
  if (bestK <= 0 || bestK >= numLags - 1 || !Number.isFinite(bestScore)) {
    return null;
  }
  const left = scores[bestK - 1];
  const right = scores[bestK + 1];
  const denom = left - 2 * bestScore + right;
  let subFrame = 0;
  if (denom < 0 && Number.isFinite(denom)) {
    subFrame = Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom));
  }
  let secondBest = -Infinity;
  for (let k = 0; k < numLags; k++) {
    if (Math.abs(k - bestK) <= PEAK_GUARD_FRAMES) continue;
    if (scores[k] > secondBest) secondBest = scores[k];
  }
  if (!Number.isFinite(secondBest)) secondBest = 0;
  return {
    offsetSec: baseOffsetSec + ((bestK + subFrame) * HOP_SIZE) / SAMPLE_RATE,
    score: bestScore,
    prominence: bestScore - secondBest,
  };
}

async function findWideLagCenter(
  audioUrl: string,
  donorTrackIndex: number,
  videoUrl: string,
  videoTrackIndex: number,
  usableDuration: number,
  donorDurationSec: number,
  expectedOffset: number,
  windowSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  diagnostics: SyncCallDiagnostics | undefined
): Promise<CorrelationResult | null> {
  const lagMin = Math.min(0, expectedOffset) - 3;
  const lagMax = Math.max(0, expectedOffset) + 3;
  if (lagMax - lagMin > WIDE_LAG_MAX_SPAN_SEC) return null;
  const refStartSec = Math.min(
    Math.max(0, usableDuration - windowSec - 1),
    Math.max(Math.abs(lagMin) + 1, usableDuration * 0.5)
  );
  const donorStartSec = Math.max(0, refStartSec + lagMin);
  const donorEndSec = Math.min(
    donorDurationSec > 0 ? donorDurationSec : usableDuration + Math.max(0, expectedOffset),
    refStartSec + lagMax + windowSec
  );
  const donorSpanSec = donorEndSec - donorStartSec;
  if (donorSpanSec < windowSec + 2) return null;
  const maxBytesFirst = Math.ceil(donorSpanSec * SAMPLE_RATE * 2 * 4) + 64 * 1024;
  const maxBytesSecond = Math.ceil(windowSec * SAMPLE_RATE * 2 * 4) + 64 * 1024;
  const startedAt = Date.now();
  try {
    const { first, second } = await runParallelDualAudioProcess(
      buildSingleAudioStreamArgs(
        audioUrl,
        donorTrackIndex,
        donorStartSec,
        donorSpanSec
      ),
      buildSingleAudioStreamArgs(
        videoUrl,
        videoTrackIndex,
        refStartSec,
        windowSec
      ),
      timeoutMs,
      signal,
      maxBytesFirst,
      maxBytesSecond
    );
    if (diagnostics) {
      diagnostics.extractMs =
        (diagnostics.extractMs ?? 0) + (Date.now() - startedAt);
    }
    const dspStartedAt = Date.now();
    const targetMid = splitStereo(first).mid;
    const refMid = splitStereo(second).mid;
    if (rms(targetMid) < 1e-5 || rms(refMid) < 1e-5) return null;
    const targetFeatures = extractFeatures(targetMid);
    const refFeatures = extractFeatures(refMid);
    if (!targetFeatures || !refFeatures) return null;
    const result = correlateAsymmetric(
      targetFeatures,
      refFeatures,
      donorStartSec - refStartSec
    );
    if (diagnostics) {
      diagnostics.dspMs =
        (diagnostics.dspMs ?? 0) + (Date.now() - dspStartedAt);
    }
    if (
      !result ||
      result.score < WIDE_LAG_MIN_SCORE ||
      result.prominence < WIDE_LAG_MIN_PROMINENCE
    ) {
      return null;
    }
    return result;
  } catch {
    if (diagnostics) {
      diagnostics.extractMs =
        (diagnostics.extractMs ?? 0) + (Date.now() - startedAt);
    }
    return null;
  }
}

async function decodeCrossFileWindow(
  audioUrl: string,
  targetTrackIndex: number,
  referenceUrl: string,
  referenceTrackIndex: number,
  targetStartSec: number,
  refStartSec: number,
  durationSec: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  activeGraceMs = 0
): Promise<DecodedWindow> {
  const maxBytes = Math.ceil(durationSec * SAMPLE_RATE * 2 * 4) + 64 * 1024;
  const { first, second, timing } = await runParallelDualAudioProcess(
    buildSingleAudioStreamArgs(
      audioUrl,
      targetTrackIndex,
      targetStartSec,
      durationSec
    ),
    buildSingleAudioStreamArgs(
      referenceUrl,
      referenceTrackIndex,
      refStartSec,
      durationSec
    ),
    timeoutMs,
    signal,
    maxBytes,
    maxBytes,
    activeGraceMs
  );
  return { targetBuf: first, referenceBuf: second, timing };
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
  includeEnvelope = false,
  activeGraceMs = 0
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
  const decoded = crossFile
    ? await decodeCrossFileWindow(
        audioUrl,
        targetTrackIndex,
        crossFile.referenceUrl,
        referenceTrackIndex,
        targetStartSec,
        refStartSec,
        durationSec,
        timeoutMs,
        signal,
        activeGraceMs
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
  const targetBuf = decoded.targetBuf;
  const refBuf = decoded.referenceBuf;
  const firstByteMs = decoded.timing.firstByteMs;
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
    firstByteMs,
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
  return {
    startSec,
    candidates,
    decodeMs,
    dspMs: Date.now() - dspStartedAt,
    firstByteMs,
  };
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

export function aggregateResults(
  windows: WindowCandidates[],
  maxAbsOffsetSec = MAX_LAG_SEC - HOP_SIZE / SAMPLE_RATE,
  maxSpreadSec = MAX_CLUSTER_SPREAD_SEC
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

  let bestCluster: DubSyncWindowResult[] = [];
  let bestClusterScore = -Infinity;
  const seeds = usable.flatMap((window) => window.candidates);
  for (const seed of seeds) {
    // Anchor an exact [seed, seed + maxSpreadSec] interval at each candidate
    // (every valid cluster with max - min <= maxSpreadSec has its minimum
    // element at the left endpoint). Pick at most one candidate per window.
    const cluster: DubSyncWindowResult[] = [];
    for (const window of usable) {
      let chosen: DubSyncWindowResult | undefined;
      for (const candidate of window.candidates) {
        if (
          candidate.offsetSec < seed.offsetSec - 1e-6 ||
          candidate.offsetSec > seed.offsetSec + maxSpreadSec + 1e-6
        ) {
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
    if (Math.max(...offsets) - Math.min(...offsets) > maxSpreadSec + 1e-6) {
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
  if (spreadSec > maxSpreadSec + 1e-6) return null;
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
  maxAbsOffsetSec = MAX_LAG_SEC - HOP_SIZE / SAMPLE_RATE,
  maxSpreadSec = MAX_CLUSTER_SPREAD_SEC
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
  let bestCluster: DubSyncWindowResult[] = [];
  let bestClusterScore = -Infinity;
  for (const seed of usable.flatMap((window) => window.candidates)) {
    const cluster: DubSyncWindowResult[] = [];
    for (const window of usable) {
      let chosen: DubSyncWindowResult | undefined;
      for (const candidate of window.candidates) {
        if (
          candidate.offsetSec < seed.offsetSec - 1e-6 ||
          candidate.offsetSec > seed.offsetSec + maxSpreadSec + 1e-6
        ) {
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
    if (Math.max(...offsets) - Math.min(...offsets) > maxSpreadSec + 1e-6) {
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
  const donorResolved = await resolveProbedStreams(
    options.audioUrl,
    Math.min(timeoutMs, 5_000),
    options.signal,
    options.audioSnapshot
  );
  const probe = donorResolved.probe;
  if (diagnostics && !donorResolved.usedSnapshot) {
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
    const refResolved = await resolveProbedStreams(
      options.referenceUrl,
      Math.min(remainingMs(), 5_000),
      options.signal,
      options.referenceSnapshot
    );
    const refProbe = refResolved.probe;
    if (diagnostics && !refResolved.usedSnapshot) {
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
    firstByteMs?: PipeFirstByteMs;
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
              ...(result.firstByteMs ? { firstByteMs: result.firstByteMs } : {}),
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
          const firstByteMs =
            error &&
            typeof error === 'object' &&
            'firstByteMs' in error
              ? (error as { firstByteMs?: PipeFirstByteMs }).firstByteMs
              : undefined;
          failedWindows.push({
            startSec: starts[index],
            elapsedMs: Date.now() - windowStartedAt,
            reason:
              error instanceof Error
                ? error.message.slice(0, 80)
                : 'window_failed',
            ...(firstByteMs ? { firstByteMs } : {}),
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
            ...(f.firstByteMs ? { firstByteMs: f.firstByteMs } : {}),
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
  const [videoResolved, donorResolved] = await Promise.all([
    resolveProbedStreams(
      options.videoUrl,
      Math.min(timeoutMs, 4_000),
      options.signal,
      options.videoSnapshot
    ),
    resolveProbedStreams(
      options.audioUrl,
      Math.min(timeoutMs, 4_000),
      options.signal,
      options.audioSnapshot
    ),
  ]);
  const videoProbe = videoResolved.probe;
  const donorProbe = donorResolved.probe;
  if (
    diagnostics &&
    (!videoResolved.usedSnapshot || !donorResolved.usedSnapshot)
  ) {
    diagnostics.probeMs = Date.now() - probeStartedAt;
  }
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
  const centers = planRefAudioCenters(
    expectedOffset,
    remainingMs(),
    options.hintOffsetSec
  );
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
    firstByteMs?: PipeFirstByteMs;
  }> = [];
  let bestAggregated: AggregatedResult | null = null;

  let slowOriginBackoff = false;

  const runCenter = async (
    center: number,
    sliceBudgetMs: number,
    effectiveCenterCount: number,
    effectiveWindowCapMs: number
  ): Promise<AggregatedResult | null> => {
    const centerDeadline = Date.now() + sliceBudgetMs;
    if (diagnostics) {
      diagnostics.centersAttempted =
        (diagnostics.centersAttempted ?? 0) + 1;
    }
    const windows: WindowCandidates[] = [];
    const runRound = async (
      starts: number[],
      concurrency: number,
      windowCapMs = effectiveWindowCapMs
    ): Promise<void> => {
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const index = cursor++;
          if (index >= starts.length) return;
          const left = Math.min(remainingMs(), centerDeadline - Date.now());
          if (left <= 250 || options.signal?.aborted) return;
          const windowStartedAt = Date.now();
          const windowTimeoutMs = Math.min(left, windowCapMs);
          const activeGraceMs = Math.min(
            ACTIVE_STREAM_GRACE_MS,
            Math.max(0, left - windowTimeoutMs)
          );
          try {
            const result = await analyzeWindow(
              options.audioUrl,
              donorRef.relativeAudioIndex,
              videoRef.relativeAudioIndex,
              starts[index],
              windowSec,
              windowTimeoutMs,
              options.signal,
              { referenceUrl: options.videoUrl, initialOffsetSec: center },
              maxLagSec,
              !isCrossLanguage,
              isCrossLanguage,
              activeGraceMs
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
                ...(result.firstByteMs ? { firstByteMs: result.firstByteMs } : {}),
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
            const firstByteMs =
              error &&
              typeof error === 'object' &&
              'firstByteMs' in error
                ? (error as { firstByteMs?: PipeFirstByteMs }).firstByteMs
                : undefined;
            failedWindows.push({
              startSec: starts[index],
              elapsedMs: Date.now() - windowStartedAt,
              reason:
                error instanceof Error
                  ? error.message.slice(0, 80)
                  : 'window_failed',
              ...(firstByteMs ? { firstByteMs } : {}),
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

    const failedBeforeInitial = failedWindows.length;
    await runRound(
      INITIAL_WINDOW_FRACTIONS.map((f) => maxStart * f),
      slowOriginBackoff
        ? 1
        : refAudioWindowConcurrency(effectiveCenterCount, true),
      slowOriginBackoff ? WINDOW_TIMEOUT_MS : effectiveWindowCapMs
    );
    const initialFailures = failedWindows.slice(failedBeforeInitial);
    if (
      windows.length === 0 &&
      initialFailures.length > 0 &&
      initialFailures.every(
        (f) =>
          f.firstByteMs?.pipe1 === undefined &&
          f.firstByteMs?.pipe3 === undefined
      )
    ) {
      slowOriginBackoff = true;
    }
    const refClusterMaxSpreadSec = isCrossLanguage
      ? MAX_CROSS_LANGUAGE_CLUSTER_SPREAD_SEC
      : MAX_CLUSTER_SPREAD_SEC;
    let aggregated = aggregateResults(
      windows,
      Infinity,
      refClusterMaxSpreadSec
    );
    if (
      !aggregated &&
      shouldRunExtraRefAudioRound(remainingMs(), centerDeadline - Date.now()) &&
      !options.signal?.aborted
    ) {
      await runRound(
        EXTRA_WINDOW_FRACTIONS.map((f) => maxStart * f),
        slowOriginBackoff
          ? 1
          : refAudioWindowConcurrency(effectiveCenterCount, false),
        slowOriginBackoff ? WINDOW_TIMEOUT_MS : effectiveWindowCapMs
      );
      aggregated = aggregateResults(
        windows,
        Infinity,
        refClusterMaxSpreadSec
      );
    }
    allCandidates.push(...windows.flatMap((w) => w.candidates));
    allWindowCandidates.push(...windows);
    if (
      aggregated &&
      hasStrictReferenceAudioConsensus({
        ...aggregated,
        agreeingWindows: aggregated.agreeing,
        crossLanguage: isCrossLanguage,
      }) &&
      !hasConflictingRefWindow(windows, aggregated.offsetSec)
    ) {
      return aggregated;
    }
    return null;
  };

  let wideLagAttempted = false;
  if (
    options.wideLagFirst &&
    !isCrossLanguage &&
    Math.abs(expectedOffset) > 2.0 &&
    remainingMs() >= WIDE_LAG_MIN_BUDGET_MS &&
    !options.signal?.aborted
  ) {
    wideLagAttempted = true;
    const widePeak = await findWideLagCenter(
      options.audioUrl,
      donorRef.relativeAudioIndex,
      options.videoUrl,
      videoRef.relativeAudioIndex,
      usableDuration,
      donorProbe.durationSec ?? options.audioDurationSec,
      expectedOffset,
      windowSec,
      Math.min(remainingMs() - 2_500, WINDOW_TIMEOUT_MS),
      options.signal,
      diagnostics
    );
    if (widePeak && remainingMs() > 1_000 && !options.signal?.aborted) {
      const confirmed = await runCenter(
        widePeak.offsetSec,
        remainingMs(),
        1,
        WINDOW_TIMEOUT_MS
      );
      if (confirmed) bestAggregated = confirmed;
    }
  }

  if (!bestAggregated) {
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
      const confirmed = await runCenter(
        center,
        sliceBudgetMs,
        centers.length,
        windowTimeoutCapMs
      );
      if (confirmed) {
        bestAggregated = confirmed;
        break;
      }
    }
  }

  // Asymmetric wide-lag coarse rescue: when standard centers miss an
  // intermediate offset (e.g. +9s intro + 18s extra credits = +27s total gap),
  // scan 10s of video against a wide donor window via FFT and confirm strictly
  // with 3 agreeing windows.
  if (
    !bestAggregated &&
    !wideLagAttempted &&
    !isCrossLanguage &&
    Math.abs(expectedOffset) > 2.0 &&
    remainingMs() >= WIDE_LAG_MIN_BUDGET_MS &&
    !options.signal?.aborted
  ) {
    const widePeak = await findWideLagCenter(
      options.audioUrl,
      donorRef.relativeAudioIndex,
      options.videoUrl,
      videoRef.relativeAudioIndex,
      usableDuration,
      donorProbe.durationSec ?? options.audioDurationSec,
      expectedOffset,
      windowSec,
      Math.min(remainingMs() - 2_000, WINDOW_TIMEOUT_MS),
      options.signal,
      diagnostics
    );
    const alreadyTried =
      widePeak !== null &&
      centers.some((c) => Math.abs(c - widePeak.offsetSec) <= 1.5);
    if (
      widePeak &&
      !alreadyTried &&
      remainingMs() > 1_000 &&
      !options.signal?.aborted
    ) {
      const confirmed = await runCenter(
        widePeak.offsetSec,
        remainingMs(),
        1,
        WINDOW_TIMEOUT_MS
      );
      if (confirmed) bestAggregated = confirmed;
    }
  }

  const clusterSummary = summarizeBestCluster(
    allWindowCandidates,
    Infinity,
    isCrossLanguage
      ? MAX_CROSS_LANGUAGE_CLUSTER_SPREAD_SEC
      : MAX_CLUSTER_SPREAD_SEC
  );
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
            ...(f.firstByteMs ? { firstByteMs: f.firstByteMs } : {}),
          })),
        }
      : {};
  const windowTimings = allWindowCandidates.map((window) => ({
    startSec: Math.round(window.startSec * 10) / 10,
    decodeMs: window.decodeMs ?? 0,
    ...(window.firstByteMs ? { firstByteMs: window.firstByteMs } : {}),
  }));
  if (!bestAggregated) {
    logger.info(
      {
        referenceLanguage,
        videoReferenceTrackIndex: videoRef.relativeAudioIndex,
        donorReferenceTrackIndex: donorRef.relativeAudioIndex,
        ...(isCrossLanguage ? { crossLanguage: true, targetLanguage: target.language } : {}),
        containerStartDeltaSec,
        windows: allCandidates.map(compactWindow),
        windowTimings,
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
      windowTimings,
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

/**
 * Plan reference-audio search centers. When remaining budget is too tight to
 * give two centers ~4.5s each (e.g. suspicious-pair fallback after frame sync),
 * focus the entire budget on the expected duration-gap center instead of
 * starving both centers at ~2.5s/window.
 */
export function planRefAudioCenters(
  expectedOffset: number,
  remainingBudgetMs: number,
  hintOffsetSec?: number
): number[] {
  const hasHint =
    typeof hintOffsetSec === 'number' && Number.isFinite(hintOffsetSec);
  const tightBudget =
    Number.isFinite(remainingBudgetMs) &&
    remainingBudgetMs < REF_AUDIO_MIN_TWO_CENTER_BUDGET_MS;
  if (hasHint) {
    if (tightBudget) return [hintOffsetSec];
    const base =
      Math.abs(expectedOffset) <= REF_AUDIO_SINGLE_CENTER_MAX_OFFSET_SEC
        ? [expectedOffset / 2]
        : [expectedOffset, 0];
    const out = [hintOffsetSec];
    for (const c of base) {
      if (out.every((existing) => Math.abs(existing - c) > 1.5)) {
        out.push(c);
      }
    }
    return out;
  }
  if (Math.abs(expectedOffset) <= REF_AUDIO_SINGLE_CENTER_MAX_OFFSET_SEC) {
    return [expectedOffset / 2];
  }
  if (tightBudget) {
    return [expectedOffset];
  }
  return [expectedOffset, 0];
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
