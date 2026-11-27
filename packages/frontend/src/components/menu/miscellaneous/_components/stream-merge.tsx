import { useUserData } from '@/context/userData';
import { SettingsCard } from '../../../shared/settings-card';
import { Switch } from '@aiostreams/ui/switch';

export function StreamMergeCard() {
  const { userData, setUserData } = useUserData();
  return (
    <SettingsCard
      title="Combinar vídeo e áudio"
      id="streamMerge"
      description="Combines the video from one stream with the audio track of another into a single merged stream. When a language is set, a merge is only generated if there is an audio track in that language; otherwise the first of your preferred languages is used."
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
    </SettingsCard>
  );
}
