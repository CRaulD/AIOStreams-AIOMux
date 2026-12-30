import React from 'react';
import type {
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
import { FaRegTrashAlt } from 'react-icons/fa';
import { FiCopy, FiEdit2, FiPlus, FiTrash2 } from 'react-icons/fi';
import { toast } from 'sonner';
import { useMenu } from '@/context/menu';
import { useStatus } from '@/context/status';
import { useUserData } from '@/context/userData';
import {
  DrillIn,
  RowList,
  type Row,
} from '../../../../app/configure/pages/rows';
import { Group } from '../../../shared/group';
import { SettingsCard } from '../../../shared/settings-card';
import { SortCriteriaListEditor } from '../../sorting';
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
  VISUAL_TAGS,
} from '../../../../../../core/src/utils/constants';

const MUXABLE_STREAM_TYPES = ['debrid', 'http', 'usenet'] as const;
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
    label: 'Encodes',
    singular: 'encode',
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
    label: 'Audio tags',
    singular: 'audio tag',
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
    'Preferred ranks matching candidates ahead of others without excluding non-matching values. Control priority order below (first item wins).',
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

const VIDEO_SORT_MODE_CARDS: {
  key: 'aiomux' | 'global' | 'custom';
  label: string;
  description: string;
}[] = [
  {
    key: 'aiomux',
    label: 'AIOMux default',
    description:
      'Built-in best-of-both ranking: preferred filters → real probed resolution & bitrate → source/HDR quality.',
  },
  {
    key: 'global',
    label: 'Results → Sort Order',
    description:
      'Inherits your global Sort Order (ignoring Language and pin position on video so best-of-both still pairs top video with your target audio).',
  },
  {
    key: 'custom',
    label: 'Custom',
    description:
      'Define a custom criterion order for this preset, including Stream Expressions and regex scores.',
  },
];

const VIEW_TITLES: Record<string, string> = {
  resolution: 'Resolution',
  sort: 'Sort order',
  limits: 'Size & bitrate limits',
  'video-addons': 'Video addons',
  'stream-types': 'Stream Type',
  'audio-addons': 'Audio addons & trusted',
  qualities: 'Quality',
  videoCodecs: 'Encodes',
  visualTags: 'Visual tags',
  audioCodecs: 'Audio tags',
  audioChannels: 'Audio channels',
  hls: 'Playback',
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
  selfAudioDelivery: 'hls',
  mode: 'hls',
  filters: emptyFilters(),
  presets: [defaultPreset()],
});

