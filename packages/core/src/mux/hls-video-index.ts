import { randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { makeRequest } from '../utils/http/request.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const MAX_HLS_SEGMENTS = 20_000;
const MAX_HLS_ASSETS = 2_000;
const SENSITIVE_CROSS_ORIGIN_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
]);
const DRM_KEY_RE =
  /METHOD\s*=\s*SAMPLE-AES|KEYFORMAT\s*=\s*"[^"]*(?:widevine|streamingkeydelivery|playready|urn:uuid:)/i;

export interface HlsVideoSourceSegment {
  index: number;
  start: number;
  end: number;
  duration: number;
  url: string;
  mediaSequence?: number;
  mapLine?: string;
  keyLine?: string;
  byteRange?: string;
  discontinuity?: boolean;
}

export interface HlsVideoIndexResult {
  mediaUrl: string;
  duration: number;
  targetDuration: number;
  segments: HlsVideoSourceSegment[];
}

export interface HlsVideoIndexOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function safeOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function resolveUri(raw: string, baseUrl: string): string {
  const parsed = new URL(raw.trim(), baseUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`HLS playlist URI must use http(s): ${parsed.protocol}`);
  }
  return parsed.toString();
}

function rewriteQuotedUri(line: string, baseUrl: string): string {
  return line.replace(/URI="([^"]+)"/i, (_match, uri: string) => {
    return `URI="${resolveUri(uri, baseUrl)}"`;
  });
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    attrs[match[1].toUpperCase()] = match[3] ?? match[2];
  }
  return attrs;
}

function resolutionHeight(res: string | undefined): number {
  if (!res) return 0;
  const match = /^\d+x(\d+)$/i.exec(res.trim());
  return match ? Number(match[1]) : 0;
}

function pickBestVariantUrl(lines: string[], baseUrl: string): string | null {
  let bestUrl: string | null = null;
  let bestHeight = -1;
  let bestBandwidth = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
    // Skip audio-only or non-video variants when codecs clearly say so.
    const codecs = (attrs.CODECS ?? '').toLowerCase();
    if (codecs && !/(avc|hvc|hev|vp0?9|av01|mp4v)/i.test(codecs) && /(mp4a|ac-3|ec-3|opus)/i.test(codecs)) {
      continue;
    }
    let nextUri: string | undefined;
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j];
      if (!candidate || candidate.startsWith('#')) continue;
      nextUri = candidate;
      break;
    }
    if (!nextUri) continue;
    const height = resolutionHeight(attrs.RESOLUTION);
    const bandwidth = Number(attrs.BANDWIDTH ?? 0) || 0;
    if (
      height > bestHeight ||
      (height === bestHeight && bandwidth > bestBandwidth)
    ) {
      bestHeight = height;
      bestBandwidth = bandwidth;
      bestUrl = resolveUri(nextUri, baseUrl);
    }
  }
  return bestUrl;
}

async function fetchPlaylistText(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<{ text: string; finalUrl: string }> {
  const response = await makeRequest(url, {
    timeout: 0,
    signal,
    headers,
    ignoreRecursion: true,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const err: any = new Error(`HLS playlist fetch failed (${response.status})`);
    err.status = response.status;
    throw err;
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_PLAYLIST_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('HLS playlist exceeds 4 MiB');
  }
  let buf: Buffer;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_PLAYLIST_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new Error('HLS playlist exceeds 4 MiB');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    buf = Buffer.concat(chunks, total);
  } else {
    buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > MAX_PLAYLIST_BYTES) {
      throw new Error('HLS playlist exceeds 4 MiB');
    }
  }
  return {
    text: buf.toString('utf8'),
    finalUrl: response.url || url,
  };
}

/**
 * Parses a VOD HLS playlist (master or media) into exact segment timelines so
 * the follow-seek engine can build instant VOD playlists and seek directly to
 * any segment without scanning earlier segments.
 */
