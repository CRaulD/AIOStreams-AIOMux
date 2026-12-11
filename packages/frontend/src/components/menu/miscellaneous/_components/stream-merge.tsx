import { useState } from 'react';
import type { UserData } from '@aiostreams/core';
import { Combobox } from '@aiostreams/ui/combobox';
import { Select } from '@aiostreams/ui/select';
import { Switch } from '@aiostreams/ui/switch';
import { useMode } from '@/context/mode';
import { useStatus } from '@/context/status';
import { useUserData } from '@/context/userData';
import {
  DrillIn,
  RowList,
  type Row,
} from '../../../../app/configure/pages/rows';
import { SettingsCard } from '../../../shared/settings-card';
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

type StreamMergeConfig = NonNullable<UserData['streamMerge']>;
type MergeBucket = {
  required?: string[];
  excluded?: string[];
  preferred?: string[];
};
type BucketKey = 'required' | 'excluded' | 'preferred';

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

const VIEW_TITLES: Record<string, string> = {
  resolution: 'Resolution bounds',
  'video-addons': 'Video addons',
  'stream-types': 'Stream types',
  'audio-addons': 'Audio addons',
  qualities: 'Quality',
  videoCodecs: 'Video codecs',
  visualTags: 'Visual tags',
  audioCodecs: 'Audio codecs',
  audioChannels: 'Audio channels',
};

/** Remove a key so an empty selection is stored as "not configured", like a fresh config. */
const unset = (next: StreamMergeConfig, field: keyof StreamMergeConfig) => {
  delete (next as Record<string, unknown>)[field];
};

const capitaliseLanguage = (language: string) =>
  language
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

const bucketSummary = (bucket: MergeBucket | undefined) => {
  if (!bucket) return 'Any';
  const parts: string[] = [];
  if (bucket.required?.length) parts.push(`${bucket.required.length} required`);
  if (bucket.excluded?.length) parts.push(`${bucket.excluded.length} excluded`);
  if (bucket.preferred?.length) parts.push(`${bucket.preferred.length} preferred`);
  return parts.length > 0 ? parts.join(' · ') : 'Any';
};

