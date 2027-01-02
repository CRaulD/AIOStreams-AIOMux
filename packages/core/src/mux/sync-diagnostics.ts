/**
 * Optional, behavior-neutral diagnostics shared by the A/V sync detectors.
 * Callers pass a fresh object in `options.diagnostics`; the detector fills it
 * even when detection fails, so timeout/budget causes are observable without
 * changing any threshold, schedule or return shape.
 */

export type SyncCaller =
  | 'direct'
  | 'inject'
  | 'hls-ref-audio'
  | 'hls-ref-followup'
  | 'hls-parallel'
  | 'hls-cross-file'
  | 'hls-av';

export type SyncWaitSource =
  | 'default'
  | 'preset'
  | 'env'
  | 'warm-preload'
  | 'configured';

export type SyncWaitOutcome =
  | 'settled'
  | 'deferred'
  | 'cache-hit'
  | 'cached-timeout'
  | 'cached-incompatible'
  | 'index-cache'
  | 'explicit-offset';

export type SyncAbortedBy = 'none' | 'critical-wait' | 'lifetime';

export type SyncStderrClass =
  | 'http_4xx'
  | 'http_5xx'
  | 'timeout'
  | 'aborted'
  | 'output_limit'
  | 'eof'
  | 'other';

export interface SyncCallDiagnostics {
  caller?: SyncCaller;
  timeoutMs?: number;
  elapsedMs?: number;
  /** Wall time spent in ffprobe/HTTP probes. */
  probeMs?: number;
  /** Cumulative ffmpeg decode/extraction time across attempts. */
  extractMs?: number;
  /** Cumulative DSP/correlation time across attempts. */
  dspMs?: number;
  centersPlanned?: number;
  centersAttempted?: number;
  perWindowTimeoutMs?: number;
  windowsSucceeded?: number;
  windowsTimedOut?: number;
  bestClusterSize?: number | null;
  bestClusterSpreadSec?: number | null;
  bestClusterScore?: number | null;
  stderrClass?: SyncStderrClass;
  stderrTail?: string;
  bytesRead?: number;
  /** Late dual-point check failed/timed out; fail-open kept the early offset. */
  lateCheckTimedOut?: boolean;
  /** Unconfirmed candidate offset (e.g. weak_fine) used only to seed fallback search. */
  hintOffsetSec?: number;
}

const RESETTABLE_DIAGNOSTIC_KEYS = [
  'probeMs',
  'extractMs',
  'dspMs',
  'centersPlanned',
  'centersAttempted',
  'perWindowTimeoutMs',
  'windowsSucceeded',
  'windowsTimedOut',
  'bestClusterSize',
  'bestClusterSpreadSec',
  'bestClusterScore',
  'stderrClass',
  'stderrTail',
  'bytesRead',
  'lateCheckTimedOut',
  'hintOffsetSec',
] as const satisfies ReadonlyArray<keyof SyncCallDiagnostics>;

const LOG_DIAGNOSTIC_KEYS = [
  'caller',
  'timeoutMs',
  'elapsedMs',
  'probeMs',
  'extractMs',
  'dspMs',
  'centersPlanned',
  'centersAttempted',
  'perWindowTimeoutMs',
  'windowsSucceeded',
  'windowsTimedOut',
  'bestClusterSize',
  'bestClusterSpreadSec',
  'bestClusterScore',
  'stderrClass',
  'stderrTail',
  'bytesRead',
  'lateCheckTimedOut',
  'hintOffsetSec',
] as const satisfies ReadonlyArray<keyof SyncCallDiagnostics>;

export function prepareSyncDiagnostics(
  diagnostics: SyncCallDiagnostics | undefined,
  timeoutMs: number
): SyncCallDiagnostics | undefined {
  if (!diagnostics) return undefined;
  if (!diagnostics.caller) diagnostics.caller = 'direct';
  for (const key of RESETTABLE_DIAGNOSTIC_KEYS) delete diagnostics[key];
  diagnostics.timeoutMs = timeoutMs;
  diagnostics.elapsedMs = 0;
  return diagnostics;
}

/** Pick the populated diagnostics fields for structured log events. */
export function syncDiagnosticsLogFields(
  diagnostics: SyncCallDiagnostics | undefined
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (!diagnostics) return fields;
  for (const key of LOG_DIAGNOSTIC_KEYS) {
    const value = diagnostics[key];
    if (value !== undefined) fields[key] = value;
  }
  return fields;
}

export const SYNC_STDERR_TAIL_MAX_CHARS = 400;
const RAW_STDERR_TAIL_MAX_CHARS = 4_096;

