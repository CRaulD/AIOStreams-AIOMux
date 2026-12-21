import type { UserData } from '@aiostreams/core';
import { Combobox } from '@aiostreams/ui/combobox';
import { Switch } from '@aiostreams/ui/switch';
import { useMenu } from '@/context/menu';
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
  const { pageTab, setPage, back } = useMenu();
  const view = pageTab;
  const setView = (next: string | null) => {
    if (next) {
      setPage('stream-merge', next);
    } else {
      back();
    }
  };

  // The status field is optional for older servers: only an explicit `false` disables the feature.
  const available = status?.settings?.streamMerge?.available !== false;
  const merge: Partial<StreamMergeConfig> = userData.streamMerge ?? {};
  const enabled = merge.enabled === true;
  const independentPool = merge.independentPool !== false;
  const contentFilterDisabled = !independentPool;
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
        title="AIOMux"
        id="streamMerge"
        description="Combines the video from one stream with the audio track of another."
      >
        <p className="text-sm text-[--muted]">
          AIOMux is not available on this server. Ask the administrator
          to enable it before configuring these options.
        </p>
      </SettingsCard>
    );
  }

  if (view && showAdvanced) {
    const filterCategory = FILTER_CATEGORIES.find(
      (category) => category.id === view
    );
    const disabledContentFilter =
      contentFilterDisabled && (view === 'resolution' || Boolean(filterCategory));
    if (disabledContentFilter) {
      return (
        <DrillIn
          back="AIOMux"
          title={VIEW_TITLES[view] ?? 'AIOMux'}
          onBack={() => setView(null)}
        >
          <button
            type="button"
            onClick={() => setView(null)}
            className="text-sm text-[--muted] hover:text-white md:hidden"
          >
            &larr; Back to AIOMux
          </button>
          <SettingsCard title={VIEW_TITLES[view] ?? 'AIOMux'}>
            <p className="rounded-[--radius-md] border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
              This filter is disabled while AIOMux uses AIOStreams&apos;
              global content filters. Your saved values are preserved and
              become active again when the independent donor pool is enabled.
            </p>
          </SettingsCard>
        </DrillIn>
      );
    }
    return (
      <DrillIn
        back="AIOMux"
        title={VIEW_TITLES[view] ?? 'AIOMux'}
        onBack={() => setView(null)}
      >
        <button
          type="button"
          onClick={() => setView(null)}
          className="text-sm text-[--muted] hover:text-white md:hidden"
        >
          &larr; Back to AIOMux
        </button>
        {view === 'resolution' && (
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
                value={merge.minResolution ? [merge.minResolution] : []}
                options={RESOLUTIONS.map((resolution) => ({
                  label: resolution,
                  value: resolution,
                }))}
                onValueChange={(values) =>
                  changeResolution('minResolution', values[0] ?? '')
                }
              />
              <Combobox
                multiple={false}
                label="Maximum resolution"
                placeholder="No maximum"
                emptyMessage="No resolution found."
                value={merge.maxResolution ? [merge.maxResolution] : []}
                options={RESOLUTIONS.map((resolution) => ({
                  label: resolution,
                  value: resolution,
                }))}
                onValueChange={(values) =>
                  changeResolution('maxResolution', values[0] ?? '')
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
            description="Only candidates with these stream types may be used by AIOMux. Empty means every type."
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
    disabled: contentFilterDisabled,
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
    { id: 'resolution', label: 'Resolution bounds', disabled: contentFilterDisabled, summary: resolutionSummary, onOpen: () => setView('resolution') },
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
        description="Combines the video from one stream with the audio track of another. A merge is only generated when ffprobe confirms the target audio track inside the file; leaving the language empty uses your Preferred Languages order."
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
            <Switch
              label="Independent donor pool"
              help="Collects donors before AIOStreams' global content filters, using this pool's own strict filters. When off, AIOMux only uses streams that pass your AIOStreams filters, and the resolution, quality, codec, visual tag and audio filters below are disabled and ignored."
              side="right"
              value={independentPool}
              onValueChange={(value) => {
                update((next) => {
                  next.independentPool = value;
                });
              }}
            />
            {!independentPool && (
              <p className="rounded-[--radius-md] border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                Using AIOStreams&apos; global filters: AIOMux only sees streams
                that pass them. Resolution bounds, Quality, Video codecs,
                Visual tags, Audio codecs and Audio channels are disabled and
                ignored; their saved values are preserved. Language, addons,
                stream types, pin to top and only merged remain active.
              </p>
            )}
            <Combobox
              multiple={false}
              label="Language"
              help="Target audio language. Leave empty to use the Preferred Languages order."
              placeholder="Preferred languages (default)"
              emptyMessage="No language found."
              value={merge.language ? [merge.language] : []}
              options={LANGUAGES.map((language) => ({
                label: capitaliseLanguage(language),
                value: language,
              }))}
              onValueChange={(values) => {
                const value = values[0];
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
                  Dead end risk: the list only contains a pending merge; the
                  audio pair is validated when playback starts, and there is no
                  way back to the other streams at that point. If validation
                  fails, the title has nothing playable.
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
