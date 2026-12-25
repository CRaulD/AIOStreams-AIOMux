import { pipeline, Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Response } from 'undici';
import { openUsenetFile } from '../usenet/integration/stream-session.js';
import {
  CROSS_ORIGIN_SENSITIVE_HEADERS,
  createLogger,
  makeRequest,
  rewriteRequestUrl,
  RateLimitedError,
  parseRetryAfter,
} from '../utils/index.js';
import type { UsenetStreamToken } from '../usenet/integration/tokens.js';
import { openTorrentFile } from '../torrent/integration/stream-session.js';
import type { TorrentStreamToken } from '../torrent/integration/tokens.js';
import { openQbittorrentFile } from '../debrid/qbittorrent/stream.js';
import type { QbittorrentStreamToken } from '../debrid/qbittorrent/tokens.js';
import {
  isOwnHostRedirect,
  MIN_PLAUSIBLE_FILE_SIZE,
} from '../main/failover.js';
import type { OpenedFile } from './probe.js';
import { detectHlsSource } from './hls.js';

/** No probe reads more than this from a remote file, however it seeks. */
const HTTP_READ_CAP = 96 * 1024 * 1024;

const HLS_SKIP_MIN_SIZE_BYTES = 10 * 1024 * 1024;
const HLS_CONTENT_TYPE_RE = /mpegurl/i;
const HLS_URL_RE = /\.m3u8(?:[?#]|$)/i;

const VIDEO_EXTENSION = /\.(mkv|mp4|m4v|avi|ts|m2ts|mov|webm|wmv|mpg|mpeg)$/i;

export function usenetReader(decoded: UsenetStreamToken): Promise<OpenedFile> {
  return openUsenetFile(decoded);
}

export function torrentReader(
  decoded: TorrentStreamToken
): Promise<OpenedFile> {
  return openTorrentFile(decoded);
}

export function qbittorrentReader(
  decoded: QbittorrentStreamToken
): Promise<OpenedFile> {
  return openQbittorrentFile(decoded);
}

export function contentDispositionName(
  header: string | null
): string | undefined {
  if (!header) return undefined;
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (extended) {
    try {
      return decodeURIComponent(extended[2].trim());
    } catch {
      // fall through to the plain form
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  const name = plain?.[1]?.trim();
  return name ? fromHeaderBytes(name) : undefined;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Header values arrive a byte per character, but most stores send UTF-8. */
function fromHeaderBytes(value: string): string {
  if (!/[\x80-\xff]/.test(value) || /[^\x00-\xff]/.test(value)) return value;
  try {
    return utf8.decode(Buffer.from(value, 'latin1'));
  } catch {
    return value;
  }
}

/** A video file's name in the URL path, as most stores' links carry it. */
function pathName(url: string): string | undefined {
  try {
    const last = new URL(url).pathname.split('/').pop();
    const name = last ? decodeURIComponent(last) : '';
    return VIDEO_EXTENSION.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

const logger = createLogger('media-info');

const RANGE_CAPABILITY_TTL_MS = 60_000;
const RANGE_CAPABILITY_MAX = 128;

interface RangeCapabilityEntry {
  expiresAt: number;
}

/** Host+path that recently answered a Range probe without usable ranges. */
const rangeIncapable = new Map<string, RangeCapabilityEntry>();

function safeHost(url: string): string {
  try {
    return new URL(url).host || '<invalid>';
  } catch {
    return '<invalid>';
  }
}

function capabilityCacheKey(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return `${parsed.host.toLowerCase()}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function cachedRangeIncapable(url: string): RangeCapabilityEntry | undefined {
  const key = capabilityCacheKey(url);
  if (!key) return undefined;
  const entry = rangeIncapable.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    rangeIncapable.delete(key);
    return undefined;
  }
  return entry;
}

function rememberRangeIncapable(originalUrl: string, target: string): void {
  const expiresAt = Date.now() + RANGE_CAPABILITY_TTL_MS;
  for (const key of new Set([
    capabilityCacheKey(target),
    capabilityCacheKey(originalUrl),
  ])) {
    if (!key) continue;
    rangeIncapable.delete(key);
    rangeIncapable.set(key, { expiresAt });
  }
  while (rangeIncapable.size > RANGE_CAPABILITY_MAX) {
    const oldest = rangeIncapable.keys().next().value;
    if (oldest === undefined) break;
    rangeIncapable.delete(oldest);
  }
}

/** One header value for logs: URL/token-safe, newline-free, bounded. */
function headerValueForLog(value: string | null): string | undefined {
  if (!value) return undefined;
  return value
    .replace(/https?:\/\/\S+/gi, '[redacted URL]')
    .replace(
      /((?:token|key|sig|signature|auth|authorization|password|secret|psig|hdnts)\s*[=:])\s*[^\s&;,]+/gi,
      '$1[redacted]'
    )
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Parses a response Content-Range with tri-state size semantics:
 * - known: numeric total > 0 with end < total → `size = total`
 * - unknown: `total=*` → `size = null` (ranged is supported, size is not guessed)
 * - invalid: multipart, malformed, end < start, total = 0 or end >= total
 *
 * A wrong size poisons block-cache keys, segment counts and content keys, so
 * invalid ranges are rejected instead of guessing.
 */
export function contentRange(value: string | null): {
  start: number;
  end: number;
  size: number | null;
  total: 'known' | 'unknown';
} | undefined {
  if (!value) return undefined;
  const match = /^\s*bytes\s+(\d+)\s*-\s*(\d+)\s*\/\s*(\d+|\*)\s*$/i.exec(value);
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const size = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return undefined;
  if (size !== null && (!Number.isSafeInteger(size) || size <= 0 || end >= size)) return undefined;
  return { start, end, size, total: size === null ? 'unknown' : 'known' };
}

export function finalHeaders(
  originalUrl: string,
  finalUrl: string,
  headers: Record<string, string>
): Record<string, string> {
  if (new URL(originalUrl).origin === new URL(finalUrl).origin) return headers;
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !CROSS_ORIGIN_SENSITIVE_HEADERS.includes(name.toLowerCase())
    )
  );
}

/**
 * A server that ignores ranges can't be seeked, so it is refused, as is what
 * looks like an addon's error video.
 */
export interface HttpReaderOptions {
  /** Max bytes to read from the remote file. Defaults to the probe cap. */
  readCap?: number;
  /** When true, retry transient 429/5xx/network errors. Defaults to false (probes stay fail-fast). */
  retryTransient?: boolean;
  /** Max total wait budget for transient retries. Defaults to 5_500 ms. */
  retryMaxWaitMs?: number;
}

const DEFAULT_RETRY_MAX_WAIT_MS = 5_500;
const RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('aborted'));
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as any).code;
  const hay = `${error.message} ${String(code ?? '')}`.toLowerCase();
  return (
    hay.includes('econnreset') ||
    hay.includes('etimedout') ||
    hay.includes('epipe') ||
    hay.includes('und_err_socket') ||
    hay.includes('other side closed') ||
    hay.includes('fetch failed')
  );
}

async function readWithRetry(
  doRead: () => Promise<Response>,
  signal: AbortSignal,
  retryTransient: boolean,
  retryMaxWaitMs: number
): Promise<Response> {
  if (!retryTransient) return doRead();
  let waited = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await doRead();
      const status = response.status;
      const canRetry = attempt < 2;
      if (status === 429) {
        const retrySec = parseRetryAfter(response.headers.get('retry-after')) ?? 5;
        const wait = retrySec * 1000 + 100;
        if (canRetry && wait <= retryMaxWaitMs && waited + wait <= retryMaxWaitMs) {
          await response.body?.cancel().catch(() => undefined);
          waited += wait;
          await abortableSleep(wait, signal);
          continue;
        }
        return response; // fail-fast (e.g. long Retry-After) to let caller trigger backup
      }
      if (status === 502 || status === 503 || status === 504) {
        const wait = attempt === 0 ? 300 : 900;
        if (canRetry && waited + wait <= retryMaxWaitMs) {
          await response.body?.cancel().catch(() => undefined);
          waited += wait;
          await abortableSleep(wait, signal);
          continue;
        }
        return response;
      }
      return response;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof RateLimitedError) {
        const wait = error.retryAfterSeconds * 1000 + 100;
        if (attempt < 2 && waited + wait <= retryMaxWaitMs) {
          waited += wait;
          await abortableSleep(wait, signal);
          continue;
        }
        throw error;
      }
      if (isTransientNetworkError(error)) {
        const wait = attempt === 0 ? 300 : 900;
        if (attempt < 2 && waited + wait <= retryMaxWaitMs) {
          waited += wait;
          await abortableSleep(wait, signal);
          continue;
        }
      }
      throw error;
    }
  }
  return doRead();
}

export type NoRangedReadsReason =
  | 'not_ranged'
  | 'invalid_content_range'
  | 'unknown_size'
  | 'http_error'
  | 'cached_capability';

export interface NoRangedReadsInfo {
  statusCode?: number;
  /** True only for range-capability failures eligible for sequential fallback. */
  capabilityFailure?: boolean;
  reason?: NoRangedReadsReason;
  /** Size from a 200 Content-Length when that is the only reliable source. */
  size?: number;
}

export class NoRangedReadsError extends Error {
  readonly statusCode?: number;
  readonly capabilityFailure: boolean;
  readonly reason: NoRangedReadsReason;
  readonly size?: number;

  constructor(
    message: string,
    readonly resolvedUrl: string,
    readonly response?: Response,
    info: NoRangedReadsInfo = {}
  ) {
    super(message);
    this.name = 'NoRangedReadsError';
    this.statusCode = info.statusCode;
    this.capabilityFailure = info.capabilityFailure ?? false;
    this.reason = info.reason ?? 'http_error';
    this.size = info.size;
  }
}

export async function httpReader(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
  opts: HttpReaderOptions = {}
): Promise<OpenedFile> {
  // Some signed play URLs (e.g. FrostStream) reject undici's default
  // User-Agent with 403. A browser-like UA is the same one ffmpeg inputs use;
  // respect any UA the addon/stream explicitly supplied.
  if (!Object.keys(headers).some((key) => key.toLowerCase() === 'user-agent')) {
    headers = {
      ...headers,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };
  }
  // Through makeRequest, so reads take the instance's proxy and host rules.
  const read = (
    target: string,
    range: string,
    readSignal: AbortSignal,
    requestHeaders: Record<string, string> = headers
  ) =>
    makeRequest(target, {
      timeout: 0,
      signal: readSignal,
      headers: { ...requestHeaders, Range: range },
      ignoreRecursion: true,
    });
  const retryTransient = opts.retryTransient ?? false;
  const retryMaxWaitMs = opts.retryMaxWaitMs ?? DEFAULT_RETRY_MAX_WAIT_MS;

  const cachedCapability = cachedRangeIncapable(url);
  if (cachedCapability) {
    logger.debug(
      { probe: 'http-probe', host: safeHost(url), reason: 'cached_capability' },
      'range probe skipped (recent range-incapable host/path)'
    );
    // Reuse the caller's URL, not a stale signed redirect target: the fresh
    // sequential GET resolves redirects again with current signatures.
    throw new NoRangedReadsError(
      `no ranged reads from ${safeHost(url)} (cached range-incapable; reason=cached_capability)`,
      url,
      undefined,
      { capabilityFailure: true, reason: 'cached_capability' }
    );
  }

  const head = await readWithRetry(
    () => read(url, 'bytes=0-0', signal),
    signal,
    retryTransient,
    retryMaxWaitMs
  );
  const target = head.url || url;
  const targetHeaders = finalHeaders(url, target, headers);
  const rawRange = head.headers.get('content-range');
  const rawLength = head.headers.get('content-length');
  const headRange = head.status === 206 ? contentRange(rawRange) : undefined;
  // A 206 header's Content-Length is the length of this partial response, not
  // the file. Only a numeric Content-Range total is a trustworthy file size.
  const size =
    head.status === 206 &&
    headRange?.start === 0 &&
    headRange.total === 'known' &&
    headRange.size !== null
      ? headRange.size
      : undefined;
  // A 200 ignores Range; a numeric Content-Length is the only reliable size.
  // Use it to decide whether this could still be a small HLS playlist before
  // aborting the body, so a large full-file 200 never waits on body sniffing.
  const rawCl = rawLength?.trim() ?? '';
  const contentLengthSize = /^\d+$/.test(rawCl) ? Number(rawCl) : undefined;
  const status200Size =
    head.status === 200 &&
    contentLengthSize !== undefined &&
    Number.isSafeInteger(contentLengthSize) &&
    contentLengthSize > 0
      ? contentLengthSize
      : undefined;
  const contentType = head.headers.get('content-type') ?? '';
  const isSuccess = head.status >= 200 && head.status < 300;
  const maybeHls =
    isSuccess &&
    (HLS_CONTENT_TYPE_RE.test(contentType) ||
      HLS_URL_RE.test(target) ||
      (status200Size === undefined
        ? size === undefined
        : status200Size < HLS_SKIP_MIN_SIZE_BYTES));
  const hls = maybeHls
    ? await detectHlsSource(target, signal, targetHeaders)
    : null;
  if (hls) {
    await head.body?.cancel().catch(() => undefined);
    return {
      size: 0,
      hlsUrl: hls.playlistUrl,
      open: async () => {
        throw new Error('HLS inputs must be opened directly');
      },
    };
  }
  if (!size) {
    let capabilityFailure = false;
    let reason: NoRangedReadsReason = 'http_error';
    let knownSize: number | undefined;
    if (head.status === 200) {
      // The origin ignored Range and sent the whole file. Remember the
      // Content-Length as size, but abort the body immediately: callers fall
      // back to a fresh sequential GET only when this is a probe.
      capabilityFailure = true;
      reason = 'not_ranged';
      knownSize = status200Size;
    } else if (head.status === 206) {
      capabilityFailure = true;
      reason =
        headRange?.total === 'unknown'
          ? 'unknown_size'
          : 'invalid_content_range';
    } else if (head.status === 416 || head.status === 400) {
      capabilityFailure = true;
      reason = 'not_ranged';
    }
    await head.body?.cancel().catch(() => undefined);
    if (capabilityFailure) rememberRangeIncapable(url, target);
    const detail = [
      rawRange
        ? `content-range=${JSON.stringify(headerValueForLog(rawRange) ?? '')}`
        : 'content-range=<missing>',
      rawLength
        ? `content-length=${JSON.stringify(headerValueForLog(rawLength) ?? '')}`
        : '',
      knownSize !== undefined ? `content-length-size=${knownSize}` : '',
      `reason=${reason}`,
    ]
      .filter(Boolean)
      .join(' ');
    const logFields = {
      probe: 'http-probe',
      host: safeHost(url),
      status: head.status,
      contentRange: headerValueForLog(rawRange) ?? '<missing>',
      contentLength: headerValueForLog(rawLength) ?? '<missing>',
      reason,
    };
    if (capabilityFailure) {
      logger.warn(logFields, 'range probe rejected; sequential fallback eligible');
    } else {
      logger.debug(logFields, 'range probe rejected');
    }
    throw new NoRangedReadsError(
      `no ranged reads from ${safeHost(url)} (${head.status}; ${detail})`,
      target,
      undefined,
      {
        statusCode: head.status,
        capabilityFailure,
        reason,
        size: knownSize,
      }
    );
  }
  await head.body?.cancel().catch(() => undefined);
  const requested = rewriteRequestUrl(new URL(url)).href;
  const errorVideo = (response: Response) =>
    response.redirected && isOwnHostRedirect(requested, response.url);
  if (errorVideo(head)) {
    throw new Error('redirected to an error video');
  }
  if (size < MIN_PLAUSIBLE_FILE_SIZE) {
    throw new Error(`a ${size}-byte file is too small to be the release`);
  }
  const name =
    contentDispositionName(head.headers.get('content-disposition')) ??
    pathName(head.url) ??
    pathName(url);
  let bytesRead = 0;
  let negotiatedMode: 'closed' | 'open' | 'chunked' = 'closed';
  return {
    size,
    name,
    resolvedUrl: target,
    open: async (start, end, rangeSignal) => {
      const readSignal = AbortSignal.any([signal, rangeSignal]);
      const formatRange = (mode: 'closed' | 'open' | 'chunked', s: number, e: number) => {
        if (mode === 'open') return `bytes=${s}-`;
        if (mode === 'chunked') return `bytes=${s}-${Math.min(e, s + RANGE_CHUNK_BYTES) - 1}`;
        return `bytes=${s}-${e - 1}`;
      };
      const fetchRange = async (mode: 'closed' | 'open' | 'chunked', s: number, e: number) => {
        const response = await readWithRetry(
          () => read(target, formatRange(mode, s, e), readSignal, targetHeaders),
          readSignal,
          retryTransient,
          retryMaxWaitMs
        );
        if (errorVideo(response)) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error('redirected to an error video');
        }
        const range = contentRange(response.headers.get('content-range'));
        const maxEnd = Math.min(e, size);
        const validRange =
          range?.start === s &&
          range.end >= s &&
          range.end < maxEnd &&
          range.size === size;
        if (response.status !== 206 || !response.body || !validRange) {
          const rawRange = response.headers.get('content-range');
          const rawLength = response.headers.get('content-length');
          const safeRange = headerValueForLog(rawRange) ?? '<missing>';
          const safeLength = headerValueForLog(rawLength);
          logger.warn(
            {
              probe: 'http-range-read',
              status: response.status,
              contentRange: safeRange,
              contentLength: safeLength ?? '<missing>',
              wanted: `${s}-${maxEnd - 1}/${size}`,
            },
            'range read rejected'
          );
          const err: any = new Error(
            response.status === 206
              ? `range read failed (invalid Content-Range: ${JSON.stringify(safeRange)}; wanted ${s}-${maxEnd - 1}/${size}${safeLength ? `; content-length=${JSON.stringify(safeLength)}` : ''})`
              : `range read failed (${response.status})`
          );
          err.status = response.status;
          await response.body?.cancel().catch(() => undefined);
          throw err;
        }
        return { response, range };
      };

      // Reuse previously negotiated mode; fall back closed -> open -> chunked on 403/416.
      let mode: 'closed' | 'open' | 'chunked' = negotiatedMode;
      let first: {
        response: any;
        range: { start: number; end: number; size: number | null };
      };
      try {
        first = await fetchRange(mode, start, end);
      } catch (err: any) {
        if (mode === 'closed' && (err?.status === 403 || err?.status === 416)) {
          try {
            first = await fetchRange('open', start, end);
            mode = 'open';
            negotiatedMode = 'open';
          } catch (err2: any) {
            if (err2?.status === 403 || err2?.status === 416) {
              first = await fetchRange('chunked', start, end);
              mode = 'chunked';
              negotiatedMode = 'chunked';
            } else {
              throw err2;
            }
          }
        } else if (mode === 'open' && (err?.status === 403 || err?.status === 416)) {
          first = await fetchRange('chunked', start, end);
          mode = 'chunked';
          negotiatedMode = 'chunked';
        } else {
          throw err;
        }
      }

      const cap = opts.readCap ?? HTTP_READ_CAP;
      const counted = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytesRead += chunk.length;
          if (bytesRead > cap) done(new Error('read cap reached'));
          else done(null, chunk);
        },
      });

      const pump = async () => {
        let cursor = start;
        let current = first;
        for (;;) {
          const body = current.response.body as unknown as WebReadableStream<Uint8Array>;
          for await (const chunk of Readable.fromWeb(body)) {
            if (!counted.write(chunk)) {
              await new Promise<void>((resolve) => counted.once('drain', resolve));
            }
            cursor += (chunk as Buffer).length;
          }
          if (mode !== 'chunked' || cursor >= end) break;
          const nextEnd = Math.min(end, cursor + RANGE_CHUNK_BYTES);
          if (cursor >= nextEnd) break;
          current = await fetchRange('chunked', cursor, nextEnd);
        }
        counted.end();
      };

      if (mode !== 'chunked') {
        pipeline(
          Readable.fromWeb(first.response.body as unknown as WebReadableStream<Uint8Array>),
          counted,
          () => undefined
        );
        const actualEnd = Math.min(first.range.end + 1, end);
        return Object.assign(counted, {
          actualRange: { start, end: actualEnd },
        });
      }

      pump().catch((err) => counted.destroy(err));
      return Object.assign(counted, {
        actualRange: { start, end },
      });
    },
  };
}

/** Reads a whole response from the start for hosts that reject Range. */
export async function sequentialSource(
  initial: Response,
  target: string,
  signal: AbortSignal,
  headers: Record<string, string>,
  originalUrl: string
): Promise<OpenedFile> {
  if (!initial.ok) {
    await initial.body?.cancel().catch(() => undefined);
    throw new Error(`sequential read failed (${initial.status})`);
  }

  const targetHeaders = finalHeaders(originalUrl, target, headers);
  let pending: Response | undefined = initial;
  return {
    size: Number(initial.headers.get('content-length')) || 0,
    name:
      contentDispositionName(initial.headers.get('content-disposition')) ??
      pathName(target) ??
      pathName(originalUrl),
    resolvedUrl: target,
    open: async (start, _end, rangeSignal) => {
      if (start !== 0) throw new Error('sequential reader cannot seek');
      rangeSignal.throwIfAborted();
      const initialResponse = pending;
      const response =
        initialResponse ??
        (await makeRequest(target, {
          timeout: 0,
          signal: AbortSignal.any([signal, rangeSignal]),
          headers: targetHeaders,
          ignoreRecursion: true,
        }));
      pending = undefined;
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`sequential read failed (${response.status})`);
      }
      const stream = Readable.fromWeb(
        response.body as unknown as WebReadableStream<Uint8Array>
      );
      if (initialResponse) {
        const abort = () => stream.destroy(rangeSignal.reason);
        rangeSignal.addEventListener('abort', abort, { once: true });
        stream.once('close', () =>
          rangeSignal.removeEventListener('abort', abort)
        );
      }
      return stream;
    },
  };
}

export async function httpSequentialReader(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {}
): Promise<OpenedFile> {
  const initial = await makeRequest(url, {
    timeout: 0,
    signal,
    headers,
    ignoreRecursion: true,
  });
  return sequentialSource(initial, initial.url || url, signal, headers, url);
}