/** Append a stderr chunk while keeping only a bounded raw tail in memory. */
export function appendStderrTail(current: string, chunk: Buffer | string): string {
  const next = current + chunk.toString();
  return next.length > RAW_STDERR_TAIL_MAX_CHARS
    ? next.slice(-RAW_STDERR_TAIL_MAX_CHARS)
    : next;
}

/**
 * Trim a process stderr tail for logs: strip control characters, collapse
 * whitespace, redact URLs and credential-like query values, and cap length.
 */
export function sanitizeStderrTail(raw: string): string {
  let text = raw.replace(
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi,
    '<url>'
  );
  text = text.replace(
    /\b(authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi,
    '$1=<redacted>'
  );
  text = text.replace(
    /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1 <redacted>'
  );
  text = text.replace(
    /\b(token|access_token|refresh_token|sig|signature|expires|key|api[-_]?key|x-api-key|auth|password|passwd|secret)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^&\s"']+)/gi,
    '$1=<redacted>'
  );
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > SYNC_STDERR_TAIL_MAX_CHARS) {
    text = text.slice(-SYNC_STDERR_TAIL_MAX_CHARS);
  }
  return text;
}

export function classifySyncStderr(
  raw: string,
  fallback?: 'timeout' | 'aborted' | 'output_limit' | 'eof'
): SyncStderrClass {
  if (fallback) return fallback;
  const text = raw.toLowerCase();
  const status = /\b(?:server returned|http error|http status|status code|error)\D{0,20}([45]\d\d)\b/.exec(
    text
  );
  if (status) {
    return status[1].startsWith('4') ? 'http_4xx' : 'http_5xx';
  }
  if (
    /\b4\d\d\b/.test(text) &&
    /(bad request|unauthorized|forbidden|not found|too many requests|range not satisfiable|gone)/.test(
      text
    )
  ) {
    return 'http_4xx';
  }
  if (
    /\b5\d\d\b/.test(text) &&
    /(internal server error|bad gateway|service unavailable|gateway timeout)/.test(
      text
    )
  ) {
    return 'http_5xx';
  }
  if (/(timed out|timeout)/.test(text)) return 'timeout';
  if (
    /(end of file|unexpected eof|\beof\b|invalid data found|could not find codec parameters|moov atom not found|error reading header)/.test(
      text
    )
  ) {
    return 'eof';
  }
  return 'other';
}

export class SyncProcessError extends Error {
  readonly stderrClass: SyncStderrClass;
  readonly stderrTail: string;
  readonly bytesRead: number;
  /** First decoded PCM byte latency per ffmpeg output pipe, when observed. */
  firstByteMs?: { pipe1?: number; pipe3?: number };

  constructor(
    message: string,
    details: {
      stderrClass: SyncStderrClass;
      stderrTail: string;
      bytesRead: number;
      firstByteMs?: { pipe1?: number; pipe3?: number };
    }
  ) {
    super(message);
    this.name = 'SyncProcessError';
    this.stderrClass = details.stderrClass;
    this.stderrTail = details.stderrTail;
    this.bytesRead = details.bytesRead;
    if (details.firstByteMs) this.firstByteMs = details.firstByteMs;
  }
}

export function isSyncProcessError(error: unknown): error is SyncProcessError {
  return (
    error instanceof SyncProcessError ||
    (!!error &&
      typeof error === 'object' &&
      (error as { name?: unknown }).name === 'SyncProcessError' &&
      typeof (error as { stderrClass?: unknown }).stderrClass === 'string' &&
      typeof (error as { stderrTail?: unknown }).stderrTail === 'string' &&
      typeof (error as { bytesRead?: unknown }).bytesRead === 'number')
  );
}

export function syncProcessError(
  message: string,
  rawStderr: string,
  bytesRead: number,
  fallback?: 'timeout' | 'aborted' | 'output_limit' | 'eof'
): SyncProcessError {
  return new SyncProcessError(message, {
    stderrClass: classifySyncStderr(rawStderr, fallback),
    stderrTail: sanitizeStderrTail(rawStderr),
    bytesRead,
  });
}

export function recordSyncProcessFailure(
  diagnostics: SyncCallDiagnostics | undefined,
  error: unknown
): void {
  if (!diagnostics || !isSyncProcessError(error)) return;
  // Keep the first non-abort failure as the root cause: neither a sibling
  // cancellation nor a later timeout may overwrite class/tail/bytes already recorded.
  if (diagnostics.stderrClass && diagnostics.stderrClass !== 'aborted') return;
  diagnostics.stderrClass = error.stderrClass;
  diagnostics.stderrTail = error.stderrTail;
  diagnostics.bytesRead = error.bytesRead;
}

export function isSyncTimeoutError(error: unknown): boolean {
  return (
    (isSyncProcessError(error) && error.stderrClass === 'timeout') ||
    (error instanceof Error && /timeout/i.test(error.message))
  );
}
