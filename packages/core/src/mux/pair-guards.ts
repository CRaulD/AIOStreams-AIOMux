import type { ParsedStream } from '../db/schemas.js';

/**
 * Cheap, pre-probe guards (no network). Each returns a reason string when the
 * stream/pair must be dropped, or null. Only fires on positive evidence in the
 * addon metadata: unlabelled streams always pass.
 */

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

/** Wrong episode / year / cut / sequel: an audio donor that is a different work than the video. */
export function pairingConflictReason(
  video: ParsedStream,
  audio: ParsedStream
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
  return null;
}
