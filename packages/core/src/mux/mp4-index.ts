const MAX_ATOM_PAYLOAD = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/** A top-level or nested ISO BMFF box, with absolute byte offsets. */
export interface Mp4Box {
  type: string;
  start: number;
  end: number;
  payloadStart: number;
  payloadEnd: number;
}

/** One half-open byte range requested from the origin. */
export interface Mp4IndexRead {
  start: number;
  end: number;
}

/** Counters for a single index extraction; pass a fresh object per file. */
export interface Mp4IndexReadStats {
  requests: number;
  rangeRequests: number;
  bytes: number;
  size: number;
  reads: Mp4IndexRead[];
}

export interface Mp4IndexOptions {
  /** Per-request timeout. Defaults to 30 s. */
  timeoutMs?: number;
  /** Mutated in place; defaults to a fresh counter set. */
  stats?: Mp4IndexReadStats;
  /** Optional pre-fetched prefix from offset 0 and total size to skip HEAD/initial reads. */
  initialHead?: Buffer;
  fileSize?: number;
  /** Optional read-ahead window for non-MP4 callers (e.g. MKV header walks). */
  readAheadBytes?: number;
  /** Optional caller abort signal cancelling in-flight HEAD/Range fetches. */
  signal?: AbortSignal;
  /** Optional sink receiving each fetched range chunk so callers can seed a cache. */
  onChunk?: (start: number, data: Buffer) => void;
}

export interface Mp4IndexResult {
  size: number;
  duration: number;
  timescale: number;
  /** Presentation times in seconds, ascending and unique. */
  keyframes: number[];
  /** 1-based sync sample numbers, in the same order as `keyframes`. */
  syncSamples: number[];
  moov: Mp4Box;
  mdat: Mp4Box | null;
  stats: Mp4IndexReadStats;
}

export interface Mp4Segment {
  index: number;
  start: number;
  end: number;
}

export interface Mp4SegmentPlan {
  cuts: number[];
  segments: Mp4Segment[];
}

interface BoxTableEntry {
  sampleCount: bigint;
  value: bigint;
}

interface SttsTable {
  entries: BoxTableEntry[];
  total: bigint;
}

