import { makeRequest } from '../utils/http/request.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const DRM_KEY_RE =
  /METHOD\s*=\s*SAMPLE-AES|KEYFORMAT\s*=\s*"[^"]*(?:widevine|streamingkeydelivery|playready|urn:uuid:)/i;

export interface HlsVideoSourceSegment {
  index: number;
  start: number;
  end: number;
  duration: number;
  url: string;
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

function resolveUri(raw: string, baseUrl: string): string {
  return new URL(raw.trim(), baseUrl).toString();
}

function rewriteQuotedUri(line: string, baseUrl: string): string {
  return line.replace(/URI="([^"]+)"/i, (_match, uri: string) => {
    try {
      return `URI="${resolveUri(uri, baseUrl)}"`;
    } catch {
      return `URI="${uri}"`;
    }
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
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length > MAX_PLAYLIST_BYTES) {
    throw new Error('HLS playlist exceeds 4 MiB');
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
  let activeMap: string | undefined;
  let activeKey: string | undefined;
  let pendingDuration: number | null = null;
  let pendingByteRange: string | undefined;
  let pendingDiscontinuity = false;
  let cursor = 0;
  let maxDuration = 1;

  for (const line of lines) {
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
    const start = cursor;
    const end = cursor + pendingDuration;
    cursor = end;
    if (pendingDuration > maxDuration) maxDuration = pendingDuration;
    segments.push({
      index: segments.length,
      start,
      end,
      duration: pendingDuration,
      url: segUrl,
      ...(activeMap ? { mapLine: activeMap } : {}),
      ...(activeKey ? { keyLine: activeKey } : {}),
      ...(pendingByteRange ? { byteRange: pendingByteRange } : {}),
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

/**
 * Builds a minimal local VOD media playlist covering only `[startIndex..lastIndex]`
 * so FFmpeg fetches directly from `startIndex` on seek/resume without downloading
 * earlier segments.
 */
export function buildHlsVideoWindowPlaylist(
  segments: readonly HlsVideoSourceSegment[],
  startIndex: number,
  lastIndex: number
): string {
  const slice = segments.slice(startIndex, lastIndex + 1);
  const maxDur = Math.max(
    1,
    Math.ceil(Math.max(...slice.map((s) => s.duration)) - 1e-6)
  );
  const needsV7 = slice.some((s) => Boolean(s.mapLine || s.byteRange));
  const lines: string[] = [
    '#EXTM3U',
    `#EXT-X-VERSION:${needsV7 ? 7 : 3}`,
    `#EXT-X-TARGETDURATION:${maxDur}`,
    `#EXT-X-MEDIA-SEQUENCE:${startIndex}`,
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
      lines.push(seg.keyLine ?? '#EXT-X-KEY:METHOD=NONE');
      currentKey = seg.keyLine;
    }
    if (seg.mapLine && seg.mapLine !== currentMap) {
      lines.push(seg.mapLine);
      currentMap = seg.mapLine;
    }
    if (seg.byteRange) {
      lines.push(seg.byteRange);
    }
    lines.push(`#EXTINF:${seg.duration.toFixed(6)},`);
    lines.push(seg.url);
  }
  lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}
