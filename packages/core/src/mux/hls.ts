// HLS indexing/playback primitives live beside the existing mux selection and
// session registry; the server router owns input lifetime and HTTP delivery.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../utils/index.js';
import { inputHeaders } from './index.js';

const logger = createLogger('mux');
const execFileAsync = promisify(execFile);

export const HLS_NOMINAL_SEGMENT_MS = 6_000;
export const HLS_DEFAULT_CACHE_BYTES = 256 * 1024 * 1024;

export interface HlsInput {
  url: string;
  headers?: Record<string, string>;
}

export interface HlsSegment {
  startMs: number;
  durationMs: number;
}

export interface HlsIndex {
  segments: HlsSegment[];
  endMs: number;
  videoCodec: string;
  audioCodec?: string;
}

export interface HlsIndexOptions {
  video: HlsInput;
  audio?: HlsInput;
  audioTrackIndex?: number | null;
  nominalSegmentMs?: number;
  signal?: AbortSignal;
}

export interface HlsSegmentOptions extends HlsIndexOptions {
  segment: HlsSegment;
  outputPath: string;
}

interface Packet {
  pts_time?: string;
  duration_time?: string;
  flags?: string;
}

interface Probe {
  streams: {
    codec_name?: string;
    duration?: string;
  }[];
  packets: Packet[];
}

export class HlsCopyError extends Error {}

async function probePackets(
  input: HlsInput,
  selector: string,
  signal?: AbortSignal
): Promise<Probe> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        ...inputHeaders(input.url, input.headers),
        '-select_streams',
        selector,
        '-show_streams',
        '-show_packets',
        '-of',
        'json',
        input.url,
      ],
      { maxBuffer: 256 * 1024 * 1024, signal }
    );
    return JSON.parse(stdout) as Probe;
  } catch (error) {
    if (signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`ffprobe could not index HLS input: ${detail}`);
  }
}

function presentationEndMs(probe: Probe): number {
  // Reduced instead of Math.max(...): large files can have ~1M packets.
  const packetEnd = probe.packets.reduce((end, packet) => {
    const pts = Number(packet.pts_time);
    return Number.isFinite(pts)
      ? Math.max(end, (pts + Number(packet.duration_time ?? 0)) * 1000)
      : end;
  }, 0);
  return Math.max(packetEnd, Number(probe.streams[0]?.duration ?? 0) * 1000);
}

function assertCopyable(index: HlsIndex): void {
  const videoOk = ['h264', 'hevc'].includes(index.videoCodec);
  const audioOk =
    index.audioCodec === undefined ||
    ['aac', 'ac3', 'eac3', 'mp2', 'mp3'].includes(index.audioCodec);
  if (!videoOk || !audioOk) {
    throw new HlsCopyError(
      `HLS -c copy requires H.264/HEVC video and AAC/AC-3/E-AC-3/MP2/MP3 audio; got ${index.videoCodec}${index.audioCodec ? ` + ${index.audioCodec}` : ''}`
    );
  }
}

