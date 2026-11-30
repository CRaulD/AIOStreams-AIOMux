import { useUserData } from '@/context/userData';
import { SettingsCard } from '../../../shared/settings-card';
import { Switch } from '@aiostreams/ui/switch';
import { Select } from '@aiostreams/ui/select';
import { Combobox } from '@aiostreams/ui/combobox';
import { LANGUAGES } from '../../../../../../core/src/utils/constants';

export function StreamMergeCard() {
  const { userData, setUserData } = useUserData();
  return (
    <SettingsCard
      title="Stream Merge"
      id="streamMerge"
      description="Combines the video from one stream with the audio track of another into a single merged stream. A merge is only generated when ffprobe confirms the target audio track inside the file; leaving the language empty uses your Preferred Languages order."
    >
      <Switch
        label="Enable"
        side="right"
        value={userData.streamMerge?.enabled ?? false}
        onValueChange={(value) => {
          setUserData((prev) => ({
            ...prev,
            streamMerge: {
              ...prev.streamMerge,
              enabled: value,
            },
          }));
        }}
      />
      {userData.streamMerge?.enabled && (
        <Select
          label="Language"
          help="Leave empty to use Preferred Languages order."
          value={userData.streamMerge?.language ?? ''}
          options={[
            { label: 'Preferred languages (default)', value: '' },
            ...LANGUAGES.map((language) => ({
              label: language
                .split(' ')
                .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
                .join(' '),
              value: language,
            })),
          ]}
          onValueChange={(value) => {
            setUserData((prev) => {
              const streamMerge = { ...prev.streamMerge };
              if (value) {
                streamMerge.language = value as (typeof LANGUAGES)[number];
              } else {
                delete streamMerge.language;
              }
              return { ...prev, streamMerge };
            });
          }}
        />
      )}
      {userData.streamMerge?.enabled && (
        <Combobox
          label="Trusted addons for untagged audio"
          help="Accept a single unlabelled audio track as the selected language only from these addons. Multiple unlabelled tracks are always rejected."
          value={userData.streamMerge?.trustedAudioAddons ?? []}
          onValueChange={(value) => {
            setUserData((prev) => {
              const streamMerge = { ...prev.streamMerge };
              if (value.length > 0) {
                streamMerge.trustedAudioAddons = value;
              } else {
                delete streamMerge.trustedAudioAddons;
              }
              return { ...prev, streamMerge };
            });
          }}
          options={userData.presets.map((preset) => ({
            label: preset.options.name || preset.type,
            value: preset.instanceId,
            textValue: preset.options.name || preset.type,
          }))}
          emptyMessage="You haven't installed any addons..."
          multiple
          placeholder="Select trusted addons..."
        />
      )}
      {userData.streamMerge?.enabled && (
        <Switch
          label="Pin merged streams to the top"
          help="Lists the merged stream above the others, ahead of your sort criteria."
          side="right"
          value={userData.streamMerge?.pinToTop ?? false}
          onValueChange={(value) => {
            setUserData((prev) => ({
              ...prev,
              streamMerge: {
                ...prev.streamMerge,
                pinToTop: value,
              },
            }));
          }}
        />
      )}
    </SettingsCard>
  );
}
