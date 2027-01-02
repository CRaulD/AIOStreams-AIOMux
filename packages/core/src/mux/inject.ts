import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  Addon,
  ParsedStream,
  StreamMergeOrigin,
  StreamMergePreset,
  UserData,
} from '../db/schemas.js';
import { createLogger } from '../utils/index.js';
import {
  bestMuxVideo,
  isMergeVideoCandidate,
  muxRegistry,
  selectMuxPairAsync,
  streamMergeBestOfBothEnabled,
  videoHasTargetLanguage,
  type MuxAudioTrackDetails,
  type MuxPair,
  type StreamMergePoolOptions,
} from './index.js';
import {
  awaitInFlightAutoSync,
  buildReleaseSyncCacheKey,
  isHlsPlaybackActive,
  readPersistedSyncOffset,
  waitForHlsIdle,
  withAutoSyncSlot,
  writePersistedSyncOffset,
} from './hls-session.js';
import {
  aiomuxClientOnly,
  muxHlsCacheDir,
  muxLazyProbeEnabled,
} from './env.js';
import {
  detectDubOffsetSec,
  detectReferenceAudioOffsetSec,
  hasStrictCrossFileConsensus,
  hasStrictReferenceAudioConsensus,
  type DubOffsetResult,
} from './audio-sync.js';
import { SUSPICIOUS_SYNC_GAP_S } from './sync-limits.js';
import {
  aiomuxGuardEnabled,
  capacityDiagnosticMessage,
  capacityGuard,
  type CapacityDiagnosticCode,
  type CapacityLease,
} from './capacity-guard.js';
import {
  resolveStreamMergeHlsConfig,
  snapshotStreamMergePreset,
  streamMergeCardName,
  streamMergeHlsServerDefaults,
  type ResolvedStreamMergeHlsConfig,
  type StreamMergeCardSnapshot,
  type StreamMergeSessionSnapshot,
} from './presets.js';
import type { StreamMergeSelfAudioDelivery } from '../utils/stream-merge-hls.js';

const logger = createLogger('mux');

const MUX_ADDON = {
  instanceId: 'streammux',
  preset: { id: 'streammux', type: 'mux', options: {} },
  manifestUrl: 'https://aiostreams.example/mux/manifest.json',
  enabled: true,
  name: 'MUX',
  timeout: 60,
  formatPassthrough: true,
} as const;

export function shouldInjectLegacyMux(
  userData: UserData,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return !(
    env.STREAM_MERGE_ENABLED === '1' &&
    env.MUX_ENABLED === '1' &&
    userData.streamMerge?.enabled === true
  );
}

export async function injectMuxStreams(
  streams: ParsedStream[],
  baseUrl: string
): Promise<ParsedStream[]> {
  const pair = await selectMuxPairAsync(
    streams.filter((stream) => stream.addon.preset.type !== 'streammerge'),
    { timeoutMs: streamMergeSelectionTimeoutMs(), parallelAudioPrewarm: true }
  );
  if (!pair) return streams;

  const sessionId = muxRegistry.create(
    pair.video.url!,
    pair.audio.url!,
    pair.video.requestHeaders ?? pair.video.responseHeaders,
    pair.audio.requestHeaders ?? pair.audio.responseHeaders,
    pair.audioTrackIndex
  );

  logger.info(
    {
      sessionId,
      videoFilename: pair.video.filename,
      audioFilename: pair.audio.filename,
      audioTrackIndex: pair.audioTrackIndex,
    },
    'injecting MUX stream: video + PT audio'
  );

  const muxStream = {
    id: `mux-${sessionId}`,
    type: 'http',
    indexer: 'streammux',
    url: `${baseUrl}/mux/${sessionId}`,
    filename: pair.video.filename ?? 'MUX PT-BR',
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...pair.video.parsedFile,
      languages: ['Portuguese'],
    },
    addon: MUX_ADDON,
    originalName: 'MUX PT-BR',
    originalDescription: `Video: ${pair.video.filename ?? 'best'} + Audio PT-BR: ${pair.audio.filename ?? 'PT-BR'}`,
  } as unknown as ParsedStream;

  return [...streams, muxStream];
}

const STREAM_MERGE_ADDON: Addon = {
  instanceId: 'streammerge',
  preset: { id: 'streammerge', type: 'streammerge', options: {} },
  manifestUrl: 'https://aiostreams.example/stream-merge/manifest.json',
  enabled: true,
  name: 'AIOMux',
  timeout: 60,
  formatPassthrough: true,
};

/**
 * Best-of-both cards carry structured origin metadata, so under the flag the
 * user's Formatter renders them (with the origin block appended). Legacy flag
 * off keeps the passthrough card exactly as before.
 */
const STREAM_MERGE_FORMATTED_ADDON: Addon = {
  ...STREAM_MERGE_ADDON,
  formatPassthrough: false,
};

function streamMergeAddon(pinToTop: boolean): Addon {
  const base = streamMergeBestOfBothEnabled()
    ? STREAM_MERGE_FORMATTED_ADDON
    : STREAM_MERGE_ADDON;
  return pinToTop ? { ...base, pinPosition: 'top' as const } : base;
}

type StreamMergeLanguage = NonNullable<UserData['preferredLanguages']>[number];

function describeOrigin(stream: ParsedStream): string {
  const service = stream.service ? ` / ${stream.service.id}` : '';
  return `${stream.addon.name}${service}: ${stream.filename ?? 'unknown'}`;
}

function originPartOf(
  stream: ParsedStream
): NonNullable<StreamMergeOrigin['video']> {
  return {
    addonName: stream.addon.name ?? null,
    serviceId: stream.service?.id ?? null,
    filename: stream.filename ?? null,
  };
}

function audioOriginOf(
  stream: ParsedStream,
  language: string,
  details: MuxAudioTrackDetails | undefined
): NonNullable<StreamMergeOrigin['audio']> {
  const parts = audioTrackParts(details);
  const channelLabel =
    details?.channelLabel && details.channelLabel !== 'Unknown'
      ? details.channelLabel
      : details?.channels
        ? `${details.channels}ch`
        : null;
  return {
    addonName: stream.addon.name ?? null,
    serviceId: stream.service?.id ?? null,
    filename: stream.filename ?? null,
    language,
    codec: audioCodecDisplayName(details?.codec),
    channels: details?.channels ?? null,
    channelLabel,
    atmos: Boolean(details?.atmos),
    summary: parts.length > 0 ? parts.join(' ') : null,
  };
}

const AUDIO_CODEC_NAMES: Record<string, string> = {
  truehd: 'TrueHD',
  eac3: 'EAC3',
  'ec-3': 'EAC3',
  ac3: 'AC3',
  aac: 'AAC',
  dts: 'DTS',
  flac: 'FLAC',
  opus: 'OPUS',
};

function audioCodecDisplayName(
  codec: string | null | undefined
): string | null {
  if (!codec) return null;
  return AUDIO_CODEC_NAMES[codec] ?? codec.toUpperCase();
}

function audioTrackParts(details: MuxAudioTrackDetails | undefined): string[] {
  if (!details) return [];
  const codec = audioCodecDisplayName(details.codec);
  const parts: string[] = [];
  if (codec) parts.push(codec);
  if (details.atmos && !(codec ?? '').toLowerCase().includes('atmos')) {
    parts.push('Atmos');
  }
  if (details.channelLabel && details.channelLabel !== 'Unknown') {
    parts.push(details.channelLabel);
  } else if (details.channels) {
    parts.push(`${details.channels}ch`);
  }
  return parts;
}

function formatAudioTrackDetails(
  baseLabel: string,
  details: MuxAudioTrackDetails | undefined
): string {
  const parts = audioTrackParts(details);
  return parts.length > 0 ? `${baseLabel} · ${parts.join(' ')}` : baseLabel;
}

function presetOriginFields(
  card: StreamMergeCardSnapshot | undefined
): Pick<StreamMergeOrigin, 'presetId' | 'presetName' | 'presetIndex'> {
  return card
    ? {
        presetId: card.presetId,
        presetName: card.presetName,
        presetIndex: card.presetIndex,
      }
    : {};
}

function cardAddon(
  card: StreamMergeCardSnapshot | undefined,
  pinToTop: boolean
): Addon {
  const addon = streamMergeAddon(pinToTop);
  return card
    ? { ...addon, name: streamMergeCardName(card.presetName) }
    : addon;
}

const CLIENT_SYNC_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CLIENT_SYNC_CACHE_MAX_ENTRIES = 500;
const CLIENT_SYNC_MIN_DURATION_SEC = 60;
const CLIENT_SYNC_MIN_GAP_SEC = 0.5;
const CLIENT_SYNC_MIN_EMIT_MS = 50;
const CLIENT_SYNC_MAX_MS = 15_000;
const clientSyncCache = new Map<
  string,
  { delayMs: number; expiresAt: number }
>();
const clientSyncInFlight = new Map<string, Promise<number | undefined>>();

function clientSyncCacheKey(pair: MuxPair): string {
  const videoKey =
    pair.video.filename ??
    (pair.video.size ? String(pair.video.size) : undefined) ??
    pair.video.url?.split('?')[0] ??
    '';
  const audioKey =
    pair.audio.filename ??
    (pair.audio.size ? String(pair.audio.size) : undefined) ??
    pair.audio.url?.split('?')[0] ??
    '';
  return `${videoKey}|${audioKey}|${pair.audioTrackIndex}`;
}

/** Only a real cross-file result (never an intra-donor dub track offset) can drive Direct cards. */
export function isStrictClientCrossFileConsensus(
  result:
    | Pick<
        DubOffsetResult,
        'offsetSec' | 'confidence' | 'agreeingWindows' | 'spreadSec' | 'crossFile'
      >
    | null
    | undefined
): boolean {
  return result?.crossFile === true && hasStrictCrossFileConsensus(result);
}