export async function createHlsIndex(
  options: HlsIndexOptions
): Promise<HlsIndex> {
  if (options.audio && options.audioTrackIndex === null) {
    throw new Error('HLS session has no confirmed audio track');
  }
  const selector = options.audioTrackIndex ?? 0;
  const [video, audio] = await Promise.all([
    probePackets(options.video, 'v:0', options.signal),
    options.audio
      ? probePackets(options.audio, `a:${selector}`, options.signal)
      : Promise.resolve(undefined),
  ]);
  const keyframesMs = [
    ...new Set(
      video.packets
        .filter(
          (packet) =>
            packet.flags?.includes('K') &&
            Number.isFinite(Number(packet.pts_time))
        )
        .map((packet) => Number(packet.pts_time) * 1000)
    ),
  ].sort((a, b) => a - b);
  if (!keyframesMs.length) {
    throw new HlsCopyError('HLS found no video keyframes for independent cuts');
  }

  // Both inputs use ffprobe's seconds timeline. The presentation ends when
  // either selected stream ends, so no segment refers to missing audio/video.
  const videoEndMs = presentationEndMs(video);
  const endMs = audio
    ? Math.min(videoEndMs, presentationEndMs(audio))
    : videoEndMs;
  const nominalSegmentMs = options.nominalSegmentMs ?? HLS_NOMINAL_SEGMENT_MS;
  if (!(nominalSegmentMs > 0)) {
    throw new Error('HLS nominal segment duration must be positive');
  }
  const cutsMs = [keyframesMs[0]];
  while (true) {
    const target = cutsMs[cutsMs.length - 1] + nominalSegmentMs;
    const next = keyframesMs.find((time) => time >= target && time < endMs);
    if (next === undefined) break;
    cutsMs.push(next);
  }
  const segments = cutsMs
    .map((startMs, index) => ({
      startMs,
      durationMs:
        index + 1 < cutsMs.length
          ? cutsMs[index + 1] - startMs
          : endMs - startMs,
    }))
    .filter((segment) => segment.durationMs > 0);
  if (!segments.length) {
    throw new HlsCopyError('HLS inputs have no copyable presentation range');
  }

  const index: HlsIndex = {
    segments,
    endMs,
    videoCodec: video.streams[0]?.codec_name ?? 'unknown',
    audioCodec: audio?.streams[0]?.codec_name,
  };
  assertCopyable(index);
  return index;
}

export function buildHlsPlaylist(index: HlsIndex): string {
  const longestMs = Math.max(
    0,
    ...index.segments.map((segment) => segment.durationMs)
  );
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(longestMs / 1000))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  for (const [position, segment] of index.segments.entries()) {
    lines.push(
      `#EXTINF:${(segment.durationMs / 1000).toFixed(6)},`,
      `segment/${position}.ts`
    );
  }
  lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

export async function generateHlsSegment(
  options: HlsSegmentOptions
): Promise<void> {
  if (options.audio && options.audioTrackIndex === null) {
    throw new Error('HLS session has no confirmed audio track');
  }
  const seek = (options.segment.startMs / 1000).toFixed(6);
  const duration = (options.segment.durationMs / 1000).toFixed(6);
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    seek,
    ...inputHeaders(options.video.url, options.video.headers),
    '-i',
    options.video.url,
    ...(options.audio
      ? [
          '-ss',
          seek,
          ...inputHeaders(options.audio.url, options.audio.headers),
          '-i',
          options.audio.url,
        ]
      : []),
    '-map',
    '0:v:0',
    '-map',
    options.audio ? `1:a:${options.audioTrackIndex ?? 0}` : '0:a:0?',
    '-map_chapters',
    '-1',
    '-t',
    duration,
    '-c',
    'copy',
    '-avoid_negative_ts',
    'make_zero',
    '-f',
    'mpegts',
    options.outputPath,
  ];
  logger.debug(
    {
      startMs: options.segment.startMs,
      durationMs: options.segment.durationMs,
    },
    'generating independent HLS segment with codec copy'
  );

  if (options.signal?.aborted) {
    throw new Error('HLS segment generation aborted');
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    const onAbort = () => child.kill('SIGKILL');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-64 * 1024);
    });
    child.on('error', (error) => {
      options.signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          options.signal?.aborted
            ? 'HLS segment generation aborted'
            : `ffmpeg HLS segment failed (${code}): ${stderr.trim()}`
        )
      );
    });
  });
}

interface CacheEntry {
  path: string;
  bytes: number;
}

interface PendingEntry {
  promise: Promise<Buffer>;
  controller: AbortController;
  waiters: number;
}

export class HlsSegmentCache {
  readonly directory: string;
  readonly maxBytes: number;
  private entries = new Map<string, CacheEntry>();
  private pending = new Map<string, PendingEntry>();
  private retainedBytes = 0;
  private counters = { hits: 0, misses: 0 };

  constructor(directory: string, maxBytes = HLS_DEFAULT_CACHE_BYTES) {
    this.directory = directory;
    this.maxBytes = maxBytes;
  }

