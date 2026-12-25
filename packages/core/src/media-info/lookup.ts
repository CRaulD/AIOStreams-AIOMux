import {
  MEDIA_INFO_SOURCES,
  type MediaInfoSource,
  type ParsedStream,
} from '../db/schemas.js';
import {
  LOCAL_ORIGIN,
  MediaInfoRepository,
  type MediaInfoRow,
  type StoredFile,
} from '../db/repositories/media-info.js';
import { UsenetLibraryRepository } from '../db/repositories/usenet-library.js';
import type { TitleMetadata } from '../debrid/base.js';
import {
  featureFiles,
  isEpisodeWrong,
  isSeasonWrong,
  parseFileNames,
  selectFileInTorrentOrNZB,
} from '../debrid/utils.js';
import { nzbContentKey } from '../release-blocklist/keys.js';
import type { StreamContext } from '../streams/context.js';
import { createLogger, hasTrackLists } from '../utils/index.js';
import { applyMediaInfo } from './apply.js';
import { mediaInfoIdentity, type MediaInfoIdentity } from './identity.js';
import {
  MEDIA_INFO_VERSION,
  type MediaInfoRecord,
  type MediaTrack,
} from './record.js';
import { REMOTE_ORIGIN_PREFIX, remoteRows } from './remote.js';
import { noteLookup, sourceOf } from './activity.js';

export { mediaInfoIdentity, type MediaInfoIdentity } from './identity.js';

const logger = createLogger('media-info');

const isMediaInfoSource = (s: string): s is MediaInfoSource =>
  (MEDIA_INFO_SOURCES as readonly string[]).includes(s);

const baseName = (path: string | undefined) => path?.split('/').pop() ?? '';

/** The episode a request is for, as the resolver's file selection reads it. */
export async function requestTitleMetadata(
  context: StreamContext
): Promise<TitleMetadata> {
  const metadata = await context.getMetadata();
  return {
    titles: metadata?.titles?.map((t) => t.title) ?? [],
    year: metadata?.year,
    seasonYear: metadata?.seasonYear,
    country: metadata?.country,
    season: Number(context.parsedId?.season) || undefined,
    episode: Number(context.parsedId?.episode) || undefined,
    absoluteEpisode: metadata?.absoluteEpisode,
    relativeAbsoluteEpisode: metadata?.relativeAbsoluteEpisode,
    originalLanguage: metadata?.originalLanguage,
  };
}

/**
 * Our own probe first, then StremThru's, then RemuxDB's and what a store
 * reported.
 */
function originRank(row: StoredFile): number {
  if (row.origin === LOCAL_ORIGIN) return 0;
  const origin = row.origin.startsWith(REMOTE_ORIGIN_PREFIX)
    ? row.origin.slice(REMOTE_ORIGIN_PREFIX.length)
    : row.origin;
  return origin === 'remuxdb' || row.info?.reportedBy === 'rd' ? 2 : 1;
}

/** One row per file, the most trustworthy origin first. */
function byFile<T extends StoredFile>(rows: T[]): T[] {
  const files = new Map<string, T>();
  for (const row of rows) {
    const held = files.get(row.file);
    if (!held || originRank(row) < originRank(held)) files.set(row.file, row);
  }
  return [...files.values()];
}

function layout(record: MediaInfoRecord): string {
  return JSON.stringify(
    record.tracks.map((t: MediaTrack) => [
      t.type,
      t.codec,
      t.language,
      t.title,
      t.default,
      t.forced,
      t.hearingImpaired,
      t.commentary,
      t.type === 'audio'
        ? [t.channels, t.channelLayout, t.sampleRate]
        : undefined,
      t.type === 'video'
        ? [t.width, t.height, t.dvProfile, t.hdr10Plus, t.colorTransfer, t.hdr]
        : undefined,
    ])
  );
}

/** What every episode of a pack shares: its tracks, not its length or size. */
function tracksOnly(record: MediaInfoRecord): MediaInfoRecord {
  return {
    container: record.container,
    chapters: record.chapters,
    reportedBy: record.reportedBy,
    tracks: record.tracks.map(({ bitrate: _bitrate, ...track }) => track),
  };
}

function namedRow(
  identity: MediaInfoIdentity,
  rows: StoredFile[]
): StoredFile | undefined {
  for (const named of [identity.file, identity.filename]) {
    if (!named) continue;
    const exact = rows.find((r) => r.file === named);
    if (exact) return exact;
    const name = baseName(named);
    const byName = rows.find((r) => name && baseName(r.file) === name);
    if (byName) return byName;
  }
  return undefined;
}