export async function resolveClientAudioDelayMs(
  pair: MuxPair,
  timeoutMs = 8_000
): Promise<number | undefined> {
  if (!pair.video.url || !pair.audio.url || pair.video.url === pair.audio.url) {
    return undefined;
  }
  const gapSec =
    pair.videoDurationSec !== undefined && pair.audioDurationSec !== undefined
      ? Math.abs(pair.videoDurationSec - pair.audioDurationSec)
      : undefined;
  if (
    pair.requireSyncConfirm === true ||
    (gapSec !== undefined && gapSec > SUSPICIOUS_SYNC_GAP_S)
  ) {
    // Suspicious pairs are handled by HLS auto-sync; an intra-donor probe here
    // would be misleading and compete with playback for origin bandwidth.
    logger.info(
      {
        reason: 'suspicious-gap',
        requireSyncConfirm: pair.requireSyncConfirm,
        videoFilename: pair.video.filename,
        audioFilename: pair.audio.filename,
        videoDurationSec: pair.videoDurationSec,
        audioDurationSec: pair.audioDurationSec,
      },
      'client Stream Merge audio sync skipped'
    );
    return undefined;
  }
  const hasGap = gapSec !== undefined && gapSec >= CLIENT_SYNC_MIN_GAP_SEC;
  if (!pair.requireSyncConfirm && !hasGap) {
    return undefined;
  }
  const durationSec = pair.audioDurationSec ?? pair.videoDurationSec ?? 0;
  if (durationSec < CLIENT_SYNC_MIN_DURATION_SEC) {
    return undefined;
  }

  const key = clientSyncCacheKey(pair);
  const now = Date.now();
  const cached = clientSyncCache.get(key);
  if (cached && cached.expiresAt > now) {
    return Math.abs(cached.delayMs) >= CLIENT_SYNC_MIN_EMIT_MS
      ? cached.delayMs
      : undefined;
  }
  const existing = clientSyncInFlight.get(key);
  if (existing) return existing;

  const toClientDelayMs = (offsetSec: number): number =>
    Math.max(
      -CLIENT_SYNC_MAX_MS,
      Math.min(CLIENT_SYNC_MAX_MS, Math.round(-offsetSec * 1000))
    );

  const releaseKey = buildReleaseSyncCacheKey({
    videoFilename: pair.video.filename,
    videoDurationSec: pair.videoDurationSec,
    audioUrl: pair.audio.url,
    audioFilename: pair.audio.filename,
    audioDurationSec: pair.audioDurationSec,
    audioTrackIndex: pair.audioTrackIndex,
  });
  const cacheRoot = path.join(muxHlsCacheDir(), 'follow-seek');

  const storeCache = (delayMs: number) => {
    if (clientSyncCache.size >= CLIENT_SYNC_CACHE_MAX_ENTRIES) {
      const oldestKey = clientSyncCache.keys().next().value;
      if (oldestKey !== undefined) clientSyncCache.delete(oldestKey);
    }
    clientSyncCache.set(key, {
      delayMs,
      expiresAt: now + CLIENT_SYNC_CACHE_TTL_MS,
    });
  };

  let pending!: Promise<number | undefined>;
  pending = (async (): Promise<number | undefined> => {
    const deadlineAt = Date.now() + timeoutMs;
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(),
      Math.max(100, timeoutMs)
    );
    timer.unref?.();
    try {
      // 1. Reuse persisted release offset (`sync-offsets.json`) with 0 ffmpeg.
      if (releaseKey) {
        const persisted = await readPersistedSyncOffset(cacheRoot, releaseKey).catch(
          () => undefined
        );
        if (persisted) {
          const delayMs = toClientDelayMs(persisted.offsetSec);
          storeCache(delayMs);
          return Math.abs(delayMs) >= CLIENT_SYNC_MIN_EMIT_MS
            ? delayMs
            : undefined;
        }
        // 2. Join an already running HLS auto-sync for the same release key.
        const shared = awaitInFlightAutoSync(
          releaseKey,
          timeoutController.signal
        );
        if (shared) {
          const resolved = await shared;
          if (resolved && !resolved.incompatibleCut && !resolved.mismatch) {
            const delayMs = toClientDelayMs(resolved.offsetSec);
            storeCache(delayMs);
            return Math.abs(delayMs) >= CLIENT_SYNC_MIN_EMIT_MS
              ? delayMs
              : undefined;
          }
          return undefined;
        }
      }

      // 3. Run inside the global 1-slot auto-sync semaphore (preemptible by
      //    interactive HLS playback) so presets never compete for bandwidth.
      let preempted = false;
      const result = await withAutoSyncSlot(
        'background',
        timeoutController.signal,
        async (slotSignal) => {
          const onSlotAbort = () => {
            if (!timeoutController.signal.aborted) preempted = true;
          };
          slotSignal.addEventListener('abort', onSlotAbort, { once: true });
          try {
            // Re-check disk cache in case another job just persisted it.
            if (releaseKey) {
              const persisted = await readPersistedSyncOffset(
                cacheRoot,
                releaseKey
              ).catch(() => undefined);
              if (persisted) {
                return {
                  offsetSec: persisted.offsetSec,
                  confidence: persisted.confidence,
                  fromCache: true as const,
                };
              }
            }
            const remaining = Math.max(500, deadlineAt - Date.now());
            if (
              pair.videoDurationSec !== undefined &&
              pair.audioDurationSec !== undefined
            ) {
              const refResult = await detectReferenceAudioOffsetSec({
                videoUrl: pair.video.url!,
                audioUrl: pair.audio.url!,
                audioTrackIndex: pair.audioTrackIndex,
                videoDurationSec: pair.videoDurationSec,
                audioDurationSec: pair.audioDurationSec,
                ...(pair.videoSnapshot
                  ? { videoSnapshot: pair.videoSnapshot }
                  : {}),
                ...(pair.audioSnapshot
                  ? { audioSnapshot: pair.audioSnapshot }
                  : {}),
                allowCrossLanguageFallback: true,
                timeoutMs: remaining,
                signal: slotSignal,
                diagnostics: { caller: 'inject' },
              });
              if (
                refResult &&
                hasStrictReferenceAudioConsensus(refResult)
              ) {
                return {
                  offsetSec: refResult.offsetSec,
                  confidence: refResult.confidence,
                  fromCache: false as const,
                };
              }
            }
            if (slotSignal.aborted) return null;
            const remainingDub = deadlineAt - Date.now();
            if (remainingDub < 1_500) return null;
            const initialOffsetSec =
              pair.videoDurationSec !== undefined &&
              pair.audioDurationSec !== undefined
                ? pair.audioDurationSec - pair.videoDurationSec
                : undefined;
            const dubResult = await detectDubOffsetSec({
              audioUrl: pair.audio.url!,
              audioTrackIndex: pair.audioTrackIndex,
              referenceUrl: pair.video.url!,
              durationSec,
              initialOffsetSec,
              ...(pair.audioSnapshot
                ? { audioSnapshot: pair.audioSnapshot }
                : {}),
              ...(pair.videoSnapshot
                ? { referenceSnapshot: pair.videoSnapshot }
                : {}),
              timeoutMs: remainingDub,
              signal: slotSignal,
              diagnostics: { caller: 'inject' },
            });
            if (dubResult && isStrictClientCrossFileConsensus(dubResult)) {
              return {
                offsetSec: dubResult.offsetSec,
                confidence: dubResult.confidence,
                fromCache: false as const,
              };
            }
            return null;
          } finally {
            slotSignal.removeEventListener('abort', onSlotAbort);
          }
        }
      );

      if (result) {
        if (!result.fromCache && releaseKey) {
          await writePersistedSyncOffset(
            cacheRoot,
            releaseKey,
            result.offsetSec,
            result.confidence
          ).catch(() => {});
        }
        const delayMs = toClientDelayMs(result.offsetSec);
        storeCache(delayMs);
        return Math.abs(delayMs) >= CLIENT_SYNC_MIN_EMIT_MS
          ? delayMs
          : undefined;
      }
      // Do not cache 0 when preempted by interactive HLS playback; the next
      // listing will read the offset HLS persisted to sync-offsets.json.
      if (!preempted) {
        storeCache(0);
      }
      return undefined;
    } catch (error) {
      logger.debug(
        {
          err: error instanceof Error ? error.message : String(error),
          videoFilename: pair.video.filename,
          audioFilename: pair.audio.filename,
        },
        'client Stream Merge audio sync probe skipped'
      );
      return undefined;
    } finally {
      clearTimeout(timer);
      if (clientSyncInFlight.get(key) === pending) {
        clientSyncInFlight.delete(key);
      }
    }
  })();
  clientSyncInFlight.set(key, pending);
  return pending;
}

export function buildClientMergeStream(
  pair: MuxPair,
  label: string,
  pinToTop = false,
  card?: StreamMergeCardSnapshot,
  audioDelayMs?: number
): ParsedStream {
  const { video, audio } = pair;
  const audioHeaders = audio.requestHeaders ?? audio.responseHeaders;
  const cardLabel =
    streamMergeBestOfBothEnabled() && pair.audioTrack
      ? formatAudioTrackDetails(label, pair.audioTrack)
      : label;
  return {
    // Preserve every video-derived sort/SEL field, including precomputed scores.
    ...video,
    id: card
      ? `stream-merge-client-${card.presetId}-${video.id}`
      : `stream-merge-client-${video.id}`,
    type: 'http',
    indexer: 'streammerge',
    url: video.url!,
    filename: video.filename ?? `AIOMux ${label}`,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...video.parsedFile,
      languages: [
        ...new Set([...(video.parsedFile?.languages ?? []), cardLabel]),
      ],
    },
    addon: cardAddon(card, pinToTop),
    streamMergeOrigin: {
      mode: 'confirmed',
      label,
      ...presetOriginFields(card),
      video: originPartOf(video),
      audio: audioOriginOf(audio, label, pair.audioTrack),
    },
    originalName: card
      ? streamMergeCardName(card.presetName)
      : 'AIOMux (client)',
    originalDescription: `Video [${describeOrigin(video)}] + Audio ${cardLabel} [${describeOrigin(audio)}]. The player must support behaviorHints.audioUrl.`,
    otherBehaviorHints: {
      ...video.otherBehaviorHints,
      audioUrl: audio.url!,
      ...(audioHeaders && Object.keys(audioHeaders).length > 0
        ? { audioHeaders }
        : {}),
      ...(pair.audioLanguage ? { audioDelayLanguage: pair.audioLanguage } : {}),
      ...(typeof audioDelayMs === 'number' &&
      Number.isFinite(audioDelayMs) &&
      Math.abs(audioDelayMs) >= CLIENT_SYNC_MIN_EMIT_MS
        ? { audioDelayMs: Math.round(audioDelayMs) }
        : {}),
    },
    // The client fetches the video directly; do not leak donor alternatives.
    failoverVariants: undefined,
    passthrough: undefined,
    preloading: undefined,
    nzbUrl: undefined,
    infoUrl: undefined,
    releaseKey: undefined,
    servers: undefined,
    rarUrls: undefined,
    zipUrls: undefined,
    '7zipUrls': undefined,
    tgzUrls: undefined,
    tarUrls: undefined,
    ytId: undefined,
    externalUrl: undefined,
    message: undefined,
    error: undefined,
  };
}