  get bytes(): number {
    return this.retainedBytes;
  }

  /** Passive counters for segment timing instrumentation (log-only). */
  stats(): { hits: number; misses: number } {
    return { ...this.counters };
  }

  async get(
    sessionId: string,
    index: number,
    generate: (temporaryPath: string, signal: AbortSignal) => Promise<void>,
    signal?: AbortSignal
  ): Promise<Buffer> {
    if (signal?.aborted) {
      throw new Error('HLS segment generation aborted');
    }
    const safeSession = sessionId.replace(/[^a-zA-Z0-9-]/g, '_');
    const key = `${safeSession}/${index}`;
    const cached = this.entries.get(key);
    if (cached) {
      try {
        const buffer = await readFile(cached.path);
        this.entries.delete(key);
        this.entries.set(key, cached);
        this.counters.hits++;
        return buffer;
      } catch {
        if (this.entries.get(key) === cached) {
          this.retainedBytes = Math.max(0, this.retainedBytes - cached.bytes);
          this.entries.delete(key);
        }
      }
    }
    let pending = this.pending.get(key);
    if (pending) {
      this.counters.hits++;
    } else {
      this.counters.misses++;
      const controller = new AbortController();
      const promise = this.generate(safeSession, key, index, (tmp) =>
        generate(tmp, controller.signal)
      ).finally(() => {
        if (this.pending.get(key) === pending) {
          this.pending.delete(key);
        }
      });
      pending = { promise, controller, waiters: 0 };
      this.pending.set(key, pending);
    }

    const active = pending;
    active.waiters += 1;
    if (!signal) {
      try {
        return await active.promise;
      } finally {
        active.waiters = Math.max(0, active.waiters - 1);
      }
    }

    return await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters = Math.max(0, active.waiters - 1);
        if (active.waiters === 0) active.controller.abort();
        reject(new Error('HLS segment generation aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      active.promise.then(
        (buf) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          resolve(buf);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          reject(err);
        }
      );
    });
  }

  private async generate(
    sessionId: string,
    key: string,
    index: number,
    generate: (temporaryPath: string) => Promise<void>
  ): Promise<Buffer> {
    const directory = join(this.directory, sessionId);
    await mkdir(directory, { recursive: true });
    const path = join(directory, `segment-${index}.ts`);
    const temporaryPath = `${path}.${randomUUID()}.part`;
    try {
      await generate(temporaryPath);
      const info = await stat(temporaryPath);
      if (info.size === 0)
        throw new Error(`FFmpeg produced empty segment ${index}`);
      await rename(temporaryPath, path);
      const buffer = await readFile(path);
      const previous = this.entries.get(key);
      if (previous) {
        this.retainedBytes = Math.max(0, this.retainedBytes - previous.bytes);
      }
      this.entries.delete(key);
      this.entries.set(key, { path, bytes: info.size });
      this.retainedBytes += info.size;

      // Map insertion order is LRU. The returned buffer remains usable even
      // when a small limit evicts the segment that was just generated.
      while (this.retainedBytes > this.maxBytes && this.entries.size) {
        const oldestKey = this.entries.keys().next().value!;
        const oldest = this.entries.get(oldestKey)!;
        this.entries.delete(oldestKey);
        this.retainedBytes = Math.max(0, this.retainedBytes - oldest.bytes);
        await rm(oldest.path, { force: true });
      }
      return buffer;
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }
}

export function createHlsCacheFromEnv(
  env: NodeJS.ProcessEnv = process.env
): HlsSegmentCache {
  const configured = Number(env.MUX_HLS_CACHE_BYTES);
  const maxBytes =
    Number.isFinite(configured) && configured > 0
      ? configured
      : HLS_DEFAULT_CACHE_BYTES;
  return new HlsSegmentCache(
    env.MUX_HLS_CACHE_DIR || join(tmpdir(), 'aiostreams-mux-hls'),
    maxBytes
  );
}