export async function extractHlsVideoIndex(
  playlistUrl: string,
  options: HlsVideoIndexOptions = {}
): Promise<HlsVideoIndexResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers = options.headers ?? {};
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let { text, finalUrl } = await fetchPlaylistText(playlistUrl, headers, signal);
  let lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines[0] !== '#EXTM3U') {
    throw new Error('HLS video playlist is missing #EXTM3U');
  }

  // Follow master playlist to the highest-resolution / highest-bandwidth variant.
  if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'))) {
    const variantUrl = pickBestVariantUrl(lines, finalUrl);
    if (!variantUrl) {
      throw new Error('HLS master playlist has no playable video variant');
    }
    ({ text, finalUrl } = await fetchPlaylistText(variantUrl, headers, signal));
    lines = text
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines[0] !== '#EXTM3U') {
      throw new Error('HLS media playlist is missing #EXTM3U');
    }
  }

  if (!lines.some((line) => line === '#EXT-X-ENDLIST')) {
    throw new Error('live HLS video playlists without #EXT-X-ENDLIST are not supported');
  }

  const segments: HlsVideoSourceSegment[] = [];
  let mediaSequence = 0;
  let activeMap: string | undefined;
  let activeKey: string | undefined;
  let pendingDuration: number | null = null;
  let pendingByteRange: string | undefined;
  let pendingDiscontinuity = false;
  const byteRangeOffsets = new Map<string, number>();
  let cursor = 0;
  let maxDuration = 1;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim());
      if (Number.isInteger(seq) && seq >= 0) mediaSequence = seq;
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      if (DRM_KEY_RE.test(line)) {
        throw new Error('HLS video uses unsupported DRM encryption');
      }
      activeKey = /METHOD\s*=\s*NONE/i.test(line)
        ? undefined
        : rewriteQuotedUri(line, finalUrl);
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      activeMap = rewriteQuotedUri(line, finalUrl);
      continue;
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const value = Number(line.slice('#EXTINF:'.length).split(',')[0].trim());
      if (Number.isFinite(value) && value > 0) {
        pendingDuration = value;
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pendingDuration === null) continue;

    const segUrl = resolveUri(line, finalUrl);
    let resolvedByteRange = pendingByteRange;
    if (pendingByteRange) {
      const brMatch = /^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?$/i.exec(
        pendingByteRange
      );
      if (brMatch) {
        const len = Number(brMatch[1]);
        const offset =
          brMatch[2] !== undefined
            ? Number(brMatch[2])
            : (byteRangeOffsets.get(segUrl) ?? 0);
        resolvedByteRange = `#EXT-X-BYTERANGE:${len}@${offset}`;
        byteRangeOffsets.set(segUrl, offset + len);
      }
    }
    const start = cursor;
    const end = cursor + pendingDuration;
    cursor = end;
    if (pendingDuration > maxDuration) maxDuration = pendingDuration;
    if (segments.length >= MAX_HLS_SEGMENTS) {
      throw new Error(
        `HLS video playlist exceeds ${MAX_HLS_SEGMENTS} segments`
      );
    }
    segments.push({
      index: segments.length,
      start,
      end,
      duration: pendingDuration,
      url: segUrl,
      ...(mediaSequence > 0 ? { mediaSequence: mediaSequence + segments.length } : {}),
      ...(activeMap ? { mapLine: activeMap } : {}),
      ...(activeKey ? { keyLine: activeKey } : {}),
      ...(resolvedByteRange ? { byteRange: resolvedByteRange } : {}),
      ...(pendingDiscontinuity ? { discontinuity: true } : {}),
    });
    pendingDuration = null;
    pendingByteRange = undefined;
    pendingDiscontinuity = false;
  }

  if (segments.length === 0 || cursor <= 0) {
    throw new Error('HLS video playlist has no media segments');
  }

  return {
    mediaUrl: finalUrl,
    duration: cursor,
    targetDuration: Math.max(1, Math.ceil(maxDuration - 1e-6)),
    segments,
  };
}

export type HlsWindowUrlMapper = (
  url: string,
  kind: 'seg' | 'map' | 'key',
  segIndex?: number
) => string;

function mapQuotedUri(
  line: string,
  kind: 'map' | 'key',
  urlMapper: HlsWindowUrlMapper
): string {
  return line.replace(/URI="([^"]+)"/i, (_match, uri: string) => {
    return `URI="${urlMapper(uri, kind)}"`;
  });
}

/**
 * Builds a minimal local VOD media playlist covering only `[startIndex..lastIndex]`
 * so FFmpeg fetches directly from `startIndex` on seek/resume without downloading
 * earlier segments.
 */