/** Merge-scoped options on top of the positional arguments kept for callers. */
/**
 * Per-request hook for a second chance after the list wait expires: when the
 * background selection confirms a pair while the outer response is still
 * assembling, these tasks upgrade the timeout diagnostic (or append the card)
 * without restarting selection.
 */
export interface StreamMergeDeferredCards {
  tasks: Array<(streams: ParsedStream[]) => ParsedStream[]>;
}

export function createStreamMergeDeferredCards(): StreamMergeDeferredCards {
  return { tasks: [] };
}

export function applyStreamMergeDeferredCards(
  streams: ParsedStream[],
  deferred: StreamMergeDeferredCards | undefined
): ParsedStream[] {
  if (!deferred || deferred.tasks.length === 0) return streams;
  let current = streams;
  for (const task of deferred.tasks) {
    try {
      current = task(current);
    } catch (error) {
      logger.warn(
        {
          err: error instanceof Error ? error.message : String(error),
        },
        'Stream Merge second-chance card upgrade failed'
      );
    }
  }
  return current;
}

export interface StreamMergeInjectionOptions extends StreamMergePoolOptions {
  /** Expose only the injected merge stream, not the donor candidates. */
  onlyMerged?: boolean;
  /** Bypass AIOMUX_CLIENT_ONLY for trusted accounts. */
  allowServerHls?: boolean;
  /** How long the listing may wait for a confirmed pair (HLS mode only). */
  waitBudgetMs?: number;
  /** Keep the caller's (Sorter) video order through selection. */
  preserveVideoOrder?: boolean;
  /** Structural donors hidden from the visible list (AIOMux independent pool). */
  hiddenDonors?: ParsedStream[];
  /** Requested metadata titles (original + aliases) used by the title guard. */
  titles?: string[];
  /** Caller/tenant scope so selectionReuseCache never leaks sessions across users. */
  userScope?: string;
  /** User data used when preset sortMode is 'global' or 'custom'. */
  userData?: UserData;
  /** Content type used to pick global movies/series/anime sort criteria. */
  mediaType?: 'movie' | 'series' | 'anime';
  /** Override the background selection deadline (tests only). */
  selectionTimeoutMs?: number;
  /** Per-role probe concurrency for listing-time selection (ignored for lazy playback). */
  probeConcurrency?: number;
  /** Collects second-chance upgrades for selections that time out on the list wait. */
  deferredCards?: StreamMergeDeferredCards;
}

/** How long a playback request waits for a pending selection before a retryable 504. */
export const STREAM_MERGE_SELECTION_TIMEOUT_MS = 14_000;
/**
 * Probe work keeps running briefly after the request wait expires so the next
 * click/reconnect joins a nearly finished selection instead of restarting cold.
 */
const SELECTION_WORK_GRACE_MS = 1_000;
/** Total listing budget the wait below is carved out of. */
export const STREAM_MERGE_LIST_TOTAL_TARGET_MS = 20_000;
export const STREAM_MERGE_LIST_MIN_WAIT_MS = 6_000;
export const STREAM_MERGE_LIST_MAX_WAIT_MS = 12_000;
const SELECTION_REUSE_TTL_MS = 45_000;
const SELECTION_RETRY_DELAY_MS = 1_000;
/** Only retry a null selection that failed fast; a near-deadline failure is a real miss. */
const SELECTION_RETRY_MAX_FIRST_MS = 8_000;
const SELECTION_REUSE_MAX_ENTRIES = 64;

interface SelectionReuseEntry {
  sessionId: string;
  createdAt: number;
  selectedPair: MuxPair | null;
  directOnly?: boolean;
}

const selectionReuseCache = new Map<string, SelectionReuseEntry>();

/** Clears the short-lived selection reuse cache (used by tests). */
export function clearStreamMergeSelectionCache(): void {
  selectionReuseCache.clear();
}

function stableVideoIdentity(video: ParsedStream): string {
  const url = video.url ?? '';
  let origin = '';
  let pathname = url;
  try {
    const parsed = new URL(url);
    origin = parsed.origin;
    pathname = parsed.pathname;
  } catch {
    // keep raw url
  }
  if (video.filename) {
    return `${origin}|${video.filename}:${video.size ?? 0}`;
  }
  return `${origin}${pathname}:${video.size ?? 0}`;
}

function videoAuthScope(video: ParsedStream): string {
  const headers = video.requestHeaders
    ? Object.entries(video.requestHeaders).sort(([a], [b]) =>
        a.localeCompare(b)
      )
    : null;
  return createHash('sha256')
    .update(JSON.stringify({ url: video.url ?? '', headers }))
    .digest('hex');
}

export function buildSelectionReuseKey(
  mode: 'server' | 'client' | 'hls',
  baseUrl: string,
  label: string,
  preferred: string[],
  video: ParsedStream,
  trustedAudioAddons: string[] | undefined,
  poolOptions: StreamMergePoolOptions,
  preserveVideoOrder: boolean | undefined,
  extra?: {
    userScope?: string;
    titles?: string[];
    selfAudioDelivery?: StreamMergeSelfAudioDelivery;
    presetId?: string;
    hls?: ResolvedStreamMergeHlsConfig;
    includeOriginalAudio?: boolean;
  }
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        mode,
        baseUrl,
        label,
        preferred,
        videoIdentity: stableVideoIdentity(video),
        // Always scope by caller identity; fall back to full URL+headers hash
        // when a direct caller omits userScope so auth-bearing URLs never leak.
        scope: extra?.userScope ?? `anon:${videoAuthScope(video)}`,
        titles: extra?.titles ?? null,
        selfAudioDelivery: extra?.selfAudioDelivery ?? 'hls',
        trustedAudioAddons: trustedAudioAddons ?? null,
        poolOptions,
        preserveVideoOrder: Boolean(preserveVideoOrder),
        includeOriginalAudio: extra?.includeOriginalAudio === true,
        bestOfBoth: streamMergeBestOfBothEnabled(),
        ...(extra?.presetId
          ? { presetId: extra.presetId, hls: extra.hls }
          : {}),
      })
    )
    .digest('hex');
}

function getReusableSelection(key: string): SelectionReuseEntry | undefined {
  const entry = selectionReuseCache.get(key);
  if (!entry) return undefined;
  const expired = Date.now() - entry.createdAt > SELECTION_REUSE_TTL_MS;
  const usable =
    (entry.directOnly === true && entry.selectedPair !== null) ||
    Boolean(muxRegistry.peek(entry.sessionId));
  if (expired || !usable) {
    selectionReuseCache.delete(key);
    return undefined;
  }
  return entry;
}

function rememberSelection(key: string, entry: SelectionReuseEntry): void {
  if (selectionReuseCache.size >= SELECTION_REUSE_MAX_ENTRIES) {
    const oldest = selectionReuseCache.keys().next().value;
    if (oldest !== undefined) selectionReuseCache.delete(oldest);
  }
  selectionReuseCache.set(key, entry);
}

/** Deadline for the background selection, env-overridable like other timings. */
export function streamMergeSelectionTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.STREAM_MERGE_SELECTION_TIMEOUT_MS?.trim();
  if (!raw) return STREAM_MERGE_SELECTION_TIMEOUT_MS;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isFinite(value) || value <= 0) {
    logger.warn(
      { value: '<invalid>' },
      'invalid STREAM_MERGE_SELECTION_TIMEOUT_MS; using default'
    );
    return STREAM_MERGE_SELECTION_TIMEOUT_MS;
  }
  return value;
}

/**
 * Adaptive budget the listing spends waiting for a confirmed pair: the target
 * minus what the addon fetch already cost, clamped to [min, max].
 * `STREAM_MERGE_LIST_MAX_WAIT_MS` overrides the max (0 disables the wait).
 */
export function computeStreamMergeWaitBudgetMs(
  elapsedMs: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.STREAM_MERGE_LIST_MAX_WAIT_MS?.trim();
  const envMax = raw === undefined || raw === '' ? NaN : Number(raw);
  const maxWait =
    raw !== undefined && raw !== '' && Number.isFinite(envMax) && envMax >= 0
      ? envMax
      : STREAM_MERGE_LIST_MAX_WAIT_MS;
  if (maxWait === 0) return 0;
  const minWait = Math.min(STREAM_MERGE_LIST_MIN_WAIT_MS, maxWait);
  return Math.max(
    minWait,
    Math.min(
      maxWait,
      STREAM_MERGE_LIST_TOTAL_TARGET_MS - Math.max(0, elapsedMs)
    )
  );
}

/**
 * Whether the list request should wait for a confirmed pair before injecting
 * the card. Inject maps every non-client mode to HLS playback; best-of-both
 * only emits confirmed cards, so legacy `server` configs also get the wait
 * budget to inject one with the real audio track details. Off under the flag,
 * `server` keeps its validated behavior (instant pending card).
 */
export function streamMergeListWaitBudgetMs(
  streamMerge: UserData['streamMerge'],
  elapsedMs: number,
  env: NodeJS.ProcessEnv = process.env
): number | undefined {
  if (streamMerge?.enabled !== true || env.STREAM_MERGE_ENABLED !== '1') {
    return undefined;
  }
  const bestOfBoth = streamMergeBestOfBothEnabled(env);
  if (
    bestOfBoth &&
    Array.isArray(streamMerge.presets) &&
    streamMerge.presets.length > 0
  ) {
    const wantsWait = streamMerge.presets.some(
      (preset) => preset.enabled !== false && preset.mode !== 'client'
    );
    return wantsWait
      ? computeStreamMergeWaitBudgetMs(elapsedMs, env)
      : undefined;
  }
  if (
    streamMerge.mode !== 'hls' &&
    !(bestOfBoth && streamMerge.mode !== 'client')
  ) {
    return undefined;
  }
  return computeStreamMergeWaitBudgetMs(elapsedMs, env);
}

/**
 * The card for a pending or confirmed selection. The confirmed form keeps the
 * winning video's real metadata (filename, size, HDR/DV/SDR, duration, bitrate).
 */
