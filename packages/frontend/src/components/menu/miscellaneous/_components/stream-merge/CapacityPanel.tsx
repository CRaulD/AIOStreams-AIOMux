import React from 'react';
import type {
  AiomuxCapacitySnapshot,
  StreamMergePreset,
} from '@aiostreams/core';
import { Alert } from '@aiostreams/ui/alert';
import { cn } from '@aiostreams/ui/core/styling';
import {
  estimateStaggeredCapacity,
  type CapacityConfigImpact,
  type CapacityQualityTier,
  type CapacityResource,
} from '../../../../../../../core/src/utils/capacity-model';
import { SettingsCard } from '../../../../shared/settings-card';
import { BandwidthSettingField } from './GuardSettingsCard';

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

interface PresetCeilingRow {
  key: string;
  label: string;
  detail: string;
  tier: CapacityQualityTier;
  safeScreens: number;
  rawScreens: number;
  bottleneck: CapacityResource | null;
  isClient?: boolean;
  clientUsersEstimate?: number;
}

function PresetCapacityRow({
  row,
  scaleMax,
  liveSessions,
}: {
  row: PresetCeilingRow;
  scaleMax: number;
  liveSessions: number;
}) {
  if (row.isClient) {
    const users = row.clientUsersEstimate ?? 0;
    const tooltip = `Direct (Client): zero server playback bandwidth; ~${users} active users estimated from probe CPU`;
    return (
      <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 py-2 sm:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-white/90">
            {row.label}
          </p>
          <p className="truncate text-[10px] text-[--muted]">{row.detail}</p>
        </div>

        <div className="text-right text-[11px] tabular-nums sm:order-3">
          <span className="font-semibold text-sky-300">~{users}</span>{' '}
          <span className="text-[--muted]">active users</span>
        </div>

        <div
          className="relative col-span-2 h-2 overflow-hidden rounded-full bg-white/[0.06] sm:order-2 sm:col-span-1"
          title={tooltip}
        >
          <div className="absolute inset-0 rounded-full bg-sky-400/50" />
        </div>
      </li>
    );
  }

  const max = Math.max(1, scaleMax);
  const pct = (v: number) => Math.min(100, Math.max(0, (v / max) * 100));
  const safePct = pct(row.safeScreens);
  const rawPct = pct(Math.max(0, row.rawScreens - row.safeScreens));
  const tooltip = `Up to ${QUALITY_TIER_LABELS[row.tier]}: ~${row.safeScreens} safe (~${row.rawScreens} max)`;

  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 py-2 sm:grid-cols-[minmax(0,10.5rem)_minmax(0,1fr)_auto]">
      <div className="min-w-0">
        <p className="truncate text-xs font-medium text-white/90">
          {row.label}
        </p>
        <p className="truncate text-[10px] text-[--muted]">{row.detail}</p>
      </div>

      <div className="text-right text-[11px] tabular-nums sm:order-3">
        <span
          className={cn(
            'font-semibold',
            row.safeScreens > 0 ? 'text-emerald-300' : 'text-amber-300'
          )}
        >
          ~{row.safeScreens}
        </span>{' '}
        <span className="text-[--muted]">
          {row.safeScreens === 1 ? 'screen' : 'screens'}
        </span>
      </div>

      <div
        className="relative col-span-2 h-2 overflow-hidden rounded-full bg-white/[0.06] sm:order-2 sm:col-span-1"
        title={tooltip}
      >
        {safePct > 0 && (
          <div
            className="absolute inset-y-0 left-0 rounded-l-full bg-emerald-400"
            style={{ width: `${safePct}%` }}
          />
        )}
        {rawPct > 0 && (
          <div
            className="absolute inset-y-0 rounded-r-full bg-amber-400/35"
            style={{
              left: `${safePct}%`,
              width: `${rawPct}%`,
            }}
          />
        )}
        {liveSessions > 0 && (
          <span
            className="pointer-events-none absolute top-1/2 z-10 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-slate-950 bg-slate-50 shadow"
            style={{ left: `${Math.min(98, Math.max(2, pct(liveSessions)))}%` }}
            title={`${liveSessions} active ${liveSessions === 1 ? 'play' : 'plays'} right now`}
          />
        )}
      </div>
    </li>
  );
}

