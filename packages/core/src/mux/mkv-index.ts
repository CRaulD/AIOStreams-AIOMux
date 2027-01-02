import { RangeReader } from './mp4-index.js';
import type {
  Mp4IndexOptions,
  Mp4IndexReadStats,
  Mp4IndexResult,
} from './mp4-index.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const EBML_MAGIC = 0x1a45dfa3;
const DEFAULT_TIMESTAMP_SCALE = 1_000_000;
const KEYFRAME_TOLERANCE = 0.001;

const ID = {
  SEGMENT: 0x18538067,
  SEEK_HEAD: 0x114d9b74,
  SEEK: 0x4dbb,
  SEEK_ID: 0x53ab,
  SEEK_POSITION: 0x53ac,
  INFO: 0x1549a966,
  TIMESTAMP_SCALE: 0x2ad7b1,
  DURATION: 0x4489,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_TYPE: 0x83,
  CODEC_ID: 0x86,
  LANGUAGE: 0x22b59c,
  LANGUAGE_BCP47: 0x22b59d,
  NAME: 0x536e,
  FLAG_DEFAULT: 0x88,
  FLAG_FORCED: 0x55aa,
  FLAG_ORIGINAL: 0x55ae,
  FLAG_COMMENTARY: 0x55af,
  AUDIO: 0xe1,
  CHANNELS: 0x9f,
  CUES: 0x1c53bb6b,
  CUE_POINT: 0xbb,
  CUE_TIME: 0xb3,
  CUE_TRACK_POSITIONS: 0xb7,
  CUE_TRACK: 0xf7,
  CUE_CLUSTER_POSITION: 0xf1,
  CLUSTER: 0x1f43b675,
} as const;

/** One audio TrackEntry from the Tracks element (Matroska metadata only). */
export interface MkvAudioTrack {
  type: 'audio';
  /** 0-based ordinal among all TrackEntry elements (ffprobe stream index order). */
  index: number;
  codec?: string;
  language?: string;
  title?: string;
  channels: number;
  default: boolean;
  forced: boolean;
  original: boolean;
  commentary: boolean;
}

export interface MkvIndexResult
  extends Omit<Mp4IndexResult, 'moov' | 'mdat' | 'syncSamples'> {
  /** Nanoseconds per Matroska tick. */
  timestampScale: number;
  /** Absolute byte offsets of the Segment data and its end. */
  segmentDataStart: number;
  segmentEnd: number;
  /** Matroska TrackNumber of the first TrackType=1 entry (ffmpeg `0:v:0`). */
  videoTrack: number;
  /** Audio tracks in container order, sufficient to seed sync snapshots. */
  audioTracks: MkvAudioTrack[];
  stats: Mp4IndexReadStats & { bytesRead: number };
}

interface EbmlHeader {
  id: number;
  size: number | null;
  dataStart: number;
  end: number | null;
}

interface EbmlElement {
  id: number;
  data: Buffer;
}

interface LoadedElement {
  header: EbmlHeader & { size: number; end: number };
  data: Buffer;
}

function hex(id: number): string {
  return `0x${id.toString(16)}`;
}

