import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AiomuxCapacitySnapshot,
  StreamMergePreset,
  UserData,
} from '@aiostreams/core';
import { Alert } from '@aiostreams/ui/alert';
import { Button, IconButton } from '@aiostreams/ui/button';
import { Combobox } from '@aiostreams/ui/combobox';
import { cn } from '@aiostreams/ui/core/styling';
import { NumberInput } from '@aiostreams/ui/number-input';
import {
  ConfirmationDialog,
  useConfirmationDialog,
} from '@aiostreams/ui/shared/confirmation-dialog';
import { Switch } from '@aiostreams/ui/switch';
import { TextInput } from '@aiostreams/ui/text-input';
import { Tooltip } from '@aiostreams/ui/tooltip';
import { FiCopy, FiEdit2, FiMinus, FiPlus, FiTrash2 } from 'react-icons/fi';
import { toast } from 'sonner';
import { useMenu } from '@/context/menu';
import { useSession } from '@/context/session';
import { useStatus } from '@/context/status';
import { useUserData } from '@/context/userData';
import { aiomuxCapacityQuery } from '@/lib/queries';
import {
  useSaveSettings,
  useSettings,
} from '../../../../app/dashboard/settings/queries';
import {
  CAPACITY_RESOURCES,
  capacityBottleneckForLoad,
  capacityCostForPreset,
  capacityProjectedEquivalent,
  estimateAdditionalScreens,
  estimatePresetConfig,
  estimateScenarioCapacity,
  type CapacityBudget,
  type CapacityConfigImpact,
  type CapacityQualityTier,
  type CapacityResource,
  type CapacityWeights,
} from '../../../../../../core/src/utils/capacity-model';
import {
  DrillIn,
  RowList,
  type Row,
} from '../../../../app/configure/pages/rows';
import { Group } from '../../../shared/group';
import { SettingsCard } from '../../../shared/settings-card';
import {
  rowActionsClass,
  rowControlsClass,
  SortableList,
  SortableRow,
  useSortableRows,
} from '../../../shared/sortable-rows';
import {
  AUDIO_CHANNELS,
  AUDIO_TAGS,
  ENCODES,
  LANGUAGES,
  QUALITIES,
  RESOLUTIONS,
  STREAM_TYPES,
  VISUAL_TAGS,
} from '../../../../../../core/src/utils/constants';
import {
  STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
  STREAM_MERGE_HLS_CUSTOM_LIMITS,
  STREAM_MERGE_HLS_PROFILE_PRESETS,
  STREAM_MERGE_MAX_PRESETS,
  STREAM_MERGE_MAX_VISIBLE_PRESETS,
  type StreamMergeHlsCustomValues,
  type StreamMergeHlsProfile,
} from '../../../../../../core/src/utils/stream-merge-hls';

type StreamMergeConfig = NonNullable<UserData['streamMerge']>;
type HlsConfig = StreamMergePreset['hls'];
type MergeBucket = {
  required?: string[];
  excluded?: string[];
  preferred?: string[];
};
type BucketKey = 'required' | 'excluded' | 'preferred';
type NumericCustomKey =
  | 'syncWaitSec'
  | 'prefetchAhead'
  | 'backgroundSeconds'
  | 'backgroundReadRate'
  | 'idleCloseSec'
  | 'cacheMb';

const FILTER_CATEGORIES = [
  {
    id: 'qualities',
    label: 'Quality',
    singular: 'quality',
    values: QUALITIES,
  },
  {
    id: 'videoCodecs',
    label: 'Video codecs',
    singular: 'video codec',
    values: ENCODES,
  },
  {
    id: 'visualTags',
    label: 'Visual tags',
    singular: 'visual tag',
    values: VISUAL_TAGS,
  },
  {
    id: 'audioCodecs',
    label: 'Audio codecs',
    singular: 'audio codec',
    values: AUDIO_TAGS,
  },
  {
    id: 'audioChannels',
    label: 'Audio channels',
    singular: 'audio channel',
    values: AUDIO_CHANNELS,
  },
] as const;

type FilterCategory = (typeof FILTER_CATEGORIES)[number];
type FilterCategoryId = FilterCategory['id'];

const BUCKET_LABELS: Record<BucketKey, string> = {
  required: 'Required',
  excluded: 'Excluded',
  preferred: 'Preferred',
};

const BUCKET_HELP: Record<BucketKey, string> = {
  required:
    'A candidate matching at least one of these values passes. Candidates without parsed file metadata are not restricted.',
  excluded:
    'Excluded overrides Required: a candidate matching any of these values is never used.',
  preferred:
    'Preferred only adds ranking weight; it does not exclude other values, and the order inside the list does not matter.',
};

const NUMERIC_LIMITS: Record<
  NumericCustomKey,
  { min: number; max: number; integer: boolean; step?: number }
> = {
  syncWaitSec: {
    ...STREAM_MERGE_HLS_CUSTOM_LIMITS.syncWaitSec,
    integer: true,
  },
  prefetchAhead: {
    ...STREAM_MERGE_HLS_CUSTOM_LIMITS.prefetchAhead,
    integer: true,
  },
  backgroundSeconds: {
    ...STREAM_MERGE_HLS_CUSTOM_LIMITS.backgroundSeconds,
    integer: true,
  },
  backgroundReadRate: {
    ...STREAM_MERGE_HLS_CUSTOM_LIMITS.backgroundReadRate,
    integer: false,
    step: 0.5,
  },
  idleCloseSec: {
    ...STREAM_MERGE_HLS_CUSTOM_LIMITS.idleCloseSec,
    integer: true,
  },
  cacheMb: {
    ...STREAM_MERGE_HLS_CUSTOM_LIMITS.cacheMb,
    integer: true,
  },
};

const HLS_PROFILE_CARDS: {
  key: StreamMergeHlsProfile;
  label: string;
  description: string;
}[] = [
  {
    key: 'default',
    label: 'Server default',
    description:
      "Inherits the server's HLS settings for sync wait, prefetch and cache limits.",
  },
  ...STREAM_MERGE_HLS_PROFILE_PRESETS.map((preset) => ({
    key: preset.key as StreamMergeHlsProfile,
    label: preset.label,
    description: preset.description,
  })),
  {
    key: 'custom',
    label: 'Custom',
    description:
      'Set sync wait, prefetch, background worker, idle close and cache yourself.',
  },
];

const VIEW_TITLES: Record<string, string> = {
  resolution: 'Resolution bounds',
  'video-addons': 'Video addons',
  'stream-types': 'Stream types',
  'audio-addons': 'Audio addons & trusted',
  qualities: 'Quality',
  videoCodecs: 'Video codecs',
  visualTags: 'Visual tags',
  audioCodecs: 'Audio codecs',
  audioChannels: 'Audio channels',
  hls: 'HLS playback',
};

const capitaliseLanguage = (language: string) =>
  language
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

const emptyFilters = (): StreamMergeConfig['filters'] => ({
  qualities: { required: [], excluded: [], preferred: [] },
  videoCodecs: { required: [], excluded: [], preferred: [] },
  visualTags: { required: [], excluded: [], preferred: [] },
  audioCodecs: { required: [], excluded: [], preferred: [] },
  audioChannels: { required: [], excluded: [], preferred: [] },
});

const defaultHls = (): HlsConfig => ({
  profile: 'default',
  custom: { ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
});

const defaultPreset = (
  id = 'default',
  name = 'Default',
  enabled = true
): StreamMergePreset => ({
  id,
  name,
  enabled,
  mode: 'hls',
  filters: emptyFilters(),
  hls: defaultHls(),
});

const baseMerge = (): StreamMergeConfig => ({
  enabled: false,
  pinToTop: false,
  onlyMerged: false,
  mode: 'hls',
  filters: emptyFilters(),
  presets: [defaultPreset()],
});

const MIRROR_FIELDS = [
  'language',
  'trustedAudioAddons',
  'minResolution',
  'maxResolution',
  'videoAddons',
  'audioAddons',
  'streamTypes',
] as const;

/** Keep the top-level legacy fields in step with the first visible preset. */
function syncLegacyMirror(next: StreamMergeConfig) {
  const mirror =
    next.presets.find((preset) => preset.enabled) ?? next.presets[0];
  if (!mirror) return;
  next.mode = mirror.mode;
  for (const field of MIRROR_FIELDS) {
    const value = mirror[field];
    if (value === undefined) {
      delete (next as unknown as Record<string, unknown>)[field];
    } else {
      (next as unknown as Record<string, unknown>)[field] =
        structuredClone(value);
    }
  }
  next.filters = structuredClone(mirror.filters ?? emptyFilters());
}

/**
 * A loaded config saved before presets existed carries its selection in the
 * legacy top-level fields. Present it as one Default preset so the list never
 * renders empty and the first edit keeps every saved option.
 */
function legacyPresetFrom(merge: StreamMergeConfig): StreamMergePreset {
  const preset: StreamMergePreset = {
    id: 'default',
    name: 'Default',
    enabled: true,
    mode: 'hls',
    filters: structuredClone(merge.filters ?? emptyFilters()),
    hls: defaultHls(),
  };
  for (const field of MIRROR_FIELDS) {
    const value = merge[field];
    if (value !== undefined) {
      (preset as unknown as Record<string, unknown>)[field] =
        structuredClone(value);
    }
  }
  return preset;
}

function presetsFor(merge: StreamMergeConfig): StreamMergePreset[] {
  return Array.isArray(merge.presets) && merge.presets.length > 0
    ? merge.presets
    : [legacyPresetFrom(merge)];
}

function removeField(target: object, field: string) {
  delete (target as Record<string, unknown>)[field];
}

function nextPresetId(presets: StreamMergePreset[]): string {
  const ids = new Set(presets.map((preset) => preset.id));
  let n = 1;
  while (ids.has(`preset-${n}`)) n += 1;
  return `preset-${n}`;
}

function uniquePresetName(base: string, presets: StreamMergePreset[]): string {
  const trimmed = base.trim().slice(0, 60) || 'Preset';
  const names = new Set(presets.map((preset) => preset.name.toLowerCase()));
  if (!names.has(trimmed.toLowerCase())) return trimmed;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = ` (${n})`;
    const candidate = `${trimmed.slice(0, 60 - suffix.length).trimEnd()}${suffix}`;
    if (!names.has(candidate.toLowerCase())) return candidate;
  }
  return trimmed;
}

