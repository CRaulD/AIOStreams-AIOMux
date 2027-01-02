import type { FileReader } from '../media-info/loopback.js';
import type { MediaInfoRecord, MediaTrack } from '../media-info/record.js';

const EBML_MAGIC = 0x1a45dfa3;
const DEFAULT_TIMESTAMP_SCALE = 1_000_000;
const FAST_PROBE_HEAD_BYTES = 256 * 1024;
const FAST_PROBE_MAX_MOOV_BYTES = 2 * 1024 * 1024;
const MAX_TEXT = 512;

const MP4_TOP_LEVEL_TYPES = new Set([
  'ftyp',
  'moov',
  'free',
  'wide',
  'skip',
  'mdat',
]);
const AC3_CHANNELS_BY_ACMOD = [2, 1, 2, 3, 3, 4, 4, 5] as const;

const ID = {
  SEGMENT: 0x18538067,
  INFO: 0x1549a966,
  TIMESTAMP_SCALE: 0x2ad7b1,
  DURATION: 0x4489,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_TYPE: 0x83,
  FLAG_DEFAULT: 0x88,
  FLAG_FORCED: 0x55aa,
  FLAG_HEARING_IMPAIRED: 0x55ab,
  FLAG_VISUAL_IMPAIRED: 0x55ac,
  FLAG_ORIGINAL: 0x55ae,
  FLAG_COMMENTARY: 0x55af,
  DEFAULT_DURATION: 0x23e383,
  NAME: 0x536e,
  LANGUAGE: 0x22b59c,
  LANGUAGE_BCP47: 0x22b59d,
  CODEC_ID: 0x86,
  VIDEO: 0xe0,
  PIXEL_WIDTH: 0xb0,
  PIXEL_HEIGHT: 0xba,
  AUDIO: 0xe1,
  SAMPLING_FREQUENCY: 0xb5,
  CHANNELS: 0x9f,
  CHAPTERS: 0x1043a770,
  CLUSTER: 0x1f43b675,
} as const;

interface EbmlHeader {
  id: number;
  size: number | null;
  dataStart: number;
  end: number | null;
}

export function fastProbeEnabled(): boolean {
  const value = process.env.AIOMUX_FAST_PROBE?.trim().toLowerCase();
  return value !== '0' && value !== 'false';
}