export function ServerCapacityPanel({
  capacity,
  impact,
  presets = [],
  isAdmin,
  clientOnly: clientOnlyProp = false,
}: {
  capacity: AiomuxCapacitySnapshot;
  impact?: CapacityConfigImpact;
  presets?: readonly StreamMergePreset[];
  isAdmin: boolean;
  clientOnly?: boolean;
}) {
  const raw = capacity.budget.rawSessions;
  const safe = capacity.effectiveSafeSessions;
  const liveEq = capacity.live.projectedEquivalent;
  const liveSessions = capacity.live.playbackSessions;
  const guardOn = capacity.guardEnabled;
  const includeBandwidth = capacity.bandwidthConfigured;
  const [showBandwidthField, setShowBandwidthField] = React.useState(false);

  const cpuCores = capacity.hardware.cpuCores;
  const safeClientUsers = Math.max(
    25,
    Math.round(cpuCores * (1 - capacity.effectiveReserve) * 150)
  );

  const rows = React.useMemo<PresetCeilingRow[]>(() => {
    const baseOpts = {
      includeBandwidth,
      reserve: capacity.effectiveReserve,
      maxPlaybacks: capacity.guardMaxPlaybacks,
    };
    if (impact && presets.length > 0) {
      return impact.presets.flatMap((entry) => {
        if (!entry.enabled) return [];
        const preset = presets[entry.index];
        if (!preset) return [];
        if (preset.mode === 'client') {
          return [
            {
              key: `preset-${entry.id}`,
              label: entry.name,
              detail: 'Direct (Client) · Zero playback load',
              tier: entry.qualityMax,
              safeScreens: 0,
              rawScreens: 0,
              bottleneck: 'cpu',
              isClient: true,
              clientUsersEstimate: safeClientUsers,
            },
          ];
        }
        const tier = entry.qualityMax;
        const estimate = estimateStaggeredCapacity(preset, capacity.budget, {
          ...baseOpts,
          qualityTier: tier,
        });
        const tierLabel =
          entry.qualityMax !== entry.quality
            ? `Up to ${QUALITY_TIER_LABELS[tier]}`
            : QUALITY_TIER_LABELS[tier];
        return [
          {
            key: `preset-${entry.id}`,
            label: entry.name,
            detail: `${tierLabel} · ${formatProfileLabel(entry.profile)}`,
            tier,
            safeScreens: estimate.safeScreens,
            rawScreens: estimate.rawScreens,
            bottleneck: estimate.bottleneck,
          },
        ];
      });
    }

    const makeBaseline = (
      id: string,
      maxResolution: '1080p' | '2160p',
      label: string
    ): PresetCeilingRow => {
      const syntheticPreset = {
        id,
        name: label,
        enabled: true,
        mode: 'hls' as const,
        maxResolution,
        hls: { profile: 'default' as const },
      } as StreamMergePreset;
      const estimate = estimateStaggeredCapacity(
        syntheticPreset,
        capacity.budget,
        {
          ...baseOpts,
          qualityTier: maxResolution,
        }
      );
      return {
        key: id,
        label,
        detail: `Default profile · ${QUALITY_TIER_LABELS[maxResolution]}`,
        tier: maxResolution,
        safeScreens: estimate.safeScreens,
        rawScreens: estimate.rawScreens,
        bottleneck: estimate.bottleneck,
      };
    };

    const baselineClient: PresetCeilingRow = {
      key: 'baseline-client',
      label: 'Direct (Client)',
      detail: 'Zero playback bandwidth · probe only',
      tier: '2160p',
      safeScreens: 0,
      rawScreens: 0,
      bottleneck: 'cpu',
      isClient: true,
      clientUsersEstimate: safeClientUsers,
    };

    if (clientOnlyProp) {
      return [baselineClient];
    }

    return [
      baselineClient,
      makeBaseline('baseline-hls-1080p', '1080p', 'HLS (Server) · 1080p'),
      makeBaseline('baseline-hls-4k', '2160p', 'HLS (Server) · 4K'),
    ];
  }, [
    capacity.budget,
    capacity.effectiveReserve,
    capacity.guardMaxPlaybacks,
    clientOnlyProp,
    impact,
    includeBandwidth,
    presets,
    safeClientUsers,
  ]);

  const hlsRows = rows.filter((row) => !row.isClient);
  const hasClientRows = rows.some((row) => row.isClient);
  const clientOnly = clientOnlyProp || (hlsRows.length === 0 && hasClientRows);

  const scaleMax = Math.max(
    1,
    liveSessions + 1,
    ...hlsRows.map((row) => Math.max(row.rawScreens, row.safeScreens))
  );
  const minSafe =
    hlsRows.length > 0 ? Math.min(...hlsRows.map((r) => r.safeScreens)) : 0;
  const maxSafe =
    hlsRows.length > 0 ? Math.max(...hlsRows.map((r) => r.safeScreens)) : 0;
  const panelBottleneck =
    hlsRows.find((r) => r.bottleneck)?.bottleneck ?? capacity.budget.bottleneck;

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
  const reservePct = Math.round(capacity.effectiveReserve * 100);

  return (
    <SettingsCard>
      <div className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <p className="text-base font-semibold tracking-tight text-white tabular-nums">
              {rows.length === 0 ? (
                'No active presets'
              ) : clientOnly ? (
                <>
                  Direct (Client) ·{' '}
                  <span className="text-sky-300">~{safeClientUsers}</span>{' '}
                  active users
                </>
              ) : maxSafe === 0 ? (
                'No safe headroom'
              ) : minSafe === maxSafe ? (
                <>
                  Up to{' '}
                  <span className="text-emerald-300">~{maxSafe}</span>{' '}
                  simultaneous {maxSafe === 1 ? 'screen' : 'screens'}
                </>
              ) : (
                <>
                  <span className="text-emerald-300">
                    ~{minSafe}–{maxSafe}
                  </span>{' '}
                  simultaneous screens
                </>
              )}
            </p>
            <p className="text-[11px] text-[--muted]">
              {clientOnly
                ? `Zero playback bandwidth · probe-only CPU estimate · ${reservePct}% reserve`
                : `Estimate · varies by CPU speed & bitrate · ${reservePct}% reserve`}
            </p>
          </div>
          <span className="text-[11px] tabular-nums text-[--muted]">
            Limit:{' '}
            <span className="font-medium text-white">
              {clientOnly
                ? 'Probe CPU / Upstream'
                : bottleneckLabel(panelBottleneck)}
            </span>
          </span>
        </div>

        {rows.length > 0 ? (
          <ul className="divide-y divide-white/5 border-t border-white/5">
            {rows.map((row) => (
              <PresetCapacityRow
                key={row.key}
                row={row}
                scaleMax={scaleMax}
                liveSessions={liveSessions}
              />
            ))}
          </ul>
        ) : (
          <p className="border-t border-white/5 pt-2 text-xs text-[--muted]">
            Enable a preset below to estimate simultaneous screens.
          </p>
        )}

        {!clientOnly && !capacity.bandwidthConfigured && (
          <div className="space-y-2 border-t border-white/5 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="text-amber-300/90">
                Bandwidth not set — estimates ignore network (optimistic for
                4K).
              </span>
              {isAdmin ? (
                <button
                  type="button"
                  onClick={() => setShowBandwidthField((prev) => !prev)}
                  className="font-medium text-amber-200 underline-offset-2 hover:underline"
                >
                  {showBandwidthField ? 'Hide' : 'Set uplink'}
                </button>
              ) : (
                <span className="text-[--muted]">AIOMUX_UPLINK_MBPS</span>
              )}
            </div>
            {isAdmin && showBandwidthField && <BandwidthSettingField />}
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

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-white/5 pt-2 text-[11px] tabular-nums text-[--muted]">
          <span>
            Live: {liveSessions} active · CPU {cpuPercent.toFixed(1)}% · RAM{' '}
            {formatCapacityGbValue(capacity.hardware.memoryUsedBytes)}/
            {formatCapacityGbValue(capacity.hardware.memoryTotalBytes)} GB
          </span>
          <span>
            {guardOn ? `Guard on (${reservePct}%)` : 'Guard off'}
            {capacity.guardMaxPlaybacks > 0 &&
              ` · cap ${capacity.guardMaxPlaybacks}`}
          </span>
        </div>
      </div>
    </SettingsCard>
  );
}
