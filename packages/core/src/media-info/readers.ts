import { pipeline, Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { Response } from 'undici';
import { openUsenetFile } from '../usenet/integration/stream-session.js';
import {
  CROSS_ORIGIN_SENSITIVE_HEADERS,
  makeRequest,
  rewriteRequestUrl,
  RateLimitedError,
  parseRetryAfter,
} from '../utils/index.js';
import type { UsenetStreamToken } from '../usenet/integration/tokens.js';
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

export function engineReader(decoded: UsenetStreamToken): Promise<OpenedFile> {
  return openUsenetFile(decoded);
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

function contentRange(value: string | null) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/.exec(value ?? '');
  if (!match) return undefined;
  return { start: Number(match[1]), end: Number(match[2]), size: Number(match[3]) };
}

function finalHeaders(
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

export class NoRangedReadsError extends Error {
  constructor(
    message: string,
    readonly resolvedUrl: string,
    readonly response?: Response
  ) {
    super(message);
  }
}

export async function httpReader(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
  opts: HttpReaderOptions = {}
): Promise<OpenedFile> {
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
  const head = await readWithRetry(
    () => read(url, 'bytes=0-0', signal),
    signal,
    retryTransient,
    retryMaxWaitMs
  );
  const target = head.url || url;
  const targetHeaders = finalHeaders(url, target, headers);
  const headRange =
    head.status === 206
      ? contentRange(head.headers.get('content-range'))
      : undefined;
  const size =
    headRange?.start === 0 && headRange.end === 0
      ? headRange.size
      : undefined;
  const contentType = head.headers.get('content-type') ?? '';
  const maybeHls =
    head.status >= 200 &&
    head.status < 300 &&
    (size === undefined ||
      size < HLS_SKIP_MIN_SIZE_BYTES ||
      HLS_CONTENT_TYPE_RE.test(contentType) ||
      HLS_URL_RE.test(target));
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
    if (head.status !== 200) {
      await head.body?.cancel().catch(() => undefined);
    }
    throw new NoRangedReadsError(
      `no ranged reads from ${new URL(url).host} (${head.status})`,
      target,
      head.status === 200 ? head : undefined
    );
  }
  await head.body?.cancel().catch(() => undefined);
  const first = rewriteRequestUrl(new URL(url));
  first.hash = '';
  // undici builds our Response from status/headers only, so `url` is empty
  // here; only run the error-video heuristic when a final URL is reported.
  if (head.url && head.url !== first.href && isOwnHostRedirect(url, head.url)) {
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
        const range = contentRange(response.headers.get('content-range'));
        const maxEnd = Math.min(e, size);
        const validRange =
          range?.start === s &&
          range.end >= s &&
          range.end < maxEnd &&
          range.size === size;
        if (response.status !== 206 || !response.body || !validRange) {
          const err: any = new Error(
            response.status === 206
              ? 'range read failed (invalid Content-Range)'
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
      let first: { response: any; range: { start: number; end: number; size: number } };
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