/** The file a stream plays, or a pack's files that may share one layout. */
type Pick = { file: StoredFile } | { siblings: StoredFile[] };

const largest = (rows: StoredFile[]) =>
  rows.reduce((a, b) => {
    const by = (b.size ?? 0) - (a.size ?? 0);
    return by > 0 || (by === 0 && originRank(b) < originRank(a)) ? b : a;
  });

/**
 * A file over half the release is its largest. Sizes in stream titles are
 * rounded, and GB may mean GiB.
 */
function mainFile(
  rows: StoredFile[],
  releaseSize: number | undefined
): StoredFile | undefined {
  if (!releaseSize) return undefined;
  const fits = rows.filter(
    (r) => r.size && r.size > releaseSize / 2 && r.size <= releaseSize * 1.1
  );
  return fits.length === 1 ? fits[0] : undefined;
}

async function pickFile(
  identity: MediaInfoIdentity,
  rows: StoredFile[],
  releaseFiles: number,
  metadata: () => Promise<TitleMetadata | undefined>
): Promise<Pick | undefined> {
  const named = namedRow(identity, rows);
  if (named) return { file: named };
  if (releaseFiles === 1) return { file: largest(rows) };

  const episode = await metadata();
  const isMovie = !episode?.season && !episode?.episode;
  if (!isMovie && (!episode?.season || !episode.episode)) return undefined;
  const main = isMovie ? mainFile(rows, identity.size) : undefined;
  if (isMovie && !main) return undefined;
  const features = featureFiles(
    rows.map((row, index) => ({
      name: baseName(row.file),
      size: row.size ?? 0,
      index,
    }))
  );
  if (features.length === 0) return undefined;

  const title = identity.title ?? '';
  const parsed = await parseFileNames([title, ...features.map((f) => f.name)]);
  const picked = await selectFileInTorrentOrNZB(
    { type: 'usenet', nzb: '', hash: '', title, size: 0 },
    { id: '', status: 'downloaded', files: features },
    parsed,
    episode
  );
  if (isMovie) {
    // In a collection the resolver picks by title, not by size.
    return picked?.index !== undefined && rows[picked.index] === main
      ? { file: main }
      : undefined;
  }
  if (!episode) return undefined;
  const pickedParse = picked?.name ? parsed.get(picked.name) : undefined;
  if (
    picked?.index !== undefined &&
    pickedParse?.episodes?.length &&
    !isEpisodeWrong(pickedParse, episode) &&
    !isSeasonWrong(pickedParse, episode)
  ) {
    return { file: rows[picked.index] };
  }
  return features.length >= 2
    ? { siblings: features.map((f) => rows[f.index]) }
    : undefined;
}

const fileId = (row: StoredFile) =>
  `${row.releaseKey}\0${row.file}\0${row.origin}`;

interface Found {
  record: MediaInfoRecord;
  origin: string;
}

/**
 * Records are read only for the files streams play: a pack has many files, a
 * stream one.
 */
async function findRecords(
  identities: MediaInfoIdentity[],
  metadata: () => Promise<TitleMetadata | undefined>,
  localOnly = false
): Promise<(Found | undefined)[]> {
  const aliases = await UsenetLibraryRepository.resolveAliases(
    identities.flatMap((i) => (i.nzbHash ? [i.nzbHash] : []))
  );
  const keys = identities.map((i) =>
    [
      ...i.releaseKeys,
      i.nzbHash ? nzbContentKey(aliases.get(i.nzbHash) ?? i.nzbHash) : null,
    ].filter((k): k is string => !!k)
  );
  const rowsByKey = new Map<string, StoredFile[]>();
  const add = (row: StoredFile) => {
    const list = rowsByKey.get(row.releaseKey) ?? [];
    list.push(row);
    rowsByKey.set(row.releaseKey, list);
  };
  for (const row of await MediaInfoRepository.getFilesByKeys(keys.flat())) {
    add(row);
  }
  const unknown = keys.filter((k) => !k.some((key) => rowsByKey.has(key)));
  if (!localOnly) {
    for (const row of await remoteRows(unknown.flat())) add(row);
  }

  const picks: (Pick | undefined)[] = [];
  for (const [index, identity] of identities.entries()) {
    const all = keys[index].flatMap((k) => rowsByKey.get(k) ?? []);
    // Any source that knows how many files the release has counts.
    const releaseFiles = Math.max(0, ...all.map((r) => r.releaseFiles));
    const rows = byFile(all);
    picks.push(
      rows.length
        ? await pickFile(identity, rows, releaseFiles, metadata)
        : undefined
    );
  }
  const wanted = picks.flatMap((pick) =>
    !pick ? [] : 'file' in pick ? [pick.file] : pick.siblings
  );
  const infos = await MediaInfoRepository.getInfos(
    wanted.filter((row) => !row.info)
  );
  const infoOf = (row: StoredFile) => row.info ?? infos.get(fileId(row));
  return picks.map((pick): Found | undefined => {
    if (!pick) return undefined;
    if ('file' in pick) {
      const record = infoOf(pick.file);
      return record && { record, origin: pick.file.origin };
    }
    const siblings = pick.siblings.map(infoOf);
    const first = siblings[0];
    if (!first || siblings.some((info) => !info)) return undefined;
    const shared = layout(first);
    return siblings.every((info) => layout(info!) === shared)
      ? { record: tracksOnly(first), origin: pick.siblings[0].origin }
      : undefined;
  });
}