export class RangeReader {
  private fileSize = 0;
  private mdatPayload: Mp4IndexRead | null = null;
  private readonly chunks: { start: number; data: Buffer }[] = [];
  private readonly readAheadBytes: number;
  private readonly signal?: AbortSignal;
  private readonly onChunk?: (start: number, data: Buffer) => void;

  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly stats: Mp4IndexReadStats,
    options?: {
      initialHead?: Buffer;
      fileSize?: number;
      readAheadBytes?: number;
      signal?: AbortSignal;
      onChunk?: (start: number, data: Buffer) => void;
    }
  ) {
    this.readAheadBytes = options?.readAheadBytes ?? 0;
    this.signal = options?.signal;
    this.onChunk = options?.onChunk;
    if (
      options?.initialHead &&
      options.fileSize !== undefined &&
      Number.isSafeInteger(options.fileSize) &&
      options.fileSize > 0
    ) {
      this.fileSize = options.fileSize;
      this.stats.size = options.fileSize;
      this.chunks.push({ start: 0, data: options.initialHead });
      this.onChunk?.(0, options.initialHead);
    }
  }

  private requestSignal(): AbortSignal {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
  }

  get size(): number {
    return this.fileSize;
  }

  async head(): Promise<void> {
    if (this.fileSize > 0) return;
    this.stats.requests++;
    const response = await fetch(this.url, {
      method: 'HEAD',
      signal: this.requestSignal(),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HEAD failed (${response.status})`);
    }
    if (!/bytes/i.test(response.headers.get('accept-ranges') ?? '')) {
      throw new Error('origin does not advertise Accept-Ranges: bytes');
    }
    const size = Number(response.headers.get('content-length'));
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new Error('HEAD returned no valid Content-Length');
    }
    this.fileSize = size;
    this.stats.size = size;
  }

  async read(start: number, end: number): Promise<Buffer> {
    if (!Number.isSafeInteger(start) || start < 0 || start >= this.fileSize) {
      throw new Error(`invalid range start: ${start}`);
    }
    if (!Number.isSafeInteger(end) || end < start || end >= this.fileSize) {
      throw new Error(`invalid range end: ${end}`);
    }
    const length = end - start + 1;
    if (length > MAX_ATOM_PAYLOAD) {
      throw new Error(`range ${start}-${end} exceeds 32 MiB`);
    }
    if (
      this.mdatPayload &&
      end >= this.mdatPayload.start &&
      start < this.mdatPayload.end
    ) {
      throw new Error(`range ${start}-${end} intersects the mdat payload`);
    }

    for (const chunk of this.chunks) {
      if (start >= chunk.start && end < chunk.start + chunk.data.length) {
        return chunk.data.subarray(start - chunk.start, end - chunk.start + 1);
      }
    }

    const fetchEnd =
      this.readAheadBytes > 0 && !this.mdatPayload && length < this.readAheadBytes
        ? Math.min(this.fileSize - 1, start + this.readAheadBytes - 1)
        : end;
    const fetchLength = fetchEnd - start + 1;

    this.stats.requests++;
    this.stats.rangeRequests++;
    this.stats.reads.push({ start, end: fetchEnd });
    const response = await fetch(this.url, {
      method: 'GET',
      headers: { Range: `bytes=${start}-${fetchEnd}` },
      signal: this.requestSignal(),
    });
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`range read returned ${response.status}, expected 206`);
    }
    const contentRange = `bytes ${start}-${fetchEnd}/${this.fileSize}`;
    if (response.headers.get('content-range') !== contentRange) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`invalid Content-Range: ${response.headers.get('content-range')}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length !== fetchLength) {
      throw new Error(`range ${start}-${fetchEnd} returned ${buffer.length} bytes`);
    }
    this.stats.bytes += buffer.length;
    this.onChunk?.(start, buffer);
    if (this.readAheadBytes > 0 && !this.mdatPayload) {
      this.chunks.push({ start, data: buffer });
      if (this.chunks.length > 4) this.chunks.shift();
    }
    return fetchEnd === end ? buffer : buffer.subarray(0, length);
  }

  async header(offset: number): Promise<Mp4Box> {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= this.fileSize) {
      throw new Error(`invalid box offset: ${offset}`);
    }
    const first = await this.read(offset, Math.min(offset + 7, this.fileSize - 1));
    if (first.length < 8) throw new Error('box header is truncated');
    const size32 = first.readUInt32BE(0);
    const type = first.toString('latin1', 4, 8);
    let headerSize = 8;
    let size: number;
    if (size32 === 1) {
      const second = await this.read(
        offset + 8,
        Math.min(offset + 15, this.fileSize - 1)
      );
      if (second.length < 8) throw new Error(`${type} largesize is truncated`);
      size = safeNumber(second.readBigUInt64BE(0), `${type} largesize`);
      headerSize = 16;
    } else if (size32 === 0) {
      size = this.fileSize - offset;
    } else {
      size = size32;
    }
    if (size < headerSize) {
      throw new Error(`box ${type} size ${size} is smaller than its header`);
    }
    if (offset + size > this.fileSize) {
      throw new Error(`box ${type} extends past the file`);
    }
    return {
      type,
      start: offset,
      end: offset + size,
      payloadStart: offset + headerSize,
      payloadEnd: offset + size,
    };
  }

  setMdatPayload(mdat: Mp4Box): void {
    this.mdatPayload = { start: mdat.payloadStart, end: mdat.payloadEnd };
  }
}

function newStats(): Mp4IndexReadStats {
  return { requests: 0, rangeRequests: 0, bytes: 0, size: 0, reads: [] };
}

function safeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} exceeds the safe integer range`);
  }
  return Number(value);
}

function parseBoxes(
  buffer: Buffer,
  start: number,
  end: number,
  label: string
): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset < end) {
    if (end - offset < 8) throw new Error(`${label} box is truncated at ${offset}`);
    const size32 = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    let headerSize = 8;
    let size: number;
    if (size32 === 1) {
      if (end - offset < 16) {
        throw new Error(`${label} ${type} largesize is truncated`);
      }
      size = safeNumber(
        buffer.readBigUInt64BE(offset + 8),
        `${label} ${type} largesize`
      );
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - offset;
    } else {
      size = size32;
    }
    if (size < headerSize) {
      throw new Error(`${label} ${type} size ${size} is smaller than its header`);
    }
    if (offset + size > end) {
      throw new Error(`${label} ${type} extends past its container`);
    }
    boxes.push({
      type,
      start: offset,
      end: offset + size,
      payloadStart: offset + headerSize,
      payloadEnd: offset + size,
    });
    offset += size;
  }
  return boxes;
}

function children(buffer: Buffer, box: Mp4Box): Mp4Box[] {
  return parseBoxes(buffer, box.payloadStart, box.payloadEnd, box.type);
}

function one(buffer: Buffer, parent: Mp4Box, type: string): Mp4Box {
  const matches = children(buffer, parent).filter((box) => box.type === type);
  if (matches.length !== 1) {
    throw new Error(`${parent.type} must contain exactly one ${type}`);
  }
  return matches[0];
}

function payload(buffer: Buffer, box: Mp4Box): Buffer {
  return buffer.subarray(box.payloadStart, box.payloadEnd);
}

function fullBoxVersion(buffer: Buffer, box: Mp4Box): number {
  if (box.payloadEnd - box.payloadStart < 4) {
    throw new Error(`${box.type} has no version/flags`);
  }
  return buffer[box.payloadStart];
}

function parseMdhd(buffer: Buffer, box: Mp4Box): { timescale: number; duration: bigint } {
  const version = fullBoxVersion(buffer, box);
  const data = payload(buffer, box);
  let timescale: number;
  let duration: bigint;
  if (version === 0) {
    if (data.length < 20) throw new Error('mdhd v0 is truncated');
    timescale = data.readUInt32BE(12);
    duration = BigInt(data.readUInt32BE(16));
  } else if (version === 1) {
    if (data.length < 32) throw new Error('mdhd v1 is truncated');
    timescale = data.readUInt32BE(20);
    duration = data.readBigUInt64BE(24);
  } else {
    throw new Error(`unsupported mdhd version ${version}`);
  }
  if (timescale <= 0) throw new Error('invalid mdhd timescale');
  if (duration <= 0n) throw new Error('invalid mdhd duration');
  return { timescale, duration };
}

/**
 * shortcut: only a single edit with rate 1 and no empty edit is supported;
 * other edit lists change presentation time in ways this index cannot infer.
 */
function parseEditOffset(buffer: Buffer, trak: Mp4Box): bigint {
  const edts = children(buffer, trak).find((box) => box.type === 'edts');
  if (!edts) return 0n;
  const elst = one(buffer, edts, 'elst');
  const version = fullBoxVersion(buffer, elst);
  if (version !== 0 && version !== 1) {
    throw new Error(`unsupported elst version ${version}`);
  }
  const data = payload(buffer, elst);
  if (data.length < 8) throw new Error('elst is truncated');
  const entrySize = version === 0 ? 12 : 20;
  const count = data.readUInt32BE(4);
  if (data.length !== 8 + count * entrySize) {
    throw new Error('elst entry count and size disagree');
  }
  if (count !== 1) {
    throw new Error(`unsupported elst: expected exactly one edit, got ${count}`);
  }
  const mediaTime =
    version === 0
      ? BigInt(data.readInt32BE(12))
      : data.readBigInt64BE(16);
  const rate = version === 0 ? data.readInt16BE(16) : data.readInt16BE(24);
  const fraction = version === 0 ? data.readInt16BE(18) : data.readInt16BE(26);
  if (mediaTime < 0n) throw new Error('unsupported elst: empty edit');
  if (rate !== 1 || fraction !== 0) {
    throw new Error('unsupported elst: media rate must be 1');
  }
  return mediaTime;
}

function parseStts(buffer: Buffer, box: Mp4Box): SttsTable {
  if (fullBoxVersion(buffer, box) !== 0) {
    throw new Error('unsupported stts version');
  }
  const data = payload(buffer, box);
  if (data.length < 8) throw new Error('stts is truncated');
  const count = data.readUInt32BE(4);
  if (data.length !== 8 + count * 8) {
    throw new Error('stts entry count and size disagree');
  }
  const entries: BoxTableEntry[] = [];
  let total = 0n;
  for (let i = 0; i < count; i++) {
    const offset = 8 + i * 8;
    const sampleCount = data.readUInt32BE(offset);
    if (sampleCount === 0) throw new Error('stts has a zero sample count');
    entries.push({ sampleCount: BigInt(sampleCount), value: BigInt(data.readUInt32BE(offset + 4)) });
    total += BigInt(sampleCount);
  }
  if (total === 0n) throw new Error('stts has no samples');
  return { entries, total };
}

function parseCtts(
  buffer: Buffer,
  box: Mp4Box,
  totalSamples: bigint
): BoxTableEntry[] {
  const version = fullBoxVersion(buffer, box);
  if (version !== 0 && version !== 1) {
    throw new Error(`unsupported ctts version ${version}`);
  }
  const data = payload(buffer, box);
  if (data.length < 8) throw new Error('ctts is truncated');
  const count = data.readUInt32BE(4);
  if (data.length !== 8 + count * 8) {
    throw new Error('ctts entry count and size disagree');
  }
  const entries: BoxTableEntry[] = [];
  let total = 0n;
  for (let i = 0; i < count; i++) {
    const offset = 8 + i * 8;
    const sampleCount = data.readUInt32BE(offset);
    if (sampleCount === 0) throw new Error('ctts has a zero sample count');
    const value =
      version === 0
        ? BigInt(data.readUInt32BE(offset + 4))
        : BigInt(data.readInt32BE(offset + 4));
    entries.push({ sampleCount: BigInt(sampleCount), value });
    total += BigInt(sampleCount);
  }
  if (total !== totalSamples) {
    throw new Error('ctts does not cover exactly the stts samples');
  }
  return entries;
}

function parseStss(buffer: Buffer, box: Mp4Box, totalSamples: bigint): number[] {
  if (fullBoxVersion(buffer, box) !== 0) {
    throw new Error('unsupported stss version');
  }
  const data = payload(buffer, box);
  if (data.length < 8) throw new Error('stss is truncated');
  const count = data.readUInt32BE(4);
  if (data.length !== 8 + count * 4) {
    throw new Error('stss entry count and size disagree');
  }
  if (count === 0 || BigInt(count) > totalSamples) {
    throw new Error('stss has an invalid sync sample count');
  }
  const samples: number[] = [];
  let previous = 0;
  for (let i = 0; i < count; i++) {
    const sample = data.readUInt32BE(8 + i * 4);
    if (sample < 1 || BigInt(sample) > totalSamples) {
      throw new Error(`stss sample ${sample} is outside the stts table`);
    }
    if (sample <= previous) {
      throw new Error('stss samples are out of order or duplicated');
    }
    samples.push(sample);
    previous = sample;
  }
  return samples;
}

function valuesForSamples(table: BoxTableEntry[], samples: number[]): bigint[] {
  const result: bigint[] = [];
  let entryIndex = 0;
  let entryStart = 0n;
  for (const sample of samples) {
    const target = BigInt(sample - 1);
    while (
      entryIndex < table.length &&
      target >= entryStart + table[entryIndex].sampleCount
    ) {
      entryStart += table[entryIndex].sampleCount;
      entryIndex++;
    }
    if (entryIndex >= table.length) {
      throw new Error(`table does not cover sample ${sample}`);
    }
    result.push(table[entryIndex].value);
  }
  return result;
}

function dtsForSamples(stts: SttsTable, samples: number[]): bigint[] {
  const result: bigint[] = [];
  let entryIndex = 0;
  let entryStart = 0n;
  let elapsed = 0n;
  for (const sample of samples) {
    const target = BigInt(sample - 1);
    while (
      entryIndex < stts.entries.length &&
      target >= entryStart + stts.entries[entryIndex].sampleCount
    ) {
      const entry = stts.entries[entryIndex];
      elapsed += entry.sampleCount * entry.value;
      entryStart += entry.sampleCount;
      entryIndex++;
    }
    if (entryIndex >= stts.entries.length) {
      throw new Error(`stts does not cover sample ${sample}`);
    }
    result.push(elapsed + (target - entryStart) * stts.entries[entryIndex].value);
  }
  return result;
}

async function findMoov(
  reader: RangeReader
): Promise<{ moov: Mp4Box; mdat: Mp4Box | null }> {
  let moov: Mp4Box | null = null;
  let mdat: Mp4Box | null = null;
  let cursor = 0;
  const MAX_TOP_LEVEL_BOXES = 512;
  let boxCount = 0;
  while (cursor < reader.size) {
    if (++boxCount > MAX_TOP_LEVEL_BOXES) {
      throw new Error(`MP4 exceeds ${MAX_TOP_LEVEL_BOXES} top-level boxes before moov`);
    }
    const box = await reader.header(cursor);
    if (box.end <= cursor) throw new Error('top-level box made no progress');
    if (box.type === 'moov') {
      if (moov) throw new Error('more than one moov box');
      moov = box;
    } else if (box.type === 'mdat' && !mdat) {
      // Tolerate multi-mdat MP4s (e.g. fragmented/appended muxes); keep the first mdat.
      mdat = box;
    }
    if (moov && mdat) break;
    cursor = box.end;
  }
  if (!moov) throw new Error('moov box is missing; sequential fallback is not allowed');
  return { moov, mdat };
}

function rangesTouchingMdat(
  reads: Mp4IndexRead[],
  mdat: Mp4Box | null
): Mp4IndexRead[] {
  if (!mdat) return [];
  return reads.filter(
    (read) => read.end >= mdat.payloadStart && read.start < mdat.payloadEnd
  );
}

function assertMoovSize(moov: Mp4Box): void {
  if (moov.payloadEnd <= moov.payloadStart) throw new Error('moov box is empty');
  if (moov.payloadEnd - moov.payloadStart > MAX_ATOM_PAYLOAD) {
    throw new Error('moov payload exceeds 32 MiB');
  }
}

/**
 * Build contiguous cut points and segments from ascending keyframe times.
 * `firstTarget` lets the opening segment be shorter (e.g. 2s) so playback
 * starts after fewer bytes while later segments keep the `target` cadence.
 */
export function makeSegments(
  keyframes: number[],
  duration: number,
  target = 5,
  firstTarget = target
): Mp4SegmentPlan {
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('duration must be positive');
  }
  if (!Number.isFinite(target) || target <= 0) {
    throw new Error('target must be positive');
  }
  if (!Number.isFinite(firstTarget) || firstTarget <= 0) {
    throw new Error('firstTarget must be positive');
  }
  const cuts = [0];
  while (cuts[cuts.length - 1] < duration) {
    const last = cuts[cuts.length - 1];
    const step = cuts.length === 1 ? firstTarget : target;
    const next = keyframes.find(
      (time) => time >= last + step - 1e-6 && time < duration
    );
    if (next === undefined) break;
    cuts.push(next);
  }
  cuts.push(duration);
  return {
    cuts,
    segments: cuts.slice(0, -1).map((start, index) => ({
      index,
      start,
      end: cuts[index + 1],
    })),
  };
}

/**
 * Reads only MP4 metadata over HEAD + HTTP Range 206. Never reads the mdat
 * payload and never falls back to a sequential scan.
 */
export async function extractMp4Index(
  url: string,
  options: Mp4IndexOptions = {}
): Promise<Mp4IndexResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stats = options.stats ?? newStats();
  const reader = new RangeReader(url, timeoutMs, stats, {
    initialHead: options.initialHead,
    fileSize: options.fileSize,
    readAheadBytes: options.readAheadBytes,
    signal: options.signal,
    onChunk: options.onChunk,
  });
  await reader.head();

  const { moov, mdat } = await findMoov(reader);
  assertMoovSize(moov);
  if (mdat) reader.setMdatPayload(mdat);
  if (rangesTouchingMdat(stats.reads, mdat).length > 0) {
    throw new Error('a previous range intersected the mdat payload');
  }

  const moovData = await reader.read(moov.payloadStart, moov.payloadEnd - 1);
  const traks = parseBoxes(moovData, 0, moovData.length, 'moov').filter(
    (box) => box.type === 'trak'
  );
  const videoTraks = traks.filter((trak) => {
    const mdia = one(moovData, trak, 'mdia');
    const hdlr = one(moovData, mdia, 'hdlr');
    if (hdlr.payloadEnd - hdlr.payloadStart < 12) {
      throw new Error('hdlr is truncated');
    }
    return (
      moovData.toString('latin1', hdlr.payloadStart + 8, hdlr.payloadStart + 12) ===
      'vide'
    );
  });
  if (videoTraks.length !== 1) {
    throw new Error(`expected exactly one video trak, got ${videoTraks.length}`);
  }

  const trak = videoTraks[0];
  const editOffset = parseEditOffset(moovData, trak);
  const mdia = one(moovData, trak, 'mdia');
  const mdhd = parseMdhd(moovData, one(moovData, mdia, 'mdhd'));
  const minf = one(moovData, mdia, 'minf');
  const stbl = one(moovData, minf, 'stbl');
  const stblChildren = children(moovData, stbl);
  const sttsBox = stblChildren.find((box) => box.type === 'stts');
  const stssBox = stblChildren.find((box) => box.type === 'stss');
  const cttsBox = stblChildren.find((box) => box.type === 'ctts');
  if (!sttsBox) throw new Error('stts box is missing');
  if (!stssBox) throw new Error('stss box is missing');

  const stts = parseStts(moovData, sttsBox);
  const ctts = cttsBox ? parseCtts(moovData, cttsBox, stts.total) : null;
  const syncSamples = parseStss(moovData, stssBox, stts.total);
  const dts = dtsForSamples(stts, syncSamples);
  const compositionOffsets = ctts
    ? valuesForSamples(ctts, syncSamples)
    : syncSamples.map(() => 0n);

  const times: number[] = [];
  for (let i = 0; i < syncSamples.length; i++) {
    // stts+ctts is media time; the supported elst edit shifts it to the
    // presentation timeline that ffprobe reports. Clamp pre-roll sync samples
    // before the edit start to 0 (matching ffmpeg's 0-origin presentation timeline).
    const rawPts = dts[i] + compositionOffsets[i] - editOffset;
    const pts = rawPts < 0n ? 0n : rawPts;
    if (pts > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('PTS exceeds the safe integer range');
    }
    times.push(Number((Number(pts) / mdhd.timescale).toFixed(6)));
  }
  times.sort((a, b) => a - b);
  const keyframes = times.filter(
    (time, index) => index === 0 || time !== times[index - 1]
  );
  if (keyframes.length === 0) throw new Error('index has no keyframes');
  for (let i = 1; i < keyframes.length; i++) {
    if (keyframes[i] <= keyframes[i - 1]) {
      throw new Error('keyframes are not ascending');
    }
  }

  const duration = Number(mdhd.duration) / mdhd.timescale;
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('invalid duration');
  }
  if (rangesTouchingMdat(stats.reads, mdat).length > 0) {
    throw new Error('a range intersected the mdat payload');
  }

  return {
    size: reader.size,
    duration,
    timescale: mdhd.timescale,
    keyframes,
    syncSamples,
    moov,
    mdat,
    stats,
  };
}
