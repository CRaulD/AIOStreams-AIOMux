import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractMp4Index,
  makeSegments,
  type Mp4Box,
  type Mp4IndexRead,
  type Mp4IndexReadStats,
  type Mp4IndexResult,
  type Mp4SegmentPlan,
} from './mp4-index.js';

const TOLERANCE = 0.001;
const TARGET = 5;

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
    '-v',
    'error',
    '-print_format',
    'json',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=has_b_frames',
    '-show_entries',
    'format=duration',
    file,
  ]) as {
    streams?: { has_b_frames?: number }[];
    format?: { duration?: string };
  };
  const frames = runJson([
    '-v',
    'error',
    '-print_format',
    'json',
    '-select_streams',
    'v:0',
    '-show_frames',
    '-show_entries',
    'frame=best_effort_timestamp_time,key_frame',
    file,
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

function boxTypeIndex(buffer: Buffer, type: string): number {
  const needle = Buffer.from(type, 'latin1');
  let at = buffer.indexOf(needle);
  while (at !== -1) {
    if (at >= 4) {
      const size = buffer.readUInt32BE(at - 4);
      if (size >= 8 && at - 4 + size <= buffer.length) return at;
    }
    at = buffer.indexOf(needle, at + 1);
  }
  throw new Error(`${type} box not found`);
}

function patchMoovLargesize(buffer: Buffer): Buffer {
  const boxStart = boxTypeIndex(buffer, 'moov') - 4;
  const size = buffer.readUInt32BE(boxStart);
  assert.ok(size > 8, 'invalid moov size');
  const patched = Buffer.alloc(buffer.length + 8);
  buffer.copy(patched, 0, 0, boxStart + 8);
  patched.writeUInt32BE(1, boxStart);
  patched.writeBigUInt64BE(BigInt(size + 8), boxStart + 8);
  buffer.copy(patched, boxStart + 16, boxStart + 8);
  // Inserting eight header bytes shifts every sample offset by the same amount.
  const stco = boxTypeIndex(patched, 'stco');
  assert.equal(patched[stco + 4], 0, 'expected stco v0 fixture');
  const entries = patched.readUInt32BE(stco + 8);
  for (let i = 0; i < entries; i++) {
    const at = stco + 12 + i * 4;
    patched.writeUInt32BE(patched.readUInt32BE(at) + 8, at);
  }
  return patched;
}

function patchCttsVersion1(buffer: Buffer): Buffer {
  const at = boxTypeIndex(buffer, 'ctts');
  const patched = Buffer.from(buffer);
  assert.equal(patched[at + 4], 0, 'expected ctts v0 fixture');
  patched[at + 4] = 1;
  return patched;
}

function patchUnsupportedElst(buffer: Buffer): Buffer {
  const at = boxTypeIndex(buffer, 'elst');
  const patched = Buffer.from(buffer);
  assert.equal(patched[at + 4], 0, 'expected elst v0 fixture');
  patched.writeInt32BE(-1, at + 4 + 12);
  return patched;
}

async function startServer(file: string, ignoreRange: boolean): Promise<TestServer> {
  const size = statSync(file).size;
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
    if (pathname !== '/video.mp4') {
      record(req.method ?? '?', 404);
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'HEAD') {
      record('HEAD', 200);
      res
        .writeHead(200, {
          'Accept-Ranges': 'bytes',
          'Content-Length': String(size),
        })
        .end();
      return;
    }
    if (req.method !== 'GET') {
      record(req.method ?? '?', 405);
      res.writeHead(405).end();
      return;
    }

    if (ignoreRange) {
      // A host that ignores Range: never let the parser read this body.
      record('GET', 200);
      res.once('finish', () => {
        stats.bytesServed += size;
      });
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
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end >= size
    ) {
      record('GET', 416, start, end);
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    const bytes = end - start + 1;
    stats.rangeRequests++;
    record('GET', 206, start, end, bytes);
    res.once('finish', () => {
      stats.bytesServed += bytes;
    });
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
    url: `http://127.0.0.1:${port}/video.mp4`,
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

function mdatOverlaps(
  reads: Mp4IndexRead[],
  mdat: Mp4Box | null
): Mp4IndexRead[] {
  if (!mdat) return [];
  return reads.filter(
    (read) => read.end >= mdat.payloadStart && read.start < mdat.payloadEnd
  );
}

function assertMatchesProbe(index: Mp4IndexResult, expected: ProbeData): number {
  assert.ok(
    Math.abs(index.duration - expected.duration) <= TOLERANCE,
    `duration ${index.duration} != ${expected.duration}`
  );
  assert.equal(
    index.keyframes.length,
    expected.keyframes.length,
    'keyframe count differs from ffprobe'
  );
  assert.deepEqual(index.syncSamples.length, index.keyframes.length);
  let maxError = 0;
  for (let i = 0; i < expected.keyframes.length; i++) {
    if (i > 0) {
      assert.ok(index.keyframes[i] > index.keyframes[i - 1], 'keyframes out of order');
    }
    const error = Math.abs(index.keyframes[i] - expected.keyframes[i]);
    maxError = Math.max(maxError, error);
    assert.ok(
      error <= TOLERANCE,
      `keyframe ${i}: ${index.keyframes[i]} != ${expected.keyframes[i]}`
    );
  }
  return maxError;
}

function assertSegmentPlan(
  index: Mp4IndexResult,
  expected: ProbeData
): Mp4SegmentPlan {
  const actual = makeSegments(index.keyframes, index.duration, TARGET);
  const reference = makeSegments(expected.keyframes, expected.duration, TARGET);
  assert.equal(actual.cuts.length, reference.cuts.length);
  for (let i = 0; i < reference.cuts.length; i++) {
    assert.ok(
      Math.abs(actual.cuts[i] - reference.cuts[i]) <= TOLERANCE,
      `cut ${i} differs from ffprobe`
    );
  }
  assert.equal(actual.segments.length, reference.segments.length);
  assert.equal(actual.segments[0].start, 0);
  assert.ok(
    Math.abs(actual.segments[actual.segments.length - 1].end - index.duration) <=
      TOLERANCE,
    'last segment does not end at duration'
  );
  for (let i = 0; i < actual.segments.length; i++) {
    const segment = actual.segments[i];
    assert.ok(segment.end > segment.start, `segment ${i} has no duration`);
    assert.ok(
      segment.start >= 0 && segment.end <= index.duration + TOLERANCE,
      `segment ${i} is outside the duration`
    );
    if (i > 0) {
      assert.equal(segment.start, actual.segments[i - 1].end, 'gap between segments');
      assert.ok(
        segment.start >= actual.segments[i - 1].start + TARGET - TOLERANCE,
        `segment ${i} is shorter than the target`
      );
    }
  }
  return actual;
}

function assertNoMdatPayloadReads(
  server: TestServer,
  index: Mp4IndexResult
): void {
  const mdat = index.mdat;
  assert.ok(mdat, 'mdat box missing from result');
  assert.equal(mdatOverlaps(index.stats.reads, mdat).length, 0);
  assert.equal(server.stats.bytesServed, index.stats.bytes);
  assert.ok(
    index.stats.bytes < server.size / 10,
    `read ${index.stats.bytes} of ${server.size} bytes`
  );
  const serverOverlaps = server.stats.requests.filter(
    (request) =>
      request.status === 206 &&
      request.start !== null &&
      request.end !== null &&
      request.end >= mdat.payloadStart &&
      request.start < mdat.payloadEnd
  );
  assert.equal(serverOverlaps.length, 0, 'server served bytes from the mdat payload');
}

let dir: string | undefined;
const files: Record<string, string> = {};
const probes: Record<string, ProbeData> = {};

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'aiostreams-mp4-index-'));
  const baseArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=25:duration=24',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '32',
    '-g',
    '25',
    '-keyint_min',
    '25',
    '-sc_threshold',
    '0',
    '-bf',
    '2',
    '-pix_fmt',
    'yuv420p',
    '-an',
  ];
  const names: Record<string, string> = {
    faststart: 'faststart.mp4',
    tail: 'tail.mp4',
    largeBox: 'large-box.mp4',
    cttsV1: 'ctts-v1.mp4',
    invalidBox: 'invalid-box.mp4',
    missingMoov: 'missing-moov.mp4',
    missingStss: 'missing-stss.mp4',
    unsupportedElst: 'unsupported-elst.mp4',
  };
  for (const [key, name] of Object.entries(names)) files[key] = join(dir!, name);

  const encode = (file: string, extra: string[]) => {
    execFileSync('ffmpeg', [...baseArgs, ...extra, file], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
  encode(files.faststart, ['-movflags', '+faststart']);
  encode(files.tail, []);

  const fast = readFileSync(files.faststart);
  writeFileSync(files.largeBox, patchMoovLargesize(fast));
  writeFileSync(files.cttsV1, patchCttsVersion1(fast));
  writeFileSync(files.unsupportedElst, patchUnsupportedElst(fast));

  const invalid = Buffer.from(fast);
  invalid.writeUInt32BE(4, 0);
  writeFileSync(files.invalidBox, invalid);

  const noStss = Buffer.from(fast);
  noStss.write('free', boxTypeIndex(noStss, 'stss'), 'latin1');
  writeFileSync(files.missingStss, noStss);

  const noMoov = Buffer.alloc(16);
  noMoov.writeUInt32BE(16, 0);
  noMoov.write('mdat', 4, 'latin1');
  noMoov.writeUInt32BE(8, 8);
  noMoov.write('free', 12, 'latin1');
  writeFileSync(files.missingMoov, noMoov);

  for (const key of ['faststart', 'tail', 'largeBox', 'cttsV1']) {
    probes[key] = probeFixture(files[key]);
  }
});

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('extractMp4Index', () => {
  for (const variant of ['faststart', 'tail'] as const) {
    it(`matches ffprobe for a ${variant} MP4 with B-frames`, async (t) => {
      await withServer(files[variant], false, async (server) => {
        const rejected = await fetch(server.url);
        assert.equal(rejected.status, 416, 'GET without Range was accepted');
        await rejected.arrayBuffer();
        assert.equal(server.stats.rejectedWithoutRange, 1);
        const baseline = server.stats.requests.length;

        const index = await extractMp4Index(server.url);
        const expected = probes[variant];
        const maxError = assertMatchesProbe(index, expected);
        const segments = assertSegmentPlan(index, expected);
        assertNoMdatPayloadReads(server, index);

        const requests = server.stats.requests.slice(baseline);
        assert.ok(
          requests.every(
            (request) =>
              request.method === 'HEAD' || (request.method === 'GET' && request.status === 206)
          ),
          'parser issued a request without Range'
        );
        assert.ok(
          variant === 'faststart'
            ? index.moov.end < index.mdat!.start
            : index.moov.start >= index.mdat!.end,
          `unexpected box order for ${variant}`
        );
        t.diagnostic(
          `${variant}: ${index.keyframes.length} keyframes, max PTS error ${(
            maxError * 1000
          ).toFixed(6)} ms, ${index.stats.requests} requests/${index.stats.rangeRequests} Range, ` +
            `${index.stats.bytes}/${server.size} bytes, ${segments.segments.length} segments`
        );
      });
    });
  }

  it('reads a moov box with a 64-bit largesize header', async (t) => {
    await withServer(files.largeBox, false, async (server) => {
      const index = await extractMp4Index(server.url);
      const maxError = assertMatchesProbe(index, probes.largeBox);
      assertSegmentPlan(index, probes.largeBox);
      assertNoMdatPayloadReads(server, index);
      assert.equal(index.moov.payloadStart - index.moov.start, 16);
      t.diagnostic(
        `largesize: ${index.keyframes.length} keyframes, max PTS error ${(
          maxError * 1000
        ).toFixed(6)} ms, ${index.stats.bytes}/${server.size} bytes`
      );
    });
  });

  it('reads signed ctts v1 offsets from B-frames', async (t) => {
    await withServer(files.cttsV1, false, async (server) => {
      const index = await extractMp4Index(server.url);
      const maxError = assertMatchesProbe(index, probes.cttsV1);
      assertSegmentPlan(index, probes.cttsV1);
      assertNoMdatPayloadReads(server, index);
      t.diagnostic(
        `ctts v1: ${index.keyframes.length} keyframes, max PTS error ${(
          maxError * 1000
        ).toFixed(6)} ms`
      );
    });
  });

  it('rejects a 200 response without downloading its body', async () => {
    await withServer(files.faststart, true, async (server) => {
      const stats = newStats();
      await assert.rejects(
        extractMp4Index(server.url, { stats }),
        /range read returned 200, expected 206/
      );
      assert.equal(stats.requests, 2);
      assert.equal(stats.rangeRequests, 1);
      assert.equal(stats.bytes, 0, 'parser consumed the 200 body');
      assert.ok(
        server.stats.requests.every(
          (request) =>
            request.method === 'HEAD' || (request.method === 'GET' && request.status === 200)
        ),
        'parser fell back to a different request shape'
      );
    });
  });

  it('honours the caller abort signal before issuing HTTP requests', async () => {
    await withServer(files.faststart, false, async (server) => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        extractMp4Index(server.url, { signal: controller.signal }),
        /abort/i
      );
      assert.equal(server.stats.requests.length, 0);
    });
  });

  it('rejects invalid, missing and unsupported boxes without sequential fallback', async () => {
    const cases: [string, string, RegExp][] = [
      ['invalid top-level box', files.invalidBox, /smaller than its header/],
      ['missing moov', files.missingMoov, /moov box is missing/],
      ['missing stss', files.missingStss, /stss box is missing/],
      ['unsupported elst', files.unsupportedElst, /unsupported elst/],
    ];
    for (const [name, file, expected] of cases) {
      await withServer(file, false, async (server) => {
        await assert.rejects(extractMp4Index(server.url), expected, name);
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

describe('makeSegments', () => {
  it('keeps keyframe-aligned cuts at the 5 s target', () => {
    const plan = makeSegments([0, 1, 5.01, 10, 12, 24], 24, TARGET);
    assert.deepEqual(plan.cuts, [0, 5.01, 12, 24]);
    assert.deepEqual(
      plan.segments.map((segment) => [segment.start, segment.end]),
      [
        [0, 5.01],
        [5.01, 12],
        [12, 24],
      ]
    );
    assert.deepEqual(
      plan.segments.map((segment) => segment.index),
      [0, 1, 2]
    );
  });

  it('cuts a shorter first segment at the first keyframe >= firstTarget', () => {
    const plan = makeSegments([0, 1, 2.002, 3.003, 7.007, 12.012, 17.017], 17.017, 5, 2);
    assert.deepEqual(
      plan.segments.map((segment) => [segment.start, segment.end]),
      [
        [0, 2.002],
        [2.002, 7.007],
        [7.007, 12.012],
        [12.012, 17.017],
      ]
    );
    // Without a first-target override the opening segment keeps the 5 s cadence.
    const legacy = makeSegments([0, 1, 2.002, 3.003, 7.007, 12.012, 17.017], 17.017, 5);
    assert.deepEqual(legacy.segments[0], { index: 0, start: 0, end: 7.007 });
    assert.throws(() => makeSegments([0, 1], 1, 5, 0), /firstTarget must be positive/);
  });

  it('rejects an MP4 with more than 512 top-level free boxes before moov', async () => {
    const freeBox = Buffer.from([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]); // size 8, 'free'
    const file = join(dir!, 'many-free.mp4');
    writeFileSync(file, Buffer.concat(Array.from({ length: 515 }, () => freeBox)));
    await withServer(file, false, async (server) => {
      await assert.rejects(
        extractMp4Index(server.url),
        /exceeds 512 top-level boxes/i
      );
    });
  });
});