function readVint(
  buf: Buffer,
  offset: number,
  keepMarker: boolean
): { value: number; length: number; unknown: boolean } | null {
  if (offset < 0 || offset >= buf.length) return null;
  const first = buf[offset];
  let length = 1;
  while (length <= 8 && (first & (0x80 >>> (length - 1))) === 0) {
    length++;
  }
  if (length > 8 || first === 0 || offset + length > buf.length) return null;
  let value = BigInt(keepMarker ? first : first & (0xff >>> length));
  for (let i = 1; i < length; i++) {
    value = value * 256n + BigInt(buf[offset + i]);
  }
  const unknown = !keepMarker && value === (1n << BigInt(7 * length)) - 1n;
  if (!unknown && value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { value: unknown ? 0 : Number(value), length, unknown };
}

function readHeader(buf: Buffer, offset: number): EbmlHeader | null {
  const id = readVint(buf, offset, true);
  if (!id) return null;
  const size = readVint(buf, offset + id.length, false);
  if (!size) return null;
  const dataStart = offset + id.length + size.length;
  return {
    id: id.value,
    size: size.unknown ? null : size.value,
    dataStart,
    end: size.unknown ? null : dataStart + size.value,
  };
}

function readUInt(buf: Buffer, start: number, end: number): number | undefined {
  const len = end - start;
  if (len <= 0 || len > 8 || end > buf.length) return undefined;
  let value = 0n;
  for (let i = start; i < end; i++) {
    value = (value << 8n) | BigInt(buf[i]);
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(value);
}

function readFloat(buf: Buffer, start: number, end: number): number | undefined {
  const len = end - start;
  if (end > buf.length) return undefined;
  const value =
    len === 4
      ? buf.readFloatBE(start)
      : len === 8
        ? buf.readDoubleBE(start)
        : Number.NaN;
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readUtf8(buf: Buffer, start: number, end: number): string | undefined {
  if (start >= end || end > buf.length) return undefined;
  let trimmedEnd = end;
  while (trimmedEnd > start && buf[trimmedEnd - 1] === 0) trimmedEnd--;
  const value = buf.toString('utf8', start, trimmedEnd).trim();
  return value ? value.slice(0, MAX_TEXT) : undefined;
}

function mapVideoCodec(codecId?: string): string | undefined {
  if (!codecId) return undefined;
  if (codecId === 'V_MPEGH/ISO/HEVC') return 'hevc';
  if (codecId === 'V_MPEG4/ISO/AVC') return 'h264';
  if (codecId === 'V_AV1') return 'av1';
  if (codecId === 'V_VP9') return 'vp9';
  if (codecId === 'V_VP8') return 'vp8';
  if (codecId === 'V_MPEG2') return 'mpeg2video';
  if (codecId === 'V_MPEG1') return 'mpeg1video';
  return undefined;
}

function mapAudioCodec(codecId?: string): string | undefined {
  if (!codecId) return undefined;
  if (codecId === 'A_EAC3') return 'eac3';
  if (codecId === 'A_AC3') return 'ac3';
  if (codecId === 'A_AAC' || codecId.startsWith('A_AAC/')) return 'aac';
  if (codecId === 'A_TRUEHD') return 'truehd';
  if (codecId === 'A_DTS' || codecId.startsWith('A_DTS/')) return 'dts';
  if (codecId === 'A_OPUS') return 'opus';
  if (codecId === 'A_VORBIS') return 'vorbis';
  if (codecId === 'A_FLAC') return 'flac';
  if (codecId === 'A_MPEG/L3') return 'mp3';
  if (codecId === 'A_MPEG/L2') return 'mp2';
  return undefined;
}

function mapSubtitleCodec(codecId?: string): string | undefined {
  if (!codecId) return undefined;
  if (codecId === 'S_TEXT/UTF8') return 'subrip';
  if (codecId === 'S_TEXT/ASS' || codecId === 'S_TEXT/SSA') return 'ass';
  if (codecId === 'S_HDMV/PGS') return 'hdmv_pgs_subtitle';
  if (codecId === 'S_VOBSUB') return 'dvd_subtitle';
  if (codecId === 'S_TEXT/WEBVTT') return 'webvtt';
  return undefined;
}

function parseInfoElement(
  buf: Buffer,
  start: number,
  end: number
): { timestampScale: number; rawDuration?: number } | null {
  if (end > buf.length) return null;
  let timestampScale = DEFAULT_TIMESTAMP_SCALE;
  let rawDuration: number | undefined;
  let cursor = start;
  while (cursor < end) {
    const child = readHeader(buf, cursor);
    if (!child || child.end === null || child.end > end) return null;
    if (child.id === ID.TIMESTAMP_SCALE) {
      const parsed = readUInt(buf, child.dataStart, child.end);
      if (parsed && parsed > 0) timestampScale = parsed;
    } else if (child.id === ID.DURATION) {
      rawDuration = readFloat(buf, child.dataStart, child.end);
    }
    cursor = child.end;
  }
  return { timestampScale, rawDuration };
}

function parseTrackEntry(
  buf: Buffer,
  start: number,
  end: number,
  index: number
): MediaTrack | null | 'skip' {
  let trackType: number | undefined;
  let codecId: string | undefined;
  let language: string | undefined;
  let languageBcp47: string | undefined;
  let hasLanguage = false;
  let hasLanguageBcp47 = false;
  let title: string | undefined;
  let defaultDuration: number | undefined;
  let flagDefault: number | undefined;
  let flagForced: number | undefined;
  let flagHearingImpaired: number | undefined;
  let flagVisualImpaired: number | undefined;
  let flagOriginal: number | undefined;
  let flagCommentary: number | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let channels: number | undefined;
  let sampleRate: number | undefined;

  let cursor = start;
  while (cursor < end) {
    const child = readHeader(buf, cursor);
    if (!child || child.end === null || child.end > end) return null;
    switch (child.id) {
      case ID.TRACK_TYPE:
        trackType = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.CODEC_ID:
        codecId = readUtf8(buf, child.dataStart, child.end);
        break;
      case ID.LANGUAGE:
        hasLanguage = true;
        language = readUtf8(buf, child.dataStart, child.end);
        break;
      case ID.LANGUAGE_BCP47:
        hasLanguageBcp47 = true;
        languageBcp47 = readUtf8(buf, child.dataStart, child.end);
        break;
      case ID.NAME:
        title = readUtf8(buf, child.dataStart, child.end);
        break;
      case ID.DEFAULT_DURATION:
        defaultDuration = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.FLAG_DEFAULT:
        flagDefault = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.FLAG_FORCED:
        flagForced = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.FLAG_HEARING_IMPAIRED:
        flagHearingImpaired = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.FLAG_VISUAL_IMPAIRED:
        flagVisualImpaired = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.FLAG_ORIGINAL:
        flagOriginal = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.FLAG_COMMENTARY:
        flagCommentary = readUInt(buf, child.dataStart, child.end);
        break;
      case ID.VIDEO: {
        let vc = child.dataStart;
        while (vc < child.end) {
          const vchild = readHeader(buf, vc);
          if (!vchild || vchild.end === null || vchild.end > child.end) return null;
          if (vchild.id === ID.PIXEL_WIDTH) {
            width = readUInt(buf, vchild.dataStart, vchild.end);
          } else if (vchild.id === ID.PIXEL_HEIGHT) {
            height = readUInt(buf, vchild.dataStart, vchild.end);
          }
          vc = vchild.end;
        }
        break;
      }
      case ID.AUDIO: {
        let ac = child.dataStart;
        while (ac < child.end) {
          const achild = readHeader(buf, ac);
          if (!achild || achild.end === null || achild.end > child.end) return null;
          if (achild.id === ID.CHANNELS) {
            channels = readUInt(buf, achild.dataStart, achild.end);
          } else if (achild.id === ID.SAMPLING_FREQUENCY) {
            sampleRate = readFloat(buf, achild.dataStart, achild.end);
          }
          ac = achild.end;
        }
        break;
      }
      default:
        break;
    }
    cursor = child.end;
  }

  const rawLang = languageBcp47 ?? language;
  // Matroska's Language element defaults to "eng" when the element is absent;
  // ffprobe reports that default. An explicit "und" or empty value yields no tag.
  const resolvedLang =
    rawLang !== undefined
      ? rawLang.toLowerCase() !== 'und'
        ? rawLang
        : undefined
      : hasLanguageBcp47 || hasLanguage
        ? undefined
        : 'eng';

  const common = {
    index,
    ...(resolvedLang ? { language: resolvedLang } : {}),
    ...(title ? { title } : {}),
    ...(flagDefault !== undefined
      ? { default: flagDefault === 1 }
      : { default: true }),
    ...(flagForced === 1 ? { forced: true } : {}),
    ...(flagHearingImpaired === 1 ? { hearingImpaired: true } : {}),
    ...(flagVisualImpaired === 1 ? { visualImpaired: true } : {}),
    ...(flagOriginal === 1 ? { original: true } : {}),
    ...(flagCommentary === 1 ? { commentary: true } : {}),
  };

  if (trackType === 1) {
    const codec = mapVideoCodec(codecId);
    if (!codec || !height || height <= 0) return null;
    const fps =
      defaultDuration && defaultDuration > 0
        ? Math.round((1e9 / defaultDuration) * 1000) / 1000
        : undefined;
    return {
      ...common,
      type: 'video',
      codec,
      ...(width && width > 0 ? { width } : {}),
      height,
      ...(fps && Number.isFinite(fps) ? { fps } : {}),
    };
  }

  if (trackType === 2) {
    const codec = mapAudioCodec(codecId);
    const resolvedChannels = channels ?? 1;
    if (!codec || resolvedChannels <= 0) return null;
    const atmos =
      (codec === 'eac3' || codec === 'truehd') &&
      title !== undefined &&
      /atmos|\bjoc\b/i.test(title);
    return {
      ...common,
      type: 'audio',
      codec,
      channels: resolvedChannels,
      ...(sampleRate && sampleRate > 0
        ? { sampleRate: Math.round(sampleRate) }
        : {}),
      ...(atmos ? { atmos: true } : {}),
    };
  }

  if (trackType === 17) {
    const codec = mapSubtitleCodec(codecId);
    return {
      ...common,
      type: 'subtitle',
      ...(codec ? { codec } : {}),
    };
  }

  return 'skip';
}

function parseTracksElement(
  buf: Buffer,
  start: number,
  end: number
): MediaTrack[] | null {
  if (end > buf.length) return null;
  const tracks: MediaTrack[] = [];
  let cursor = start;
  while (cursor < end) {
    const child = readHeader(buf, cursor);
    if (!child || child.end === null || child.end > end) return null;
    if (child.id === ID.TRACK_ENTRY) {
      const parsed = parseTrackEntry(buf, child.dataStart, child.end, tracks.length);
      if (parsed === null) return null;
      if (parsed !== 'skip') tracks.push(parsed);
    }
    cursor = child.end;
  }
  return tracks;
}

/**
 * Parses Matroska/WebM EBML `Info` + `Tracks` from an initial byte slice.
 * Returns `null` on any truncation, unsupported codec, or ambiguity so callers
 * can fall back to `ffprobe`.
 */
export function parseMkvMediaInfo(
  buf: Buffer,
  fileSize?: number
): MediaInfoRecord | null {
  if (buf.length < 16) return null;
  if (buf.readUInt32BE(0) !== EBML_MAGIC) return null;

  const ebml = readHeader(buf, 0);
  if (!ebml || ebml.id !== EBML_MAGIC || ebml.end === null || ebml.end >= buf.length) {
    return null;
  }

  const segment = readHeader(buf, ebml.end);
  if (!segment || segment.id !== ID.SEGMENT) return null;

  const walkLimit =
    segment.end === null ? buf.length : Math.min(segment.end, buf.length);
  let cursor = segment.dataStart;
  let timestampScale = DEFAULT_TIMESTAMP_SCALE;
  let rawDuration: number | undefined;
  let tracks: MediaTrack[] | null = null;
  let chapters = false;

  while (cursor < walkLimit) {
    const child = readHeader(buf, cursor);
    if (!child) break;
    if (child.id === ID.CLUSTER) break;
    if (child.end === null || child.end > buf.length) {
      // Info or Tracks truncated inside the head slice -> fall back to ffprobe.
      if (child.id === ID.INFO || child.id === ID.TRACKS) return null;
      break;
    }
    if (child.id === ID.INFO) {
      const info = parseInfoElement(buf, child.dataStart, child.end);
      if (!info) return null;
      timestampScale = info.timestampScale;
      rawDuration = info.rawDuration;
    } else if (child.id === ID.TRACKS) {
      tracks = parseTracksElement(buf, child.dataStart, child.end);
      if (!tracks) return null;
    } else if (child.id === ID.CHAPTERS) {
      chapters = true;
    }
    cursor = child.end;
  }

  if (!tracks || tracks.length === 0) return null;
  const hasAv = tracks.some((t) => t.type === 'video' || t.type === 'audio');
  if (!hasAv) return null;
  if (rawDuration === undefined || rawDuration <= 0) return null;

  const duration = (rawDuration * timestampScale) / 1e9;
  if (!Number.isFinite(duration) || duration <= 0) return null;

  const size =
    fileSize !== undefined && Number.isFinite(fileSize) && fileSize > 0
      ? fileSize
      : undefined;

  return {
    container: 'matroska,webm',
    duration,
    ...(size !== undefined ? { size } : {}),
    ...(size !== undefined
      ? { bitrate: Math.round((size * 8) / duration) }
      : {}),
    chapters,
    tracks,
    reportedBy: 'fast-mkv',
  };
}

/**
 * In-process MKV header probe using a single HTTP Range read over the existing
 * FileReader. Returns `null` when disabled, non-MKV, truncated, or ambiguous.
 */
export async function fastProbeMkv(
  file: FileReader,
  signal: AbortSignal
): Promise<MediaInfoRecord | null> {
  if (!fastProbeEnabled()) return null;
  if (file.hlsUrl || !Number.isFinite(file.size) || file.size < 64) {
    return null;
  }
  const headerBuf = await readRangeBuffer(
    file,
    0,
    Math.min(file.size, FAST_PROBE_HEAD_BYTES),
    FAST_PROBE_HEAD_BYTES,
    signal
  );
  if (!headerBuf) return null;
  return parseMkvMediaInfo(headerBuf, file.size);
}

interface Mp4BoxHeader {
  type: string;
  start: number;
  dataStart: number;
  size: number;
  end: number;
}

function readMp4BoxHeader(
  buf: Buffer,
  offset: number
): Mp4BoxHeader | null {
  if (offset < 0 || offset + 8 > buf.length) return null;
  const size32 = buf.readUInt32BE(offset);
  const type = buf.toString('latin1', offset + 4, offset + 8);
  let headerSize = 8;
  let size: number;
  if (size32 === 1) {
    if (offset + 16 > buf.length) return null;
    const size64 = buf.readBigUInt64BE(offset + 8);
    if (size64 < 16n || size64 > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(size64);
    headerSize = 16;
  } else if (size32 === 0) {
    size = buf.length - offset;
  } else {
    if (size32 < 8) return null;
    size = size32;
  }
  return {
    type,
    start: offset,
    dataStart: offset + headerSize,
    size,
    end: offset + size,
  };
}

function readIso639Language(packed: number): string | undefined {
  const c1 = ((packed >> 10) & 0x1f) + 0x60;
  const c2 = ((packed >> 5) & 0x1f) + 0x60;
  const c3 = (packed & 0x1f) + 0x60;
  if (
    c1 < 0x61 || c1 > 0x7a ||
    c2 < 0x61 || c2 > 0x7a ||
    c3 < 0x61 || c3 > 0x7a
  ) {
    return undefined;
  }
  const code = String.fromCharCode(c1, c2, c3);
  return code;
}

function mapMp4VideoCodec(fourcc: string): string | undefined {
  if (fourcc === 'avc1' || fourcc === 'avc3') return 'h264';
  if (fourcc === 'hvc1' || fourcc === 'hev1' || fourcc === 'dvh1' || fourcc === 'dvhe') {
    return 'hevc';
  }
  if (fourcc === 'av01') return 'av1';
  if (fourcc === 'vp09') return 'vp9';
  if (fourcc === 'mp4v') return 'mpeg4';
  return undefined;
}

function mapMp4AudioCodec(fourcc: string): string | undefined {
  if (fourcc === 'mp4a') return 'aac';
  if (fourcc === 'ac-3') return 'ac3';
  if (fourcc === 'ec-3') return 'eac3';
  if (fourcc === 'Opus') return 'opus';
  if (fourcc === 'fLaC') return 'flac';
  if (fourcc === 'mlpa') return 'truehd';
  if (fourcc === 'dtsc' || fourcc === 'dtse' || fourcc === 'dtsh' || fourcc === 'dtsl') {
    return 'dts';
  }
  return undefined;
}

function parseDac3Channels(buf: Buffer, start: number, end: number): number | undefined {
  if (end - start < 3 || end > buf.length) return undefined;
  const bits = (buf[start] << 16) | (buf[start + 1] << 8) | buf[start + 2];
  // dac3 layout (24 bits): fscod(2) bsid(5) bsmod(3) acmod(3) lfeon(1) bit_rate_code(5) reserved(5)
  const acmod = (bits >> 11) & 0x07;
  const lfeon = (bits >> 10) & 0x01;
  return AC3_CHANNELS_BY_ACMOD[acmod] + lfeon;
}

function parseDec3Info(
  buf: Buffer,
  start: number,
  end: number
): { channels: number; atmos: boolean } | undefined {
  if (end - start < 5 || end > buf.length) return undefined;
  // dec3 header: data_rate(13 bits) num_ind_sub(3 bits)
  const numIndSub = (buf[start + 1] & 0x07) + 1;
  let bitPos = (start + 2) * 8;
  const totalBits = end * 8;
  const readBits = (n: number): number | undefined => {
    if (bitPos + n > totalBits) return undefined;
    let value = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = bitPos >> 3;
      const shift = 7 - (bitPos & 7);
      value = (value << 1) | ((buf[byteIdx] >> shift) & 1);
      bitPos++;
    }
    return value;
  };
  let channels = 0;
  for (let i = 0; i < numIndSub; i++) {
    const fscod = readBits(2);
    const bsid = readBits(5);
    const reserved = readBits(1);
    const asvc = readBits(1);
    const bsmod = readBits(3);
    const acmod = readBits(3);
    const lfeon = readBits(1);
    const reserved2 = readBits(3);
    const numDepSub = readBits(4);
    if (
      fscod === undefined ||
      bsid === undefined ||
      reserved === undefined ||
      asvc === undefined ||
      bsmod === undefined ||
      acmod === undefined ||
      lfeon === undefined ||
      reserved2 === undefined ||
      numDepSub === undefined
    ) {
      return undefined;
    }
    if (i === 0) {
      channels = AC3_CHANNELS_BY_ACMOD[acmod] + lfeon;
    }
    if (numDepSub > 0) {
      if (readBits(9) === undefined) return undefined;
    } else if (readBits(1) === undefined) {
      return undefined;
    }
  }
  const remBytes = end - Math.ceil(bitPos / 8);
  const atmos = remBytes >= 2 && (buf[Math.ceil(bitPos / 8)] & 0x01) === 1;
  return channels > 0 ? { channels, atmos } : undefined;
}

function parseMp4MvhdDuration(buf: Buffer, start: number, end: number): number | undefined {
  if (end - start < 20 || end > buf.length) return undefined;
  const version = buf[start];
  let timescale: number;
  let duration: number;
  if (version === 1) {
    if (end - start < 32) return undefined;
    timescale = buf.readUInt32BE(start + 20);
    const dur64 = buf.readBigUInt64BE(start + 24);
    if (dur64 > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    duration = Number(dur64);
  } else if (version === 0) {
    timescale = buf.readUInt32BE(start + 12);
    duration = buf.readUInt32BE(start + 16);
  } else {
    return undefined;
  }
  if (timescale <= 0 || duration <= 0) return undefined;
  const sec = duration / timescale;
  return Number.isFinite(sec) && sec > 0 ? sec : undefined;
}

function parseMp4TrackBox(
  buf: Buffer,
  start: number,
  end: number,
  index: number
): MediaTrack | null | 'skip' {
  let tkhdWidth: number | undefined;
  let tkhdHeight: number | undefined;
  let mdhdTimescale: number | undefined;
  let language: string | undefined;
  let handlerType: string | undefined;
  let stsdStart: number | undefined;
  let stsdEnd: number | undefined;
  let sttsStart: number | undefined;
  let sttsEnd: number | undefined;
  let title: string | undefined;

  let cursor = start;
  while (cursor < end) {
    const child = readMp4BoxHeader(buf, cursor);
    if (!child || child.end > end) return null;
    if (child.type === 'tkhd' && child.end - child.dataStart >= 84) {
      const version = buf[child.dataStart];
      const widthOffset = child.dataStart + (version === 1 ? 88 : 76);
      if (widthOffset + 8 <= child.end) {
        tkhdWidth = buf.readUInt32BE(widthOffset) >>> 16;
        tkhdHeight = buf.readUInt32BE(widthOffset + 4) >>> 16;
      }
    } else if (child.type === 'mdia') {
      let mc = child.dataStart;
      while (mc < child.end) {
        const mchild = readMp4BoxHeader(buf, mc);
        if (!mchild || mchild.end > child.end) return null;
        if (mchild.type === 'mdhd' && mchild.end - mchild.dataStart >= 24) {
          const version = buf[mchild.dataStart];
          const tsOffset = mchild.dataStart + (version === 1 ? 20 : 12);
          const langOffset = mchild.dataStart + (version === 1 ? 32 : 20);
          if (tsOffset + 4 <= mchild.end) {
            mdhdTimescale = buf.readUInt32BE(tsOffset);
          }
          if (langOffset + 2 <= mchild.end) {
            language = readIso639Language(buf.readUInt16BE(langOffset));
          }
        } else if (mchild.type === 'hdlr' && mchild.end - mchild.dataStart >= 12) {
          handlerType = buf.toString('latin1', mchild.dataStart + 8, mchild.dataStart + 12);
        } else if (mchild.type === 'minf') {
          let ic = mchild.dataStart;
          while (ic < mchild.end) {
            const ichild = readMp4BoxHeader(buf, ic);
            if (!ichild || ichild.end > mchild.end) return null;
            if (ichild.type === 'stbl') {
              let sc = ichild.dataStart;
              while (sc < ichild.end) {
                const schild = readMp4BoxHeader(buf, sc);
                if (!schild || schild.end > ichild.end) return null;
                if (schild.type === 'stsd') {
                  stsdStart = schild.dataStart;
                  stsdEnd = schild.end;
                } else if (schild.type === 'stts') {
                  sttsStart = schild.dataStart;
                  sttsEnd = schild.end;
                }
                sc = schild.end;
              }
            }
            ic = ichild.end;
          }
        }
        mc = mchild.end;
      }
    } else if (child.type === 'udta') {
      let uc = child.dataStart;
      while (uc < child.end) {
        const uchild = readMp4BoxHeader(buf, uc);
        if (!uchild || uchild.end > child.end) break;
        if (uchild.type === 'name' && uchild.end > uchild.dataStart) {
          title = readUtf8(buf, uchild.dataStart, uchild.end);
        }
        uc = uchild.end;
      }
    }
    cursor = child.end;
  }

  if (!handlerType || stsdStart === undefined || stsdEnd === undefined) {
    return 'skip';
  }
  if (stsdEnd - stsdStart < 16) return null;
  const entryCount = buf.readUInt32BE(stsdStart + 4);
  if (entryCount === 0) return 'skip';
  const entry = readMp4BoxHeader(buf, stsdStart + 8);
  if (!entry || entry.end > stsdEnd) return null;

  const common = {
    index,
    ...(language ? { language } : {}),
    ...(title ? { title } : {}),
  };

  if (handlerType === 'vide') {
    const codec = mapMp4VideoCodec(entry.type);
    if (!codec || entry.end - entry.dataStart < 30) return null;
    const width = buf.readUInt16BE(entry.dataStart + 24) || tkhdWidth;
    const height = buf.readUInt16BE(entry.dataStart + 26) || tkhdHeight;
    if (!height || height <= 0) return null;
    let fps: number | undefined;
    if (
      mdhdTimescale &&
      mdhdTimescale > 0 &&
      sttsStart !== undefined &&
      sttsEnd !== undefined &&
      sttsEnd - sttsStart >= 8
    ) {
      const count = buf.readUInt32BE(sttsStart + 4);
      let totalSamples = 0;
      let totalDelta = 0;
      let tc = sttsStart + 8;
      for (let i = 0; i < count && tc + 8 <= sttsEnd; i++) {
        const sampleCount = buf.readUInt32BE(tc);
        const sampleDelta = buf.readUInt32BE(tc + 4);
        totalSamples += sampleCount;
        totalDelta += sampleCount * sampleDelta;
        tc += 8;
      }
      if (totalSamples > 0 && totalDelta > 0) {
        const computed = (mdhdTimescale * totalSamples) / totalDelta;
        if (Number.isFinite(computed) && computed > 0) {
          fps = Math.round(computed * 1000) / 1000;
        }
      }
    }
    return {
      ...common,
      type: 'video',
      codec,
      ...(width && width > 0 ? { width } : {}),
      height,
      ...(fps ? { fps } : {}),
    };
  }

  if (handlerType === 'soun') {
    const codec = mapMp4AudioCodec(entry.type);
    if (!codec || entry.end - entry.dataStart < 28) return null;
    let channels = buf.readUInt16BE(entry.dataStart + 16);
    const sampleRate = buf.readUInt16BE(entry.dataStart + 24);
    let atmos = false;
    if (codec === 'ac3' || codec === 'eac3') {
      let parsedSpecific = false;
      let ec = entry.dataStart + 28;
      while (ec < entry.end) {
        const sub = readMp4BoxHeader(buf, ec);
        if (!sub || sub.end > entry.end) break;
        if (codec === 'ac3' && sub.type === 'dac3') {
          const dac3Channels = parseDac3Channels(buf, sub.dataStart, sub.end);
          if (dac3Channels) {
            channels = dac3Channels;
            parsedSpecific = true;
          }
        } else if (codec === 'eac3' && sub.type === 'dec3') {
          const dec3 = parseDec3Info(buf, sub.dataStart, sub.end);
          if (dec3) {
            channels = dec3.channels;
            atmos = dec3.atmos;
            parsedSpecific = true;
          }
        }
        ec = sub.end;
      }
      if (!parsedSpecific) return null;
    }
    if (!channels || channels <= 0) return null;
    return {
      ...common,
      type: 'audio',
      codec,
      channels,
      ...(sampleRate > 0 ? { sampleRate } : {}),
      ...(atmos ? { atmos: true } : {}),
    };
  }

  if (handlerType === 'subt' || handlerType === 'sbtl' || handlerType === 'text') {
    return {
      ...common,
      type: 'subtitle',
      ...(entry.type === 'tx3g' ? { codec: 'mov_text' } : {}),
    };
  }

  return 'skip';
}

/**
 * Parses MP4/MOV metadata from a complete `moov` box buffer (header + payload).
 * Returns `null` on truncation, unknown codec, or missing ac-3/ec-3 descriptors.
 */
export function parseMp4MediaInfo(
  moovBoxBuf: Buffer,
  fileSize?: number
): MediaInfoRecord | null {
  const moov = readMp4BoxHeader(moovBoxBuf, 0);
  if (!moov || moov.type !== 'moov' || moov.end > moovBoxBuf.length) {
    return null;
  }
  let duration: number | undefined;
  const tracks: MediaTrack[] = [];
  let cursor = moov.dataStart;
  while (cursor < moov.end) {
    const child = readMp4BoxHeader(moovBoxBuf, cursor);
    if (!child || child.end > moov.end) return null;
    if (child.type === 'mvhd') {
      duration = parseMp4MvhdDuration(moovBoxBuf, child.dataStart, child.end);
    } else if (child.type === 'trak') {
      const parsed = parseMp4TrackBox(
        moovBoxBuf,
        child.dataStart,
        child.end,
        tracks.length
      );
      if (parsed === null) return null;
      if (parsed !== 'skip') tracks.push(parsed);
    }
    cursor = child.end;
  }
  if (!duration || duration <= 0 || tracks.length === 0) return null;
  if (!tracks.some((t) => t.type === 'video' || t.type === 'audio')) return null;

  const size =
    fileSize !== undefined && Number.isFinite(fileSize) && fileSize > 0
      ? fileSize
      : undefined;

  return {
    container: 'mov,mp4,m4a,3gp,3g2,mj2',
    duration,
    ...(size !== undefined ? { size } : {}),
    ...(size !== undefined
      ? { bitrate: Math.round((size * 8) / duration) }
      : {}),
    chapters: false,
    tracks,
    reportedBy: 'fast-mp4',
  };
}

async function readRangeBuffer(
  file: FileReader,
  start: number,
  end: number,
  maxBytes: number,
  signal: AbortSignal
): Promise<Buffer | null> {
  if (end <= start || end - start > maxBytes) return null;
  try {
    const stream = await file.open(start, end, signal);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      if (signal.aborted) return null;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        chunks.push(buf.subarray(0, buf.length - (total - maxBytes)));
        stream.destroy();
        break;
      }
      chunks.push(buf);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  } catch {
    return null;
  }
}

async function fastProbeMp4FromHead(
  file: FileReader,
  headBuf: Buffer,
  signal: AbortSignal
): Promise<MediaInfoRecord | null> {
  const first = readMp4BoxHeader(headBuf, 0);
  if (!first || !MP4_TOP_LEVEL_TYPES.has(first.type)) return null;

  let cursor = 0;
  while (cursor + 8 <= headBuf.length && cursor < file.size) {
    const box = readMp4BoxHeader(headBuf, cursor);
    if (!box) return null;
    if (!MP4_TOP_LEVEL_TYPES.has(box.type)) return null;

    if (box.type === 'moov') {
      if (box.size > FAST_PROBE_MAX_MOOV_BYTES) return null;
      if (box.end <= headBuf.length) {
        return parseMp4MediaInfo(headBuf.subarray(box.start, box.end), file.size);
      }
      const moovBuf = await readRangeBuffer(
        file,
        box.start,
        box.end,
        FAST_PROBE_MAX_MOOV_BYTES,
        signal
      );
      return moovBuf ? parseMp4MediaInfo(moovBuf, file.size) : null;
    }

    if (box.type === 'mdat') {
      const mdatEnd = box.start + box.size;
      if (mdatEnd < file.size && file.size - mdatEnd <= FAST_PROBE_MAX_MOOV_BYTES) {
        const tailBuf = await readRangeBuffer(
          file,
          mdatEnd,
          file.size,
          FAST_PROBE_MAX_MOOV_BYTES,
          signal
        );
        if (!tailBuf) return null;
        let tc = 0;
        while (tc + 8 <= tailBuf.length) {
          const tbox = readMp4BoxHeader(tailBuf, tc);
          if (!tbox || tbox.end > tailBuf.length) return null;
          if (tbox.type === 'moov') {
            return parseMp4MediaInfo(tailBuf.subarray(tbox.start, tbox.end), file.size);
          }
          tc = tbox.end;
        }
      }
      return null;
    }

    cursor = box.end;
  }
  return null;
}

/**
 * Unified in-process MKV/WebM and MP4/MOV header probe using Range reads
 * over the existing FileReader. Returns `null` when disabled, unsupported,
 * truncated, or ambiguous so callers fall back to `ffprobe`.
 */
export async function fastProbeMedia(
  file: FileReader,
  signal: AbortSignal
): Promise<MediaInfoRecord | null> {
  if (!fastProbeEnabled()) return null;
  if (file.hlsUrl || !Number.isFinite(file.size) || file.size < 64) {
    return null;
  }
  const headBuf = await readRangeBuffer(
    file,
    0,
    Math.min(file.size, FAST_PROBE_HEAD_BYTES),
    FAST_PROBE_HEAD_BYTES,
    signal
  );
  if (!headBuf || headBuf.length < 16) return null;
  if (headBuf.readUInt32BE(0) === EBML_MAGIC) {
    return parseMkvMediaInfo(headBuf, file.size);
  }
  return fastProbeMp4FromHead(file, headBuf, signal);
}
