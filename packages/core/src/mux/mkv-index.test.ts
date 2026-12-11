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
});
