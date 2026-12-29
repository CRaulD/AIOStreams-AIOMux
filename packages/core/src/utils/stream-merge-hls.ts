/**
 * Shared AIOMux preset/HLS limits and profile definitions.
 *
 * Kept dependency-free so both the core schema/server code and the frontend
 * configuration page read the exact same numbers and wording.
 */

export const STREAM_MERGE_MAX_PRESETS = 5;
export const STREAM_MERGE_MAX_VISIBLE_PRESETS = 3;

export type StreamMergeHlsProfile =
  'default' | 'balanced' | 'fast' | 'eco' | 'custom';

/** How a winning video's own target-language audio is delivered. */
export type StreamMergeSelfAudioDelivery = 'hls' | 'direct';

export const STREAM_MERGE_HLS_PROFILE_KEYS: readonly StreamMergeHlsProfile[] = [
  'default',
  'balanced',
  'fast',
  'eco',
  'custom',
];

export interface StreamMergeHlsCustomValues {
  syncWaitSec: number;
  prefetch: boolean;
  prefetchAhead: number;
  background: boolean;
  backgroundSeconds: number;
  backgroundReadRate: number;
  idleCloseSec: number;
  cacheMb: number;
}

export const STREAM_MERGE_HLS_CUSTOM_LIMITS = {
  syncWaitSec: { min: 0, max: 14 },
  prefetchAhead: { min: 1, max: 4 },
  backgroundSeconds: { min: 30, max: 600 },
  backgroundReadRate: { min: 1, max: 4 },
  idleCloseSec: { min: 10, max: 120 },
  cacheMb: { min: 256, max: 5120 },
} as const;

export const STREAM_MERGE_HLS_CUSTOM_DEFAULTS: StreamMergeHlsCustomValues = {
  syncWaitSec: 12,
  prefetch: true,
  prefetchAhead: 2,
  background: true,
  backgroundSeconds: 180,
  backgroundReadRate: 2,
  idleCloseSec: 30,
  cacheMb: 256,
};

export interface StreamMergeHlsPreset {
  key: Exclude<StreamMergeHlsProfile, 'default' | 'custom'>;
  label: string;
  description: string;
  values: StreamMergeHlsCustomValues;
}

/** Fresh tri-state AIOMux filter buckets, matching the schema defaults. */
export function emptyStreamMergeFilters() {
  const bucket = () => ({
    required: [] as string[],
    excluded: [] as string[],
    preferred: [] as string[],
  });
  return {
    qualities: bucket(),
    videoCodecs: bucket(),
    visualTags: bucket(),
    audioCodecs: bucket(),
    audioChannels: bucket(),
  };
}

const LEGACY_STREAM_MERGE_FIELDS = [
  'language',
  'trustedAudioAddons',
  'minResolution',
  'maxResolution',
  'preferredResolutions',
  'maxSizeGb',
  'maxBitrateMbps',
  'videoAddons',
  'audioAddons',
  'streamTypes',
  'sortMode',
  'sortCriteria',
] as const;

/**
 * Normalize a loaded AIOMux config. Configs saved before presets existed (or
 * with an empty presets list) get one Default preset carrying every legacy
 * top-level selection, so the UI and the multi-preset pipeline see the same
 * shape that `UserDataSchema` produces when it parses a config. Older modes
 * (`server`, `client`) are normalized to `hls`, the only playback path the app
 * exposes.
 *
 * Mutates `config.streamMerge` in place and returns true when it changed it.
 */
export function migrateStreamMergePresets(config: any): boolean {
  const streamMerge = config?.streamMerge;
  if (
    !streamMerge ||
    typeof streamMerge !== 'object' ||
    Array.isArray(streamMerge)
  ) {
    return false;
  }
  let changed = false;
  if (!Array.isArray(streamMerge.presets) || streamMerge.presets.length === 0) {
    const preset: Record<string, unknown> = {
      id: 'default',
      name: 'Default',
      enabled: true,
      mode: 'hls',
      filters: streamMerge.filters
        ? structuredClone(streamMerge.filters)
        : emptyStreamMergeFilters(),
      hls: {
        profile: 'default',
        custom: { ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
      },
    };
    for (const field of LEGACY_STREAM_MERGE_FIELDS) {
      if (streamMerge[field] !== undefined) {
        preset[field] = structuredClone(streamMerge[field]);
      }
    }
    streamMerge.presets = [preset];
    changed = true;
  }
  for (const preset of streamMerge.presets) {
    if (
      preset &&
      typeof preset === 'object' &&
      preset.mode !== 'hls' &&
      preset.mode !== 'client'
    ) {
      preset.mode = 'hls';
      changed = true;
    }
  }
  if (streamMerge.mode !== 'hls' && streamMerge.mode !== 'client') {
    streamMerge.mode = 'hls';
    changed = true;
  }
  return changed;
}

export const STREAM_MERGE_HLS_PROFILE_PRESETS: readonly StreamMergeHlsPreset[] =
  [
    {
      key: 'balanced',
      label: 'Balanced',
      description:
        'Moderate read-ahead and cache. A good default for most connections.',
      values: {
        syncWaitSec: 12,
        prefetch: true,
        prefetchAhead: 2,
        background: true,
        backgroundSeconds: 120,
        backgroundReadRate: 2,
        idleCloseSec: 30,
        cacheMb: 512,
      },
    },
    {
      key: 'fast',
      label: 'Fast',
      description:
        'More aggressive read-ahead with a higher read rate, longer sync wait and a larger cache. Uses more CPU and disk; does not guarantee faster opening.',
      values: {
        syncWaitSec: 14,
        prefetch: true,
        prefetchAhead: 2,
        background: true,
        backgroundSeconds: 240,
        backgroundReadRate: 4,
        idleCloseSec: 60,
        cacheMb: 1024,
      },
    },
    {
      key: 'eco',
      label: 'Eco',
      description:
        'Shorter window and the lightest read pace to save CPU, disk and bandwidth.',
      values: {
        syncWaitSec: 6,
        prefetch: false,
        prefetchAhead: 2,
        background: true,
        backgroundSeconds: 60,
        backgroundReadRate: 1,
        idleCloseSec: 15,
        cacheMb: 256,
      },
    },
  ];