const bucketSummary = (bucket: MergeBucket | undefined) => {
  if (!bucket) return 'Any';
  const parts: string[] = [];
  if (bucket.required?.length) parts.push(`${bucket.required.length} required`);
  if (bucket.excluded?.length) parts.push(`${bucket.excluded.length} excluded`);
  if (bucket.preferred?.length)
    parts.push(`${bucket.preferred.length} preferred`);
  return parts.length > 0 ? parts.join(' · ') : 'Any';
};

function hlsSummary(preset: StreamMergePreset): string {
  const hls = preset.hls ?? defaultHls();
  if (hls.profile === 'default') return 'Server HLS defaults';
  if (hls.profile === 'custom') {
    const custom = hls.custom ?? STREAM_MERGE_HLS_CUSTOM_DEFAULTS;
    return `Custom · ${custom.syncWaitSec}s sync · ${custom.cacheMb} MB cache`;
  }
  const profile = STREAM_MERGE_HLS_PROFILE_PRESETS.find(
    (entry) => entry.key === hls.profile
  );
  return profile
    ? `${profile.label} · ${profile.values.syncWaitSec}s sync`
    : 'Server HLS defaults';
}

function presetSummary(preset: StreamMergePreset): string {
  const language = preset.language
    ? capitaliseLanguage(preset.language)
    : 'Preferred languages';
  const resolution =
    preset.minResolution || preset.maxResolution
      ? `${preset.minResolution ?? 'Any'} – ${preset.maxResolution ?? 'Any'}`
      : 'Any resolution';
  return [language, resolution, hlsSummary(preset)].join(' · ');
}

const editorView = (id: string) => `preset:${encodeURIComponent(id)}`;
const subView = (id: string, sub: string) => `${editorView(id)}:${sub}`;

function parseView(
  view: string | null
): { id: string; sub: string | null } | null {
  if (!view?.startsWith('preset:')) return null;
  const rest = view.slice('preset:'.length);
  const separator = rest.indexOf(':');
  const rawId = separator === -1 ? rest : rest.slice(0, separator);
  const sub = separator === -1 ? null : rest.slice(separator + 1);
  try {
    return { id: decodeURIComponent(rawId), sub };
  } catch {
    return null;
  }
}

const bucketValues = (
  preset: StreamMergePreset,
  category: FilterCategoryId,
  bucket: BucketKey
) => {
  const filters = preset.filters as unknown as
    Record<FilterCategoryId, MergeBucket> | undefined;
  return filters?.[category]?.[bucket] ?? [];
};

function formatCapacityGbValue(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0';
  const gb = bytes / 1024 ** 3;
  return gb >= 100 ? String(Math.round(gb)) : gb.toFixed(1);
}

const QUALITY_TIER_LABELS: Record<CapacityQualityTier, string> = {
  '1080p': '1080p',
  '1440p': '1440p',
  '2160p': '4K',
};

function formatPlaysNumber(value: number): string {
  return (Math.round(value * 10) / 10).toFixed(1);
}

function formatPlaysCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatPlaysRange(min: number, max: number): string {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return '—';
  if (Math.abs(max - min) < 0.05) return `≈${formatPlaysNumber(min)}`;
  return `≈${formatPlaysNumber(min)}–${formatPlaysNumber(max)}`;
}

function formatProfileLabel(profile: string): string {
  if (profile === 'default') return 'Default';
  return profile.charAt(0).toUpperCase() + profile.slice(1);
}

const CAPACITY_RESOURCE_LABELS: Record<CapacityResource, string> = {
  cpu: 'CPU',
  memory: 'RAM',
  cache: 'Cache',
  bandwidth: 'Bandwidth',
};

function bottleneckLabel(resource: CapacityResource | null): string {
  return resource ? CAPACITY_RESOURCE_LABELS[resource] : '—';
}

function formatResourceAmount(
  resource: CapacityResource,
  value: number
): string {
  if (resource === 'cpu') return `${formatPlaysNumber(value)} cores`;
  if (resource === 'bandwidth') return `${formatPlaysNumber(value)} Mbps`;
  return `${formatCapacityGbValue(value)} GB`;
}

const BALANCED_HD_COST = capacityCostForPreset(
  { hls: { profile: 'balanced' } },
  '1080p'
);
const BALANCED_UHD_COST = capacityCostForPreset(
  { hls: { profile: 'balanced' } },
  '2160p'
);

interface CapacityScenario {
  key: string;
  label: string;
  detail: string;
  cost: CapacityWeights;
  weight: number;
  rawScreens: number;
  safeScreens: number;
  maxNote?: string;
}

function CapacityScaleBar({
  safe,
  raw,
  liveEq,
  value,
}: {
  safe: number;
  raw: number;
  liveEq: number;
  value?: number;
}) {
  const max = Math.max(1, raw + 1, Math.ceil(raw * 1.25), Math.ceil(liveEq + 1));
  const pct = (v: number) => Math.min(100, Math.max(0, (v / max) * 100));
  const safePct = pct(Math.min(safe, raw));
  const rawPct = pct(raw);
  const valuePct = value === undefined ? null : pct(value);
  const valueTone =
    value === undefined
      ? null
      : value > raw + 1e-9
        ? 'bg-red-500/90'
        : value > safe + 1e-9
          ? 'bg-amber-400/90'
          : 'bg-emerald-400/90';
  const showLive = liveEq > 0.05;

  return (
    <div className="space-y-1">
      <div
        className="relative h-2.5 overflow-hidden rounded-full border border-[--border] bg-black/30"
        aria-label="AIOMux capacity scale"
      >
        <div
          className="absolute inset-y-0 left-0 bg-emerald-500/25"
          style={{ width: `${safePct}%` }}
        />
        <div
          className="absolute inset-y-0 bg-amber-400/20"
          style={{
            left: `${safePct}%`,
            width: `${Math.max(0, rawPct - safePct)}%`,
          }}
        />
        <div
          className="absolute inset-y-0 right-0 bg-red-500/20"
          style={{ left: `${rawPct}%` }}
        />
        {valuePct !== null && valueTone && (
          <div
            className={cn('absolute inset-y-0 left-0 rounded-full', valueTone)}
            style={{ width: `${valuePct}%` }}
            title={`Simulated load: ≈${formatPlaysNumber(value ?? 0)} equivalent plays`}
          />
        )}
        {showLive && (
          <span
            className="pointer-events-none absolute top-1/2 z-10 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-slate-950 bg-slate-50 shadow"
            style={{ left: `${Math.min(98, Math.max(2, pct(liveEq)))}%` }}
            title={`Live load: ≈${formatPlaysNumber(liveEq)} equivalent plays`}
          />
        )}
      </div>
    </div>
  );
}

function CeilingLegend({ safe, raw }: { safe: number; raw: number }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] tabular-nums text-[--muted]">
      <span className="text-emerald-300">
        Safe 0–{formatPlaysCount(safe)}
      </span>
      {raw > safe && (
        <span className="text-amber-300">
          Tight {formatPlaysCount(safe)}–{formatPlaysCount(raw)}
        </span>
      )}
      <span className="text-red-300">Over {formatPlaysCount(raw)}+</span>
      <span>· 1.0 eq. = Balanced 1080p play</span>
    </div>
  );
}

