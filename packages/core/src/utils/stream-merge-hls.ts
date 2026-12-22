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

export const STREAM_MERGE_HLS_PROFILE_PRESETS: readonly StreamMergeHlsPreset[] =
  [
    {
      key: 'balanced',
      label: 'Balanced',
      description:
        'Moderate read-ahead and cache. A good fit for most connections.',
      values: {
        syncWaitSec: 12,
        prefetch: true,
        prefetchAhead: 2,
        background: true,
        backgroundSeconds: 180,
        backgroundReadRate: 2,
        idleCloseSec: 30,
        cacheMb: 256,
      },
    },
    {
      key: 'fast',
      label: 'Fast',
      description:
        'Longer sync wait, deeper prefetch and a larger cache for faster starts and smoother seeking.',
      values: {
        syncWaitSec: 14,
        prefetch: true,
        prefetchAhead: 3,
        background: true,
        backgroundSeconds: 300,
        backgroundReadRate: 4,
        idleCloseSec: 60,
        cacheMb: 512,
      },
    },
    {
      key: 'eco',
      label: 'Eco',
      description:
        'Shorter window, no prefetch and the lightest read pace to save CPU, disk and bandwidth.',
      values: {
        syncWaitSec: 6,
        prefetch: false,
        prefetchAhead: 1,
        background: true,
        backgroundSeconds: 60,
        backgroundReadRate: 1,
        idleCloseSec: 15,
        cacheMb: 256,
      },
    },
  ];