export function buildHlsVideoWindowPlaylist(
  segments: readonly HlsVideoSourceSegment[],
  startIndex: number,
  lastIndex: number,
  urlMapper?: HlsWindowUrlMapper
): string {
  const slice = segments.slice(startIndex, lastIndex + 1);
  const maxDur = Math.max(
    1,
    Math.ceil(Math.max(...slice.map((s) => s.duration)) - 1e-6)
  );
  const needsV7 = slice.some((s) => Boolean(s.mapLine || s.byteRange));
  const firstMediaSequence = slice[0]?.mediaSequence ?? startIndex;
  const lines: string[] = [
    '#EXTM3U',
    `#EXT-X-VERSION:${needsV7 ? 7 : 3}`,
    `#EXT-X-TARGETDURATION:${maxDur}`,
    `#EXT-X-MEDIA-SEQUENCE:${firstMediaSequence}`,
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  let currentMap: string | undefined;
  let currentKey: string | undefined;
  for (let i = 0; i < slice.length; i++) {
    const seg = slice[i];
    if (i > 0 && seg.discontinuity) {
      lines.push('#EXT-X-DISCONTINUITY');
    }
    if (seg.keyLine !== currentKey) {
      lines.push(
        seg.keyLine
          ? urlMapper
            ? mapQuotedUri(seg.keyLine, 'key', urlMapper)
            : seg.keyLine
          : '#EXT-X-KEY:METHOD=NONE'
      );
      currentKey = seg.keyLine;
    }
    if (seg.mapLine && seg.mapLine !== currentMap) {
      lines.push(
        urlMapper ? mapQuotedUri(seg.mapLine, 'map', urlMapper) : seg.mapLine
      );
      currentMap = seg.mapLine;
    }
    if (seg.byteRange) {
      lines.push(seg.byteRange);
    }
    lines.push(`#EXTINF:${seg.duration.toFixed(6)},`);
    lines.push(urlMapper ? urlMapper(seg.url, 'seg', seg.index) : seg.url);
  }
  lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

export interface HlsVideoProxy {
  /** Builds a local playlist whose segment/map/key URIs route through this loopback proxy. */
  buildWindowPlaylist(startIndex: number, lastIndex: number): string;
  /** Local HTTP URL serving the `[startIndex..lastIndex]` playlist directly. */
  windowUrl(startIndex: number, lastIndex: number): string;
}

export interface HlsVideoProxyOptions {
  timeoutMs?: number;
  /** Origin of the media playlist; sensitive headers are stripped for other origins. */
  playlistOrigin?: string;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isExplicitSubRange(range: string | undefined): boolean {
  if (!range) return false;
  const trimmed = range.trim();
  // FFmpeg's HTTP client sends `Range: bytes=0-` by default even on full-segment
  // HLS fetches; forwarding it triggers 403 on strict anime/HLS CDNs.
  return /^bytes=\d+-\d+$/.test(trimmed) || /^bytes=[1-9]\d*-$/.test(trimmed);
}

async function proxyUpstream(
  upstreamUrl: string,
  baseHeaders: Record<string, string>,
  forwardRange: string | undefined,
  timeoutMs: number,
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigin?: string
): Promise<void> {
  if (!/^https?:\/\//i.test(upstreamUrl)) {
    res.writeHead(400).end();
    return;
  }
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  const upstreamOrigin = safeOrigin(upstreamUrl);
  const stripSensitive =
    Boolean(allowedOrigin) &&
    Boolean(upstreamOrigin) &&
    upstreamOrigin !== allowedOrigin;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseHeaders)) {
    if (stripSensitive && SENSITIVE_CROSS_ORIGIN_HEADERS.has(key.toLowerCase())) {
      continue;
    }
    headers[key] = value;
  }
  if (forwardRange) headers.Range = forwardRange;

  let response: Awaited<ReturnType<typeof makeRequest>> | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptSignal = AbortSignal.any([
      abort.signal,
      AbortSignal.timeout(timeoutMs),
    ]);
    try {
      const candidate = await makeRequest(upstreamUrl, {
        timeout: 0,
        signal: attemptSignal,
        headers,
        ignoreRecursion: true,
      });
      if (candidate.ok || !isRetryableStatus(candidate.status) || attempt === 1) {
        response = candidate;
        break;
      }
      await candidate.body?.cancel().catch(() => undefined);
    } catch (error) {
      lastError = error;
      if (abort.signal.aborted || attempt === 1) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (abort.signal.aborted) return;
  }
  if (!response) throw lastError ?? new Error('HLS proxy upstream failed');
  if (abort.signal.aborted || res.destroyed) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    res.writeHead(response.status).end();
    return;
  }

  const outHeaders: Record<string, string> = {};
  const contentLength = response.headers.get('content-length');
  // Undici transparently decompresses encoded bodies, so forwarding the compressed
  // Content-Length would truncate the segment mid-packet.
  if (contentLength && !response.headers.get('content-encoding')) {
    outHeaders['Content-Length'] = contentLength;
  }
  const contentRange = response.headers.get('content-range');
  if (contentRange && response.status === 206) {
    outHeaders['Content-Range'] = contentRange;
  }
  res.writeHead(response.status === 206 ? 206 : 200, outHeaders);
  if (req.method === 'HEAD' || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(
    response.body as unknown as WebReadableStream<Uint8Array>
  );
  nodeStream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  res.once('close', () => {
    if (!nodeStream.destroyed) nodeStream.destroy();
  });
  nodeStream.pipe(res);
}

/**
 * Serves an allowlisted VOD HLS segment/map/key set over loopback HTTP via Node's
 * `makeRequest` stack so FFmpeg/ffprobe never hit GnuTLS/`Lavf` 403 blocks or
 * disallowed extension errors on extensionless or disguised HLS segments.
 */
export async function withHlsVideoProxy<T>(
  segments: readonly HlsVideoSourceSegment[],
  headers: Record<string, string> = {},
  use: (proxy: HlsVideoProxy) => Promise<T>,
  options: HlsVideoProxyOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 25_000;
  const allowedOrigin = options.playlistOrigin
    ? (safeOrigin(options.playlistOrigin) ?? options.playlistOrigin)
    : safeOrigin(segments[0]?.url);
  const token = randomBytes(12).toString('hex');
  const assetIds = new Map<string, { id: string; ext: string }>();
  const assetUrls = new Map<string, string>();
  let nextAsset = 0;

  const registerAsset = (url: string, kind: 'map' | 'key'): string => {
    const existing = assetIds.get(url);
    if (existing) return `${existing.id}.${existing.ext}`;
    if (assetUrls.size >= MAX_HLS_ASSETS) {
      throw new Error(`HLS proxy exceeds ${MAX_HLS_ASSETS} assets`);
    }
    const id = String(nextAsset++);
    const ext = kind === 'map' ? 'mp4' : 'key';
    assetIds.set(url, { id, ext });
    assetUrls.set(`${id}.${ext}`, url);
    return `${id}.${ext}`;
  };

  let baseOrigin = '';
  const mapUrl: HlsWindowUrlMapper = (url, kind, segIndex) => {
    if (kind === 'seg' && segIndex !== undefined) {
      const seg = segments[segIndex];
      const ext = seg?.mapLine ? 'm4s' : 'ts';
      return `${baseOrigin}/${token}/seg/${segIndex}.${ext}`;
    }
    const assetName = registerAsset(url, kind === 'map' ? 'map' : 'key');
    return `${baseOrigin}/${token}/asset/${assetName}`;
  };

  const buildWindowPlaylist = (startIndex: number, lastIndex: number): string =>
    buildHlsVideoWindowPlaylist(segments, startIndex, lastIndex, mapUrl);

  const windowRe = new RegExp(`^/${token}/window/(\\d+)-(\\d+)\\.m3u8$`);
  const segRe = new RegExp(`^/${token}/seg/(\\d+)\\.(?:ts|m4s)$`);
  const assetRe = new RegExp(`^/${token}/asset/(\\d+\\.(?:mp4|key))$`);

  const server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    const urlPath = (req.url ?? '').split('?')[0];
    const windowMatch = windowRe.exec(urlPath);
    if (windowMatch) {
      const startIndex = Number(windowMatch[1]);
      const lastIndex = Number(windowMatch[2]);
      if (
        !Number.isInteger(startIndex) ||
        !Number.isInteger(lastIndex) ||
        startIndex < 0 ||
        lastIndex < startIndex ||
        lastIndex >= segments.length
      ) {
        res.writeHead(404).end();
        return;
      }
      const body = buildWindowPlaylist(startIndex, lastIndex);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    const segMatch = segRe.exec(urlPath);
    if (segMatch) {
      const index = Number(segMatch[1]);
      const seg = segments[index];
      if (!seg) {
        res.writeHead(404).end();
        return;
      }
      const forwardRange =
        seg.byteRange && req.headers.range ? req.headers.range : undefined;
      proxyUpstream(
        seg.url,
        headers,
        forwardRange,
        timeoutMs,
        req,
        res,
        allowedOrigin
      ).catch(
        () => {
          if (res.headersSent) res.destroy();
          else res.writeHead(502).end();
        }
      );
      return;
    }

    const assetMatch = assetRe.exec(urlPath);
    if (assetMatch) {
      const upstreamUrl = assetUrls.get(assetMatch[1]);
      if (!upstreamUrl) {
        res.writeHead(404).end();
        return;
      }
      const forwardRange = isExplicitSubRange(req.headers.range)
        ? req.headers.range
        : undefined;
      proxyUpstream(
        upstreamUrl,
        headers,
        forwardRange,
        timeoutMs,
        req,
        res,
        allowedOrigin
      ).catch(() => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { port } = server.address() as AddressInfo;
    baseOrigin = `http://127.0.0.1:${port}`;
    return await use({
      buildWindowPlaylist,
      windowUrl: (startIndex, lastIndex) =>
        `${baseOrigin}/${token}/window/${startIndex}-${lastIndex}.m3u8`,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