function ScenarioCapacityRow({ row }: { row: CapacityScenario }) {
  const total = Math.max(0, row.rawScreens);
  const useSlots = total > 0 && total <= 12;

  return (
    <li className="grid grid-cols-1 gap-1.5 py-1.5 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto] sm:items-center sm:gap-3">
      <div className="min-w-0">
        <p className="truncate text-xs font-medium text-white/90">
          {row.label}
        </p>
        <p className="truncate text-[10px] text-[--muted]">{row.detail}</p>
      </div>
      <div
        className="flex h-3 min-w-0 items-center gap-0.5"
        title={`${row.safeScreens} safe screens, ${row.rawScreens} raw max`}
      >
        {total === 0 ? (
          <span className="text-[10px] text-[--muted]">—</span>
        ) : useSlots ? (
          Array.from({ length: total }, (_, index) => (
            <span
              key={index}
              className={cn(
                'h-2.5 min-w-0 flex-1 rounded-[2px]',
                index < row.safeScreens
                  ? 'bg-emerald-400/90'
                  : 'bg-amber-400/80'
              )}
            />
          ))
        ) : (
          <span className="flex h-2.5 w-full overflow-hidden rounded-full bg-black/30">
            <span
              className="h-full bg-emerald-400/90"
              style={{
                width: `${(row.safeScreens / Math.max(1, total)) * 100}%`,
              }}
            />
            <span className="h-full flex-1 bg-amber-400/80" />
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] tabular-nums sm:justify-end">
        <span
          className={cn(
            'font-semibold',
            row.safeScreens > 0 ? 'text-emerald-300' : 'text-amber-300'
          )}
        >
          {row.safeScreens} safe
        </span>
        <span className="text-[--muted]">/ {row.rawScreens} raw max</span>
        {row.maxNote && (
          <span className="w-full text-[10px] text-[--muted] sm:text-right">
            {row.maxNote}
          </span>
        )}
      </div>
    </li>
  );
}

function ScreenStepper({
  row,
  count,
  onChange,
}: {
  row: CapacityScenario;
  count: number;
  onChange: (next: number) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[--radius-md] border border-[--border] bg-black/20 px-2.5 py-2">
      <div className="min-w-0">
        <p className="truncate text-xs font-medium text-white/90">
          {row.label}
        </p>
        <p className="truncate text-[10px] text-[--muted]">
          {row.detail} · ≈{formatPlaysNumber(row.weight)} eq./screen
        </p>
      </div>
      <div className="flex items-center gap-1.5">
        <IconButton
          size="sm"
          rounded
          intent="gray-subtle"
          icon={<FiMinus />}
          aria-label={`Remove one ${row.label} screen`}
          disabled={count <= 0}
          onClick={() => onChange(Math.max(0, count - 1))}
        />
        <span className="w-6 text-center text-sm font-semibold tabular-nums text-white">
          {count}
        </span>
        <IconButton
          size="sm"
          rounded
          intent="primary-subtle"
          icon={<FiPlus />}
          aria-label={`Add one ${row.label} screen`}
          disabled={count >= 99}
          onClick={() => onChange(Math.min(99, count + 1))}
        />
      </div>
    </div>
  );
}

function ResourceUsageGrid({
  budget,
  load,
  safeLimit,
  includeBandwidth,
  bottleneck,
}: {
  budget: CapacityBudget;
  load: CapacityWeights;
  safeLimit: number;
  includeBandwidth: boolean;
  bottleneck: CapacityResource | null;
}) {
  const safeShare =
    budget.rawSessions > 0
      ? Math.min(1, Math.max(0, safeLimit / budget.rawSessions))
      : 0;

  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {CAPACITY_RESOURCES.map((resource) => {
        const estimate = budget.resources[resource];
        const configured =
          resource === 'bandwidth'
            ? includeBandwidth
            : Number.isFinite(estimate.rawPool) && estimate.rawPool > 0;
        const loadValue = Math.max(0, load[resource] ?? 0);

        if (!configured) {
          return (
            <div
              key={resource}
              className="rounded-[--radius-md] border border-[--border] bg-black/[0.15] px-2 py-1.5 text-[11px]"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[--muted]">
                  {CAPACITY_RESOURCE_LABELS[resource]}
                </span>
                <span className="text-[--muted]">
                  {resource === 'bandwidth'
                    ? 'Not configured — ignored'
                    : 'Not available'}
                </span>
              </div>
            </div>
          );
        }

        const rawPool = estimate.rawPool;
        const safePool = rawPool * safeShare;
        const loadPct = Math.min(100, (loadValue / rawPool) * 100);
        const safePct = Math.min(100, safeShare * 100);
        const tone =
          loadValue > rawPool + 1e-9
            ? 'bg-red-500/90'
            : loadValue > safePool + 1e-9
              ? 'bg-amber-400/90'
              : 'bg-emerald-400/90';
        const isLimiting = resource === bottleneck;

        return (
          <div
            key={resource}
            className="rounded-[--radius-md] border border-[--border] bg-black/[0.15] px-2 py-1.5 text-[11px]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-[--muted]">
                {CAPACITY_RESOURCE_LABELS[resource]}
                {isLimiting && (
                  <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-1.5 py-px text-[9px] font-medium uppercase tracking-wide text-amber-300">
                    Limit first
                  </span>
                )}
              </span>
              <span className="tabular-nums text-[--muted]">
                {formatResourceAmount(resource, loadValue)} /{' '}
                {formatResourceAmount(resource, rawPool)}
              </span>
            </div>
            <div className="relative mt-1 h-1.5 overflow-hidden rounded-full bg-black/30">
              <div
                className="absolute inset-y-0 left-0 bg-emerald-500/20"
                style={{ width: `${safePct}%` }}
              />
              <div
                className="absolute inset-y-0 bg-amber-400/[0.15]"
                style={{ left: `${safePct}%`, right: 0 }}
              />
              <div
                className={cn('absolute inset-y-0 left-0 rounded-full', tone)}
                style={{ width: `${loadPct}%` }}
              />
              <span
                className="absolute inset-y-0 w-px bg-white/40"
                style={{ left: `${safePct}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function BandwidthSettingField() {
  const qc = useQueryClient();
  const { data } = useSettings();
  const saveSettings = useSaveSettings();
  const entry = data?.keys.find((item) => item.key === 'aiomux.uplinkMbps');
  const locked = entry?.source === 'environment';
  const [value, setValue] = React.useState(0);

  React.useEffect(() => {
    if (!data) return;
    setValue(Number(entry?.value ?? 0));
  }, [data, entry?.value]);

  if (!data) return null;

  const save = () => {
    saveSettings.mutate(
      { 'aiomux.uplinkMbps': value },
      {
        onSuccess: () => {
          toast.success('Uplink bandwidth saved');
          qc.invalidateQueries({ queryKey: ['aiomux-capacity'] });
        },
        onError: (error) => {
          toast.error(
            error instanceof Error
              ? error.message
              : 'Could not save uplink bandwidth'
          );
        },
      }
    );
  };

  return (
    <div className="flex flex-wrap items-end gap-2">
      <div className="min-w-40">
        <NumberInput
          label="Uplink (Mbps)"
          help={
            locked
              ? `Locked by environment: ${entry?.env ?? 'AIOMUX_UPLINK_MBPS'}`
              : '0 = not configured (network ignored)'
          }
          value={value}
          min={0}
          max={100000}
          step={1}
          disabled={locked}
          onValueChange={setValue}
        />
      </div>
      <Button
        size="sm"
        intent="primary"
        rounded
        disabled={locked || saveSettings.isPending}
        onClick={save}
      >
        {saveSettings.isPending ? 'Saving...' : 'Save'}
      </Button>
    </div>
  );
}

function GuardSettingsCard() {
  const qc = useQueryClient();
  const { data } = useSettings();
  const saveSettings = useSaveSettings();
  const [guardEnabled, setGuardEnabled] = React.useState(false);
  const [reservePercent, setReservePercent] = React.useState(25);
  const [maxPlaybacks, setMaxPlaybacks] = React.useState(0);

  const byKey = React.useMemo(
    () =>
      new Map((data?.keys ?? []).map((entry) => [entry.key, entry] as const)),
    [data]
  );
  const guardKey = byKey.get('aiomux.guardEnabled');
  const reserveKey = byKey.get('aiomux.reservePercent');
  const maxKey = byKey.get('aiomux.maxPlaybacks');

  React.useEffect(() => {
    if (!data) return;
    setGuardEnabled(Boolean(byKey.get('aiomux.guardEnabled')?.value ?? false));
    setReservePercent(Number(byKey.get('aiomux.reservePercent')?.value ?? 25));
    setMaxPlaybacks(Number(byKey.get('aiomux.maxPlaybacks')?.value ?? 0));
  }, [data, byKey]);

  const guardLocked = guardKey?.source === 'environment';
  const reserveLocked = reserveKey?.source === 'environment';
  const maxLocked = maxKey?.source === 'environment';
  const envOverrides = [
    guardLocked ? guardKey?.env : null,
    reserveLocked ? reserveKey?.env : null,
    maxLocked ? maxKey?.env : null,
  ].filter(Boolean) as string[];

  const save = () => {
    const patch: Record<string, unknown> = {};
    if (!guardLocked) patch['aiomux.guardEnabled'] = guardEnabled;
    if (!reserveLocked) patch['aiomux.reservePercent'] = reservePercent;
    if (!maxLocked) patch['aiomux.maxPlaybacks'] = maxPlaybacks;
    if (Object.keys(patch).length === 0) return;
    saveSettings.mutate(patch, {
      onSuccess: () => {
        toast.success('Guard settings saved');
        qc.invalidateQueries({ queryKey: ['aiomux-capacity'] });
      },
      onError: (error) => {
        toast.error(
          error instanceof Error
            ? error.message
            : 'Could not save guard settings'
        );
      },
    });
  };

  return (
    <SettingsCard
      title="Guard settings"
      description="Admin only. Changes apply immediately to new playbacks; running plays are never interrupted."
    >
      <div className="space-y-3">
        <Switch
          label="Enable capacity guard"
          help="Hold new playbacks and selections only when projected CPU, memory, disk or configured bandwidth reaches the reserve threshold."
          side="right"
          value={guardEnabled}
          disabled={guardLocked}
          onValueChange={setGuardEnabled}
        />
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <NumberInput
            label="Reserve (%)"
            help="Headroom kept free. New playbacks are held at 100% minus this reserve (25% targets 75%)."
            value={reservePercent}
            min={0}
            max={60}
            step={1}
            disabled={reserveLocked}
            onValueChange={setReservePercent}
          />
          <NumberInput
            label="Max simultaneous playbacks"
            help="Optional hard count cap on top of live headroom. 0 disables the extra cap."
            value={maxPlaybacks}
            min={0}
            max={64}
            step={1}
            disabled={maxLocked}
            onValueChange={setMaxPlaybacks}
          />
        </div>
        <div className="border-t border-white/5 pt-3">
          <p className="mb-2 text-xs font-medium text-[--muted]">
            Upload bandwidth
          </p>
          <BandwidthSettingField />
        </div>
        {envOverrides.length > 0 && (
          <p className="text-[11px] text-[--muted]">
            Locked by environment: {envOverrides.join(', ')}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-[--muted]">
            Lower limits only affect new admissions.
          </p>
          <Button
            size="sm"
            intent="primary"
            rounded
            disabled={
              saveSettings.isPending ||
              (guardLocked && reserveLocked && maxLocked)
            }
            onClick={save}
          >
            {saveSettings.isPending ? 'Saving...' : 'Save guard settings'}
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}

function ServerCapacityPanel({
  capacity,
  impact,
  presets,
  isAdmin,
}: {
  capacity: AiomuxCapacitySnapshot;
  impact: CapacityConfigImpact;
  presets: readonly StreamMergePreset[];
  isAdmin: boolean;
}) {
  const raw = capacity.budget.rawSessions;
  const safe = capacity.effectiveSafeSessions;
  const configEq = impact.totalEquivalent;
  const configEqMax = impact.totalEquivalentMax;
  const liveEq = capacity.live.projectedEquivalent;
  const liveSessions = capacity.live.playbackSessions;
  const guardOn = capacity.guardEnabled;
  const includeBandwidth = capacity.bandwidthConfigured;
  const [counts, setCounts] = React.useState<Record<string, number>>({});
  const [showBandwidthField, setShowBandwidthField] = React.useState(false);

  const scenarios = React.useMemo<CapacityScenario[]>(() => {
    const options = { includeBandwidth, safeLimit: safe };
    const base = [
      {
        key: 'balanced-1080p',
        label: 'Balanced · 1080p',
        detail: 'Reference profile',
        cost: BALANCED_HD_COST,
      },
      {
        key: 'balanced-2160p',
        label: 'Balanced · 4K',
        detail: 'Balanced profile',
        cost: BALANCED_UHD_COST,
      },
    ].map((row) => {
      const estimate = estimateScenarioCapacity(
        row.cost,
        capacity.budget,
        options
      );
      return {
        ...row,
        weight: estimate.weight,
        rawScreens: estimate.rawScreens,
        safeScreens: estimate.safeScreens,
      };
    });

    const presetScenarios = impact.presets.flatMap((entry) => {
      if (!entry.enabled) return [];
      const preset = presets[entry.index];
      if (!preset) return [];
      const cost = capacityCostForPreset(preset, entry.quality);
      const estimate = estimateScenarioCapacity(
        cost,
        capacity.budget,
        options
      );
      let maxNote: string | undefined;
      if (entry.qualityMax !== entry.quality) {
        const maxEstimate = estimateScenarioCapacity(
          capacityCostForPreset(preset, entry.qualityMax),
          capacity.budget,
          options
        );
        maxNote = `${QUALITY_TIER_LABELS[entry.qualityMax]} max: ${maxEstimate.safeScreens} safe / ${maxEstimate.rawScreens} raw`;
      }
      return [
        {
          key: `preset-${entry.index}`,
          label: entry.name,
          detail: `${QUALITY_TIER_LABELS[entry.quality]} · ${formatProfileLabel(entry.profile)}`,
          cost,
          weight: estimate.weight,
          rawScreens: estimate.rawScreens,
          safeScreens: estimate.safeScreens,
          maxNote,
        },
      ];
    });

    return [...base, ...presetScenarios];
  }, [capacity.budget, impact.presets, includeBandwidth, presets, safe]);

  const simulatedLoad = React.useMemo<CapacityWeights>(() => {
    const load: CapacityWeights = {
      cpu: 0,
      memory: 0,
      cache: 0,
      bandwidth: 0,
    };
    for (const row of scenarios) {
      const count = counts[row.key] ?? 0;
      if (count <= 0) continue;
      for (const resource of CAPACITY_RESOURCES) {
        load[resource] += row.cost[resource] * count;
      }
    }
    return load;
  }, [counts, scenarios]);

  const totalScreens = scenarios.reduce(
    (sum, row) => sum + (counts[row.key] ?? 0),
    0
  );
  const simulatedEquivalent = capacityProjectedEquivalent(
    capacity.budget,
    simulatedLoad,
    { includeBandwidth }
  );
  const simStatus: 'safe' | 'tight' | 'over' =
    simulatedEquivalent > raw + 1e-9
      ? 'over'
      : simulatedEquivalent > safe + 1e-9
        ? 'tight'
        : 'safe';
  const activeBottleneck =
    capacityBottleneckForLoad(simulatedLoad, capacity.budget, {
      includeBandwidth,
    }) ?? capacity.budget.bottleneck;
  const fitsSafeHd = estimateAdditionalScreens(
    BALANCED_HD_COST,
    simulatedLoad,
    capacity.budget,
    safe,
    { includeBandwidth }
  );
  const fitsSafeUhd = estimateAdditionalScreens(
    BALANCED_UHD_COST,
    simulatedLoad,
    capacity.budget,
    safe,
    { includeBandwidth }
  );
  const fitsRawHd = estimateAdditionalScreens(
    BALANCED_HD_COST,
    simulatedLoad,
    capacity.budget,
    raw,
    { includeBandwidth }
  );
  const fitsRawUhd = estimateAdditionalScreens(
    BALANCED_UHD_COST,
    simulatedLoad,
    capacity.budget,
    raw,
    { includeBandwidth }
  );

  const cpuCores = capacity.hardware.cpuCores;
  const cpuPercent =
    cpuCores > 0
      ? Math.max(0, (capacity.hardware.cpuUsageCores / cpuCores) * 100)
      : 0;

  let riskIntent: 'warning' | 'alert' = 'warning';
  let riskTitle: string | null = null;
  let riskDescription = '';
  if (guardOn) {
    if (liveEq > raw + 1e-9) {
      riskIntent = 'alert';
      riskTitle = 'Projected load is above raw capacity.';
      riskDescription =
        'New playbacks and selections are held until active load falls. Running plays are never interrupted.';
    } else if (liveEq > safe + 1e-9) {
      riskTitle = 'Projected load reached the guard threshold.';
      riskDescription =
        'New playbacks and selections are held until projected load falls below the safe margin.';
    } else if (configEqMax > raw + 1e-9) {
      riskIntent = 'alert';
      riskTitle = 'All shown presets at once could exceed raw capacity.';
      riskDescription = `At their heaviest selectable resolution they would reach about ${formatPlaysCount(configEqMax)} equivalent plays. Hide a preset, lower its max resolution or pick a lighter HLS profile to lower the peak.`;
    } else if (configEq > raw + 1e-9) {
      riskIntent = 'alert';
      riskTitle = 'All shown presets at once would exceed raw capacity.';
      riskDescription =
        'Hide a preset or pick a lighter HLS profile to lower the peak.';
    } else if (configEq > safe + 1e-9) {
      riskTitle = 'All shown presets at once would pass the safe margin.';
      riskDescription =
        'New plays may be held while they run together. Hide a preset or pick a lighter HLS profile if you want all of them to start at once.';
    }
  } else if (liveEq > raw + 1e-9) {
    riskIntent = 'alert';
    riskTitle = 'Live load is above raw capacity.';
    riskDescription = 'Playback may degrade until a stream stops.';
  } else if (liveEq > safe + 1e-9) {
    riskTitle = 'Live load is above the safe margin.';
    riskDescription =
      'Playback may degrade while the server is above its safe margin.';
  }

  const oomMinutes = Math.max(
    1,
    Math.ceil(capacity.oomCooldownRemainingMs / 60_000)
  );
  const configPeakClass =
    configEq > raw + 1e-9 || configEqMax > raw + 1e-9
      ? 'text-red-300'
      : configEq > safe + 1e-9
        ? 'text-amber-300'
        : 'text-white';

  return (
    <SettingsCard>
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-[--muted]">
              Capacity ceiling · {capacity.reference}
            </p>
            <p className="mt-0.5 text-xl font-semibold tracking-tight text-white tabular-nums">
              {safe > 0 ? (
                <>
                  Safe for about{' '}
                  <span className="text-emerald-300">{safe}</span>{' '}
                  simultaneous {safe === 1 ? 'playback' : 'playbacks'}
                </>
              ) : (
                'No safe headroom for new playbacks'
              )}
            </p>
            <p className="mt-0.5 text-[11px] text-[--muted]">
              Safe limit keeps the {Math.round(capacity.effectiveReserve * 100)}%
              reserve free; raw max is 100% of the limiting resource.
            </p>
            <p className="mt-1 text-xs text-[--muted] tabular-nums">
              Safe {formatPlaysCount(safe)} · Tight{' '}
              {formatPlaysCount(safe)}–{formatPlaysCount(raw)} · Raw max{' '}
              {formatPlaysCount(raw)} · reserve{' '}
              {Math.round(capacity.effectiveReserve * 100)}%
              {capacity.guardMaxPlaybacks > 0 &&
                ` · hard cap ${capacity.guardMaxPlaybacks} plays`}
            </p>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[--border] bg-black/20 px-2.5 py-1 text-[11px] text-[--muted]">
            Limit first:{' '}
            <span className="font-medium text-white">
              {bottleneckLabel(capacity.budget.bottleneck)}
            </span>
          </span>
        </div>

        <div className="space-y-1.5 rounded-[--radius-md] border border-[--border] bg-gray-950/25 px-3 py-2.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
            <p className="text-xs font-semibold uppercase tracking-wide text-[--muted]">
              Capacity by scenario
            </p>
            <p className="text-[10px] text-[--muted]">
              Scale in equivalent Balanced 1080p plays · live marker shows
              current load
            </p>
          </div>
          <CapacityScaleBar safe={safe} raw={raw} liveEq={liveEq} />
          <CeilingLegend safe={safe} raw={raw} />
          <ul className="mt-1 divide-y divide-white/5 border-t border-white/5 pt-0.5">
            {scenarios.map((row) => (
              <ScenarioCapacityRow key={row.key} row={row} />
            ))}
          </ul>
          {impact.visibleCount > 0 && (
            <p className="border-t border-white/5 pt-1.5 text-[11px] text-[--muted]">
              If every shown preset plays once:{' '}
              <span className={cn('font-medium tabular-nums', configPeakClass)}>
                {formatPlaysRange(configEq, configEqMax)} eq. plays
              </span>
            </p>
          )}
        </div>

        <div className="space-y-2 rounded-[--radius-md] border border-[--border] bg-gray-950/25 px-3 py-2.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-[--muted]">
                What-if simulator
              </p>
              <p className="text-[11px] text-[--muted]">
                Add or remove screens to see how much of this server's ceiling
                they use.
              </p>
            </div>
            {totalScreens > 0 && (
              <Button
                size="sm"
                intent="gray-outline"
                rounded
                onClick={() => setCounts({})}
              >
                Reset
              </Button>
            )}
          </div>

          <div className="grid gap-1.5 sm:grid-cols-2">
            {scenarios.map((row) => (
              <ScreenStepper
                key={row.key}
                row={row}
                count={counts[row.key] ?? 0}
                onChange={(next) =>
                  setCounts((prev) => ({
                    ...prev,
                    [row.key]: Math.max(0, Math.min(99, next)),
                  }))
                }
              />
            ))}
          </div>

          <div className="space-y-1.5 rounded-[--radius-md] border border-[--border] bg-black/20 px-2.5 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-[--muted] tabular-nums">
                Simulated load{' '}
                <span className="font-semibold text-white">
                  ≈{formatPlaysNumber(simulatedEquivalent)} eq. plays
                </span>{' '}
                of {formatPlaysCount(safe)} safe / {formatPlaysCount(raw)} raw
                max
              </p>
              <span
                className={cn(
                  'rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
                  simStatus === 'over'
                    ? 'border-red-400/30 bg-red-500/10 text-red-300'
                    : simStatus === 'tight'
                      ? 'border-amber-400/30 bg-amber-400/10 text-amber-300'
                      : 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300'
                )}
              >
                {simStatus}
              </span>
            </div>
            <CapacityScaleBar
              safe={safe}
              raw={raw}
              liveEq={liveEq}
              value={simulatedEquivalent}
            />
            <p className="text-[11px] text-[--muted] tabular-nums">
              {totalScreens === 0
                ? `Add screens above. From idle it fits safely: ${fitsSafeHd} × 1080p or ${fitsSafeUhd} × 4K.`
                : simStatus === 'over'
                  ? `Over raw max by ≈${formatPlaysNumber(Math.max(0, simulatedEquivalent - raw))} eq. plays — remove a screen to return under the limit.`
                  : simStatus === 'tight'
                    ? `No safe headroom left (≈${formatPlaysNumber(Math.max(0, simulatedEquivalent - safe))} eq. over safe); up to ${fitsRawHd} more 1080p or ${fitsRawUhd} more 4K before raw max.`
                    : `Fits safely: ${fitsSafeHd} more 1080p or ${fitsSafeUhd} more 4K.`}
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[--muted]">
              <span>Resource use for this mix</span>
              <span>
                Limit first:{' '}
                <span className="font-medium text-white">
                  {bottleneckLabel(activeBottleneck)}
                </span>
              </span>
            </div>
            <ResourceUsageGrid
              budget={capacity.budget}
              load={simulatedLoad}
              safeLimit={safe}
              includeBandwidth={includeBandwidth}
              bottleneck={activeBottleneck}
            />
          </div>
        </div>

        {!capacity.bandwidthConfigured && (
          <div className="space-y-2 rounded-[--radius-md] border border-amber-400/25 bg-amber-400/5 px-2.5 py-2">
            <p className="text-xs font-semibold text-amber-200">
              Bandwidth not configured
            </p>
            <p className="text-[11px] text-[--muted]">
              Network is ignored in these estimates, so they are optimistic —
              especially for 4K. Configure your server upload speed to include
              bandwidth in the ceiling and guard checks.
            </p>
            {isAdmin ? (
              showBandwidthField ? (
                <BandwidthSettingField />
              ) : (
                <Button
                  size="sm"
                  intent="warning-subtle"
                  rounded
                  onClick={() => setShowBandwidthField(true)}
                >
                  Configure bandwidth
                </Button>
              )
            ) : (
              <p className="text-[11px] text-[--muted]">
                Ask an administrator to set Uplink bandwidth or the
                AIOMUX_UPLINK_MBPS environment variable.
              </p>
            )}
          </div>
        )}

        {riskTitle && (
          <Alert
            intent={riskIntent}
            title={riskTitle}
            description={riskDescription}
            isClosable={false}
          />
        )}

        {!guardOn && !riskTitle && (
          <Alert
            intent="info"
            title="Capacity guard is off"
            description="New playbacks are never held. Live usage is still metered below; enable the guard in Guard settings to hold new plays near the safe margin."
            isClosable={false}
          />
        )}

        {capacity.recentOom && (
          <Alert
            intent="warning"
            title="Recent out-of-memory event"
            description={`Safe capacity is temporarily reduced to ${safe} equivalent ${safe === 1 ? 'session' : 'sessions'} for about ${oomMinutes} more ${oomMinutes === 1 ? 'minute' : 'minutes'}.`}
            isClosable={false}
          />
        )}

        {!capacity.hardware.ffmpegAvailable && (
          <Alert
            intent="alert"
            title="Playback engine unavailable"
            description="ffmpeg was not found on the server. AIOMux cards will show a diagnostic card until this is fixed."
            isClosable={false}
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-[--border] pt-2 text-[11px] tabular-nums text-[--muted]">
          <span>
            Live now: {liveSessions} active{' '}
            {liveSessions === 1 ? 'play' : 'plays'} · CPU{' '}
            {cpuPercent.toFixed(1)}% · RAM{' '}
            {formatCapacityGbValue(capacity.hardware.memoryUsedBytes)} /{' '}
            {formatCapacityGbValue(capacity.hardware.memoryTotalBytes)} GB ·
            live load ≈{formatPlaysNumber(liveEq)} eq. of{' '}
            {formatPlaysCount(safe)} safe
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            {capacity.live.selectionCount > 0 && (
              <span>probing {capacity.live.selectionCount}</span>
            )}
            <span>
              {guardOn
                ? `Guard on · reserve ${Math.round(capacity.effectiveReserve * 100)}%`
                : 'Guard off'}
            </span>
            {capacity.guardMaxPlaybacks > 0 && (
              <span>cap {capacity.guardMaxPlaybacks} plays</span>
            )}
          </span>
        </div>
      </div>
    </SettingsCard>
  );
}

export function StreamMergeCard() {
  const { user } = useSession();
  const isAdmin = user?.isAdmin === true;
  const { userData, setUserData } = useUserData();
  const { status } = useStatus();
  const { pageTab, setPage, back } = useMenu();
  const view = pageTab;
  const setView = (next: string | null) => {
    if (next) {
      setPage('stream-merge', next);
    } else {
      back();
    }
  };

  const [pendingRemove, setPendingRemove] = React.useState<string | null>(null);

  // The status field is optional for older servers: only an explicit `false` disables the feature.
  const available = status?.settings?.streamMerge?.available !== false;
  const capacityEnabled =
    status?.settings?.streamMerge?.capacityEnabled === true;
  const { data: capacity } = useQuery(aiomuxCapacityQuery(capacityEnabled));
  const merge = userData.streamMerge ?? baseMerge();
  const presets = presetsFor(merge);
  const visibleCount = presets.filter((preset) => preset.enabled).length;
  const capacityImpact = estimatePresetConfig(presets, {
    bandwidthConfigured: capacity?.bandwidthConfigured === true,
    budget: capacity?.budget,
  });

  /**
   * Every handler starts from the previously saved object and only touches its
   * own field, so hidden/advanced settings survive a save from any other control.
   */
  const update = (mutate: (next: StreamMergeConfig) => void) => {
    setUserData((prev) => {
      const next = structuredClone(
        prev.streamMerge ?? baseMerge()
      ) as StreamMergeConfig;
      if (!Array.isArray(next.presets) || next.presets.length === 0) {
        next.presets = [legacyPresetFrom(next)];
      }
      mutate(next);
      // Playback is always server-side HLS; older presets are upgraded on edit.
      for (const preset of next.presets) preset.mode = 'hls';
      syncLegacyMirror(next);
      return { ...prev, streamMerge: next };
    });
  };

  const writePresets = (next: StreamMergePreset[]) => {
    update((draft) => {
      draft.presets = next;
    });
  };

  const sortable = useSortableRows(presets, writePresets);

  const updatePreset = (
    id: string,
    mutate: (preset: StreamMergePreset) => void
  ) => {
    update((draft) => {
      const preset = draft.presets.find((item) => item.id === id);
      if (!preset) return;
      mutate(preset);
    });
  };

  const updateHls = (id: string, mutate: (hls: HlsConfig) => void) => {
    updatePreset(id, (preset) => {
      const hls = structuredClone(preset.hls ?? defaultHls());
      hls.custom = {
        ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
        ...(hls.custom ?? {}),
      };
      mutate(hls);
      preset.hls = hls;
    });
  };

  const toggleEnabled = (id: string, value: boolean) => {
    const current = presets.find((preset) => preset.id === id);
    if (!current) return;
    if (
      value &&
      !current.enabled &&
      visibleCount >= STREAM_MERGE_MAX_VISIBLE_PRESETS
    ) {
      toast.error(
        `At most ${STREAM_MERGE_MAX_VISIBLE_PRESETS} presets can be shown as cards. Hide another one first.`
      );
      return;
    }
    update((draft) => {
      const preset = draft.presets.find((item) => item.id === id);
      if (preset) preset.enabled = value;
    });
  };

  const addPreset = () => {
    if (presets.length >= STREAM_MERGE_MAX_PRESETS) {
      toast.error(`At most ${STREAM_MERGE_MAX_PRESETS} presets can be saved.`);
      return;
    }
    const id = nextPresetId(presets);
    const enabled = visibleCount < STREAM_MERGE_MAX_VISIBLE_PRESETS;
    const preset = defaultPreset(
      id,
      uniquePresetName('New preset', presets),
      enabled
    );
    update((draft) => {
      draft.presets.push(preset);
    });
    if (!enabled) {
      toast.info(
        `Added as hidden because ${STREAM_MERGE_MAX_VISIBLE_PRESETS} presets are already shown as cards.`
      );
    }
    setView(editorView(id));
  };

  const duplicatePreset = (index: number) => {
    const source = presets[index];
    if (!source) return;
    if (presets.length >= STREAM_MERGE_MAX_PRESETS) {
      toast.error(`At most ${STREAM_MERGE_MAX_PRESETS} presets can be saved.`);
      return;
    }
    const id = nextPresetId(presets);
    const canShow = visibleCount < STREAM_MERGE_MAX_VISIBLE_PRESETS;
    const enabled = source.enabled && canShow;
    const copy = structuredClone(source);
    copy.id = id;
    copy.name = uniquePresetName(`${source.name} copy`, presets);
    copy.enabled = enabled;
    update((draft) => {
      draft.presets.splice(index + 1, 0, copy);
    });
    if (source.enabled && !enabled) {
      toast.info(
        `Copied as hidden because ${STREAM_MERGE_MAX_VISIBLE_PRESETS} presets are already shown as cards.`
      );
    }
    setView(editorView(id));
  };

  const removePreset = (id: string) => {
    if (presets.length <= 1) {
      toast.error('At least one preset must be kept.');
      return;
    }
    update((draft) => {
      draft.presets = draft.presets.filter((preset) => preset.id !== id);
    });
    if (parseView(view)?.id === id) setView(null);
  };

  const pendingPreset = pendingRemove
    ? presets.find((preset) => preset.id === pendingRemove)
    : undefined;
  const removeDialog = useConfirmationDialog({
    title: 'Delete preset',
    description: pendingPreset
      ? `“${pendingPreset.name}” will be removed. Its AIOMux card stops appearing in Stremio and its settings are deleted.`
      : undefined,
    actionText: 'Delete',
    onConfirm: () => {
      if (pendingRemove) removePreset(pendingRemove);
      setPendingRemove(null);
    },
  });
  const removeDialogProps = {
    ...removeDialog,
    isOpen: pendingRemove !== null,
    close: () => setPendingRemove(null),
  };

  const changeAddonList = (
    id: string,
    field: 'videoAddons' | 'audioAddons' | 'trustedAudioAddons',
    values: string[]
  ) => {
    updatePreset(id, (preset) => {
      if (values.length > 0) {
        (preset as unknown as Record<string, unknown>)[field] = values.slice(
          0,
          20
        );
      } else {
        removeField(preset, field);
      }
    });
  };

  const changeStreamTypes = (id: string, values: string[]) => {
    updatePreset(id, (preset) => {
      if (values.length > 0) {
        preset.streamTypes = values as NonNullable<
          StreamMergePreset['streamTypes']
        >;
      } else {
        removeField(preset, 'streamTypes');
      }
    });
  };

  const changeResolution = (
    id: string,
    field: 'minResolution' | 'maxResolution',
    value: string
  ) => {
    updatePreset(id, (preset) => {
      if (value) {
        (preset as unknown as Record<string, unknown>)[field] = value;
      } else {
        removeField(preset, field);
      }
    });
  };

  const changeBucket = (
    id: string,
    category: FilterCategoryId,
    bucket: BucketKey,
    values: string[]
  ) => {
    updatePreset(id, (preset) => {
      // Keep every other category/bucket as saved; only replace the edited list.
      const filters = {
        ...(preset.filters ?? emptyFilters()),
      } as unknown as Record<FilterCategoryId, MergeBucket>;
      filters[category] = { ...(filters[category] ?? {}), [bucket]: values };
      preset.filters = filters as unknown as StreamMergePreset['filters'];
    });
  };

  const setCustomNumber = (id: string, key: NumericCustomKey, raw: number) => {
    if (!Number.isFinite(raw)) return;
    const limits = NUMERIC_LIMITS[key];
    const value = Math.min(limits.max, Math.max(limits.min, raw));
    const stored = limits.integer ? Math.round(value) : value;
    updateHls(id, (hls) => {
      hls.custom = { ...hls.custom, [key]: stored };
    });
  };

  const addonOptions = userData.presets.map((preset) => ({
    label: preset.options.name || preset.type,
    value: preset.instanceId,
    textValue: preset.options.name || preset.type,
  }));

  if (!available) {
    return (
      <SettingsCard
        title="AIOMux"
        id="streamMerge"
        description="Combines the video from one stream with the audio track of another."
      >
        <p className="text-sm text-[--muted]">
          AIOMux is not available on this server. Ask the administrator to
          enable it before configuring these options.
        </p>
      </SettingsCard>
    );
  }

  const parsed = parseView(view);
  const activePreset = parsed
    ? presets.find((preset) => preset.id === parsed.id)
    : undefined;

  if (parsed && activePreset) {
    const preset = activePreset;
    const backToEditor = () => setView(editorView(preset.id));

    if (parsed.sub) {
      const filterCategory = FILTER_CATEGORIES.find(
        (category) => category.id === parsed.sub
      );
      const subTitle =
        filterCategory?.label ?? VIEW_TITLES[parsed.sub] ?? 'AIOMux';
      const hls = preset.hls ?? defaultHls();
      const custom = hls.custom ?? STREAM_MERGE_HLS_CUSTOM_DEFAULTS;

      return (
        <DrillIn back={preset.name} title={subTitle} onBack={backToEditor}>
          {parsed.sub === 'hls' && (
            <>
              <SettingsCard
                title="Playback profile"
                description="Choose how this preset serves HLS playback. Server-wide cache limits, cache location and cleanup remain controlled by the server."
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {HLS_PROFILE_CARDS.map((option) => {
                    const active = hls.profile === option.key;
                    return (
                      <button
                        key={option.key}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          updateHls(preset.id, (next) => {
                            next.profile = option.key;
                            if (option.key === 'custom' && !next.custom) {
                              next.custom = {
                                ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
                              };
                            }
                          })
                        }
                        className={cn(
                          'flex flex-col gap-1 rounded-[--radius-md] border p-3 text-left transition-colors',
                          active
                            ? 'border-[--brand] bg-brand-500/10'
                            : 'border-[--border] bg-gray-950/30 hover:border-[--muted]'
                        )}
                      >
                        <span
                          className={cn(
                            'text-sm font-medium',
                            active ? 'text-[--brand]' : 'text-white'
                          )}
                        >
                          {option.label}
                        </span>
                        <span className="text-xs text-[--muted]">
                          {option.description}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {hls.profile === 'default' && (
                  <Alert
                    intent="info"
                    description="Server default inherits the HLS options configured on the server, including its sync wait, prefetch and cache ceiling."
                    isClosable={false}
                  />
                )}
              </SettingsCard>

              {hls.profile === 'custom' && (
                <SettingsCard
                  title="Custom settings"
                  description="Tune this preset's playback. The cache size is still capped by the server's global HLS cache limit."
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <NumberInput
                      label="Sync wait (seconds)"
                      help="How long the first playlist request may wait for audio sync. Keep it at or below 14 seconds."
                      value={custom.syncWaitSec}
                      min={NUMERIC_LIMITS.syncWaitSec.min}
                      max={NUMERIC_LIMITS.syncWaitSec.max}
                      onValueChange={(value) =>
                        setCustomNumber(preset.id, 'syncWaitSec', value)
                      }
                    />
                    <NumberInput
                      label="Prefetch ahead"
                      help="How many segments ahead of playback to prepare when prefetch is on."
                      value={custom.prefetchAhead}
                      min={NUMERIC_LIMITS.prefetchAhead.min}
                      max={NUMERIC_LIMITS.prefetchAhead.max}
                      disabled={!custom.prefetch}
                      onValueChange={(value) =>
                        setCustomNumber(preset.id, 'prefetchAhead', value)
                      }
                    />
                    <NumberInput
                      label="Background window (seconds)"
                      help="How far ahead the background worker prepares segments when it is on."
                      value={custom.backgroundSeconds}
                      min={NUMERIC_LIMITS.backgroundSeconds.min}
                      max={NUMERIC_LIMITS.backgroundSeconds.max}
                      disabled={!custom.background}
                      onValueChange={(value) =>
                        setCustomNumber(preset.id, 'backgroundSeconds', value)
                      }
                    />
                    <NumberInput
                      label="Background read rate (×)"
                      help="How fast the background worker reads relative to real time."
                      value={custom.backgroundReadRate}
                      min={NUMERIC_LIMITS.backgroundReadRate.min}
                      max={NUMERIC_LIMITS.backgroundReadRate.max}
                      step={NUMERIC_LIMITS.backgroundReadRate.step}
                      disabled={!custom.background}
                      onValueChange={(value) =>
                        setCustomNumber(preset.id, 'backgroundReadRate', value)
                      }
                    />
                    <NumberInput
                      label="Idle close (seconds)"
                      help="Close this session's worker after this long without playback activity."
                      value={custom.idleCloseSec}
                      min={NUMERIC_LIMITS.idleCloseSec.min}
                      max={NUMERIC_LIMITS.idleCloseSec.max}
                      onValueChange={(value) =>
                        setCustomNumber(preset.id, 'idleCloseSec', value)
                      }
                    />
                    <NumberInput
                      label="Cache per session (MB)"
                      help="Disk budget for this session's segments. Clamped to the server's cache ceiling."
                      value={custom.cacheMb}
                      min={NUMERIC_LIMITS.cacheMb.min}
                      max={NUMERIC_LIMITS.cacheMb.max}
                      step={128}
                      onValueChange={(value) =>
                        setCustomNumber(preset.id, 'cacheMb', value)
                      }
                    />
                  </div>
                  <div className="space-y-1 border-t border-[--border] pt-3">
                    <Switch
                      label="Prefetch segments"
                      help="Prepare upcoming segments ahead of playback."
                      side="right"
                      value={custom.prefetch}
                      onValueChange={(value) =>
                        updateHls(preset.id, (next) => {
                          next.custom = {
                            ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
                            ...next.custom,
                            prefetch: value,
                          };
                        })
                      }
                    />
                    <Switch
                      label="Background worker"
                      help="Continue preparing this preset's window in the background while the player is open. Turn off to generate segments only on demand."
                      side="right"
                      value={custom.background}
                      onValueChange={(value) =>
                        updateHls(preset.id, (next) => {
                          next.custom = {
                            ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS,
                            ...next.custom,
                            background: value,
                          };
                        })
                      }
                    />
                  </div>
                </SettingsCard>
              )}
            </>
          )}

          {parsed.sub === 'resolution' && (
            <SettingsCard
              title="Resolution bounds"
              description="Limits which candidates may donate the video. Candidates without parsed resolution are never restricted."
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Combobox
                  multiple={false}
                  label="Minimum resolution"
                  placeholder="No minimum"
                  emptyMessage="No resolution found."
                  value={preset.minResolution ? [preset.minResolution] : []}
                  options={RESOLUTIONS.map((resolution) => ({
                    label: resolution,
                    value: resolution,
                  }))}
                  onValueChange={(values) =>
                    changeResolution(
                      preset.id,
                      'minResolution',
                      values[0] ?? ''
                    )
                  }
                />
                <Combobox
                  multiple={false}
                  label="Maximum resolution"
                  placeholder="No maximum"
                  emptyMessage="No resolution found."
                  value={preset.maxResolution ? [preset.maxResolution] : []}
                  options={RESOLUTIONS.map((resolution) => ({
                    label: resolution,
                    value: resolution,
                  }))}
                  onValueChange={(values) =>
                    changeResolution(
                      preset.id,
                      'maxResolution',
                      values[0] ?? ''
                    )
                  }
                />
              </div>
            </SettingsCard>
          )}

          {filterCategory && (
            <SettingsCard
              title={`${filterCategory.label} selection`}
              description="Excluded overrides Required. Preferred only adds ranking weight."
            >
              {(['required', 'excluded', 'preferred'] as BucketKey[]).map(
                (bucket) => (
                  <Combobox
                    key={bucket}
                    label={`${BUCKET_LABELS[bucket]} ${filterCategory.singular}`}
                    help={BUCKET_HELP[bucket]}
                    value={bucketValues(preset, filterCategory.id, bucket)}
                    onValueChange={(values) =>
                      changeBucket(preset.id, filterCategory.id, bucket, values)
                    }
                    options={filterCategory.values.map((value) => ({
                      value,
                      label: value,
                      textValue: value,
                    }))}
                    multiple
                    emptyMessage={`No ${filterCategory.singular} values available`}
                    placeholder={`Select ${BUCKET_LABELS[
                      bucket
                    ].toLowerCase()} ${filterCategory.singular}...`}
                  />
                )
              )}
            </SettingsCard>
          )}

          {parsed.sub === 'video-addons' && (
            <SettingsCard
              title="Allowed video addons"
              description="Only these addons may donate the video track. Empty means every addon is eligible."
            >
              <Combobox
                label="Video addons"
                value={preset.videoAddons ?? []}
                onValueChange={(values) =>
                  changeAddonList(preset.id, 'videoAddons', values)
                }
                options={addonOptions}
                emptyMessage="You haven't installed any addons..."
                multiple
                placeholder="Select video addons..."
              />
            </SettingsCard>
          )}

          {parsed.sub === 'stream-types' && (
            <SettingsCard
              title="Allowed stream types"
              description="Only candidates with these stream types may be used by this preset. Empty means every type."
            >
              <Combobox
                label="Stream types"
                value={preset.streamTypes ?? []}
                onValueChange={(values) => changeStreamTypes(preset.id, values)}
                options={STREAM_TYPES.map((streamType) => ({
                  value: streamType,
                  label: streamType,
                  textValue: streamType,
                }))}
                multiple
                emptyMessage="No stream types available"
                placeholder="Select stream types..."
              />
            </SettingsCard>
          )}

          {parsed.sub === 'audio-addons' && (
            <>
              <SettingsCard
                title="Allowed audio addons"
                description="Only these addons may donate the audio track. Empty means every addon is eligible."
              >
                <Combobox
                  label="Audio addons"
                  value={preset.audioAddons ?? []}
                  onValueChange={(values) =>
                    changeAddonList(preset.id, 'audioAddons', values)
                  }
                  options={addonOptions}
                  emptyMessage="You haven't installed any addons..."
                  multiple
                  placeholder="Select audio addons..."
                />
              </SettingsCard>
              <SettingsCard
                title="Untagged audio"
                description="Trusted addons may supply a single unlabelled audio track for the target language. Multiple unlabelled tracks are always rejected."
              >
                <Combobox
                  label="Trusted addons for untagged audio"
                  value={preset.trustedAudioAddons ?? []}
                  onValueChange={(values) =>
                    changeAddonList(preset.id, 'trustedAudioAddons', values)
                  }
                  options={addonOptions}
                  emptyMessage="You haven't installed any addons..."
                  multiple
                  placeholder="Select trusted addons..."
                />
              </SettingsCard>
            </>
          )}
        </DrillIn>
      );
    }

    const resolutionSummary =
      preset.minResolution || preset.maxResolution
        ? `${preset.minResolution ?? 'Any'} – ${preset.maxResolution ?? 'Any'}`
        : 'Any';

    const filterSummary = (category: FilterCategory) =>
      bucketSummary(
        (
          preset.filters as unknown as
            Record<FilterCategoryId, MergeBucket> | undefined
        )?.[category.id]
      );

    const videoRows: Row[] = [
      {
        id: 'resolution',
        label: 'Resolution bounds',
        summary: resolutionSummary,
        onOpen: () => setView(subView(preset.id, 'resolution')),
      },
      ...FILTER_CATEGORIES.filter((category) =>
        ['qualities', 'videoCodecs', 'visualTags'].includes(category.id)
      ).map((category) => ({
        id: category.id,
        label: category.label,
        summary: filterSummary(category),
        onOpen: () => setView(subView(preset.id, category.id)),
      })),
      {
        id: 'video-addons',
        label: 'Video addons',
        summary:
          preset.videoAddons && preset.videoAddons.length > 0
            ? `${preset.videoAddons.length} selected`
            : 'All addons',
        onOpen: () => setView(subView(preset.id, 'video-addons')),
      },
      {
        id: 'stream-types',
        label: 'Stream types',
        summary:
          preset.streamTypes && preset.streamTypes.length > 0
            ? `${preset.streamTypes.length} selected`
            : 'All types',
        onOpen: () => setView(subView(preset.id, 'stream-types')),
      },
    ];

    const audioRows: Row[] = [
      {
        id: 'audio-addons',
        label: 'Audio addons & trusted',
        summary:
          preset.audioAddons && preset.audioAddons.length > 0
            ? `${preset.audioAddons.length} allowed · ${
                preset.trustedAudioAddons?.length ?? 0
              } trusted`
            : `All addons · ${preset.trustedAudioAddons?.length ?? 0} trusted`,
        onOpen: () => setView(subView(preset.id, 'audio-addons')),
      },
      ...FILTER_CATEGORIES.filter((category) =>
        ['audioCodecs', 'audioChannels'].includes(category.id)
      ).map((category) => ({
        id: category.id,
        label: category.label,
        summary: filterSummary(category),
        onOpen: () => setView(subView(preset.id, category.id)),
      })),
    ];

    const hls = preset.hls ?? defaultHls();
    const hlsRow: Row = {
      id: 'hls',
      label: 'Playback profile',
      summary: hlsSummary(preset),
      onOpen: () => setView(subView(preset.id, 'hls')),
    };

    return (
      <>
        <DrillIn back="AIOMux" title={preset.name} onBack={() => setView(null)}>
          {!preset.enabled && (
            <Alert
              intent="info"
              title="Hidden preset"
              description="This preset is saved but does not appear as a card. Turn on Show as a card to use it in Stremio."
              isClosable={false}
            />
          )}
          <Group title="General">
            <SettingsCard description="Name this preset and choose what it selects. Each shown preset becomes its own AIOMux card in Stremio, in the order set on the previous page.">
              <TextInput
                label="Name"
                help={`Card title in Stremio: "AIOMux · ${preset.name || '…'}"`}
                value={preset.name}
                maxLength={60}
                onValueChange={(value) => {
                  if (value.trim().length === 0) return;
                  updatePreset(preset.id, (next) => {
                    next.name = value.slice(0, 60);
                  });
                }}
                onBlur={(event) => {
                  const trimmed = event.currentTarget.value.trim();
                  if (trimmed && trimmed !== preset.name) {
                    updatePreset(preset.id, (next) => {
                      next.name = trimmed.slice(0, 60);
                    });
                  }
                }}
              />
              <Switch
                label="Show as a card"
                help={`Shown presets appear as their own card. Up to ${STREAM_MERGE_MAX_VISIBLE_PRESETS} presets can be shown at once.`}
                side="right"
                value={preset.enabled}
                onValueChange={(value) => toggleEnabled(preset.id, value)}
              />
              <Combobox
                multiple={false}
                label="Language"
                help="Target audio language. Leave empty to use the Preferred Languages order."
                placeholder="Preferred languages (default)"
                emptyMessage="No language found."
                value={preset.language ? [preset.language] : []}
                options={LANGUAGES.map((language) => ({
                  label: capitaliseLanguage(language),
                  value: language,
                }))}
                onValueChange={(values) => {
                  const value = values[0];
                  updatePreset(preset.id, (next) => {
                    if (value) {
                      next.language = value as NonNullable<
                        StreamMergePreset['language']
                      >;
                    } else {
                      removeField(next, 'language');
                    }
                  });
                }}
              />
            </SettingsCard>
          </Group>
          <Group title="HLS playback">
            <RowList rows={[hlsRow]} />
          </Group>
          <Group title="Video pool">
            <RowList rows={videoRows} />
          </Group>
          <Group title="Audio pool">
            <RowList rows={audioRows} />
          </Group>
        </DrillIn>
        <ConfirmationDialog {...removeDialogProps} />
      </>
    );
  }

  return (
    <>
      <Group title="Card display">
        <SettingsCard description="These switches apply to every AIOMux preset and card.">
          <Switch
            label="Enable AIOMux"
            help="Adds the shown AIOMux preset cards to your stream lists."
            side="right"
            value={merge.enabled === true}
            onValueChange={(value) => {
              update((next) => {
                next.enabled = value;
              });
            }}
          />
          <Switch
            label="Pin cards to the top"
            help="Places shown cards above the other streams, in the preset order."
            side="right"
            value={merge.pinToTop === true}
            onValueChange={(value) => {
              update((next) => {
                next.pinToTop = value;
              });
            }}
          />
          <Switch
            label="Only show merged cards"
            help="Hides every original stream and exposes only the shown AIOMux cards."
            side="right"
            value={merge.onlyMerged === true}
            onValueChange={(value) => {
              update((next) => {
                next.onlyMerged = value;
              });
            }}
          />
          {merge.enabled === true && merge.onlyMerged === true && (
            <Alert
              intent="warning"
              title="Only merged cards will be listed"
              description="A pair is only confirmed while building the list, so a title with no valid audio match can end up with no playable streams and no way back to the originals."
              isClosable={false}
            />
          )}
        </SettingsCard>
      </Group>

      {capacityEnabled && (
        <Group title="Server capacity">
          {capacity ? (
            <>
              <ServerCapacityPanel
                capacity={capacity}
                impact={capacityImpact}
                presets={presets}
                isAdmin={isAdmin}
              />
              {isAdmin && <GuardSettingsCard />}
            </>
          ) : (
            <SettingsCard description="Estimated from the server's real container limits.">
              <p className="text-sm text-[--muted]">
                Server capacity is not available right now. The configuration
                can still be edited and saved.
              </p>
            </SettingsCard>
          )}
        </Group>
      )}

      <Group title="Presets" id="streamMerge">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <p className="text-xs text-[--muted]">
            {presets.length} of {STREAM_MERGE_MAX_PRESETS} presets ·{' '}
            {visibleCount} of {STREAM_MERGE_MAX_VISIBLE_PRESETS} shown as cards.
            Drag to reorder the cards.
          </p>
          <Button
            size="sm"
            intent="primary-subtle"
            rounded
            leftIcon={<FiPlus />}
            disabled={presets.length >= STREAM_MERGE_MAX_PRESETS}
            onClick={addPreset}
          >
            Add preset
          </Button>
        </div>
        {visibleCount === 0 && (
          <Alert
            intent="info"
            title="No cards shown"
            description="Turn on Show as a card on at least one preset to add an AIOMux card to Stremio."
            isClosable={false}
          />
        )}
        {presets.length > 0 && (
          <SortableList rows={sortable}>
            {presets.map((preset, index) => {
              const key = sortable.keyAt(index);
              const presetImpact = capacityImpact.presets[index];
              return (
                <SortableRow key={key} id={key}>
                  <div className={rowActionsClass}>
                    <Tooltip
                      trigger={
                        <IconButton
                          size="sm"
                          rounded
                          intent="primary-subtle"
                          icon={<FiEdit2 />}
                          aria-label={`Edit ${preset.name}`}
                          onClick={() => setView(editorView(preset.id))}
                        />
                      }
                    >
                      Edit preset
                    </Tooltip>
                    <Tooltip
                      trigger={
                        <IconButton
                          size="sm"
                          rounded
                          intent="primary-subtle"
                          icon={<FiCopy />}
                          aria-label={`Duplicate ${preset.name}`}
                          disabled={presets.length >= STREAM_MERGE_MAX_PRESETS}
                          onClick={() => duplicatePreset(index)}
                        />
                      }
                    >
                      Duplicate preset
                    </Tooltip>
                    <Tooltip
                      trigger={
                        <IconButton
                          size="sm"
                          rounded
                          intent="alert-subtle"
                          icon={<FiTrash2 />}
                          aria-label={`Delete ${preset.name}`}
                          disabled={presets.length <= 1}
                          onClick={() => setPendingRemove(preset.id)}
                        />
                      }
                    >
                      {presets.length <= 1
                        ? 'At least one preset is required'
                        : 'Delete preset'}
                    </Tooltip>
                  </div>
                  <button
                    type="button"
                    onClick={() => setView(editorView(preset.id))}
                    className="block min-w-0 flex-1 text-left"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm font-medium text-white">
                        {preset.name}
                      </span>
                      {capacityEnabled && presetImpact && preset.enabled && (
                        <span
                          className="shrink-0 text-[11px] tabular-nums text-[--muted]"
                          title={`Load relative to a Balanced 1080p play, from this preset's guaranteed ${presetImpact.quality} up to its highest selectable ${presetImpact.qualityMax} (${presetImpact.profile} profile). Playback is charged by the selected stream's actual resolution.`}
                        >
                          {formatPlaysRange(
                            presetImpact.equivalent,
                            presetImpact.equivalentMax
                          )}{' '}
                          eq. load
                        </span>
                      )}
                      {!preset.enabled && (
                        <span className="shrink-0 rounded-full border border-[--border] px-2 py-0.5 text-[10px] uppercase tracking-wide text-[--muted]">
                          Hidden
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-[--muted]">
                      {presetSummary(preset)}
                    </span>
                  </button>
                  <div className={cn(rowControlsClass, 'md:contents')}>
                    <div
                      className={cn(
                        'flex items-center gap-2',
                        'shrink-0 justify-end'
                      )}
                    >
                      <Switch
                        size="sm"
                        value={preset.enabled}
                        onValueChange={(value) =>
                          toggleEnabled(preset.id, value)
                        }
                        aria-label={`Show ${preset.name} as a card`}
                      />
                      <span className="w-11 text-xs text-[--muted]">
                        {preset.enabled ? 'Shown' : 'Hidden'}
                      </span>
                    </div>
                  </div>
                </SortableRow>
              );
            })}
          </SortableList>
        )}
      </Group>

      <ConfirmationDialog {...removeDialogProps} />
    </>
  );
}
