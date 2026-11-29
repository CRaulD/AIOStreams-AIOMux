import { makeRequest } from '../utils/index.js';
import {
  CROSS_ORIGIN_SENSITIVE_HEADERS,
  getRedirectHop,
  MAX_REDIRECTS,
} from '../utils/http/redirects.js';

const HLS_CONTENT_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
]);

// The server passes no origin headers for a loopback. Keep them for the direct
// playlist URL instead, where ffmpeg still needs them.
const requestHeaders = new Map<string, Record<string, string>>();
const audioCodecs = new Map<string, string>();

/** Playlists are one-shot tokens; bound the maps instead of growing forever. */
const MAX_CACHED_PLAYLISTS = 200;

export function hlsHeaders(url: string): Record<string, string> | undefined {
  return requestHeaders.get(url);
}

export function hlsAudioCodec(url: string): string | undefined {
  return audioCodecs.get(url);
}

export function setHlsAudioCodec(url: string, codec: string): void {
  audioCodecs.set(url, codec);
  if (audioCodecs.size > MAX_CACHED_PLAYLISTS) {
    const oldest = audioCodecs.keys().next().value;
    if (oldest) audioCodecs.delete(oldest);
  }
}

export interface HlsSource {
  /** Final playlist URL after redirects, safe to hand to ffmpeg/ffprobe. */
  playlistUrl: string;
}

/** Classify HLS without feeding a playlist through the media file reader. */
export async function detectHlsSource(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {}
): Promise<HlsSource | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  let current = url;
  let sentHeaders = { ...headers };

  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const response = await makeRequest(current, {
      timeout: 0,
      signal,
      redirect: 'manual',
      // A bounded range still gives enough bytes to sniff #EXTM3U on a 206.
      headers: { ...sentHeaders, Range: 'bytes=0-65535' },
      ignoreRecursion: true,
    });
    const cancel = () => response.body?.cancel().catch(() => undefined);
    const hop = getRedirectHop(
      response.status,
      response.headers.get('location'),
      current,
      'GET'
    );
    if (hop && hops < MAX_REDIRECTS) {
      await cancel();
      if (new URL(hop.location).origin !== new URL(current).origin) {
        sentHeaders = Object.fromEntries(
          Object.entries(sentHeaders).filter(
            ([key]) =>
              !CROSS_ORIGIN_SENSITIVE_HEADERS.includes(key.toLowerCase())
          )
        );
      }
      current = hop.location;
      continue;
    }
    if (!response.ok) {
      await cancel();
      return null;
    }

    const source = (): HlsSource => {
      requestHeaders.set(current, { ...sentHeaders });
      if (requestHeaders.size > MAX_CACHED_PLAYLISTS) {
        const oldest = requestHeaders.keys().next().value;
        if (oldest) requestHeaders.delete(oldest);
      }
      return { playlistUrl: current };
    };
    const path = current.split('#')[0].split('?')[0];
    const contentType = (response.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (/\.m3u8$/i.test(path) || HLS_CONTENT_TYPES.has(contentType)) {
      await cancel();
      return source();
    }

    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let head = '';
      try {
        while (head.length < '#EXTM3U'.length) {
          const { value, done } = await reader.read();
          if (done) break;
          head += decoder.decode(value, { stream: true });
        }
        if (head.startsWith('#EXTM3U')) return source();
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } else {
      await cancel();
    }
    return null;
  }
  return null;
}