export function buildServerOrHlsMergeStream(
  video: ParsedStream,
  sessionId: string,
  baseUrl: string,
  label: string,
  mode: 'server' | 'client' | 'hls',
  pinToTop: boolean,
  confirmedAudio?: ParsedStream,
  confirmedAudioTrack?: MuxAudioTrackDetails,
  card?: StreamMergeCardSnapshot
): ParsedStream {
  const cardLabel =
    confirmedAudio && streamMergeBestOfBothEnabled() && confirmedAudioTrack
      ? formatAudioTrackDetails(label, confirmedAudioTrack)
      : label;
  const cardName = card ? streamMergeCardName(card.presetName) : 'AIOMux';
  return {
    // Preserve every video-derived sort/SEL field, including precomputed scores.
    ...video,
    id: `stream-merge-${sessionId}`,
    type: 'http',
    indexer: 'streammerge',
    url:
      mode === 'hls'
        ? `${baseUrl}/mux/${sessionId}/index.m3u8`
        : `${baseUrl}/mux/${sessionId}`,
    filename: video.filename ?? `AIOMux ${label}`,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...video.parsedFile,
      languages: [
        ...new Set([...(video.parsedFile?.languages ?? []), cardLabel]),
      ],
    },
    addon: cardAddon(card, pinToTop),
    streamMergeOrigin: {
      mode: confirmedAudio ? 'confirmed' : 'pending',
      label,
      ...presetOriginFields(card),
      video: originPartOf(video),
      ...(confirmedAudio
        ? {
            audio: audioOriginOf(confirmedAudio, label, confirmedAudioTrack),
          }
        : {}),
    },
    originalName: cardName,
    originalDescription: confirmedAudio
      ? `AIOMux ready: Video [${describeOrigin(video)}] + Audio ${cardLabel} [${describeOrigin(confirmedAudio)}].`
      : `AIOMux pending: Video [${describeOrigin(video)}]. Audio ${label} will be strictly validated when playback starts; no pair is confirmed yet.`,
    // The session owns source headers/playback; do not leak donor alternatives.
    service: undefined,
    proxied: undefined,
    requestHeaders: undefined,
    responseHeaders: undefined,
    nzbUrl: undefined,
    infoUrl: undefined,
    releaseKey: undefined,
    servers: undefined,
    rarUrls: undefined,
    zipUrls: undefined,
    '7zipUrls': undefined,
    tgzUrls: undefined,
    tarUrls: undefined,
    ytId: undefined,
    externalUrl: undefined,
    failoverVariants: undefined,
    passthrough: undefined,
    preloading: undefined,
    otherBehaviorHints: mode === 'hls' ? { notWebReady: true } : undefined,
    notWebReady: mode === 'hls' ? true : video.notWebReady,
    message: undefined,
    error: undefined,
    // Filters/sort/limit see video-only metadata; /mux does the real A/V processing.
    size: video.size,
    duration: video.duration,
    bitrate: video.bitrate,
  };
}

/**
 * Confirmed card for a winning video that already carries the target audio.
 * It points at the original video URL instead of creating an HLS session and
 * keeps the native playback headers/hints so the player fetches the file
 * directly. This mode is opt-in (`streamMerge.selfAudioDelivery === 'direct'`).
 */
export function buildDirectMergeStream(
  video: ParsedStream,
  label: string,
  pinToTop = false,
  confirmedAudioTrack?: MuxAudioTrackDetails,
  card?: StreamMergeCardSnapshot
): ParsedStream {
  const cardLabel =
    streamMergeBestOfBothEnabled() && confirmedAudioTrack
      ? formatAudioTrackDetails(label, confirmedAudioTrack)
      : label;
  const cardName = card ? streamMergeCardName(card.presetName) : 'AIOMux';
  return {
    ...video,
    id: `stream-merge-direct-${card ? `${card.presetId}-` : ''}${video.id}`,
    type: 'http',
    indexer: 'streammerge',
    url: video.url!,
    filename: video.filename ?? `AIOMux ${label}`,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      ...video.parsedFile,
      languages: [
        ...new Set([...(video.parsedFile?.languages ?? []), cardLabel]),
      ],
    },
    addon: cardAddon(card, pinToTop),
    streamMergeOrigin: {
      mode: 'confirmed',
      label,
      ...presetOriginFields(card),
      video: originPartOf(video),
      audio: audioOriginOf(video, label, confirmedAudioTrack),
    },
    originalName: cardName,
    originalDescription: `AIOMux direct: Video [${describeOrigin(video)}] + Audio ${cardLabel} [${describeOrigin(video)}].`,
    // Reuse the original file as-is: keep its URL/headers/player hints and only
    // drop extra donor alternatives.
    nzbUrl: undefined,
    infoUrl: undefined,
    releaseKey: undefined,
    servers: undefined,
    rarUrls: undefined,
    zipUrls: undefined,
    '7zipUrls': undefined,
    tgzUrls: undefined,
    tarUrls: undefined,
    ytId: undefined,
    externalUrl: undefined,
    failoverVariants: undefined,
    passthrough: undefined,
    preloading: undefined,
    message: undefined,
    error: undefined,
  };
}

/**
 * Non-playable diagnostic card emitted when the capacity guard blocks a preset
 * or its selection fails for operational reasons. It carries no donor URL,
 * headers or session id, so it can never start playback or leak the stream.
 */
export function buildDiagnosticMergeStream(
  preset: StreamMergePreset,
  label: string,
  pinToTop: boolean,
  card: StreamMergeCardSnapshot,
  code: CapacityDiagnosticCode
): ParsedStream {
  const message = capacityDiagnosticMessage(code);
  const name = streamMergeCardName(card.presetName);
  const addon = streamMergeAddon(pinToTop);
  return {
    id: `stream-merge-diagnostic-${preset.id}`,
    type: 'http',
    indexer: 'streammerge',
    url: undefined,
    filename: name,
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: [label],
    },
    addon: {
      ...addon,
      name,
      formatPassthrough: true,
    },
    streamMergeOrigin: {
      mode: 'diagnostic',
      label,
      ...presetOriginFields(card),
      diagnostic: {
        code: message.code,
        title: message.title,
        description: message.description,
        retryable: message.retryable,
      },
    },
    originalName: name,
    originalDescription:
      `⚠️ ${message.title}\n${message.description}\n\n` +
      `Diagnostic card · ${message.code}${message.retryable ? ' · retryable' : ''}`,
    // Never copy donor metadata or playback affordances into a diagnostic card.
    service: undefined,
    proxied: undefined,
    requestHeaders: undefined,
    responseHeaders: undefined,
    failoverVariants: undefined,
    passthrough: undefined,
    preloading: undefined,
    nzbUrl: undefined,
    infoUrl: undefined,
    releaseKey: undefined,
    servers: undefined,
    rarUrls: undefined,
    zipUrls: undefined,
    '7zipUrls': undefined,
    tgzUrls: undefined,
    tarUrls: undefined,
    ytId: undefined,
    externalUrl: undefined,
    otherBehaviorHints: undefined,
    notWebReady: true,
    message: undefined,
    error: undefined,
    size: undefined,
    duration: undefined,
    bitrate: undefined,
  } as unknown as ParsedStream;
}

const warmedHlsSessions = new Set<string>();
let hlsWarmQueue: Promise<void> = Promise.resolve();

