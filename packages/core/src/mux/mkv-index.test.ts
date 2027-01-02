import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSegments, type Mp4IndexRead, type Mp4IndexReadStats } from './mp4-index.js';
import { extractMkvIndex, type MkvIndexResult } from './mkv-index.js';
import {
  parseProbedStreams,
  pickReferenceStream,
  pickSharedReferenceStreams,
  pickVideoReferenceStream,
  probeFromSnapshot,
  probeSnapshotFromMediaInfo,
} from './audio-sync.js';

const TOLERANCE = 0.001;
const TARGET = 5;
const EBML_MAGIC = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
const CUES_ID = Buffer.from('1c53bb6b', 'hex');
const INFO_ID = Buffer.from('1549a966', 'hex');

interface ProbeData {
  duration: number;
  keyframes: number[];
  hasBFrames: number;
}

interface RequestRecord {
  method: string;
  status: number;
  start: number | null;
  end: number | null;
  bytes: number;
}

interface TestServer {
  url: string;
  size: number;
  stats: {
    requests: RequestRecord[];
    rejectedWithoutRange: number;
    rangeRequests: number;
    bytesServed: number;
  };
  close: () => Promise<void>;
}

interface EbmlElement {
  id: number;
  size: number | null;
  sizeLength: number;
  sizeStart: number;
  dataStart: number;
  end: number | null;
}

function vint(buffer: Buffer, offset: number, keepMarker: boolean) {
  assert.ok(offset >= 0 && offset < buffer.length, 'VINT outside the file');
  let length = 1;
  while (length <= 8 && (buffer[offset] & (0x80 >>> (length - 1))) === 0) {
    length++;
  }
  assert.ok(length <= 8 && buffer[offset] !== 0, 'invalid VINT');
  assert.ok(offset + length <= buffer.length, 'truncated VINT');
  let value = BigInt(keepMarker ? buffer[offset] : buffer[offset] & (0xff >>> length));
  for (let i = 1; i < length; i++) value = value * 256n + BigInt(buffer[offset + i]);
  const unknown = !keepMarker && value === (1n << BigInt(7 * length)) - 1n;
  return { value, length, unknown };
}

function elementAt(buffer: Buffer, offset: number): EbmlElement {
  const id = vint(buffer, offset, true);
  const sizeStart = offset + id.length;
  const size = vint(buffer, sizeStart, false);
  const dataStart = sizeStart + size.length;
  return {
    id: Number(id.value),
    size: size.unknown ? null : Number(size.value),
    sizeLength: size.length,
    sizeStart,
    dataStart,
    end: size.unknown ? null : dataStart + Number(size.value),
  };
}

function clusterRanges(file: Buffer): Mp4IndexRead[] {
  const ebml = elementAt(file, 0);
  assert.equal(ebml.id, EBML_MAGIC);
  const segment = elementAt(file, ebml.end!);
  assert.equal(segment.id, SEGMENT);
  const end = segment.end ?? file.length;
  const ranges: Mp4IndexRead[] = [];
  let cursor = segment.dataStart;
  while (cursor < end) {
    const element = elementAt(file, cursor);
    assert.ok(element.end !== null && element.end > cursor && element.end <= end);
    if (element.id === CLUSTER) ranges.push({ start: cursor, end: element.end });
    cursor = element.end;
  }
  assert.ok(ranges.length > 0, 'fixture has no clusters');
  return ranges;
}

function newStats(): Mp4IndexReadStats {
  return { requests: 0, rangeRequests: 0, bytes: 0, size: 0, reads: [] };
}