function safeNumber(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} exceeds the safe integer range`);
  }
  return Number(value);
}

function vint(
  buffer: Buffer,
  offset: number,
  keepMarker: boolean
): { value: bigint; length: number; unknown: boolean } {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= buffer.length) {
    throw new Error('EBML VINT is outside the element');
  }
  let length = 1;
  while (length <= 8 && (buffer[offset] & (0x80 >>> (length - 1))) === 0) {
    length++;
  }
  if (length > 8 || buffer[offset] === 0) {
    throw new Error('invalid EBML VINT');
  }
  if (offset + length > buffer.length) {
    throw new Error('truncated EBML VINT');
  }
  let value = BigInt(
    keepMarker ? buffer[offset] : buffer[offset] & (0xff >>> length)
  );
  for (let i = 1; i < length; i++) {
    value = value * 256n + BigInt(buffer[offset + i]);
  }
  const unknown = !keepMarker && value === (1n << BigInt(7 * length)) - 1n;
  return { value, length, unknown };
}

function parseHeader(buffer: Buffer, offset: number): EbmlHeader {
  const id = vint(buffer, offset, true);
  const size = vint(buffer, offset + id.length, false);
  const idValue = safeNumber(id.value, 'EBML ID');
  const byteLength = size.unknown
    ? null
    : safeNumber(size.value, `EBML size for ${hex(idValue)}`);
  return {
    id: idValue,
    size: byteLength,
    dataStart: offset + id.length + size.length,
    end: byteLength === null ? null : offset + id.length + size.length + byteLength,
  };
}

async function readHeader(reader: RangeReader, position: number): Promise<EbmlHeader> {
  // An EBML ID and size use at most 16 bytes together.
  const buffer = await reader.read(position, Math.min(position + 15, reader.size - 1));
  const header = parseHeader(buffer, 0);
  return {
    id: header.id,
    size: header.size,
    dataStart: position + header.dataStart,
    end: header.end === null ? null : position + header.end,
  };
}

async function readElement(
  reader: RangeReader,
  position: number,
  expectedId: number,
  knownHeader?: EbmlHeader
): Promise<LoadedElement> {
  const header = knownHeader ?? (await readHeader(reader, position));
  if (header.id !== expectedId) {
    throw new Error(
      `expected element ${hex(expectedId)} at ${position}, found ${hex(header.id)}`
    );
  }
  if (header.size === null || header.end === null) {
    throw new Error(`element ${hex(expectedId)} has an unsupported unknown size`);
  }
  if (header.end > reader.size) {
    throw new Error(`element ${hex(expectedId)} extends past the file`);
  }
  const resolved = header as EbmlHeader & { size: number; end: number };
  if (resolved.end === resolved.dataStart) return { header: resolved, data: Buffer.alloc(0) };
  return {
    header: resolved,
    data: await reader.read(resolved.dataStart, resolved.end - 1),
  };
}

function children(data: Buffer): EbmlElement[] {
  const result: EbmlElement[] = [];
  let offset = 0;
  while (offset < data.length) {
    const header = parseHeader(data, offset);
    if (header.size === null || header.end === null) {
      throw new Error(`element ${hex(header.id)} has an unsupported unknown size`);
    }
    if (header.end <= offset) {
      throw new Error(`element ${hex(header.id)} made no progress`);
    }
    if (header.end > data.length) {
      throw new Error(`element ${hex(header.id)} extends past its container`);
    }
    result.push({ id: header.id, data: data.subarray(header.dataStart, header.end) });
    offset = header.end;
  }
  return result;
}

function uint(data: Buffer, label: string): number {
  // RFC 8794 §7.2: a 0-octet unsigned integer represents 0 (common for CueTime/SeekPosition = 0).
  if (data.length === 0) return 0;
  if (data.length > 8) {
    throw new Error(`${label} is not a 0-8 byte unsigned integer`);
  }
  let value = 0n;
  for (const byte of data) value = value * 256n + BigInt(byte);
  return safeNumber(value, label);
}

function float(data: Buffer, label: string): number {
  if (data.length === 4) return data.readFloatBE(0);
  if (data.length === 8) return data.readDoubleBE(0);
  throw new Error(`${label} is not a 4 or 8 byte float`);
}

function parseSeekHead(data: Buffer): {
  positions: Map<number, number>;
  chainedSeekHeads: number[];
} {
  const positions = new Map<number, number>();
  const chainedSeekHeads: number[] = [];
  for (const seek of children(data)) {
    if (seek.id !== ID.SEEK) continue;
    let target: number | undefined;
    let position: number | undefined;
    for (const field of children(seek.data)) {
      if (field.id === ID.SEEK_ID) {
        target = uint(field.data, 'SeekID');
      } else if (field.id === ID.SEEK_POSITION) {
        position = uint(field.data, 'SeekPosition');
      }
    }
    if (target !== undefined && position !== undefined) {
      if (target === ID.SEEK_HEAD) {
        chainedSeekHeads.push(position);
      } else if (!positions.has(target)) {
        positions.set(target, position);
      }
    }
  }
  return { positions, chainedSeekHeads };
}

function parseInfo(data: Buffer): { timestampScale: number; duration: number } {
  const fields = children(data);
  const scale = fields.find((field) => field.id === ID.TIMESTAMP_SCALE);
  const timestampScale = scale
    ? uint(scale.data, 'Info/TimestampScale')
    : DEFAULT_TIMESTAMP_SCALE;
  if (timestampScale <= 0) throw new Error('invalid Info/TimestampScale');
  const durationField = fields.find((field) => field.id === ID.DURATION);
  if (!durationField) throw new Error('Info/Duration is missing');
  const ticks = float(durationField.data, 'Info/Duration');
  const duration = (ticks * timestampScale) / 1e9;
  if (!Number.isFinite(ticks) || ticks <= 0 || !Number.isFinite(duration) || duration <= 0) {
    throw new Error('invalid Info/Duration');
  }
  return { timestampScale, duration };
}

function textField(data: Buffer): string | undefined {
  const value = data.toString('utf8').replace(/\0+$/g, '').trim();
  return value.length > 0 ? value : undefined;
}

function parseTracks(data: Buffer): {
  videoTrack: number;
  audioTracks: MkvAudioTrack[];
} {
  let videoTrack: number | undefined;
  const audioTracks: MkvAudioTrack[] = [];
  let ordinal = 0;
  for (const entry of children(data)) {
    if (entry.id !== ID.TRACK_ENTRY) continue;
    const index = ordinal++;
    const fields = children(entry.data);
    const type = fields.find((field) => field.id === ID.TRACK_TYPE);
    if (!type) continue;
    const trackType = uint(type.data, 'TrackType');
    if (trackType === 1) {
      if (videoTrack !== undefined) continue;
      const number = fields.find((field) => field.id === ID.TRACK_NUMBER);
      if (!number) throw new Error('video TrackEntry has no TrackNumber');
      videoTrack = uint(number.data, 'TrackNumber');
      continue;
    }
    if (trackType !== 2) continue;
    const field = (id: number) => fields.find((item) => item.id === id);
    const flag = (id: number, fallback: boolean): boolean => {
      const item = field(id);
      return item ? uint(item.data, `Track flag ${hex(id)}`) !== 0 : fallback;
    };
    const bcp47Field = field(ID.LANGUAGE_BCP47);
    const legacyLanguageField = field(ID.LANGUAGE);
    const rawLanguage =
      (bcp47Field ? textField(bcp47Field.data) : undefined) ??
      (legacyLanguageField ? textField(legacyLanguageField.data) : undefined);
    const hasLanguageField =
      bcp47Field !== undefined || legacyLanguageField !== undefined;
    // Match ffprobe/fast-probe: absent Language defaults to "eng", explicit
    // "und" or an empty value yields no language tag; empty BCP47 falls back to Language.
    const language =
      rawLanguage !== undefined
        ? rawLanguage.toLowerCase() !== 'und'
          ? rawLanguage
          : undefined
        : hasLanguageField
          ? undefined
          : 'eng';
    const codecField = field(ID.CODEC_ID);
    const nameField = field(ID.NAME);
    const audio = field(ID.AUDIO);
    let channels = 1;
    if (audio) {
      const channelsField = children(audio.data).find(
        (item) => item.id === ID.CHANNELS
      );
      if (channelsField) channels = uint(channelsField.data, 'Channels');
    }
    audioTracks.push({
      type: 'audio',
      index,
      ...(codecField ? { codec: textField(codecField.data) } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(nameField ? { title: textField(nameField.data) } : {}),
      channels,
      default: flag(ID.FLAG_DEFAULT, true),
      forced: flag(ID.FLAG_FORCED, false),
      original: flag(ID.FLAG_ORIGINAL, false),
      commentary: flag(ID.FLAG_COMMENTARY, false),
    });
  }
  if (videoTrack === undefined) {
    throw new Error('no video track (TrackType=1) found');
  }
  return { videoTrack, audioTracks };
}

function parseCues(
  data: Buffer,
  videoTrack: number,
  timestampScale: number,
  segmentSize: number
): number[] {
  const times: number[] = [];
  for (const point of children(data)) {
    if (point.id !== ID.CUE_POINT) continue;
    const fields = children(point.data);
    const cueTime = fields.find((field) => field.id === ID.CUE_TIME);
    if (!cueTime) throw new Error('CuePoint has no CueTime');
    const ticks = uint(cueTime.data, 'CueTime');
    for (const field of fields) {
      if (field.id !== ID.CUE_TRACK_POSITIONS) continue;
      const positions = children(field.data);
      const track = positions.find((item) => item.id === ID.CUE_TRACK);
      const cluster = positions.find(
        (item) => item.id === ID.CUE_CLUSTER_POSITION
      );
      if (!track || !cluster) {
        throw new Error('CueTrackPositions is incomplete');
      }
      if (uint(track.data, 'CueTrack') !== videoTrack) continue;
      if (uint(cluster.data, 'CueClusterPosition') >= segmentSize) {
        throw new Error('CueClusterPosition is outside the Segment');
      }
      times.push((ticks * timestampScale) / 1e9);
    }
  }
  if (times.length === 0) {
    throw new Error(`Cues has no positions for video track ${videoTrack}`);
  }
  times.sort((a, b) => a - b);
  const keyframes: number[] = [];
  for (const time of times) {
    if (!Number.isFinite(time) || time < 0) throw new Error('invalid CueTime');
    const previous = keyframes[keyframes.length - 1];
    if (previous === undefined) {
      keyframes.push(time);
    } else if (time > previous) {
      keyframes.push(time);
    } else if (time !== previous) {
      throw new Error('CueTimes are not ascending');
    }
  }
  return keyframes;
}

function newStats(): Mp4IndexReadStats {
  return { requests: 0, rangeRequests: 0, bytes: 0, size: 0, reads: [] };
}

/**
 * Reads only Matroska metadata over HEAD + strict HTTP Range 206. SeekHead,
 * Info, Tracks and Cues are mandatory: clusters are never scanned or fetched.
 */
export async function extractMkvIndex(
  url: string,
  options: Mp4IndexOptions = {}
): Promise<MkvIndexResult> {
  const stats = options.stats ?? newStats();
  const reader = new RangeReader(
    url,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    stats,
    {
      initialHead: options.initialHead,
      fileSize: options.fileSize,
      readAheadBytes: options.readAheadBytes ?? 0,
      signal: options.signal,
      onChunk: options.onChunk,
    }
  );
  await reader.head();

  const ebmlHeader = await readHeader(reader, 0);
  if (ebmlHeader.id !== EBML_MAGIC) throw new Error('invalid EBML magic');
  const ebml = await readElement(reader, 0, EBML_MAGIC, ebmlHeader);
  const segment = await readHeader(reader, ebml.header.end);
  if (segment.id !== ID.SEGMENT) {
    throw new Error('Segment is missing after the EBML header');
  }
  if (segment.end !== null && segment.end > reader.size) {
    throw new Error('Segment extends past the file');
  }
  const segmentDataStart = segment.dataStart;
  // An unknown Segment size is tolerated, but every nested element needs one.
  const segmentEnd = segment.end ?? reader.size;
  const segmentSize = segmentEnd - segmentDataStart;

  let seekHead: LoadedElement | null = null;
  let cursor = segmentDataStart;
  const MAX_TOP_LEVEL_ELEMENTS = 512;
  let topLevelCount = 0;
  while (cursor < segmentEnd) {
    if (++topLevelCount > MAX_TOP_LEVEL_ELEMENTS) {
      throw new Error(`Segment exceeds ${MAX_TOP_LEVEL_ELEMENTS} top-level elements before SeekHead`);
    }
    const header = await readHeader(reader, cursor);
    if (header.id === ID.SEEK_HEAD) {
      seekHead = await readElement(reader, cursor, ID.SEEK_HEAD);
      break;
    }
    if (header.id === ID.CLUSTER) {
      throw new Error(
        'SeekHead is missing before the first Cluster; Cues fallback is not supported'
      );
    }
    if (header.size === null || header.end === null) {
      throw new Error(`element ${hex(header.id)} has an unsupported unknown size`);
    }
    if (header.end <= cursor || header.end > segmentEnd) {
      throw new Error(`element ${hex(header.id)} has an invalid size`);
    }
    cursor = header.end;
  }
  if (!seekHead) throw new Error('SeekHead is missing; Cues fallback is not supported');

  const parsedPrimary = parseSeekHead(seekHead.data);
  const positions = parsedPrimary.positions;
  const visitedSeekHeads = new Set<number>([cursor - segmentDataStart]);
  const seekQueue = [...parsedPrimary.chainedSeekHeads];
  let hops = 0;
  while (
    seekQueue.length > 0 &&
    hops < 4 &&
    (!positions.has(ID.INFO) || !positions.has(ID.TRACKS) || !positions.has(ID.CUES))
  ) {
    const relPos = seekQueue.shift()!;
    if (visitedSeekHeads.has(relPos) || relPos < 0 || relPos >= segmentSize) {
      continue;
    }
    visitedSeekHeads.add(relPos);
    hops += 1;
    try {
      const secondary = await readElement(
        reader,
        segmentDataStart + relPos,
        ID.SEEK_HEAD
      );
      const parsed = parseSeekHead(secondary.data);
      for (const [id, pos] of parsed.positions) {
        if (!positions.has(id)) positions.set(id, pos);
      }
      for (const nextPos of parsed.chainedSeekHeads) {
        if (!visitedSeekHeads.has(nextPos)) seekQueue.push(nextPos);
      }
    } catch {
      // Ignore corrupt secondary SeekHead; required target check below handles missing tables.
    }
  }
  const targets: [number, string][] = [
    [ID.INFO, 'Info'],
    [ID.TRACKS, 'Tracks'],
    [ID.CUES, 'Cues'],
  ];
  for (const [id, name] of targets) {
    if (!positions.has(id)) throw new Error(`${name} is missing from SeekHead`);
  }
  const absolute = (id: number): number => {
    const position = positions.get(id)!;
    if (position >= segmentSize) {
      throw new Error(`invalid SeekPosition for ${hex(id)}`);
    }
    return segmentDataStart + position;
  };

  const info = parseInfo((await readElement(reader, absolute(ID.INFO), ID.INFO)).data);
  const { videoTrack, audioTracks } = parseTracks(
    (await readElement(reader, absolute(ID.TRACKS), ID.TRACKS)).data
  );
  const keyframes = parseCues(
    (await readElement(reader, absolute(ID.CUES), ID.CUES)).data,
    videoTrack,
    info.timestampScale,
    segmentSize
  );
  const lastKeyframe = keyframes[keyframes.length - 1]!;
  // Allow modest float32 / muxer duration skew on long MKVs (up to 2s) and clamp duration.
  const MAX_DURATION_SKEW_S = Math.max(KEYFRAME_TOLERANCE, 2.0);
  if (lastKeyframe > info.duration + MAX_DURATION_SKEW_S) {
    throw new Error('last keyframe is after Info/Duration');
  }
  const duration = Math.max(info.duration, lastKeyframe);

  return {
    size: reader.size,
    duration,
    timescale: 1e9 / info.timestampScale,
    timestampScale: info.timestampScale,
    keyframes,
    segmentDataStart,
    segmentEnd,
    videoTrack,
    audioTracks,
    stats: { ...stats, bytesRead: stats.bytes },
  };
}