export function StreamMergeCard() {
  const { userData, setUserData } = useUserData();
  const { mode } = useMode();
  const { status } = useStatus();
  const [view, setView] = useState<string | null>(null);

  // The status field is optional for older servers: only an explicit `false` disables the feature.
  const available = status?.settings?.streamMerge?.available !== false;
  const merge: Partial<StreamMergeConfig> = userData.streamMerge ?? {};
  const enabled = merge.enabled === true;
  const showAdvanced = enabled && available && mode === 'pro';

  /**
   * Every handler starts from the previously saved object and only touches its
   * own field, so hidden/advanced settings survive a save from any other control.
   */
  const update = (mutate: (next: StreamMergeConfig) => void) => {
    setUserData((prev) => {
      const next = { ...prev.streamMerge } as StreamMergeConfig;
      mutate(next);
      return { ...prev, streamMerge: next };
    });
  };

  const changeAddonList = (
    field: 'videoAddons' | 'audioAddons' | 'trustedAudioAddons',
    values: string[]
  ) => {
    update((next) => {
      if (values.length > 0) {
        next[field] = values.slice(0, 20);
      } else {
        unset(next, field);
      }
    });
  };

  const changeStreamTypes = (values: string[]) => {
    update((next) => {
      if (values.length > 0) {
        next.streamTypes = values as NonNullable<
          StreamMergeConfig['streamTypes']
        >;
      } else {
        unset(next, 'streamTypes');
      }
    });
  };

  const changeResolution = (
    field: 'minResolution' | 'maxResolution',
    value: string
  ) => {
    update((next) => {
      if (value) {
        next[field] = value as (typeof RESOLUTIONS)[number];
      } else {
        unset(next, field);
      }
    });
  };

  const changeBucket = (
    category: FilterCategoryId,
    bucket: BucketKey,
    values: string[]
  ) => {
    update((next) => {
      // Keep every other category/bucket as saved; only replace the edited list.
      const filters = { ...(next.filters ?? {}) } as Record<
        FilterCategoryId,
        MergeBucket
      >;
      filters[category] = { ...(filters[category] ?? {}), [bucket]: values };
      next.filters = filters as unknown as NonNullable<
        StreamMergeConfig['filters']
      >;
    });
  };

  const bucketValues = (category: FilterCategoryId, bucket: BucketKey) => {
    const filters = merge.filters as unknown as
      | Record<FilterCategoryId, MergeBucket>
      | undefined;
    return filters?.[category]?.[bucket] ?? [];
  };

  const addonOptions = userData.presets.map((preset) => ({
    label: preset.options.name || preset.type,
    value: preset.instanceId,
    textValue: preset.options.name || preset.type,
  }));

  if (!available) {
    return (
      <SettingsCard
        title="Stream Merge"
        id="streamMerge"
        description="Combines the video from one stream with the audio track of another."
      >
        <p className="text-sm text-[--muted]">
          Stream Merge is not available on this server. Ask the administrator
          to enable it before configuring these options.
        </p>
      </SettingsCard>
    );
  }

  if (view && showAdvanced) {
    const filterCategory = FILTER_CATEGORIES.find(
      (category) => category.id === view
    );
    return (
      <DrillIn
        back="Stream Merge"
        title={VIEW_TITLES[view] ?? 'Stream Merge'}
        onBack={() => setView(null)}
      >
        <button
          type="button"
          onClick={() => setView(null)}
          className="text-sm text-[--muted] hover:text-white md:hidden"
        >
          &larr; Back to Stream Merge
        </button>
        {view === 'resolution' && (
          <SettingsCard
            title="Resolution bounds"
            description="Limits which candidates may donate the video. Candidates without parsed resolution are never restricted."
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Select
                label="Minimum resolution"
                value={merge.minResolution ?? ''}
                options={[
                  { label: 'No minimum', value: '' },
                  ...RESOLUTIONS.map((resolution) => ({
                    label: resolution,
                    value: resolution,
                  })),
                ]}
                onValueChange={(value) =>
                  changeResolution('minResolution', value)
                }
              />
              <Select
                label="Maximum resolution"
                value={merge.maxResolution ?? ''}
                options={[
                  { label: 'No maximum', value: '' },
                  ...RESOLUTIONS.map((resolution) => ({
                    label: resolution,
                    value: resolution,
                  })),
                ]}
                onValueChange={(value) =>
                  changeResolution('maxResolution', value)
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
                  value={bucketValues(filterCategory.id, bucket)}
                  onValueChange={(values) =>
                    changeBucket(filterCategory.id, bucket, values)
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

        {view === 'video-addons' && (
          <SettingsCard
            title="Allowed video addons"
            description="Only these addons may donate the video track. Empty means every addon is eligible."
          >
            <Combobox
              label="Video addons"
              value={merge.videoAddons ?? []}
              onValueChange={(values) => changeAddonList('videoAddons', values)}
              options={addonOptions}
              emptyMessage="You haven't installed any addons..."
              multiple
              placeholder="Select video addons..."
            />
          </SettingsCard>
        )}

        {view === 'stream-types' && (
          <SettingsCard
            title="Allowed stream types"
            description="Only candidates with these stream types may be used by Stream Merge. Empty means every type."
          >
            <Combobox
              label="Stream types"
              value={merge.streamTypes ?? []}
              onValueChange={changeStreamTypes}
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

        {view === 'audio-addons' && (
          <>
            <SettingsCard
              title="Allowed audio addons"
              description="Only these addons may donate the audio track. Empty means every addon is eligible."
            >
              <Combobox
                label="Audio addons"
                value={merge.audioAddons ?? []}
                onValueChange={(values) =>
                  changeAddonList('audioAddons', values)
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
                value={merge.trustedAudioAddons ?? []}
                onValueChange={(values) =>
                  changeAddonList('trustedAudioAddons', values)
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
    merge.minResolution || merge.maxResolution
      ? `${merge.minResolution ?? 'Any'} – ${merge.maxResolution ?? 'Any'}`
      : 'Any';

  const rowForCategory = (category: FilterCategory): Row => ({
    id: category.id,
    label: category.label,
    summary: bucketSummary(
      (
        merge.filters as unknown as
          | Record<FilterCategoryId, MergeBucket>
          | undefined
      )?.[category.id]
    ),
    onOpen: () => setView(category.id),
  });

  const videoRows: Row[] = [
    { id: 'resolution', label: 'Resolution bounds', summary: resolutionSummary, onOpen: () => setView('resolution') },
    ...FILTER_CATEGORIES.filter((category) =>
      ['qualities', 'videoCodecs', 'visualTags'].includes(category.id)
    ).map(rowForCategory),
    {
      id: 'video-addons',
      label: 'Video addons',
      summary:
        merge.videoAddons && merge.videoAddons.length > 0
          ? `${merge.videoAddons.length} selected`
          : 'All addons',
      onOpen: () => setView('video-addons'),
    },
    {
      id: 'stream-types',
      label: 'Stream types',
      summary:
        merge.streamTypes && merge.streamTypes.length > 0
          ? `${merge.streamTypes.length} selected`
          : 'All types',
      onOpen: () => setView('stream-types'),
    },
  ];

  const audioRows: Row[] = [
    {
      id: 'audio-addons',
      label: 'Audio addons & trusted',
      summary:
        merge.audioAddons && merge.audioAddons.length > 0
          ? `${merge.audioAddons.length} allowed · ${
              merge.trustedAudioAddons?.length ?? 0
            } trusted`
          : `All addons · ${merge.trustedAudioAddons?.length ?? 0} trusted`,
      onOpen: () => setView('audio-addons'),
    },
    ...FILTER_CATEGORIES.filter((category) =>
      ['audioCodecs', 'audioChannels'].includes(category.id)
    ).map(rowForCategory),
  ];

  return (
    <>
      <SettingsCard
        title="General"
        id="streamMerge"
        description="Combines the video from one stream with the audio track of another. Server mode uses VPS bandwidth and works with the current player; client mode avoids server-side FFmpeg but requires player support for separate audio. A merge is only generated when ffprobe confirms the target audio track inside the file; leaving the language empty uses your Preferred Languages order."
      >
        <Switch
          label="Enable"
          side="right"
          value={enabled}
          onValueChange={(value) => {
            update((next) => {
              next.enabled = value;
            });
          }}
        />
        {enabled && (
          <>
            <Select
              label="Mode"
              help={
                (merge.mode ?? 'server') === 'client'
                  ? 'Direct video + separate audio URL. Requires player support for behaviorHints.audioUrl.'
                  : (merge.mode ?? 'server') === 'hls'
                    ? 'HLS on the server. Copies codecs into independent segments for seeking without spooling the full file.'
                    : 'FFmpeg on the server. Uses VPS bandwidth and works with the current player.'
              }
              value={merge.mode ?? 'server'}
              options={[
                { label: 'Server', value: 'server' },
                { label: 'Client', value: 'client' },
                { label: 'HLS', value: 'hls' },
              ]}
              onValueChange={(value) => {
                update((next) => {
                  next.mode = value as NonNullable<StreamMergeConfig['mode']>;
                });
              }}
            />
            <Select
              label="Language"
              help="Target audio language. Leave empty to use the Preferred Languages order."
              value={merge.language ?? ''}
              options={[
                { label: 'Preferred languages (default)', value: '' },
                ...LANGUAGES.map((language) => ({
                  label: capitaliseLanguage(language),
                  value: language,
                })),
              ]}
              onValueChange={(value) => {
                update((next) => {
                  if (value) {
                    next.language = value as NonNullable<
                      StreamMergeConfig['language']
                    >;
                  } else {
                    unset(next, 'language');
                  }
                });
              }}
            />
            <Switch
              label="Pin merged streams to the top"
              help="Lists the merged stream above the others, ahead of your sort criteria."
              side="right"
              value={merge.pinToTop ?? false}
              onValueChange={(value) => {
                update((next) => {
                  next.pinToTop = value;
                });
              }}
            />
            <div className="space-y-2">
              <Switch
                label="Only show merged streams"
                help="Hides every candidate stream and exposes only the generated merge."
                side="right"
                value={merge.onlyMerged ?? false}
                onValueChange={(value) => {
                  update((next) => {
                    next.onlyMerged = value;
                  });
                }}
              />
              {merge.onlyMerged && (
                <p className="rounded-[--radius-md] border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                  Dead end risk: in Server and HLS modes the list only contains
                  a pending merge; the audio pair is validated when playback
                  starts, and there is no way back to the other streams at that
                  point. If validation fails, the title has nothing playable.
                  Client mode confirms the pair before returning the list.
                </p>
              )}
            </div>
          </>
        )}
      </SettingsCard>
      {showAdvanced && (
        <>
          <RowList title="Video pool" rows={videoRows} />
          <RowList title="Audio pool" rows={audioRows} />
        </>
      )}
    </>
  );
}
