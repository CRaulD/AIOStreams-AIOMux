import { pipeline, Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { openUsenetFile } from '../usenet/integration/stream-session.js';
import { makeRequest, rewriteRequestUrl } from '../utils/index.js';
import type { UsenetStreamToken } from '../usenet/integration/tokens.js';
import {
  isOwnHostRedirect,
  MIN_PLAUSIBLE_FILE_SIZE,
} from '../main/failover.js';
import type { OpenedFile } from './probe.js';
import { detectHlsSource } from './hls.js';

/** No probe reads more than this from a remote file, however it seeks. */
const HTTP_READ_CAP = 96 * 1024 * 1024;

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

/**
 * A server that ignores ranges can't be seeked, so it is refused, as is what
 * looks like an addon's error video.
 */
export interface HttpReaderOptions {
  /** Max bytes to read from the remote file. Defaults to the probe cap. */
  readCap?: number;
}

export async function httpReader(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
  opts: HttpReaderOptions = {}
): Promise<OpenedFile> {
  const hls = await detectHlsSource(url, signal, headers);
  if (hls) {
    return {
      size: 0,
      hlsUrl: hls.playlistUrl,
      open: async () => {
        throw new Error('HLS inputs must be opened directly');
      },
    };
  }
  // Through makeRequest, so reads take the instance's proxy and host rules.
  const read = (target: string, range: string, readSignal: AbortSignal) =>
    makeRequest(target, {
      timeout: 0,
      signal: readSignal,
      headers: { ...headers, Range: range },
      ignoreRecursion: true,
    });
  const head = await read(url, 'bytes=0-0', signal);
  await head.body?.cancel().catch(() => undefined);
  const headRange =
    head.status === 206
      ? contentRange(head.headers.get('content-range'))
      : undefined;
  const size =
    headRange?.start === 0 && headRange.end === 0
      ? headRange.size
      : undefined;
  if (!size) {
    throw new Error(
      `no ranged reads from ${new URL(url).host} (${head.status})`
    );
  }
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
  const target = head.url || url;
  let bytesRead = 0;
  return {
    size,
    name,
    open: async (start, end, rangeSignal) => {
      const response = await read(
        target,
        `bytes=${start}-${end - 1}`,
        AbortSignal.any([signal, rangeSignal])
      );
      const range = contentRange(response.headers.get('content-range'));
      const validRange =
        range?.start === start &&
        range.end >= start &&
        range.end < end &&
        range.size === size;
      if (response.status !== 206 || !response.body || !validRange) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
          response.status === 206
            ? 'range read failed (invalid Content-Range)'
            : `range read failed (${response.status})`
        );
      }
      // Counted in a stage rather than a 'data' listener, which would start
      // the flow before the loopback pipes it and drop the first chunks.
      const cap = opts.readCap ?? HTTP_READ_CAP;
      const counted = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytesRead += chunk.length;
          if (bytesRead > cap) done(new Error('read cap reached'));
          else done(null, chunk);
        },
      });
      pipeline(
        Readable.fromWeb(
          response.body as unknown as WebReadableStream<Uint8Array>
        ),
        counted,
        () => undefined
      );
      return Object.assign(counted, {
        actualRange: { start, end: range.end + 1 },
      });
    },
  };
}

/** Reads a whole response from the start for hosts that reject Range. */
export async function httpSequentialReader(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {}
): Promise<OpenedFile> {
  const read = (target: string, readSignal: AbortSignal) =>
    makeRequest(target, {
      timeout: 0,
      signal: readSignal,
      headers,
      ignoreRecursion: true,
    });
  const initial = await read(url, signal);
  await initial.body?.cancel().catch(() => undefined);
  if (!initial.ok) {
    throw new Error(`sequential read failed (${initial.status})`);
  }

  const target = initial.url || url;
  return {
    size: Number(initial.headers.get('content-length')) || 0,
    name:
      contentDispositionName(initial.headers.get('content-disposition')) ??
      pathName(initial.url) ??
      pathName(url),
    open: async (start, _end, rangeSignal) => {
      if (start !== 0) throw new Error('sequential reader cannot seek');
      const response = await read(
        target,
        AbortSignal.any([signal, rangeSignal])
      );
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`sequential read failed (${response.status})`);
      }
      return Readable.fromWeb(
        response.body as unknown as WebReadableStream<Uint8Array>
      );
    },
  };
}