const MIRROR_FIELDS = [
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

function hlsSummary(preset: StreamMergePreset, clientOnly = false): string {
  if (clientOnly || preset.mode === 'client') return 'Direct (Client)';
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
    : 'No language selected';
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

export function StreamMergeCard() {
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
  const [nameDraft, setNameDraft] = React.useState<{
    id: string;
    value: string;
  } | null>(null);

  // The status field is optional for older servers: only an explicit `false` disables the feature.
  const available = status?.settings?.streamMerge?.available !== false;
  const clientOnly =
    status?.settings?.streamMerge?.clientOnly === true &&
    userData.trusted !== true;
  const merge = userData.streamMerge ?? baseMerge();
  const presets = presetsFor(merge);
  const parsedView = parseView(view);
  const activeViewPreset = parsedView
    ? presets.find((preset) => preset.id === parsedView.id)
    : undefined;
  React.useEffect(() => {
    setNameDraft(null);
  }, [parsedView?.id]);
  const visibleCount = presets.filter((preset) => preset.enabled).length;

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
      // Upgrade only legacy server mode; force client when server is client-only.
      for (const preset of next.presets) {
        if (clientOnly) {
          preset.mode = 'client';
        } else if (preset.mode !== 'hls' && preset.mode !== 'client') {
          preset.mode = 'hls';
        }
      }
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

  const changeStreamTypes = (
    id: string,
    values: string[],
    exactOrder = false
  ) => {
    updatePreset(id, (preset) => {
      let nextValues = values;
      if (!exactOrder) {
        const prev = (preset.streamTypes ?? []) as string[];
        const nextSet = new Set(values);
        nextValues = [
          ...prev.filter((value) => nextSet.has(value)),
          ...values.filter((value) => !prev.includes(value)),
        ];
      }
      if (nextValues.length > 0) {
        preset.streamTypes = nextValues as NonNullable<
          StreamMergePreset['streamTypes']
        >;
      } else {
        removeField(preset, 'streamTypes');
      }
    });
  };

  const resolutionHeight = (res?: string): number | null => {
    if (!res) return null;
    const match = /^(\d+)p$/i.exec(res.trim());
    return match ? Number(match[1]) : null;
  };

  const changeResolution = (
    id: string,
    field: 'minResolution' | 'maxResolution',
    value: string
  ) => {
    updatePreset(id, (preset) => {
      if (value) {
        (preset as unknown as Record<string, unknown>)[field] = value;
        const minH = resolutionHeight(preset.minResolution);
        const maxH = resolutionHeight(preset.maxResolution);
        if (minH !== null && maxH !== null && minH > maxH) {
          // Keep minResolution <= maxResolution so inverted bounds never zero out the pool.
          if (field === 'minResolution') {
            preset.maxResolution = value as StreamMergePreset['maxResolution'];
          } else {
            preset.minResolution = value as StreamMergePreset['minResolution'];
          }
        }
      } else {
        removeField(preset, field);
      }
    });
  };

  const changeBucket = (
    id: string,
    category: FilterCategoryId,
    bucket: BucketKey,
    values: string[],
    exactOrder = false
  ) => {
    updatePreset(id, (preset) => {
      // Keep every other category/bucket as saved; only replace the edited list.
      const filters = {
        ...(preset.filters ?? emptyFilters()),
      } as unknown as Record<FilterCategoryId, MergeBucket>;
      let nextValues = values;
      if (bucket === 'preferred' && !exactOrder) {
        const prev = filters[category]?.preferred ?? [];
        const nextSet = new Set(values);
        nextValues = [
          ...prev.filter((value) => nextSet.has(value)),
          ...values.filter((value) => !prev.includes(value)),
        ];
      }
      filters[category] = { ...(filters[category] ?? {}), [bucket]: nextValues };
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
                title="Playback mode"
                description="Choose server-side HLS or direct client-side audioUrl pairing (requires a compatible player such as the NuvioTV PoC fork)."
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(
                    [
                      {
                        key: 'hls' as const,
                        label: 'HLS (Server)',
                        description: clientOnly
                          ? 'Disabled on this server (Direct Client mode only).'
                          : 'Server-side follow-seek HLS VOD muxing. Works on any player.',
                      },
                      {
                        key: 'client' as const,
                        label: 'Direct (Client)',
                        description:
                          'Sends direct video URL + behaviorHints.audioUrl to the player with zero server video bandwidth.',
                      },
                    ] as const
                  ).map((option) => {
                    const effectiveMode = clientOnly
                      ? 'client'
                      : (preset.mode ?? 'hls');
                    const active = effectiveMode === option.key;
                    const disabled = clientOnly && option.key === 'hls';
                    return (
                      <button
                        key={option.key}
                        type="button"
                        disabled={disabled}
                        aria-pressed={active}
                        onClick={() => {
                          if (disabled) return;
                          updatePreset(preset.id, (draft) => {
                            draft.mode = option.key;
                          });
                        }}
                        className={cn(
                          'flex flex-col gap-1 rounded-[--radius-md] border p-3 text-left transition-colors',
                          disabled
                            ? 'cursor-not-allowed border-[--border] bg-gray-950/20 opacity-50'
                            : active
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
                {(clientOnly || preset.mode === 'client') && (
                  <Alert
                    intent="info"
                    title="Compatible player required"
                    isClosable={false}
                    description={
                      <>
                        Direct (Client) requires a player that supports{' '}
                        <code className="text-[--muted]">
                          behaviorHints.audioUrl
                        </code>
                        . Use the fork at{' '}
                        <a
                          href="https://github.com/CRaulD/Nuvio-DirectMux"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-medium text-[--brand] underline underline-offset-2 hover:opacity-80"
                        >
                          github.com/CRaulD/Nuvio-DirectMux
                        </a>
                        . Players without support will play only the embedded
                        audio track.
                      </>
                    }
                  />
                )}
              </SettingsCard>

              {!clientOnly && preset.mode !== 'client' && (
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
                      help="How many segments ahead of playback to prepare when prefetch is on and the background worker is off."
                      value={custom.prefetchAhead}
                      min={NUMERIC_LIMITS.prefetchAhead.min}
                      max={NUMERIC_LIMITS.prefetchAhead.max}
                      disabled={!custom.prefetch || custom.background}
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
                      help="Prepare upcoming segments on demand. Ignored while the background worker is on."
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
            </>
          )}

          {parsed.sub === 'sort' && (() => {
            const sortMode = preset.sortMode ?? 'aiomux';
            const sortCriteria = preset.sortCriteria ?? [];
            const baseGlobalCriteria =
              userData.sortCriteria?.global?.[0]?.key === 'cached' &&
              userData.sortCriteria?.cached?.length &&
              userData.sortCriteria?.uncached?.length
                ? userData.sortCriteria.cached
                : (userData.sortCriteria?.global ?? []);
            const globalCriteria = baseGlobalCriteria.filter(
              (criterion) =>
                criterion.key !== 'language' && criterion.key !== 'cached'
            );
            return (
              <>
                <SettingsCard
                  title="Video sort order"
                  description="Choose how AIOMux ranks eligible video donors before and after ffprobe. Language and pin position are ignored on video so best-of-both keeps pairing the best video with your preset's audio language."
                >
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {VIDEO_SORT_MODE_CARDS.map((card) => {
                      const active = sortMode === card.key;
                      return (
                        <button
                          key={card.key}
                          type="button"
                          onClick={() =>
                            updatePreset(preset.id, (next) => {
                              next.sortMode = card.key;
                            })
                          }
                          className={cn(
                            'rounded-[--radius-md] border p-3 text-left transition-colors',
                            active
                              ? 'border-[--brand] bg-[--brand]/10'
                              : 'border-[--border] bg-[var(--background)] hover:bg-[--subtle]'
                          )}
                        >
                          <div className="text-sm font-medium">
                            {card.label}
                          </div>
                          <p className="mt-1 text-xs text-[--muted]">
                            {card.description}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </SettingsCard>

                {sortMode === 'custom' && (
                  <SettingsCard
                    title="Custom criteria"
                    description="First criterion wins ties down the list. Stream Expressions and regex scores reuse your global definitions. Language is managed by this preset's audio language."
                  >
                    <div className="mb-3 flex justify-end">
                      <Button
                        size="sm"
                        intent="primary-subtle"
                        leftIcon={<FiCopy />}
                        disabled={globalCriteria.length === 0}
                        onClick={() => {
                          updatePreset(preset.id, (next) => {
                            next.sortCriteria = structuredClone(globalCriteria);
                          });
                          toast.success('Copied criteria from Results → Sort Order');
                        }}
                      >
                        Copy from Results → Sort Order
                      </Button>
                    </div>
                    <SortCriteriaListEditor
                      items={sortCriteria}
                      excludedKeys={['language', 'cached']}
                      onChange={(nextItems) =>
                        updatePreset(preset.id, (next) => {
                          next.sortCriteria = nextItems;
                        })
                      }
                      emptyMessage="Empty — falling back to AIOMux default ranking. Add criteria below to customize."
                    />
                  </SettingsCard>
                )}
              </>
            );
          })()}

          {parsed.sub === 'resolution' && (
            <>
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
              <SettingsCard
                title="Preferred resolutions"
                description="Ranks matching resolutions in the order below without excluding others. Empty means highest resolution wins in AIOMux sort; in Results → Sort Order or Custom mode it inherits your global preferred resolutions."
              >
                <Combobox
                  multiple
                  label="Preferred resolutions"
                  placeholder="Highest resolution first..."
                  emptyMessage="No resolution found."
                  value={preset.preferredResolutions ?? []}
                  options={RESOLUTIONS.map((resolution) => ({
                    label: resolution,
                    value: resolution,
                  }))}
                  onValueChange={(values) =>
                    updatePreset(preset.id, (next) => {
                      if (values.length > 0) {
                        const prev = next.preferredResolutions ?? [];
                        const kept = prev.filter((item) =>
                          values.includes(item)
                        );
                        const added = values.filter(
                          (item) =>
                            !prev.includes(
                              item as NonNullable<
                                StreamMergePreset['preferredResolutions']
                              >[number]
                            )
                        );
                        next.preferredResolutions = [
                          ...kept,
                          ...added,
                        ] as NonNullable<
                          StreamMergePreset['preferredResolutions']
                        >;
                      } else {
                        removeField(next, 'preferredResolutions');
                      }
                    })
                  }
                />
              </SettingsCard>
              {(preset.preferredResolutions?.length ?? 0) > 0 && (
                <PreferenceOrderCard
                  label="Resolutions"
                  values={preset.preferredResolutions ?? []}
                  onChange={(nextValues) =>
                    updatePreset(preset.id, (next) => {
                      if (nextValues.length > 0) {
                        next.preferredResolutions = nextValues as NonNullable<
                          StreamMergePreset['preferredResolutions']
                        >;
                      } else {
                        removeField(next, 'preferredResolutions');
                      }
                    })
                  }
                />
              )}
            </>
          )}

          {parsed.sub === 'limits' && (
            <SettingsCard
              title="Size & bitrate limits"
              description="Optional upper bounds for video donors (checked before and after ffprobe). Leave at 0 or empty for no limit."
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <NumberInput
                  label="Max file size (GB)"
                  help="Reject video donors larger than this size. 0 means unlimited."
                  value={preset.maxSizeGb ?? 0}
                  min={0}
                  max={500}
                  step={1}
                  onValueChange={(value) =>
                    updatePreset(preset.id, (next) => {
                      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
                        next.maxSizeGb = Math.min(500, value);
                      } else {
                        removeField(next, 'maxSizeGb');
                      }
                    })
                  }
                />
                <NumberInput
                  label="Max bitrate (Mbps)"
                  help="Reject video donors above this bitrate. 0 means unlimited."
                  value={preset.maxBitrateMbps ?? 0}
                  min={0}
                  max={500}
                  step={1}
                  onValueChange={(value) =>
                    updatePreset(preset.id, (next) => {
                      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
                        next.maxBitrateMbps = Math.min(500, value);
                      } else {
                        removeField(next, 'maxBitrateMbps');
                      }
                    })
                  }
                />
              </div>
            </SettingsCard>
          )}

          {filterCategory && (() => {
            const preferredValues = bucketValues(
              preset,
              filterCategory.id,
              'preferred'
            );
            return (
              <>
                <SettingsCard
                  title={`${filterCategory.label} selection`}
                  description="Excluded overrides Required. Preferred ranks matching candidates in the order below."
                >
                  {(['required', 'excluded', 'preferred'] as BucketKey[]).map(
                    (bucket) => (
                      <Combobox
                        key={bucket}
                        label={`${BUCKET_LABELS[bucket]} ${filterCategory.singular}`}
                        help={BUCKET_HELP[bucket]}
                        value={bucketValues(preset, filterCategory.id, bucket)}
                        onValueChange={(values) =>
                          changeBucket(
                            preset.id,
                            filterCategory.id,
                            bucket,
                            values
                          )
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

                {preferredValues.length > 0 && (
                  <PreferenceOrderCard
                    label={filterCategory.label}
                    values={preferredValues}
                    onChange={(next) =>
                      changeBucket(
                        preset.id,
                        filterCategory.id,
                        'preferred',
                        next,
                        true
                      )
                    }
                  />
                )}
              </>
            );
          })()}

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

          {parsed.sub === 'stream-types' && (() => {
            const streamTypeValues = preset.streamTypes ?? [];
            return (
              <>
                <SettingsCard
                  title="Allowed stream types"
                  description="Only candidates with these stream types may be used by this preset, prioritized in the order below. Empty means every type."
                >
                  <Combobox
                    label="Stream Types"
                    value={streamTypeValues}
                    onValueChange={(values) =>
                      changeStreamTypes(preset.id, values)
                    }
                    options={[
                      ...new Set([...MUXABLE_STREAM_TYPES, ...streamTypeValues]),
                    ].map((streamType) => ({
                      value: streamType,
                      label: streamType,
                      textValue: streamType,
                    }))}
                    multiple
                    emptyMessage="No stream types available"
                    placeholder="Select stream types..."
                  />
                </SettingsCard>

                {streamTypeValues.length > 0 && (
                  <PreferenceOrderCard
                    label="Stream Types"
                    values={streamTypeValues}
                    onChange={(next) =>
                      changeStreamTypes(preset.id, next, true)
                    }
                  />
                )}
              </>
            );
          })()}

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

    const resolutionRange =
      preset.minResolution || preset.maxResolution
        ? `${preset.minResolution ?? 'Any'} – ${preset.maxResolution ?? 'Any'}`
        : 'Any';
    const resolutionSummary =
      (preset.preferredResolutions?.length ?? 0) > 0
        ? `${resolutionRange} · ${preset.preferredResolutions!.length} preferred`
        : resolutionRange;

    const limitParts: string[] = [];
    if (preset.maxSizeGb && preset.maxSizeGb > 0) {
      limitParts.push(`Max ${preset.maxSizeGb} GB`);
    }
    if (preset.maxBitrateMbps && preset.maxBitrateMbps > 0) {
      limitParts.push(`Max ${preset.maxBitrateMbps} Mbps`);
    }
    const limitsSummary = limitParts.length > 0 ? limitParts.join(' · ') : 'No limit';

    const filterSummary = (category: FilterCategory) =>
      bucketSummary(
        (
          preset.filters as unknown as
            Record<FilterCategoryId, MergeBucket> | undefined
        )?.[category.id]
      );

    const sortSummary =
      (preset.sortMode ?? 'aiomux') === 'global'
        ? 'Global (Results)'
        : preset.sortMode === 'custom'
          ? `Custom (${preset.sortCriteria?.length ?? 0} criteria)`
          : 'AIOMux default';

    const videoRows: Row[] = [
      {
        id: 'resolution',
        label: 'Resolution',
        summary: resolutionSummary,
        onOpen: () => setView(subView(preset.id, 'resolution')),
      },
      {
        id: 'sort',
        label: 'Sort order',
        summary: sortSummary,
        onOpen: () => setView(subView(preset.id, 'sort')),
      },
      {
        id: 'limits',
        label: 'Size & bitrate limits',
        summary: limitsSummary,
        onOpen: () => setView(subView(preset.id, 'limits')),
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
        label: 'Stream Type',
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
      summary: hlsSummary(preset, clientOnly),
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
          {merge.enabled && preset.enabled && !preset.language && (
            <Alert
              intent="warning"
              title="Language required"
              description="Select a target audio language before saving your configuration."
              isClosable={false}
            />
          )}
          <Group title="General">
            <SettingsCard description="Name this preset and choose what it selects. Each shown preset becomes its own AIOMux card in Stremio, in the order set on the previous page.">
              <TextInput
                label="Name"
                help={`Card title in Stremio: "AIOMux · ${(nameDraft?.id === preset.id ? nameDraft.value : preset.name).trim() || preset.name}"`}
                value={nameDraft?.id === preset.id ? nameDraft.value : preset.name}
                maxLength={60}
                onValueChange={(value) => {
                  const clipped = value.slice(0, 60);
                  setNameDraft({ id: preset.id, value: clipped });
                  const trimmed = clipped.trim();
                  if (trimmed) {
                    updatePreset(preset.id, (next) => {
                      next.name = clipped;
                    });
                  }
                }}
                onBlur={(event) => {
                  const trimmed = event.currentTarget.value.trim();
                  setNameDraft(null);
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
                help="Target audio language for this preset. Required when AIOMux and this preset are enabled."
                placeholder="Select a language (required)"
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
              {!clientOnly && preset.mode !== 'client' && (
                <div className="pt-2">
                  <Switch
                    label="Include original audio track"
                    help="Opt-in: keep a copy-compatible original-language audio track alongside the dub in the same MPEG-TS segment."
                    side="right"
                    value={preset.includeOriginalAudio === true}
                    onValueChange={(next) => {
                      updatePreset(preset.id, (draft) => {
                        if (next) draft.includeOriginalAudio = true;
                        else removeField(draft, 'includeOriginalAudio');
                      });
                    }}
                  />
                </div>
              )}
            </SettingsCard>
          </Group>
          <Group title="Playback">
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
          <Switch
            label="Point to the file when the video already has the audio"
            help="In best-of-both mode, when the winning video's own target-language track wins, show one AIOMux card pointing to the original video URL instead of building HLS. Merges using external audio still build HLS, and legacy flag-off behavior is unchanged. Direct cards keep the original stream's URL, headers and player hints, and bypass the AIOMux cache, background worker and capacity guard for playback."
            side="right"
            value={merge.selfAudioDelivery === 'direct'}
            onValueChange={(value) => {
              update((next) => {
                next.selfAudioDelivery = value ? 'direct' : 'hls';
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

function PreferenceOrderCard({
  label,
  values,
  onChange,
}: {
  label: string;
  values: string[];
  onChange: (next: string[]) => void;
}) {
  const sortable = useSortableRows(values, onChange);
  return (
    <SettingsCard
      title="Preference Order"
      description={`Drag to reorder your preferred ${label.toLowerCase()}`}
    >
      <SortableList rows={sortable}>
        {values.map((value, index) => (
          <SortableRow
            key={sortable.keyAt(index)}
            id={sortable.keyAt(index)}
          >
            <span className="text-sm font-medium flex-1 truncate">{value}</span>
            <div className={rowActionsClass}>
              <IconButton
                size="sm"
                rounded
                icon={<FaRegTrashAlt />}
                intent="alert-subtle"
                aria-label={`Remove ${value}`}
                onClick={() => sortable.removeAt(index)}
              />
            </div>
          </SortableRow>
        ))}
      </SortableList>
    </SettingsCard>
  );
}