function runJson(args: string[]): unknown {
  return JSON.parse(
    execFileSync('ffprobe', args, {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  );
}

function probeFixture(file: string): ProbeData {
  const meta = runJson([
    '-v', 'error', '-print_format', 'json', '-select_streams', 'v:0',
    '-show_entries', 'stream=has_b_frames', '-show_entries', 'format=duration', file,
  ]) as {
    streams?: { has_b_frames?: number }[];
    format?: { duration?: string };
  };
  const frames = runJson([
    '-v', 'error', '-print_format', 'json', '-select_streams', 'v:0',
    '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time,key_frame', file,
  ]) as {
    frames?: { best_effort_timestamp_time?: string; key_frame?: number }[];
  };
  const duration = Number(meta.format?.duration);
  const hasBFrames = Number(meta.streams?.[0]?.has_b_frames ?? 0);
  const keyframes = (frames.frames ?? [])
    .filter((frame) => frame.key_frame === 1)
    .map((frame) => Number(frame.best_effort_timestamp_time));
  assert.ok(Number.isFinite(duration) && duration > 0, `${file}: ffprobe duration missing`);
  assert.ok(hasBFrames > 0, `${file}: fixture must exercise B-frames`);
  assert.ok(keyframes.length > 0, `${file}: ffprobe found no keyframes`);
  assert.ok(keyframes.every((time) => Number.isFinite(time)), `${file}: bad ffprobe PTS`);
  return { duration, keyframes, hasBFrames };
}

async function startServer(file: string, ignoreRange: boolean): Promise<TestServer> {
  const size = readFileSync(file).length;
  const stats: TestServer['stats'] = {
    requests: [],
    rejectedWithoutRange: 0,
    rangeRequests: 0,
    bytesServed: 0,
  };
  const record = (
    method: string,
    status: number,
    start: number | null = null,
    end: number | null = null,
    bytes = 0
  ) => stats.requests.push({ method, status, start, end, bytes });
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (pathname !== '/video.mkv') {
      record(req.method ?? '?', 404);
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'HEAD') {
      record('HEAD', 200);
      res.writeHead(200, { 'Accept-Ranges': 'bytes', 'Content-Length': String(size) }).end();
      return;
    }
    if (req.method !== 'GET') {
      record(req.method ?? '?', 405);
      res.writeHead(405).end();
      return;
    }
    if (ignoreRange) {
      record('GET', 200);
      res.once('finish', () => { stats.bytesServed += size; });
      res.end(readFileSync(file));
      return;
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
    if (!match) {
      stats.rejectedWithoutRange++;
      record('GET', 416);
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= size) {
      record('GET', 416, start, end);
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const bytes = end - start + 1;
    stats.rangeRequests++;
    record('GET', 206, start, end, bytes);
    res.once('finish', () => { stats.bytesServed += bytes; });
    res.writeHead(206, {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(bytes),
      'Content-Range': `bytes ${start}-${end}/${size}`,
    });
    const stream = createReadStream(file, { start, end });
    stream.on('error', (error) => res.destroy(error));
    stream.pipe(res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/video.mkv`,
    size,
    stats,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function withServer<T>(
  file: string,
  ignoreRange: boolean,
  run: (server: TestServer) => Promise<T>
): Promise<T> {
  const server = await startServer(file, ignoreRange);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

function assertMatchesProbe(index: MkvIndexResult, expected: ProbeData): number {
  assert.ok(
    Math.abs(index.duration - expected.duration) <= TOLERANCE,
    `duration ${index.duration} != ${expected.duration}`
  );
  assert.equal(index.keyframes.length, expected.keyframes.length, 'keyframe count differs from ffprobe');
  let maxError = 0;
  for (let i = 0; i < expected.keyframes.length; i++) {
    if (i > 0) assert.ok(index.keyframes[i] > index.keyframes[i - 1], 'keyframes out of order');
    const error = Math.abs(index.keyframes[i] - expected.keyframes[i]);
    maxError = Math.max(maxError, error);
    assert.ok(error <= TOLERANCE, `keyframe ${i}: ${index.keyframes[i]} != ${expected.keyframes[i]}`);
  }
  return maxError;
}

function assertMetadataOnly(
  server: TestServer,
  index: MkvIndexResult,
  file: string,
  baseline = 0
): void {
  const clusters = clusterRanges(readFileSync(file));
  const requests = server.stats.requests.slice(baseline);
  const overlaps = requests.filter(
    (request) =>
      request.status === 206 &&
      request.start !== null &&
      request.end !== null &&
      clusters.some((cluster) => request.end! >= cluster.start && request.start! < cluster.end)
  );
  assert.deepEqual(overlaps, [], 'a Range read touched a Cluster header or payload');
  assert.equal(server.stats.bytesServed, index.stats.bytes);
  assert.equal(index.stats.bytesRead, index.stats.bytes);
  assert.ok(index.stats.bytes < server.size / 10, `read ${index.stats.bytes} of ${server.size} bytes`);
  assert.ok(
    requests.every(
      (request) => request.method === 'HEAD' || (request.method === 'GET' && request.status === 206)
    ),
    'parser issued a request without Range'
  );
}

function encodeVintSize(value: number): Buffer {
  for (let length = 1; length <= 8; length++) {
    if (value < 2 ** (7 * length) - 1) {
      const out = Buffer.alloc(length);
      out.writeUIntBE(value, 0, length);
      out[0] |= 0x80 >> (length - 1);
      return out;
    }
  }
  throw new Error('VINT too large');
}

function ebml(id: Buffer, payload: Buffer): Buffer {
  return Buffer.concat([id, encodeVintSize(payload.length), payload]);
}

function uintBytes(value: number, width = 4): Buffer {
  const out = Buffer.alloc(width);
  out.writeUIntBE(value, 0, width);
  return out;
}

function float64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeDoubleBE(value, 0);
  return out;
}

const SYNTH = {
  ebml: Buffer.from('1a45dfa3', 'hex'),
  segment: Buffer.from('18538067', 'hex'),
  seekHead: Buffer.from('114d9b74', 'hex'),
  seek: Buffer.from('4dbb', 'hex'),
  seekId: Buffer.from('53ab', 'hex'),
  seekPosition: Buffer.from('53ac', 'hex'),
  info: Buffer.from('1549a966', 'hex'),
  timestampScale: Buffer.from('2ad7b1', 'hex'),
  duration: Buffer.from('4489', 'hex'),
  tracks: Buffer.from('1654ae6b', 'hex'),
  trackEntry: Buffer.from('ae', 'hex'),
  trackNumber: Buffer.from('d7', 'hex'),
  trackType: Buffer.from('83', 'hex'),
  cues: Buffer.from('1c53bb6b', 'hex'),
  cuePoint: Buffer.from('bb', 'hex'),
  cueTime: Buffer.from('b3', 'hex'),
  cueTrackPositions: Buffer.from('b7', 'hex'),
  cueTrack: Buffer.from('f7', 'hex'),
  cueClusterPosition: Buffer.from('f1', 'hex'),
};

/**
 * Minimal MKV whose primary SeekHead only points at a chained SeekHead (plus
 * a self-cycle to exercise the cycle guard). The first CuePoint uses 0-octet
 * CueTime/CueClusterPosition uints (RFC 8794) and the second cue sits past
 * Info/Duration to exercise the 2s skew clamp.
 */
function syntheticMkv(options: {
  durationTicks: number;
  lastCueTicks: number;
}): Buffer {
  const seek = (target: Buffer, position: number) =>
    ebml(
      SYNTH.seek,
      Buffer.concat([
        ebml(SYNTH.seekId, target),
        ebml(SYNTH.seekPosition, uintBytes(position)),
      ])
    );

  const primary = (secondaryPosition: number) =>
    ebml(
      SYNTH.seekHead,
      Buffer.concat([
        seek(SYNTH.seekHead, secondaryPosition),
        seek(SYNTH.seekHead, 0),
      ])
    );
  const secondary = (
    infoPosition: number,
    tracksPosition: number,
    cuesPosition: number
  ) =>
    ebml(
      SYNTH.seekHead,
      Buffer.concat([
        seek(SYNTH.info, infoPosition),
        seek(SYNTH.tracks, tracksPosition),
        seek(SYNTH.cues, cuesPosition),
        seek(SYNTH.seekHead, 0),
      ])
    );

  const info = ebml(
    SYNTH.info,
    Buffer.concat([
      ebml(SYNTH.timestampScale, uintBytes(1_000_000, 3)),
      ebml(SYNTH.duration, float64(options.durationTicks)),
    ])
  );
  const tracks = ebml(
    SYNTH.tracks,
    ebml(
      SYNTH.trackEntry,
      Buffer.concat([
        ebml(SYNTH.trackNumber, uintBytes(1, 1)),
        ebml(SYNTH.trackType, uintBytes(1, 1)),
      ])
    )
  );
  const cuePoint = (time: Buffer, clusterPosition: Buffer) =>
    ebml(
      SYNTH.cuePoint,
      Buffer.concat([
        ebml(SYNTH.cueTime, time),
        ebml(
          SYNTH.cueTrackPositions,
          Buffer.concat([
            ebml(SYNTH.cueTrack, uintBytes(1, 1)),
            ebml(SYNTH.cueClusterPosition, clusterPosition),
          ])
        ),
      ])
    );
  const cues = ebml(
    SYNTH.cues,
    Buffer.concat([
      cuePoint(Buffer.alloc(0), Buffer.alloc(0)),
      cuePoint(uintBytes(options.lastCueTicks, 2), uintBytes(4, 1)),
    ])
  );

  // All Seek/SeekPosition payloads use fixed widths, so placeholder lengths
  // match the final elements and positions are stable.
  const primaryLength = primary(0).length;
  const secondaryLength = secondary(0, 0, 0).length;
  const infoPosition = primaryLength + secondaryLength;
  const tracksPosition = infoPosition + info.length;
  const cuesPosition = tracksPosition + tracks.length;
  const segment = ebml(
    SYNTH.segment,
    Buffer.concat([
      primary(primaryLength),
      secondary(infoPosition, tracksPosition, cuesPosition),
      info,
      tracks,
      cues,
    ])
  );
  return Buffer.concat([ebml(SYNTH.ebml, Buffer.alloc(0)), segment]);
}

let dir: string | undefined;
const files: Record<string, string> = {};
let probe: ProbeData;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'aiostreams-mkv-index-'));
  files.valid = join(dir, 'video.mkv');
  files.missingCues = join(dir, 'missing-cues.mkv');
  files.unknownMagic = join(dir, 'unknown.bin');
  files.truncated = join(dir, 'truncated.mkv');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=24',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32',
    '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
    '-bf', '2', '-pix_fmt', 'yuv420p', '-an', files.valid,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const video = readFileSync(files.valid);
  const clusters = clusterRanges(video);
  const cuesAt = video.indexOf(CUES_ID);
  assert.ok(cuesAt > 0 && cuesAt < clusters[0].start, 'Cues SeekID not found in SeekHead');
  const patched = Buffer.from(video);
  INFO_ID.copy(patched, cuesAt);
  writeFileSync(files.missingCues, patched);
  writeFileSync(files.truncated, video.subarray(0, 100));

  const unknown = Buffer.alloc(64);
  unknown.writeUInt32BE(0xdeadbeef, 0);
  writeFileSync(files.unknownMagic, unknown);

  probe = probeFixture(files.valid);
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('extractMkvIndex', () => {
  it('matches ffprobe for an MKV with B-frames (64-bit Segment size)', async (t) => {
    const file = readFileSync(files.valid);
    const ebml = elementAt(file, 0);
    const segment = elementAt(file, ebml.end!);
    assert.equal(segment.sizeLength, 8, 'ffmpeg fixture must exercise a 64-bit EBML size');
    await withServer(files.valid, false, async (server) => {
      const rejected = await fetch(server.url);
      assert.equal(rejected.status, 416, 'GET without Range was accepted');
      await rejected.arrayBuffer();
      assert.equal(server.stats.rejectedWithoutRange, 1);
      const baseline = server.stats.requests.length;

      const index = await extractMkvIndex(server.url);
      const maxError = assertMatchesProbe(index, probe);
      const plan = makeSegments(index.keyframes, index.duration, TARGET);
      const reference = makeSegments(probe.keyframes, probe.duration, TARGET);
      assert.equal(plan.cuts.length, reference.cuts.length);
      for (let i = 0; i < reference.cuts.length; i++) {
        assert.ok(Math.abs(plan.cuts[i] - reference.cuts[i]) <= TOLERANCE, `cut ${i} differs from ffprobe`);
      }
      assertMetadataOnly(server, index, files.valid, baseline);
      assert.equal(index.videoTrack, 1);
      assert.equal(index.stats.size, server.size);

      const requests = server.stats.requests.slice(baseline);
      assert.ok(requests.every((request) => request.method === 'HEAD' || request.status === 206));
      t.diagnostic(
        `${index.keyframes.length}/${probe.keyframes.length} keyframes, max PTS error ${(
          maxError * 1000
        ).toFixed(6)} ms, ${index.stats.requests} requests/${index.stats.rangeRequests} Range, ` +
          `${index.stats.bytesRead}/${server.size} bytes, ${plan.segments.length} segments, ` +
          `Segment size VINT ${segment.sizeLength} bytes`
      );
    });
  });

  it('rejects a 200 response without consuming its body', async () => {
    await withServer(files.valid, true, async (server) => {
      const stats = newStats();
      await assert.rejects(
        extractMkvIndex(server.url, { stats }),
        /range read returned 200, expected 206/
      );
      assert.equal(stats.requests, 2);
      assert.equal(stats.rangeRequests, 1);
      assert.equal(stats.bytes, 0, 'parser consumed the 200 body');
      assert.ok(
        server.stats.requests.every(
          (request) => request.method === 'HEAD' || (request.method === 'GET' && request.status === 200)
        ),
        'parser fell back to a different request shape'
      );
    });
  });

  it('rejects missing Cues, unknown magic and a truncated container', async () => {
    const cases: [string, string, RegExp][] = [
      ['missing Cues', files.missingCues, /Cues is missing from SeekHead/],
      ['unknown magic', files.unknownMagic, /invalid EBML magic/],
      ['truncated container', files.truncated, /extends past the file|truncated|invalid range/],
    ];
    for (const [name, file, expected] of cases) {
      await withServer(file, false, async (server) => {
        await assert.rejects(extractMkvIndex(server.url), expected, name);
        assert.equal(server.stats.rejectedWithoutRange, 0);
        assert.ok(
          server.stats.requests.every(
            (request) => request.method === 'HEAD' || request.status === 206
          ),
          `${name}: parser fell back to a sequential GET`
        );
      });
    }
  });

  it('resolves chained SeekHead with cycle guard, 0-octet uints and 2s duration skew', async () => {
    const file = join(dir!, 'chained-seekhead.mkv');
    writeFileSync(
      file,
      syntheticMkv({ durationTicks: 9000, lastCueTicks: 10000 })
    );
    await withServer(file, false, async (server) => {
      const index = await extractMkvIndex(server.url);
      assert.deepEqual(index.keyframes, [0, 10]);
      assert.equal(index.duration, 10);
      assert.equal(index.videoTrack, 1);
      assert.equal(index.timestampScale, 1_000_000);
      assert.equal(index.stats.size, server.size);
      assert.deepEqual(index.audioTracks, []);
    });
  });

  it('rejects a last keyframe more than 2s past Info/Duration', async () => {
    const file = join(dir!, 'skew-too-large.mkv');
    writeFileSync(
      file,
      syntheticMkv({ durationTicks: 7000, lastCueTicks: 10000 })
    );
    await withServer(file, false, async (server) => {
      await assert.rejects(
        extractMkvIndex(server.url),
        /last keyframe is after Info\/Duration/
      );
    });
  });

  it('honours the caller abort signal before issuing HTTP requests', async () => {
    await withServer(files.valid, false, async (server) => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        extractMkvIndex(server.url, { signal: controller.signal }),
        /abort/i
      );
      assert.equal(server.stats.requests.length, 0);
    });
  });

  it('rejects a Segment with more than 512 top-level Void elements before SeekHead', async () => {
    const ebmlHeader = ebml(Buffer.from('1a45dfa3', 'hex'), Buffer.alloc(0));
    const voidEl = Buffer.from([0xec, 0x80]); // Void (0xEC), size 0
    const segmentPayload = Buffer.concat(Array.from({ length: 515 }, () => voidEl));
    const segment = ebml(Buffer.from('18538067', 'hex'), segmentPayload);
    const file = join(dir!, 'many-voids.mkv');
    writeFileSync(file, Buffer.concat([ebmlHeader, segment]));
    await withServer(file, false, async (server) => {
      await assert.rejects(
        extractMkvIndex(server.url),
        /exceeds 512 top-level elements/i
      );
    });
  });

  it('extracts MKV audio track metadata with ffprobe-compatible defaults', async () => {
    const file = join(dir!, 'synthetic-audio.mkv');
    writeFileSync(file, syntheticMkvWithAudio());
    await withServer(file, false, async (server) => {
      const index = await extractMkvIndex(server.url);
      assert.deepEqual(index.audioTracks, [
        {
          type: 'audio',
          index: 1,
          codec: 'A_AAC',
          // Matroska's absent Language element defaults to "eng" (ffprobe parity).
          language: 'eng',
          channels: 1,
          default: true,
          forced: false,
          original: false,
          commentary: false,
        },
        {
          type: 'audio',
          index: 2,
          codec: 'A_OPUS',
          language: 'pt-BR',
          title: 'Portuguese',
          channels: 6,
          default: false,
          forced: true,
          original: true,
          commentary: true,
        },
      ]);
      const snapshot = probeSnapshotFromMediaInfo({
        duration: index.duration,
        tracks: index.audioTracks,
      });
      assert.ok(snapshot);
      const fromSnapshot = probeFromSnapshot(snapshot);
      assert.ok(fromSnapshot);
      assert.equal(fromSnapshot.streams.length, 2);
      assert.equal(fromSnapshot.streams[0].relativeAudioIndex, 0);
      assert.equal(fromSnapshot.streams[0].language, 'eng');
      assert.equal(fromSnapshot.streams[1].relativeAudioIndex, 1);
      assert.equal(fromSnapshot.streams[1].language, 'pt-BR');
      assert.equal(fromSnapshot.streams[1].channels, 6);
    });
  });

  it('handles empty LanguageBCP47 with legacy Language and explicit empty/und tags consistently', async () => {
    const file = join(dir!, 'synthetic-audio-lang-edges.mkv');
    writeFileSync(file, syntheticMkvWithAudioLangEdges());
    await withServer(file, false, async (server) => {
      const index = await extractMkvIndex(server.url);
      assert.deepEqual(
        index.audioTracks.map((t) => t.language),
        ['spa', undefined, undefined, undefined]
      );
    });
  });

  it('matches ffprobe audio tracks/pickers and reports fetched chunks via onChunk', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'aiostreams-mkv-audio-'));
    try {
      const file = join(tmp, 'multi.mkv');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=2',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
          '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=2',
          '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-ac:a:0', '1', '-ac:a:1', '2',
          '-metadata:s:a:0', 'language=eng',
          '-metadata:s:a:0', 'title=English mono',
          '-metadata:s:a:1', 'language=por',
          '-disposition:a:0', 'default',
          '-disposition:a:1', '0',
          file,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const probed = parseProbedStreams(
        JSON.stringify(
          runJson([
            '-v', 'error', '-print_format', 'json',
            '-show_streams', '-show_format', file,
          ])
        )
      );
      assert.equal(probed.streams.length, 2);

      await withServer(file, false, async (server) => {
        const chunks: Array<{ start: number; data: Buffer }> = [];
        const index = await extractMkvIndex(server.url, {
          onChunk: (start, data) =>
            chunks.push({ start, data: Buffer.from(data) }),
        });
        assert.equal(index.audioTracks.length, 2);
        const snapshot = probeSnapshotFromMediaInfo({
          duration: index.duration,
          tracks: index.audioTracks,
        });
        assert.ok(snapshot);
        const fromSnapshot = probeFromSnapshot(snapshot);
        assert.ok(fromSnapshot);

        type ComparableStream = {
          index: number;
          relativeAudioIndex: number;
          codec?: string;
          language?: string;
          title?: string;
          channels?: number;
          original: boolean;
          commentary: boolean;
          forced: boolean;
          default: boolean;
        };
        // Codec is carried diagnostically only (Matroska CodecID `A_AAC` vs
        // ffprobe codec_name `aac`); every field used by the pickers must match.
        const key = (stream: ComparableStream) => ({
          index: stream.index,
          relativeAudioIndex: stream.relativeAudioIndex,
          language: stream.language,
          title: stream.title,
          channels: stream.channels,
          original: stream.original,
          commentary: stream.commentary,
          forced: stream.forced,
          default: stream.default,
        });
        assert.deepEqual(
          fromSnapshot.streams.map(key),
          probed.streams.map(key)
        );
        for (let i = 0; i < probed.streams.length; i++) {
          const ff = pickReferenceStream(probed.streams, probed.streams[i]);
          const sn = pickReferenceStream(fromSnapshot.streams, fromSnapshot.streams[i]);
          assert.equal(
            sn?.relativeAudioIndex,
            ff?.relativeAudioIndex,
            `pickReferenceStream ${i}`
          );
        }
        for (const language of ['eng', 'por', 'spa', '']) {
          assert.equal(
            pickVideoReferenceStream(fromSnapshot.streams, language)?.relativeAudioIndex,
            pickVideoReferenceStream(probed.streams, language)?.relativeAudioIndex,
            `pickVideoReferenceStream ${language}`
          );
        }
        const sharedFf = pickSharedReferenceStreams(
          probed.streams,
          probed.streams,
          probed.streams[1]
        );
        const sharedSn = pickSharedReferenceStreams(
          fromSnapshot.streams,
          fromSnapshot.streams,
          fromSnapshot.streams[1]
        );
        assert.equal(sharedSn?.language, sharedFf?.language);
        assert.equal(
          sharedSn?.videoRef.relativeAudioIndex,
          sharedFf?.videoRef.relativeAudioIndex
        );
        assert.equal(
          sharedSn?.donorRef.relativeAudioIndex,
          sharedFf?.donorRef.relativeAudioIndex
        );

        assert.ok(chunks.length > 0, 'expected onChunk callbacks');
        assert.ok(
          chunks.some((chunk) => chunk.start === 0),
          'expected the initial head chunk to be seeded'
        );
        const fileBytes = readFileSync(file);
        for (const chunk of chunks) {
          assert.ok(chunk.data.length > 0);
          assert.ok(
            chunk.data.equals(
              fileBytes.subarray(chunk.start, chunk.start + chunk.data.length)
            ),
            `chunk at ${chunk.start} does not match the file`
          );
        }
        t.diagnostic(
          `onChunk: ${chunks.length} chunks, ${chunks.reduce(
            (total, chunk) => total + chunk.data.length,
            0
          )} bytes`
        );
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function syntheticMkvWithAudio(): Buffer {
  const seek = (target: Buffer, position: number) =>
    ebml(
      SYNTH.seek,
      Buffer.concat([
        ebml(SYNTH.seekId, target),
        ebml(SYNTH.seekPosition, uintBytes(position)),
      ])
    );
  const seekHead = (
    infoPosition: number,
    tracksPosition: number,
    cuesPosition: number
  ) =>
    ebml(
      SYNTH.seekHead,
      Buffer.concat([
        seek(SYNTH.info, infoPosition),
        seek(SYNTH.tracks, tracksPosition),
        seek(SYNTH.cues, cuesPosition),
      ])
    );
  const info = ebml(
    SYNTH.info,
    Buffer.concat([
      ebml(SYNTH.timestampScale, uintBytes(1_000_000, 3)),
      ebml(SYNTH.duration, float64(2000)),
    ])
  );
  const codecId = Buffer.from('86', 'hex');
  const language = Buffer.from('22b59c', 'hex');
  const languageBcp47 = Buffer.from('22b59d', 'hex');
  const name = Buffer.from('536e', 'hex');
  const flagDefault = Buffer.from('88', 'hex');
  const flagForced = Buffer.from('55aa', 'hex');
  const flagOriginal = Buffer.from('55ae', 'hex');
  const flagCommentary = Buffer.from('55af', 'hex');
  const audio = Buffer.from('e1', 'hex');
  const channels = Buffer.from('9f', 'hex');
  const entry = (items: Buffer[]) =>
    ebml(SYNTH.trackEntry, Buffer.concat(items));
  const tracks = ebml(
    SYNTH.tracks,
    Buffer.concat([
      entry([
        ebml(SYNTH.trackNumber, uintBytes(1, 1)),
        ebml(SYNTH.trackType, uintBytes(1, 1)),
      ]),
      entry([
        ebml(SYNTH.trackNumber, uintBytes(2, 1)),
        ebml(SYNTH.trackType, uintBytes(2, 1)),
        ebml(codecId, Buffer.from('A_AAC')),
      ]),
      entry([
        ebml(SYNTH.trackNumber, uintBytes(3, 1)),
        ebml(SYNTH.trackType, uintBytes(2, 1)),
        ebml(codecId, Buffer.from('A_OPUS')),
        ebml(language, Buffer.from('eng')),
        ebml(languageBcp47, Buffer.from('pt-BR')),
        ebml(name, Buffer.from('Portuguese')),
        ebml(flagDefault, uintBytes(0, 1)),
        ebml(flagForced, uintBytes(1, 1)),
        ebml(flagOriginal, uintBytes(1, 1)),
        ebml(flagCommentary, uintBytes(1, 1)),
        ebml(audio, ebml(channels, uintBytes(6, 1))),
      ]),
    ])
  );
  const cuePoint = (time: Buffer, clusterPosition: Buffer) =>
    ebml(
      SYNTH.cuePoint,
      Buffer.concat([
        ebml(SYNTH.cueTime, time),
        ebml(
          SYNTH.cueTrackPositions,
          Buffer.concat([
            ebml(SYNTH.cueTrack, uintBytes(1, 1)),
            ebml(SYNTH.cueClusterPosition, clusterPosition),
          ])
        ),
      ])
    );
  const cues = ebml(
    SYNTH.cues,
    Buffer.concat([
      cuePoint(uintBytes(0, 1), uintBytes(0, 1)),
      cuePoint(uintBytes(1000, 2), uintBytes(4, 1)),
    ])
  );
  const seekHeadLength = seekHead(0, 0, 0).length;
  const infoPosition = seekHeadLength;
  const tracksPosition = infoPosition + info.length;
  const cuesPosition = tracksPosition + tracks.length;
  const segment = ebml(
    SYNTH.segment,
    Buffer.concat([
      seekHead(infoPosition, tracksPosition, cuesPosition),
      info,
      tracks,
      cues,
    ])
  );
  return Buffer.concat([ebml(SYNTH.ebml, Buffer.alloc(0)), segment]);
}

function syntheticMkvWithAudioLangEdges(): Buffer {
  const seek = (target: Buffer, position: number) =>
    ebml(
      SYNTH.seek,
      Buffer.concat([
        ebml(SYNTH.seekId, target),
        ebml(SYNTH.seekPosition, uintBytes(position)),
      ])
    );
  const seekHead = (
    infoPosition: number,
    tracksPosition: number,
    cuesPosition: number
  ) =>
    ebml(
      SYNTH.seekHead,
      Buffer.concat([
        seek(SYNTH.info, infoPosition),
        seek(SYNTH.tracks, tracksPosition),
        seek(SYNTH.cues, cuesPosition),
      ])
    );
  const info = ebml(
    SYNTH.info,
    Buffer.concat([
      ebml(SYNTH.timestampScale, uintBytes(1_000_000, 3)),
      ebml(SYNTH.duration, float64(2000)),
    ])
  );
  const codecId = Buffer.from('86', 'hex');
  const language = Buffer.from('22b59c', 'hex');
  const languageBcp47 = Buffer.from('22b59d', 'hex');
  const entry = (items: Buffer[]) =>
    ebml(SYNTH.trackEntry, Buffer.concat(items));
  const tracks = ebml(
    SYNTH.tracks,
    Buffer.concat([
      entry([
        ebml(SYNTH.trackNumber, uintBytes(1, 1)),
        ebml(SYNTH.trackType, uintBytes(1, 1)),
      ]),
      // Empty BCP47 + valid legacy Language -> "spa"
      entry([
        ebml(SYNTH.trackNumber, uintBytes(2, 1)),
        ebml(SYNTH.trackType, uintBytes(2, 1)),
        ebml(codecId, Buffer.from('A_AAC')),
        ebml(language, Buffer.from('spa')),
        ebml(languageBcp47, Buffer.alloc(0)),
      ]),
      // Explicit empty Language -> undefined
      entry([
        ebml(SYNTH.trackNumber, uintBytes(3, 1)),
        ebml(SYNTH.trackType, uintBytes(2, 1)),
        ebml(codecId, Buffer.from('A_AAC')),
        ebml(language, Buffer.alloc(0)),
      ]),
      // Explicit "und" -> undefined
      entry([
        ebml(SYNTH.trackNumber, uintBytes(4, 1)),
        ebml(SYNTH.trackType, uintBytes(2, 1)),
        ebml(codecId, Buffer.from('A_AAC')),
        ebml(language, Buffer.from('und')),
      ]),
      // Explicit BCP47 "und" overrides legacy Language -> undefined
      entry([
        ebml(SYNTH.trackNumber, uintBytes(5, 1)),
        ebml(SYNTH.trackType, uintBytes(2, 1)),
        ebml(codecId, Buffer.from('A_AAC')),
        ebml(language, Buffer.from('spa')),
        ebml(languageBcp47, Buffer.from('und')),
      ]),
    ])
  );
  const cuePoint = (time: Buffer, clusterPosition: Buffer) =>
    ebml(
      SYNTH.cuePoint,
      Buffer.concat([
        ebml(SYNTH.cueTime, time),
        ebml(
          SYNTH.cueTrackPositions,
          Buffer.concat([
            ebml(SYNTH.cueTrack, uintBytes(1, 1)),
            ebml(SYNTH.cueClusterPosition, clusterPosition),
          ])
        ),
      ])
    );
  const cues = ebml(
    SYNTH.cues,
    Buffer.concat([
      cuePoint(uintBytes(0, 1), uintBytes(0, 1)),
      cuePoint(uintBytes(1000, 2), uintBytes(4, 1)),
    ])
  );
  const seekHeadLength = seekHead(0, 0, 0).length;
  const infoPosition = seekHeadLength;
  const tracksPosition = infoPosition + info.length;
  const cuesPosition = tracksPosition + tracks.length;
  const segment = ebml(
    SYNTH.segment,
    Buffer.concat([
      seekHead(infoPosition, tracksPosition, cuesPosition),
      info,
      tracks,
      cues,
    ])
  );
  return Buffer.concat([ebml(SYNTH.ebml, Buffer.alloc(0)), segment]);
}