/** Warm URL for the follow-seek session (server route is `/mux/:sessionId/index.m3u8`). */
export function warmHlsSessionUrl(baseUrl: string, sessionId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/mux/${encodeURIComponent(sessionId)}/index.m3u8?warm=1`;
}

function warmConfirmedHlsSession(
  baseUrl: string,
  sessionId: string,
  enabled = process.env.MUX_HLS_PREFETCH === '1'
): void {
  if (
    !enabled ||
    !/^https?:\/\//i.test(baseUrl) ||
    warmedHlsSessions.has(sessionId)
  ) {
    return;
  }
  if (warmedHlsSessions.size >= 100) {
    const oldest = warmedHlsSessions.values().next().value;
    if (oldest) warmedHlsSessions.delete(oldest);
  }
  warmedHlsSessions.add(sessionId);
  const url = warmHlsSessionUrl(baseUrl, sessionId);
  const fire = async () => {
    if (isHlsPlaybackActive()) {
      await waitForHlsIdle(8_000);
    }
    await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => {});
  };
  hlsWarmQueue = hlsWarmQueue.then(fire, fire);
}

export async function injectStreamMergeStreams(
  streams: ParsedStream[],
  baseUrl: string,
  language?: StreamMergeLanguage,
  languages?: string[],
  pinToTop = false,
  trustedAudioAddons?: string[],
  refreshStreams?: () => Promise<ParsedStream[]>,
  mode: 'server' | 'client' | 'hls' = 'server',
  options: StreamMergeInjectionOptions = {}
): Promise<ParsedStream[]> {
  mode = aiomuxClientOnly() && !options.allowServerHls ? 'client' : mode;
  const preferred = language ? [language] : (languages?.filter(Boolean) ?? []);
  const isDonor = (stream: ParsedStream): boolean =>
    !['streammerge', 'streammux'].includes(stream.addon.preset.type) &&
    !['streammerge', 'streammux'].includes(stream.indexer ?? '');
  const poolOptions: StreamMergePoolOptions = {
    minResolution: options.minResolution,
    maxResolution: options.maxResolution,
    preferredResolutions: options.preferredResolutions,
    maxSizeGb: options.maxSizeGb,
    maxBitrateMbps: options.maxBitrateMbps,
    videoAddons: options.videoAddons,
    audioAddons: options.audioAddons,
    streamTypes: options.streamTypes,
    filters: options.filters,
    videoSort: options.videoSort
      ? {
          ...options.videoSort,
          userData: options.videoSort.userData ?? options.userData,
          mediaType: options.videoSort.mediaType ?? options.mediaType,
        }
      : undefined,
  };
  const selectionOptions = {
    language,
    languages: preferred.length > 0 ? preferred : undefined,
    trustedAudioAddons,
    preserveVideoOrder: options.preserveVideoOrder,
    ...(options.titles ? { titles: options.titles } : {}),
    ...poolOptions,
  };
  const combineDonors = (...lists: ParsedStream[][]): ParsedStream[] => {
    const byId = new Map<string, ParsedStream>();
    for (const list of lists) {
      for (const stream of list) {
        if (!isDonor(stream) || byId.has(stream.id)) continue;
        byId.set(stream.id, stream);
      }
    }
    return [...byId.values()];
  };
  const hiddenCandidates = options.hiddenDonors ?? [];
  const candidates = combineDonors(streams.filter(isDonor), hiddenCandidates);
  if (preferred.length === 0) {
    logger.info(
      { mode, reason: 'no_target_language' },
      'Stream Merge skipped: no target audio language configured'
    );
    return streams;
  }
  const label = language ?? preferred[0]!;
  const video = bestMuxVideo(
    candidates,
    poolOptions,
    options.preserveVideoOrder
  );
  if (!video) {
    const eligibleVideos = candidates.filter((stream) =>
      isMergeVideoCandidate(stream, poolOptions)
    ).length;
    const fields = {
      mode,
      language: label,
      reason: 'no_eligible_video',
      candidates: candidates.length,
      eligibleVideos,
      onlyMerged: options.onlyMerged === true,
    };
    if (options.onlyMerged) {
      logger.warn(
        fields,
        'onlyMerged is on but no eligible video donor was found; returning the full stream list'
      );
    } else {
      logger.info(fields, 'Stream Merge skipped: no eligible video donor');
    }
    return streams;
  }

  // The winning video already carries the target audio: muxing would only add
  // a ghost card, so keep the native stream. Best-of-both instead probes its
  // real track and only skips the card if that self track beats external donors.
  if (
    !streamMergeBestOfBothEnabled() &&
    videoHasTargetLanguage(video, preferred, language)
  ) {
    logger.info(
      {
        mode,
        language: label,
        languages: preferred,
        reason: 'winner_already_target_language',
        videoFilename: video.filename,
        videoLanguages: video.parsedFile?.languages ?? [],
        videoAudioTrackLanguages: (video.parsedFile?.audioTracks ?? [])
          .map((track) => track.lang)
          .filter((lang): lang is string => Boolean(lang)),
        videoAddon: video.addon?.name,
        pinToTop,
      },
      'Stream Merge skipped: winning video already has target language'
    );
    if (!pinToTop) return streams;
    // No AIOMux card (avoids a duplicate), but honor pinToTop: a cloned addon
    // view for this one stream lets the final Sorter place the native winner
    // first without mutating the shared addon or any other stream.
    return streams.map((stream) =>
      stream === video
        ? { ...stream, addon: { ...stream.addon, pinPosition: 'top' as const } }
        : stream
    );
  }

  if (mode === 'client') {
    try {
      const refreshedCandidates = refreshStreams
        ? combineDonors(await refreshStreams(), hiddenCandidates)
        : candidates;
      const pair = await selectMuxPairAsync(refreshedCandidates, {
        ...selectionOptions,
        ...(options.probeConcurrency !== undefined
          ? { probeConcurrency: options.probeConcurrency }
          : {}),
        timeoutMs: 15_000,
        parallelAudioPrewarm: true,
        preferSmallestDonor: true,
      });
      if (
        !pair ||
        (streamMergeBestOfBothEnabled()
          ? pair.video.url === pair.audio.url
          : videoHasTargetLanguage(pair.video, preferred, language))
      ) {
        logger.warn(
          { language: label },
          'client Stream Merge selection skipped (no pair or video already has the target language)'
        );
        return streams;
      }
      const audioDelayMs = await resolveClientAudioDelayMs(pair);
      logger.info(
        {
          language: label,
          videoFilename: pair.video.filename,
          audioFilename: pair.audio.filename,
          ...(audioDelayMs !== undefined ? { audioDelayMs } : {}),
        },
        'injecting client Stream Merge stream'
      );
      const mergeStream = buildClientMergeStream(
        pair,
        label,
        pinToTop,
        undefined,
        audioDelayMs
      );
      return options.onlyMerged ? [mergeStream] : [...streams, mergeStream];
    } catch (error) {
      logger.warn(
        {
          err: error instanceof Error ? error.message : String(error),
          language: label,
        },
        'client Stream Merge selection failed, skipping injection'
      );
      return streams;
    }
  }

  // Coalesce concurrent/back-to-back stream list requests for the same title so
  // players like Nuvio don't trigger two parallel probe batches against origins.
  const reuseKey =
    options.selectionTimeoutMs === undefined && video.url
      ? buildSelectionReuseKey(
          mode,
          baseUrl,
          label,
          preferred,
          video,
          trustedAudioAddons,
          poolOptions,
          options.preserveVideoOrder,
          { userScope: options.userScope, titles: options.titles }
        )
      : undefined;
  const lazyProbe =
    muxLazyProbeEnabled() && (mode === 'hls' || mode === 'server');
  let reuseEntry = reuseKey ? getReusableSelection(reuseKey) : undefined;
  let sessionId: string;
  if (reuseEntry) {
    sessionId = reuseEntry.sessionId;
    logger.debug(
      { sessionId, language: label },
      'reusing in-flight/recent Stream Merge selection'
    );
  } else {
    const entry: SelectionReuseEntry = {
      sessionId: '',
      createdAt: Date.now(),
      selectedPair: null,
    };
    const useFreshListDirectly =
      lazyProbe ||
      (mode === 'hls' &&
        options.waitBudgetMs !== undefined &&
        options.waitBudgetMs > 0);
    sessionId = muxRegistry.createPending(async () => {
      try {
        // When HLS list-wait starts selection immediately, `streams` was just
        // fetched milliseconds ago; calling refreshStreams() again wastes the
        // entire 8s wait budget re-querying every addon before probing starts.
        const refreshedCandidates =
          refreshStreams && !useFreshListDirectly
            ? combineDonors(await refreshStreams(), hiddenCandidates)
            : candidates;
        const selectionTimeoutMs =
          options.selectionTimeoutMs ?? streamMergeSelectionTimeoutMs();
        const workTimeoutMs =
          options.selectionTimeoutMs === undefined
            ? selectionTimeoutMs + SELECTION_WORK_GRACE_MS
            : selectionTimeoutMs;
        const selectFrom = (candidates: ParsedStream[]) =>
          selectMuxPairAsync(candidates, {
            ...selectionOptions,
            ...(options.probeConcurrency !== undefined && !lazyProbe
              ? { probeConcurrency: options.probeConcurrency }
              : {}),
            timeoutMs: workTimeoutMs,
            waitBudgetMs: options.waitBudgetMs,
            parallelAudioPrewarm: true,
            preferSmallestDonor: true,
          });
        const startedAt = Date.now();
        let pair = await selectFrom(refreshedCandidates);
        // Cold origins often time out all at once and answer a moment later; one
        // background retry (refreshing addons when available) turns that into a
        // ready card instead of re-probing the exact same stalled list.
        if (
          !pair &&
          options.selectionTimeoutMs === undefined &&
          Date.now() - startedAt < SELECTION_RETRY_MAX_FIRST_MS
        ) {
          await new Promise((r) => setTimeout(r, SELECTION_RETRY_DELAY_MS));
          if (isHlsPlaybackActive()) {
            await waitForHlsIdle(8_000);
          }
          const retryCandidates = refreshStreams
            ? combineDonors(
                await refreshStreams().catch(() => refreshedCandidates),
                hiddenCandidates
              )
            : refreshedCandidates;
          pair = await selectFrom(retryCandidates);
        }
        entry.selectedPair = pair;
        if (pair && mode === 'hls' && entry.sessionId) {
          warmConfirmedHlsSession(baseUrl, entry.sessionId);
        }
        if (!pair && reuseKey && selectionReuseCache.get(reuseKey) === entry) {
          selectionReuseCache.delete(reuseKey);
        }
        return pair;
      } catch (error) {
        if (reuseKey && selectionReuseCache.get(reuseKey) === entry) {
          selectionReuseCache.delete(reuseKey);
        }
        throw error;
      }
    }, mode === 'hls');
    entry.sessionId = sessionId;
    reuseEntry = entry;
    if (reuseKey) rememberSelection(reuseKey, entry);
    if (
      mode === 'hls' &&
      !lazyProbe &&
      !(options.waitBudgetMs !== undefined && options.waitBudgetMs > 0)
    ) {
      // Prewarm: start probes as soon as the pending card exists so the first
      // click/playlist joins an in-flight or ready selection instead of cold
      // probing. The wait-budget path below starts the same single-flight work.
      void muxRegistry.resolve(sessionId).catch(() => undefined);
    }
  }

  if (lazyProbe) {
    const resolvedPair = reuseEntry.selectedPair;
    if (resolvedPair) {
      if (resolvedPair.video.url === resolvedPair.audio.url) {
        if (!pinToTop) return streams;
        return streams.map((stream) =>
          stream.id === resolvedPair.video.id
            ? {
                ...stream,
                addon: { ...stream.addon, pinPosition: 'top' as const },
              }
            : stream
        );
      }
      const confirmed = buildServerOrHlsMergeStream(
        resolvedPair.video,
        sessionId,
        baseUrl,
        label,
        mode,
        pinToTop,
        resolvedPair.audio,
        resolvedPair.audioTrack
      );
      return options.onlyMerged ? [confirmed] : [...streams, confirmed];
    }
    logger.info(
      {
        sessionId,
        language: label,
        videoFilename: video.filename,
      },
      'injecting lazy pending Stream Merge stream (probes deferred until playback)'
    );
    const pendingCard = buildServerOrHlsMergeStream(
      video,
      sessionId,
      baseUrl,
      label,
      mode,
      pinToTop
    );
    return options.onlyMerged ? [pendingCard] : [...streams, pendingCard];
  }

  if (
    mode === 'hls' &&
    options.waitBudgetMs !== undefined &&
    options.waitBudgetMs > 0
  ) {
    // Start the one shared selection; on timeout it keeps running in the
    // session's pending promise instead of being restarted or aborted.
    const wrapped = muxRegistry.resolve(sessionId).then(
      (session) => ({ status: 'settled' as const, session }),
      (error) => ({ status: 'error' as const, error })
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      wrapped,
      new Promise<{ status: 'timeout' }>((resolve) => {
        timer = setTimeout(
          () => resolve({ status: 'timeout' }),
          options.waitBudgetMs
        );
        timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });

    if (outcome.status === 'settled') {
      const resolvedPair = reuseEntry.selectedPair;
      if (!outcome.session || !resolvedPair) {
        logger.info(
          { sessionId, language: label },
          'Stream Merge selection found no pair within list wait budget, skipping injection'
        );
        return streams;
      }
      // Same URL means the video itself owns the target audio track.
      if (resolvedPair.video.url === resolvedPair.audio.url) {
        logger.info(
          {
            sessionId,
            language: label,
            videoFilename: resolvedPair.video.filename,
          },
          'Stream Merge winning video already has target audio, skipping injection'
        );
        if (!pinToTop) return streams;
        // No AIOMux card; pin the native winner without mutating its addon.
        return streams.map((stream) =>
          stream.id === resolvedPair.video.id
            ? {
                ...stream,
                addon: { ...stream.addon, pinPosition: 'top' as const },
              }
            : stream
        );
      }
      logger.info(
        {
          sessionId,
          language: label,
          languages: preferred,
          videoFilename: resolvedPair.video.filename,
          audioFilename: resolvedPair.audio.filename,
        },
        'injecting confirmed Stream Merge stream'
      );
      const confirmed = buildServerOrHlsMergeStream(
        resolvedPair.video,
        sessionId,
        baseUrl,
        label,
        mode,
        pinToTop,
        resolvedPair.audio,
        resolvedPair.audioTrack
      );
      warmConfirmedHlsSession(baseUrl, sessionId);
      return options.onlyMerged ? [confirmed] : [...streams, confirmed];
    }

    if (outcome.status === 'error') {
      logger.warn(
        {
          sessionId,
          language: label,
          err:
            outcome.error instanceof Error
              ? outcome.error.message
              : String(outcome.error),
        },
        'Stream Merge selection errored within list wait budget, skipping injection'
      );
      return streams;
    }

    logger.info(
      {
        sessionId,
        language: label,
        waitBudgetMs: options.waitBudgetMs,
        videoFilename: video.filename,
      },
      'Stream Merge list wait budget elapsed without a confirmed pair, skipping injection while selection continues in background'
    );
    // Second chance: if the background selection confirms the pair while the
    // outer response is still being assembled, append the confirmed card then.
    if (options.deferredCards) {
      const deferredEntry = reuseEntry;
      options.deferredCards.tasks.push((current) => {
        const resolvedPair = deferredEntry.selectedPair;
        if (!resolvedPair || !muxRegistry.peek(sessionId)) return current;
        if (resolvedPair.video.url === resolvedPair.audio.url) {
          if (!pinToTop) return current;
          return current.map((stream) =>
            stream.id === resolvedPair.video.id
              ? {
                  ...stream,
                  addon: { ...stream.addon, pinPosition: 'top' as const },
                }
              : stream
          );
        }
        const confirmed = buildServerOrHlsMergeStream(
          resolvedPair.video,
          sessionId,
          baseUrl,
          label,
          mode,
          pinToTop,
          resolvedPair.audio,
          resolvedPair.audioTrack
        );
        if (current.some((stream) => stream.id === confirmed.id)) {
          return current;
        }
        logger.info(
          {
            sessionId,
            language: label,
            languages: preferred,
            videoFilename: resolvedPair.video.filename,
            audioFilename: resolvedPair.audio.filename,
          },
          'injecting confirmed Stream Merge stream on second chance'
        );
        warmConfirmedHlsSession(baseUrl, sessionId);
        if (options.onlyMerged) return [confirmed];
        return pinToTop ? [confirmed, ...current] : [...current, confirmed];
      });
    }
    // Option A: never emit an unconfirmed pending HLS card that can fail with
    // 502 on click (e.g. when no target-language audio exists). The background
    // selection stays in selectionReuseCache so a quick refresh gets it immediately.
    return streams;
  }

  if (streamMergeBestOfBothEnabled() && mode === 'hls') {
    logger.info(
      {
        sessionId,
        language: label,
        videoFilename: video.filename,
      },
      'Stream Merge best-of-both skips unconfirmed pending card; selection continues in background'
    );
    return streams;
  }

  logger.info(
    {
      sessionId,
      language: label,
      languages: preferred,
      videoFilename: video.filename,
    },
    'injecting pending Stream Merge stream'
  );

  const mergeStream = buildServerOrHlsMergeStream(
    video,
    sessionId,
    baseUrl,
    label,
    mode,
    pinToTop
  );
  return options.onlyMerged ? [mergeStream] : [...streams, mergeStream];
}

export interface StreamMergePresetInjection {
  preset: StreamMergePreset;
  /** Position in streamMerge.presets; hidden presets keep their slot. */
  index: number;
}

export interface StreamMergePresetInjectionOptions {
  presets: StreamMergePresetInjection[];
  onlyMerged?: boolean;
  /** Bypass AIOMUX_CLIENT_ONLY for trusted accounts. */
  allowServerHls?: boolean;
  pinToTop?: boolean;
  /** Direct-file cards when the winning video's own audio wins (default hls). */
  selfAudioDelivery?: StreamMergeSelfAudioDelivery;
  waitBudgetMs?: number;
  preserveVideoOrder?: boolean;
  hiddenDonors?: ParsedStream[];
  /** Requested metadata titles (original + aliases) used by the title guard. */
  titles?: string[];
  /** Caller/tenant scope so selectionReuseCache never leaks sessions across users. */
  userScope?: string;
  /** User data used when preset sortMode is 'global' or 'custom'. */
  userData?: UserData;
  /** Content type used to pick global movies/series/anime sort criteria. */
  mediaType?: 'movie' | 'series' | 'anime';
  refreshStreams?: () => Promise<ParsedStream[]>;
  /** Override the background selection deadline (tests only). */
  selectionTimeoutMs?: number;
  /** Per-role probe concurrency for listing-time selection (ignored for lazy playback). */
  probeConcurrency?: number;
  /** Collects second-chance upgrades for selections that time out on the list wait. */
  deferredCards?: StreamMergeDeferredCards;
}

type PresetCardOutcome =
  | { kind: 'card'; card: ParsedStream; index: number }
  | { kind: 'direct'; card: ParsedStream; index: number; key: string }
  | { kind: 'diagnostic'; card: ParsedStream; index: number };

type PresetInjectionOutcome =
  | PresetCardOutcome
  | { kind: 'native'; videoId: string; index: number }
  | null;

/**
 * Best-of-both multi-preset injection: one shared candidate pool and one
 * shared refresh per list request, one independent selection/session per
 * visible preset, and cards tagged with their preset id/name/position so the
 * final order can be restored after the global Sorter runs.
 */
export async function injectStreamMergePresetStreams(
  streams: ParsedStream[],
  baseUrl: string,
  options: StreamMergePresetInjectionOptions
): Promise<ParsedStream[]> {
  const onlyMerged = options.onlyMerged === true;
  const pinToTop = options.pinToTop === true;
  const directSelfAudio = options.selfAudioDelivery === 'direct';
  const visible = options.presets
    .filter(({ preset }) => preset.enabled !== false)
    .slice()
    .sort((a, b) => a.index - b.index);
  if (visible.length === 0) {
    logger.info(
      { onlyMerged, reason: 'no_enabled_presets' },
      'Stream Merge skipped: no visible preset'
    );
    return streams;
  }

  const isDonor = (stream: ParsedStream): boolean =>
    !['streammerge', 'streammux'].includes(stream.addon.preset.type) &&
    !['streammerge', 'streammux'].includes(stream.indexer ?? '');
  const combineDonors = (...lists: ParsedStream[][]): ParsedStream[] => {
    const byId = new Map<string, ParsedStream>();
    for (const list of lists) {
      for (const stream of list) {
        if (!isDonor(stream) || byId.has(stream.id)) continue;
        byId.set(stream.id, stream);
      }
    }
    return [...byId.values()];
  };
  const hiddenCandidates = options.hiddenDonors ?? [];
  const baseCandidates = combineDonors(
    streams.filter(isDonor),
    hiddenCandidates
  );

  // One refresh per list request, shared by every preset selection.
  let refreshPromise: Promise<ParsedStream[]> | undefined;
  const refreshCandidates = (): Promise<ParsedStream[]> => {
    if (!options.refreshStreams) return Promise.resolve(baseCandidates);
    if (!refreshPromise) {
      refreshPromise = options.refreshStreams().then(
        (list) => combineDonors(list.filter(isDonor), hiddenCandidates),
        (error) => {
          refreshPromise = undefined;
          throw error;
        }
      );
    }
    return refreshPromise;
  };

  const serverHls = streamMergeHlsServerDefaults();
  const pendingWarms: Array<{
    index: number;
    sessionId: string;
    enabled: boolean;
  }> = [];
  const deadline =
    options.waitBudgetMs !== undefined && options.waitBudgetMs > 0
      ? Date.now() + options.waitBudgetMs
      : undefined;

  const runPreset = async ({
    preset,
    index,
  }: StreamMergePresetInjection): Promise<PresetInjectionOutcome> => {
    const preferred = preset.language ? [preset.language] : [];
    if (preferred.length === 0) {
      logger.info(
        {
          presetId: preset.id,
          presetName: preset.name,
          reason: 'no_target_language',
        },
        'Stream Merge preset skipped: no target audio language configured'
      );
      return null;
    }
    const label = preset.language!;
    const mode: 'client' | 'hls' =
      (aiomuxClientOnly() && !options.allowServerHls) || preset.mode === 'client'
        ? 'client'
        : 'hls';
    const poolOptions: StreamMergePoolOptions = {
      minResolution: preset.minResolution,
      maxResolution: preset.maxResolution,
      preferredResolutions: preset.preferredResolutions,
      maxSizeGb: preset.maxSizeGb,
      maxBitrateMbps: preset.maxBitrateMbps,
      videoAddons: preset.videoAddons,
      audioAddons: preset.audioAddons,
      streamTypes: preset.streamTypes,
      filters: preset.filters,
      videoSort:
        preset.sortMode && preset.sortMode !== 'aiomux'
          ? {
              mode: preset.sortMode,
              criteria: preset.sortCriteria,
              userData: options.userData,
              mediaType: options.mediaType,
            }
          : undefined,
    };
    const selectionOptions = {
      language: preset.language,
      languages: preferred.length > 0 ? preferred : undefined,
      trustedAudioAddons: preset.trustedAudioAddons,
      preserveVideoOrder: options.preserveVideoOrder,
      ...(preset.includeOriginalAudio ? { includeOriginalAudio: true } : {}),
      ...(options.titles ? { titles: options.titles } : {}),
      ...poolOptions,
    };
    const card: StreamMergeCardSnapshot = {
      presetId: preset.id,
      presetName: preset.name,
      presetIndex: index,
    };
    const hls = resolveStreamMergeHlsConfig(preset.hls, serverHls);
    const video = bestMuxVideo(
      baseCandidates,
      poolOptions,
      options.preserveVideoOrder
    );
    if (!video) {
      const eligibleVideos = baseCandidates.filter((stream) =>
        isMergeVideoCandidate(stream, poolOptions)
      ).length;
      logger.info(
        {
          mode,
          presetId: preset.id,
          presetName: preset.name,
          language: label,
          reason: 'no_eligible_video',
          candidates: baseCandidates.length,
          eligibleVideos,
          onlyMerged,
        },
        'Stream Merge preset skipped: no eligible video donor'
      );
      return null;
    }

    const guardEnabled = aiomuxGuardEnabled();
    let selectionLease: CapacityLease | undefined;
    const diagnosticOutcome = (
      code: CapacityDiagnosticCode
    ): PresetInjectionOutcome =>
      guardEnabled
        ? {
            kind: 'diagnostic',
            card: buildDiagnosticMergeStream(
              preset,
              label,
              pinToTop,
              card,
              code
            ),
            index,
          }
        : null;
    const admitSelection = (requireFfmpeg: boolean): PresetInjectionOutcome => {
      const admission = capacityGuard.acquireSelection(preset, {
        presetId: preset.id,
        requireFfmpeg,
      });
      if (!admission.ok) {
        logger.warn(
          {
            presetId: preset.id,
            presetName: preset.name,
            language: label,
            reason: admission.code,
          },
          'Stream Merge preset blocked by capacity guard before selection'
        );
        return diagnosticOutcome(admission.code);
      }
      selectionLease = admission.lease;
      return null;
    };

    if (mode === 'client') {
      const blocked = admitSelection(false);
      if (blocked) return blocked;
      try {
        const refreshedCandidates = options.refreshStreams
          ? await refreshCandidates()
          : baseCandidates;
        const pair = await selectMuxPairAsync(refreshedCandidates, {
          ...selectionOptions,
          ...(options.probeConcurrency !== undefined
            ? { probeConcurrency: options.probeConcurrency }
            : {}),
          timeoutMs: options.selectionTimeoutMs ?? 15_000,
          parallelAudioPrewarm: true,
          preferSmallestDonor: true,
        });
        if (!pair) {
          logger.warn(
            {
              presetId: preset.id,
              presetName: preset.name,
              language: label,
            },
            'client Stream Merge preset selection skipped (no pair)'
          );
          return null;
        }
        if (pair.video.url === pair.audio.url) {
          logger.info(
            {
              presetId: preset.id,
              presetName: preset.name,
              language: label,
              videoFilename: pair.video.filename,
            },
            'Stream Merge client preset winning video already has target audio, emitting direct card'
          );
          return {
            kind: 'card',
            card: buildDirectMergeStream(
              pair.video,
              label,
              pinToTop,
              pair.audioTrack,
              card
            ),
            index,
          };
        }
        const audioDelayMs = await resolveClientAudioDelayMs(pair);
        logger.info(
          {
            presetId: preset.id,
            presetName: preset.name,
            language: label,
            videoFilename: pair.video.filename,
            audioFilename: pair.audio.filename,
            ...(audioDelayMs !== undefined ? { audioDelayMs } : {}),
          },
          'injecting client Stream Merge preset stream'
        );
        return {
          kind: 'card',
          card: buildClientMergeStream(
            pair,
            label,
            pinToTop,
            card,
            audioDelayMs
          ),
          index,
        };
      } catch (error) {
        logger.warn(
          {
            presetId: preset.id,
            presetName: preset.name,
            err: error instanceof Error ? error.message : String(error),
            language: label,
          },
          'client Stream Merge preset selection failed, skipping injection'
        );
        return diagnosticOutcome('server_error');
      } finally {
        capacityGuard.release(selectionLease);
        selectionLease = undefined;
      }
    }

    const reuseKey =
      options.selectionTimeoutMs === undefined && video.url
        ? buildSelectionReuseKey(
            mode,
            baseUrl,
            label,
            preferred,
            video,
            preset.trustedAudioAddons,
            poolOptions,
            options.preserveVideoOrder,
            {
              userScope: options.userScope,
              titles: options.titles,
              selfAudioDelivery: directSelfAudio ? 'direct' : 'hls',
              presetId: preset.id,
              hls,
              includeOriginalAudio: preset.includeOriginalAudio === true,
            }
          )
        : undefined;
    let reuseEntry = reuseKey ? getReusableSelection(reuseKey) : undefined;
    if (
      directSelfAudio &&
      reuseEntry?.directOnly &&
      reuseEntry.selectedPair?.video.url
    ) {
      const pair = reuseEntry.selectedPair;
      return {
        kind: 'direct',
        key: pair.video.url!,
        index,
        card: buildDirectMergeStream(
          pair.video,
          label,
          pinToTop,
          pair.audioTrack,
          card
        ),
      };
    }
    const lazyProbe = muxLazyProbeEnabled() && mode === 'hls';
    let sessionId: string;
    if (reuseEntry) {
      sessionId = reuseEntry.sessionId;
      logger.debug(
        {
          sessionId,
          presetId: preset.id,
          presetName: preset.name,
          language: label,
        },
        'reusing in-flight/recent Stream Merge preset selection'
      );
    } else {
      const entry: SelectionReuseEntry = {
        sessionId: '',
        createdAt: Date.now(),
        selectedPair: null,
      };
      const useFreshListDirectly =
        lazyProbe ||
        (options.waitBudgetMs !== undefined && options.waitBudgetMs > 0);
      const snapshot: StreamMergeSessionSnapshot = {
        presetId: preset.id,
        presetName: preset.name,
        presetIndex: index,
        addonName: streamMergeCardName(preset.name),
        onlyMerged,
        pinToTop,
        preset: snapshotStreamMergePreset(preset),
        hls,
      };
      if (!lazyProbe) {
        const blocked = admitSelection(true);
        if (blocked) return blocked;
      }
      const selectionLeaseForWork = lazyProbe ? undefined : selectionLease;
      try {
        sessionId = muxRegistry.createPending(
          async () => {
            let lazyLease: CapacityLease | undefined;
            if (lazyProbe) {
              const blocked = admitSelection(true);
              if (blocked) {
                if (reuseKey && selectionReuseCache.get(reuseKey) === entry) {
                  selectionReuseCache.delete(reuseKey);
                }
                return null;
              }
              lazyLease = selectionLease;
              selectionLease = undefined;
            }
            try {
              // The candidate list was just fetched when the wait-budget path
              // starts selection; refreshing here would only burn the budget.
              const refreshedCandidates =
                options.refreshStreams && !useFreshListDirectly
                  ? await refreshCandidates()
                  : baseCandidates;
              const selectionTimeoutMs =
                options.selectionTimeoutMs ?? streamMergeSelectionTimeoutMs();
              const workTimeoutMs =
                options.selectionTimeoutMs === undefined
                  ? selectionTimeoutMs + SELECTION_WORK_GRACE_MS
                  : selectionTimeoutMs;
              const selectFrom = (candidates: ParsedStream[]) =>
                selectMuxPairAsync(candidates, {
                  ...selectionOptions,
                  ...(options.probeConcurrency !== undefined && !lazyProbe
                    ? { probeConcurrency: options.probeConcurrency }
                    : {}),
                  timeoutMs: workTimeoutMs,
                  waitBudgetMs: options.waitBudgetMs,
                  parallelAudioPrewarm: true,
                  preferSmallestDonor: true,
                });
              const startedAt = Date.now();
              let pair = await selectFrom(refreshedCandidates);
              if (
                !pair &&
                options.selectionTimeoutMs === undefined &&
                Date.now() - startedAt < SELECTION_RETRY_MAX_FIRST_MS
              ) {
                await new Promise((r) =>
                  setTimeout(r, SELECTION_RETRY_DELAY_MS)
                );
                if (isHlsPlaybackActive()) {
                  await waitForHlsIdle(8_000);
                }
                const retryCandidates = options.refreshStreams
                  ? await refreshCandidates().catch(() => refreshedCandidates)
                  : refreshedCandidates;
                pair = await selectFrom(retryCandidates);
              }
              entry.selectedPair = pair;
              const directSelfAudioPair =
                directSelfAudio &&
                pair !== null &&
                pair.video.url === pair.audio.url;
              if (pair && entry.sessionId && !directSelfAudioPair) {
                warmConfirmedHlsSession(baseUrl, entry.sessionId, hls.prefetch);
              }
              if (
                !pair &&
                reuseKey &&
                selectionReuseCache.get(reuseKey) === entry
              ) {
                selectionReuseCache.delete(reuseKey);
              }
              return pair;
            } catch (error) {
              if (reuseKey && selectionReuseCache.get(reuseKey) === entry) {
                selectionReuseCache.delete(reuseKey);
              }
              throw error;
            } finally {
              // Keep the reservation for the whole background selection, even
              // after the listing wait budget returns a diagnostic card.
              capacityGuard.release(
                lazyProbe ? lazyLease : selectionLeaseForWork
              );
            }
          },
          true,
          snapshot
        );
      } catch (error) {
        capacityGuard.release(selectionLeaseForWork);
        throw error;
      }
      selectionLease = undefined;
      entry.sessionId = sessionId;
      reuseEntry = entry;
      if (reuseKey) rememberSelection(reuseKey, entry);
      if (
        !lazyProbe &&
        !(options.waitBudgetMs !== undefined && options.waitBudgetMs > 0)
      ) {
        void muxRegistry.resolve(sessionId).catch(() => undefined);
      }
    }

    if (lazyProbe) {
      const resolvedPair = reuseEntry.selectedPair;
      if (resolvedPair) {
        const selfAudio =
          resolvedPair.video.url !== undefined &&
          resolvedPair.video.url === resolvedPair.audio.url;
        if (directSelfAudio && selfAudio) {
          const directCard = buildDirectMergeStream(
            resolvedPair.video,
            label,
            pinToTop,
            resolvedPair.audioTrack,
            card
          );
          reuseEntry.directOnly = true;
          muxRegistry.discard(sessionId);
          return {
            kind: 'direct',
            key: resolvedPair.video.url!,
            index,
            card: directCard,
          };
        }
        return {
          kind: 'card',
          card: buildServerOrHlsMergeStream(
            resolvedPair.video,
            sessionId,
            baseUrl,
            label,
            mode,
            pinToTop,
            resolvedPair.audio,
            resolvedPair.audioTrack,
            card
          ),
          index,
        };
      }
      logger.info(
        {
          sessionId,
          presetId: preset.id,
          presetName: preset.name,
          language: label,
          videoFilename: video.filename,
        },
        'injecting lazy pending Stream Merge preset stream (probes deferred until playback)'
      );
      return {
        kind: 'card',
        card: buildServerOrHlsMergeStream(
          video,
          sessionId,
          baseUrl,
          label,
          mode,
          pinToTop,
          undefined,
          undefined,
          card
        ),
        index,
      };
    }

    if (options.waitBudgetMs !== undefined && options.waitBudgetMs > 0) {
      // Every preset shares one list deadline instead of adding up budgets.
      const wrapped = muxRegistry.resolve(sessionId).then(
        (session) => ({ status: 'settled' as const, session }),
        (error) => ({ status: 'error' as const, error })
      );
      const remainingMs = Math.max(0, (deadline ?? Date.now()) - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        wrapped,
        new Promise<{ status: 'timeout' }>((resolve) => {
          timer = setTimeout(() => resolve({ status: 'timeout' }), remainingMs);
          timer.unref();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (outcome.status === 'settled') {
        const resolvedPair = reuseEntry.selectedPair;
        if (!outcome.session || !resolvedPair) {
          logger.info(
            {
              sessionId,
              presetId: preset.id,
              presetName: preset.name,
              language: label,
            },
            'Stream Merge preset found no pair within list wait budget, skipping injection'
          );
          return null;
        }
        const selfAudio =
          resolvedPair.video.url !== undefined &&
          resolvedPair.video.url === resolvedPair.audio.url;
        if (directSelfAudio && selfAudio) {
          logger.info(
            {
              sessionId,
              presetId: preset.id,
              presetName: preset.name,
              language: label,
              videoFilename: resolvedPair.video.filename,
              directFile: true,
            },
            'injecting direct Stream Merge preset stream for native audio'
          );
          const directCard = buildDirectMergeStream(
            resolvedPair.video,
            label,
            pinToTop,
            resolvedPair.audioTrack,
            card
          );
          // The selection session existed only to confirm the pair; direct
          // cards never expose it or start HLS playback, so drop it now.
          reuseEntry.directOnly = true;
          muxRegistry.discard(sessionId);
          return {
            kind: 'direct',
            key: resolvedPair.video.url!,
            index,
            card: directCard,
          };
        }
        // Every shown preset owns a card, even when the winning video already
        // carries the target audio: its HLS session reuses the same input for
        // the audio track instead of dropping the preset from the list.
        logger.info(
          {
            sessionId,
            presetId: preset.id,
            presetName: preset.name,
            hlsProfile: hls.profile,
            hlsSyncWaitMs: hls.syncWaitMs ?? null,
            hlsPrefetch: hls.prefetch,
            hlsPrefetchAhead: hls.prefetchAhead,
            hlsBackgroundSeconds: hls.backgroundSeconds,
            hlsBackgroundReadRate: hls.backgroundReadRate,
            hlsIdleCloseMs: hls.idleCloseMs,
            hlsCacheMaxBytes: hls.cacheMaxBytes,
            language: label,
            videoFilename: resolvedPair.video.filename,
            nativeAudio: resolvedPair.video.url === resolvedPair.audio.url,
          },
          'injecting confirmed Stream Merge preset stream'
        );
        const confirmed = buildServerOrHlsMergeStream(
          resolvedPair.video,
          sessionId,
          baseUrl,
          label,
          mode,
          pinToTop,
          resolvedPair.audio,
          resolvedPair.audioTrack,
          card
        );
        pendingWarms.push({ index, sessionId, enabled: hls.prefetch });
        return { kind: 'card', card: confirmed, index };
      }

      if (outcome.status === 'error') {
        logger.warn(
          {
            sessionId,
            presetId: preset.id,
            presetName: preset.name,
            language: label,
            err:
              outcome.error instanceof Error
                ? outcome.error.message
                : String(outcome.error),
          },
          'Stream Merge preset selection errored within list wait budget, skipping injection'
        );
        return diagnosticOutcome('server_error');
      }

      logger.info(
        {
          sessionId,
          presetId: preset.id,
          presetName: preset.name,
          language: label,
          waitBudgetMs: options.waitBudgetMs,
          videoFilename: video.filename,
        },
        'Stream Merge preset list wait budget elapsed without a confirmed pair, skipping injection while selection continues in background'
      );
      const timeoutOutcome = diagnosticOutcome('selection_timeout');
      if (options.deferredCards) {
        const deferredEntry = reuseEntry;
        const deferredDiagnostic =
          timeoutOutcome?.kind === 'diagnostic'
            ? timeoutOutcome.card
            : undefined;
        options.deferredCards.tasks.push((current) => {
          const resolvedPair = deferredEntry.selectedPair;
          if (!resolvedPair || !muxRegistry.peek(sessionId)) return current;
          const selfAudio =
            resolvedPair.video.url !== undefined &&
            resolvedPair.video.url === resolvedPair.audio.url;
          if (directSelfAudio && selfAudio) {
            const directCard = buildDirectMergeStream(
              resolvedPair.video,
              label,
              pinToTop,
              resolvedPair.audioTrack,
              card
            );
            deferredEntry.directOnly = true;
            muxRegistry.discard(sessionId);
            const diagnosticIndex = deferredDiagnostic
              ? current.indexOf(deferredDiagnostic)
              : -1;
            const withoutDiagnostic =
              diagnosticIndex >= 0
                ? current.filter(
                    (stream) => stream !== deferredDiagnostic
                  )
                : current;
            const duplicateDirect = withoutDiagnostic.some(
              (stream) =>
                stream.indexer === 'streammerge' &&
                stream.url === directCard.url
            );
            if (duplicateDirect) return withoutDiagnostic;
            if (diagnosticIndex >= 0) {
              const next = current.slice();
              next[diagnosticIndex] = directCard;
              return next;
            }
            logger.info(
              {
                sessionId,
                presetId: preset.id,
                presetName: preset.name,
                language: label,
                videoFilename: resolvedPair.video.filename,
                directFile: true,
              },
              'injecting direct Stream Merge preset stream on second chance'
            );
            return orderStreamMergeCards(
              [...withoutDiagnostic, directCard],
              { pinToTop, onlyMerged }
            );
          }
          const confirmed = buildServerOrHlsMergeStream(
            resolvedPair.video,
            sessionId,
            baseUrl,
            label,
            mode,
            pinToTop,
            resolvedPair.audio,
            resolvedPair.audioTrack,
            card
          );
          if (current.some((stream) => stream.id === confirmed.id)) {
            return current;
          }
          logger.info(
            {
              sessionId,
              presetId: preset.id,
              presetName: preset.name,
              language: label,
              videoFilename: resolvedPair.video.filename,
              audioFilename: resolvedPair.audio.filename,
            },
            'injecting confirmed Stream Merge preset stream on second chance'
          );
          warmConfirmedHlsSession(baseUrl, sessionId, hls.prefetch);
          const diagnosticIndex = deferredDiagnostic
            ? current.indexOf(deferredDiagnostic)
            : -1;
          if (diagnosticIndex >= 0) {
            const next = current.slice();
            next[diagnosticIndex] = confirmed;
            return next;
          }
          const next = [...current, confirmed];
          return orderStreamMergeCards(next, {
            pinToTop,
            onlyMerged,
          });
        });
      }
      return timeoutOutcome;
    }

    logger.info(
      {
        sessionId,
        presetId: preset.id,
        presetName: preset.name,
        language: label,
        videoFilename: video.filename,
      },
      'Stream Merge best-of-both skips unconfirmed pending preset card; selection continues in background'
    );
    return null;
  };

  const outcomes = await Promise.all(visible.map(runPreset));
  for (const warm of pendingWarms.sort((a, b) => a.index - b.index)) {
    warmConfirmedHlsSession(baseUrl, warm.sessionId, warm.enabled);
  }
  const seenDirectKeys = new Set<string>();
  const cardEntries = outcomes
    .filter(
      (entry): entry is PresetCardOutcome =>
        entry?.kind === 'card' ||
        entry?.kind === 'direct' ||
        entry?.kind === 'diagnostic'
    )
    .sort((a, b) => a.index - b.index)
    .filter((entry) => {
      if (entry.kind !== 'direct') return true;
      if (seenDirectKeys.has(entry.key)) {
        logger.info(
          {
            presetId: entry.card.streamMergeOrigin?.presetId,
            presetName: entry.card.streamMergeOrigin?.presetName,
            directFile: true,
          },
          'skipping duplicate direct Stream Merge card for the same file'
        );
        return false;
      }
      seenDirectKeys.add(entry.key);
      return true;
    });
  const nativePinIds = new Set(
    outcomes
      .filter(
        (entry): entry is Extract<PresetInjectionOutcome, { kind: 'native' }> =>
          entry?.kind === 'native'
      )
      .map((entry) => entry.videoId)
  );
  const cards = cardEntries.map((entry) => entry.card);

  if (onlyMerged) return cards;

  const result =
    nativePinIds.size > 0
      ? streams.map((stream) =>
          nativePinIds.has(stream.id)
            ? {
                ...stream,
                addon: { ...stream.addon, pinPosition: 'top' as const },
              }
            : stream
        )
      : [...streams];
  return [...result, ...cards];
}

/**
 * Restore preset order among AIOMux cards after the global Sorter ran.
 * - pinToTop: cards move to the top in preset order, everything else keeps
 *   its sorted order.
 * - pinToTop off: cards keep the positions the Sorter gave them, refilled in
 *   preset order.
 * - onlyMerged: only the cards remain, in preset order.
 */
export function orderStreamMergeCards(
  streams: ParsedStream[],
  options: { pinToTop?: boolean; onlyMerged?: boolean }
): ParsedStream[] {
  const isCard = (stream: ParsedStream): boolean =>
    stream.indexer === 'streammerge' &&
    typeof stream.streamMergeOrigin?.presetIndex === 'number';
  const cards = streams.filter(isCard);
  if (cards.length === 0) return streams;
  const ordered = [...cards].sort(
    (a, b) =>
      (a.streamMergeOrigin?.presetIndex ?? 0) -
      (b.streamMergeOrigin?.presetIndex ?? 0)
  );
  if (options.onlyMerged) return ordered;
  if (options.pinToTop) {
    return [...ordered, ...streams.filter((stream) => !isCard(stream))];
  }
  if (cards.length === 1) return streams;
  let cursor = 0;
  return streams.map((stream) =>
    isCard(stream) ? ordered[cursor++]! : stream
  );
}
