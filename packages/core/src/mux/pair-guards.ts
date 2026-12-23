import type { ParsedStream } from '../db/schemas.js';
import type { MetadataTitle } from '../metadata/utils.js';
import {
  normaliseTitle,
  preprocessTitle,
  titleMatchWithLang,
} from '../parser/utils.js';

/**
 * Cheap, pre-probe guards (no network). Each returns a reason string when the
 * stream/pair must be dropped, or null. Only fires on positive evidence in the
 * addon metadata: unlabelled streams always pass.
 */

const TITLE_MATCH_THRESHOLD = 0.85;
const GENERIC_TITLE_RE =
  /^(?:dublado|dublada|legendado|legendada|dual|dual[ ._-]?audio|multi|multi[ ._-]?audio|portugu[eê]s|portuguese|pt[-_. ]?br|completo|full|download|torrent|filme|movie|s[eé]rie|serie|temporada|season|episode|epis[oó]dio|v[ií]deo|media|unknown)$/i;

function streamTitle(stream: ParsedStream): string | undefined {
  const title = stream.parsedFile?.title?.trim();
  if (!title || title.length < 2 || GENERIC_TITLE_RE.test(title)) {
    return undefined;
  }
  return title;
}

function cleanTitles(titles: readonly string[] | undefined): string[] {
  return [
    ...new Set(
      (titles ?? [])
        .map((title) => title.trim())
        .filter((title) => title.length >= 2)
    ),
  ];
}

function normalisedStreamTitle(
  stream: ParsedStream,
  aliases: string[]
): string | undefined {
  const title = streamTitle(stream);
  if (!title) return undefined;
  const preprocessed =
    aliases.length > 0
      ? preprocessTitle(title, [stream.filename, stream.folderName], aliases)
      : title;
  const normalised = normaliseTitle(preprocessed);
  return normalised || undefined;
}

function matchesAliasList(
  normalised: string,
  metadataTitles: MetadataTitle[]
): boolean {
  return titleMatchWithLang(normalised, metadataTitles, {
    threshold: TITLE_MATCH_THRESHOLD,
    limitTitles: 100,
  }).matched;
}

/**
 * True only when `stream` carries a usable parsed title AND metadata aliases
 * are available AND the title matches none of them. Unlabelled streams (and
 * calls without metadata titles) always pass.
 */
export function streamTitleConflictsWithMetadata(
  stream: ParsedStream,
  titles: readonly string[] | undefined
): boolean {
  const aliases = cleanTitles(titles);
  if (aliases.length === 0) return false;
  const normalised = normalisedStreamTitle(stream, aliases);
  if (!normalised) return false;
  return !matchesAliasList(
    normalised,
    aliases.map((title) => ({ title }))
  );
}

function text(stream: ParsedStream): string {
  return [
    stream.filename,
    stream.folderName,
    stream.parsedFile?.title,
    stream.originalName,
    stream.originalDescription,
  ]
    .filter(Boolean)
    .join(' ');
}

/** Placeholder / not-yet-downloaded debrid entries cannot be streamed or probed. */
export function pendingDownloadReason(stream: ParsedStream): string | null {
  if (stream.service?.cached === false) return 'uncached';
  if (/\.torrent(?:$|\?)/i.test(stream.url ?? '')) return 'torrent_file';
  if (
    /⏳|⌛|\b(?:uncached|not[ ._-]+cached|cache[ ._-]+miss|downloading|queued)\b/i.test(
      [stream.originalName, stream.originalDescription].filter(Boolean).join(' ')
    )
  ) {
    return 'pending_download';
  }
  return null;
}

/**
 * Video the player cannot decode well, or that is not a real 4K/retail release.
 * shortcut: no DV-without-HDR rule; a bare "DV" label usually carries an HDR10 base layer.
 */
