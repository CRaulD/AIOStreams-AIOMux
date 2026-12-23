import React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@aiostreams/ui/button';
import { NumberInput } from '@aiostreams/ui/number-input';
import { Switch } from '@aiostreams/ui/switch';
import { toast } from 'sonner';
import {
  useSaveSettings,
  useSettings,
} from '../../../../../app/dashboard/settings/queries';
import { SettingsCard } from '../../../../shared/settings-card';

export function BandwidthSettingField() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useSettings();
  const saveSettings = useSaveSettings();
  const entry = data?.keys.find((item) => item.key === 'aiomux.uplinkMbps');
  const locked = entry?.source === 'environment';
  const [value, setValue] = React.useState(0);
  const [dirty, setDirty] = React.useState(false);
  const dirtyRef = React.useRef(dirty);
  dirtyRef.current = dirty;

  React.useEffect(() => {
    if (!data || dirtyRef.current) return;
    setValue(Number(entry?.value ?? 0));
  }, [data, entry?.value]);

  if (!data) {
    return isError ? (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-[--muted]">
          Could not load uplink settings.
        </p>
        <Button size="sm" intent="primary" rounded onClick={() => refetch()}>
          Retry
        </Button>
      </div>
    ) : (
      <p className="text-sm text-[--muted]">
        {isLoading ? 'Loading uplink settings...' : 'Uplink settings unavailable.'}
      </p>
    );
  }

  const save = () => {
    saveSettings.mutate(
      { 'aiomux.uplinkMbps': value },
      {
        onSuccess: () => {
          setDirty(false);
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
          onValueChange={(next) => {
            setDirty(true);
            setValue(next);
          }}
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

export function GuardSettingsCard() {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useSettings();
  const saveSettings = useSaveSettings();
  const [guardEnabled, setGuardEnabled] = React.useState(false);
  const [reservePercent, setReservePercent] = React.useState(25);
  const [maxPlaybacks, setMaxPlaybacks] = React.useState(0);
  const [dirty, setDirty] = React.useState(false);
  const dirtyRef = React.useRef(dirty);
  dirtyRef.current = dirty;

  const byKey = React.useMemo(
    () =>
      new Map((data?.keys ?? []).map((entry) => [entry.key, entry] as const)),
    [data]
  );
  const guardKey = byKey.get('aiomux.guardEnabled');
  const reserveKey = byKey.get('aiomux.reservePercent');
  const maxKey = byKey.get('aiomux.maxPlaybacks');

  React.useEffect(() => {
    if (!data || dirtyRef.current) return;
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

  if (!data) {
    return (
      <SettingsCard
        title="Guard settings"
        description="Admin only. Changes apply immediately to new playbacks; running plays are never interrupted."
      >
        {isError ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-[--muted]">
              Could not load guard settings.
            </p>
            <Button size="sm" intent="primary" rounded onClick={() => refetch()}>
              Retry
            </Button>
          </div>
        ) : (
          <p className="text-sm text-[--muted]">
            {isLoading ? 'Loading guard settings...' : 'Guard settings unavailable.'}
          </p>
        )}
      </SettingsCard>
    );
  }

  const save = () => {
    const patch: Record<string, unknown> = {};
    if (!guardLocked) patch['aiomux.guardEnabled'] = guardEnabled;
    if (!reserveLocked) patch['aiomux.reservePercent'] = reservePercent;
    if (!maxLocked) patch['aiomux.maxPlaybacks'] = maxPlaybacks;
    if (Object.keys(patch).length === 0) return;
    saveSettings.mutate(patch, {
      onSuccess: () => {
        setDirty(false);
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
          onValueChange={(next) => {
            setDirty(true);
            setGuardEnabled(next);
          }}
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
            onValueChange={(next) => {
              setDirty(true);
              setReservePercent(next);
            }}
          />
          <NumberInput
            label="Max simultaneous playbacks"
            help="Optional hard count cap on top of live headroom. 0 disables the extra cap."
            value={maxPlaybacks}
            min={0}
            max={64}
            step={1}
            disabled={maxLocked}
            onValueChange={(next) => {
              setDirty(true);
              setMaxPlaybacks(next);
            }}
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