export interface StoredInfo {
  info: MediaInfoRecord;
  source?: MediaInfoSource;
}

const sourceOfOrigin = (origin: string): MediaInfoSource | undefined => {
  const source = sourceOf(origin);
  return isMediaInfoSource(source) ? source : undefined;
};

/** Each listed post's probed files, by NZB content hash then file. */
export async function storedFilesByPost(
  contentHashes: string[]
): Promise<Map<string, Map<string, StoredInfo>>> {
  const byKey = new Map<string, MediaInfoRow[]>();
  const keys = contentHashes.flatMap((h) => nzbContentKey(h) ?? []);
  for (const row of await MediaInfoRepository.getByKeys(keys)) {
    const list = byKey.get(row.releaseKey) ?? [];
    list.push(row);
    byKey.set(row.releaseKey, list);
  }
  const posts = new Map<string, Map<string, StoredInfo>>();
  for (const [key, rows] of byKey) {
    posts.set(
      key.slice('nh1:'.length),
      new Map(
        byFile(rows).map((row) => [
          row.file,
          { info: row.info, source: sourceOfOrigin(row.origin) },
        ])
      )
    );
  }
  return posts;
}

/** A library file's probe: archive members are stored by path, others by name. */
export function storedFileInfo(
  files: Map<string, StoredInfo> | undefined,
  file: { name?: string; path?: string }
): StoredInfo | undefined {
  if (!files) return undefined;
  return (
    (file.path ? files.get(file.path) : undefined) ??
    (file.name ? files.get(file.name) : undefined)
  );
}

export async function storedMediaInfoFor(
  identity: MediaInfoIdentity,
  metadata: TitleMetadata | undefined
): Promise<MediaInfoRecord | undefined> {
  const [found] = await findRecords([identity], async () => metadata);
  return found?.record;
}

/**
 * Only a real container probe can skip AIOMux's own ffprobe: records a store
 * inferred from an indexer/addon, or partial records, stay fallback-only.
 */
export function isTrustedProbeRecord(
  record: MediaInfoRecord,
  origin: string
): boolean {
  if (
    typeof record.duration !== 'number' ||
    !Number.isFinite(record.duration) ||
    record.duration <= 0
  ) {
    return false;
  }
  if (!Array.isArray(record.tracks)) return false;
  // Only video/audio tracks are needed to reuse a probe; container language
  // tags are optional and subtitles are ignored by the muxer's track pick.
  const relevant = record.tracks.filter(
    (track) => track.type === 'video' || track.type === 'audio'
  );
  if (relevant.length === 0) return false;
  const complete = relevant.every(
    (track) =>
      Number.isInteger(track.index) &&
      track.index >= 0 &&
      typeof track.codec === 'string' &&
      track.codec.trim().length > 0
  );
  if (!complete) return false;
  const reportedBy = record.reportedBy?.trim().toLowerCase();
  // Existing rows written before `reportedBy` was stamped are still ours:
  // only the local prober writes origin `local`.
  return reportedBy === 'ffprobe' || (!reportedBy && origin === LOCAL_ORIGIN);
}

/**
 * Fast AIOMux probes omit chapters/frames/HDR10+ and use version 0 so they
 * never overwrite full local probes (version >= MEDIA_INFO_VERSION) and never
 * prevent the background full prober (`hasCurrent`) from upgrading the row.
 */
const MEDIA_INFO_FAST_VERSION = 0;