export function unplayableVideoReason(stream: ParsedStream): string | null {
  const file = stream.parsedFile;
  const label = text(stream);
  // Addon error text (e.g. ElfHosted Comet placeholder) is not a media URL.
  if (
    /non[- ]?debrid searches disabled|use a debrid provider|no debrid (?:provider|account|key)/i.test(
      label
    )
  ) {
    return 'invalid_candidate';
  }
  const is4k =
    /2160|4k|uhd/i.test(file?.resolution ?? '') ||
    /\b(?:2160p?|4k|uhd)\b/i.test(label);
  if (/\bvc[ ._-]?1\b/i.test(label)) return 'vc1';
  if (/^(?:CAM|TS|TC|SCR)$/i.test(file?.quality ?? '')) return 'capture';
  if (/\b(?:hd[ ._-]?)?cam(?:rip)?\b|\b(?:hdts|hdtc|telesync|telecine)\b/i.test(label)) {
    return 'capture';
  }
  if (!is4k) return null;
  if (file?.upscaled || file?.visualTags?.includes('Upscaled')) return 'upscaled_4k';
  if (/\b(?:avc1?|[hx][ ._-]?264)\b/i.test(`${file?.encode ?? ''} ${label}`)) {
    return 'fake_4k_avc';
  }
  return null;
}

const CUTS: Array<[string, RegExp]> = [
  ['unrated', /\b(?:unrated|sem censura)\b/i],
  ['extended', /\b(?:extended|vers[aã]o estendida|edi[cç][aã]o estendida)\b/i],
  ['directors', /\b(?:director'?s?[ ._-]?cut|corte do diretor)\b/i],
  ['theatrical', /\b(?:theatrical|vers[aã]o de cinema|corte de cinema)\b/i],
];

function cutOf(stream: ParsedStream): string {
  const label = text(stream);
  const cuts = CUTS.filter(([, re]) => re.test(label)).map(([name]) => name);
  if (stream.parsedFile?.unrated && !cuts.includes('unrated')) cuts.push('unrated');
  return cuts.sort().join(',');
}

const SEQUEL_RE =
  /\b(?:shippuden|boruto|brotherhood|reloaded|revolutions|part[ ._-]?(?:2|ii))\b/gi;

function sequelMarkers(stream: ParsedStream): string {
  const found = (
    (stream.parsedFile?.title ?? stream.filename ?? '').match(SEQUEL_RE) ?? []
  ).map((m) => m.toLowerCase().replace(/[ ._-]/g, '').replace('ii', '2'));
  return [...new Set(found)].sort().join(',');
}

export interface PairingGuardOptions {
  /** Requested metadata titles (original + aliases) used for the title guard. */
  titles?: readonly string[];
}

/** Wrong title / episode / year / cut / sequel: an audio donor that is a different work than the video. */
export function pairingConflictReason(
  video: ParsedStream,
  audio: ParsedStream,
  options: PairingGuardOptions = {}
): string | null {
  const v = video.parsedFile;
  const a = audio.parsedFile;
  const vSeasons = v?.seasons ?? [];
  const aSeasons = a?.seasons ?? [];
  const vEps = v?.episodes ?? [];
  const aEps = a?.episodes ?? [];
  if (vSeasons.length && aSeasons.length && !vSeasons.some((s) => aSeasons.includes(s))) {
    return 'season_mismatch';
  }
  if (vEps.length && aEps.length && !vEps.some((e) => aEps.includes(e))) {
    return 'episode_mismatch';
  }
  const vy = Number(v?.year);
  const ay = Number(a?.year);
  // shortcut: tolerate 1 year (release vs. premiere year), upgrade if wrong-year pairs slip through.
  if (vy > 1800 && ay > 1800 && Math.abs(vy - ay) > 1) return 'year_mismatch';
  const vc = cutOf(video);
  const ac = cutOf(audio);
  // shortcut: an unlabelled side passes (its duration is checked after the probe).
  if (vc && ac && vc !== ac) return 'cut_mismatch';
  if (sequelMarkers(video) !== sequelMarkers(audio)) return 'sequel_mismatch';
  const aliases = cleanTitles(options.titles);
  if (aliases.length > 0) {
    const vTitle = normalisedStreamTitle(video, aliases);
    const aTitle = normalisedStreamTitle(audio, aliases);
    if (vTitle && aTitle) {
      const directMatch = matchesAliasList(vTitle, [{ title: aTitle }]);
      if (!directMatch) {
        const metadataTitles = aliases.map((title) => ({ title }));
        const vKnown = matchesAliasList(vTitle, metadataTitles);
        const aKnown = matchesAliasList(aTitle, metadataTitles);
        // Two different known aliases of the requested title are fine; one
        // (or neither) matching metadata while the other differs is a conflict.
        if (!(vKnown && aKnown)) return 'title_mismatch';
      }
    }
  }
  return null;
}