/** Local stored probe for a stream, without remote lookup network work. */
export async function trustedProbeMediaInfoFor(
  stream: ParsedStream,
  metadata?: TitleMetadata,
  file?: string
): Promise<MediaInfoRecord | undefined> {
  const baseIdentity = mediaInfoIdentity(stream);
  if (!baseIdentity) return undefined;
  const identity =
    file && !baseIdentity.file && !baseIdentity.filename
      ? { ...baseIdentity, file }
      : baseIdentity;
  const [found] = await findRecords([identity], async () => metadata, true);
  return found && isTrustedProbeRecord(found.record, found.origin)
    ? found.record
    : undefined;
}

/** Batched local stored probe lookup for a candidate pool (one DB roundtrip). */
export async function trustedProbeMediaInfoBatch(
  streams: ParsedStream[],
  metadata?: TitleMetadata
): Promise<Map<string, MediaInfoRecord>> {
  const out = new Map<string, MediaInfoRecord>();
  const urls: string[] = [];
  const identities: MediaInfoIdentity[] = [];
  const seen = new Set<string>();
  for (const stream of streams) {
    if (!stream.url || seen.has(stream.url)) continue;
    const identity = mediaInfoIdentity(stream);
    if (!identity) continue;
    seen.add(stream.url);
    urls.push(stream.url);
    identities.push(identity);
  }
  if (identities.length === 0) return out;
  const found = await findRecords(identities, async () => metadata, true);
  for (let i = 0; i < found.length; i++) {
    const hit = found[i];
    if (hit && isTrustedProbeRecord(hit.record, hit.origin)) {
      out.set(urls[i]!, hit.record);
    }
  }
  return out;
}

/** Persist an AIOMux ffprobe result so formatter and future selections share it. */
export async function storeProbeMediaInfo(
  stream: ParsedStream,
  record: MediaInfoRecord,
  options: { file?: string; size?: number } = {}
): Promise<boolean> {
  const identity = mediaInfoIdentity(stream);
  if (!identity) return false;
  const file =
    identity.file ?? identity.filename ?? options.file ?? stream.filename;
  if (!file) return false;
  if (
    !record.tracks.some(
      (track) => track.type === 'video' || track.type === 'audio'
    )
  ) {
    return false;
  }
  const keys = new Set(identity.releaseKeys);
  if (identity.nzbHash) {
    const aliases = await UsenetLibraryRepository.resolveAliases([
      identity.nzbHash,
    ]).catch(() => new Map<string, string>());
    const contentKey = nzbContentKey(
      aliases.get(identity.nzbHash) ?? identity.nzbHash
    );
    if (contentKey) keys.add(contentKey);
  }
  if (keys.size === 0) return false;
  const size = options.size ?? record.size;
  const info: MediaInfoRecord = { ...record, reportedBy: 'ffprobe' };
  await MediaInfoRepository.upsert(
    [...keys].map((releaseKey) => ({
      releaseKey,
      file,
      origin: LOCAL_ORIGIN,
      releaseFiles: 0,
      size:
        typeof size === 'number' && Number.isFinite(size) && size > 0
          ? size
          : null,
      info,
      version: MEDIA_INFO_FAST_VERSION,
      title: identity.title ?? null,
    }))
  );
  return true;
}

export async function resolveStoredMediaInfo(
  streams: ParsedStream[],
  context: StreamContext
): Promise<void> {
  const eligible: [ParsedStream, MediaInfoIdentity][] = [];
  for (const stream of streams) {
    if (hasTrackLists(stream.parsedFile)) continue;
    const identity = mediaInfoIdentity(stream);
    if (identity) eligible.push([stream, identity]);
  }
  if (eligible.length === 0) return;
  try {
    let metadata: Promise<TitleMetadata | undefined> | undefined;
    const found = await findRecords(
      eligible.map(([, identity]) => identity),
      () => (metadata ??= requestTitleMetadata(context))
    );
    const filledFrom: string[] = [];
    for (const [index, [stream]] of eligible.entries()) {
      const hit = found[index];
      if (!hit) continue;
      applyMediaInfo(stream, hit.record, sourceOfOrigin(hit.origin));
      filledFrom.push(hit.origin);
    }
    noteLookup(eligible.length, filledFrom);
    logger.debug(
      { matched: filledFrom.length, eligible: eligible.length },
      'filled streams from stored media info'
    );
  } catch (err) {
    logger.debug(
      { err: (err as Error)?.message },
      'stored media info lookup failed'
    );
  }
}
