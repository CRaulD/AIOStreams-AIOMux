/**
 * AIOMux capacity model.
 *
 * Dependency-free so the server guard and the configuration page evaluate the
 * exact same weights. Every number is a conservative estimate calibrated on
 * the reference VM (2 vCPU, 12 GB RAM, cgroup v1) with short synthetic HLS
 * benchmarks (`-c copy`, 1080p/4K, profiles Eco/Balanced/Fast). The unit is a
 * simultaneous playback of the Balanced 1080p reference preset (1.0 eq.).
 */
import { STREAM_MERGE_HLS_CUSTOM_DEFAULTS } from './stream-merge-hls.js';

export type CapacityResource = 'cpu' | 'memory' | 'cache' | 'bandwidth';

export const CAPACITY_RESOURCES: readonly CapacityResource[] = [
  'cpu',
  'memory',
  'cache',
  'bandwidth',
];

export const AIOMUX_CAPACITY_REFERENCE_LABEL = 'Balanced · 1080p';
export const AIOMUX_CAPACITY_DEFAULT_RESERVE_PERCENT = 25;

export interface CapacityWeights {
  /** CPU cores for the reference Balanced 1080p session. */
  cpu: number;
  memory: number;
  cache: number;
  bandwidth: number;
}

/** Per-session cost of the Balanced 1080p reference preset. */
export const CAPACITY_REFERENCE_COST: CapacityWeights = {
  // Measured startup bursts ~0.45 CPU-s/session up to 3 simultaneous sessions
  // and ~0.69 CPU-s peak; steady state is ~0.08 core/session. 0.5 is a
  // deliberately conservative per-session budget that keeps startup bursts
  // inside the limit.
  cpu: 0.5,
  // ffmpeg RSS measured ~26 MiB/session and container delta ~20-27 MiB.
  // Use 64 MiB/session (roughly 2x measured) for headroom.
  memory: 64 * 1024 * 1024,
  // Measured 5s cache: 10-27 MiB at 1080p, 30-76 MiB at 4K. The cache is a
  // shared directory, so 128 MiB/session keeps at least a 5s 4K window safe.
  cache: 128 * 1024 * 1024,
  // Reference Balanced profile reads ~12 Mbps at 1080p (30 Mbps at 4K).
  bandwidth: 12,
};

export interface CapacityHlsLike {
  profile?: string;
  custom?: Partial<{
    syncWaitSec: number;
    prefetch: boolean;
    prefetchAhead: number;
    background: boolean;
    backgroundSeconds: number;
    backgroundReadRate: number;
    idleCloseSec: number;
    cacheMb: number;
  }>;
}

export interface CapacityPresetLike {
  id?: string;
  name?: string;
  enabled?: boolean;
  minResolution?: string;
  maxResolution?: string;
  hls?: CapacityHlsLike;
}

export type CapacityQualityTier = '2160p' | '1440p' | '1080p';

export interface CapacityProfileWeights {
  cpu: number;
  memory: number;
  cache: number;
  bandwidth: number;
}

const PROFILE_WEIGHTS: Record<string, CapacityProfileWeights> = {
  // Measured steady CPU 0.062-0.078 vs Balanced 0.084, lower 5s cache (10-20
  // MiB), read rate 1 and no prefetch.
  eco: { cpu: 0.8, memory: 0.85, cache: 0.6, bandwidth: 0.8 },
  balanced: { cpu: 1, memory: 1, cache: 1, bandwidth: 1 },
  // Measured 1080p steady CPU +24-33%, cache ~2x, 4K cache 2.8x.
  fast: { cpu: 1.2, memory: 1.03, cache: 1.6, bandwidth: 1.25 },
  // Server defaults under best-of-both fall back to read rate 4 and a larger
  // cache ceiling, so it sits between Balanced and Fast.
  default: { cpu: 1.08, memory: 1.02, cache: 1.2, bandwidth: 1.05 },
};

const QUALITY_WEIGHTS: Record<CapacityQualityTier, CapacityProfileWeights> = {
  '1080p': { cpu: 1, memory: 1, cache: 1, bandwidth: 1 },
  '1440p': { cpu: 1.4, memory: 1.2, cache: 1.6, bandwidth: 1.8 },
  // Measured 1080p -> 4K: Balanced CPU 2.44x, Fast 2.84x; cache 2.8x-4.4x;
  // synthetic source bitrate 30/10 = 3x. Use slightly conservative factors.
  '2160p': { cpu: 2.2, memory: 1.5, cache: 2.8, bandwidth: 2.9 },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function customProfileWeights(hls: CapacityHlsLike): CapacityProfileWeights {
  const d = STREAM_MERGE_HLS_CUSTOM_DEFAULTS;
  const c = hls.custom ?? {};
  const rate = clamp(
    (finiteOr(c.backgroundReadRate, d.backgroundReadRate) - 1) / 3,
    0,
    1
  );
  const prefetch = c.prefetch ?? d.prefetch;
  const prefetchAhead = clamp(finiteOr(c.prefetchAhead, d.prefetchAhead), 1, 4);
  const background = c.background ?? d.background;
  const cacheMb = Math.max(0, finiteOr(c.cacheMb, d.cacheMb));

  const cpu =
    0.78 +
    0.12 * rate +
    (prefetch ? 0.1 : 0) +
    0.015 * (prefetchAhead - 1) +
    (background ? 0.03 : 0);
  const memory = 0.9 + (prefetch ? 0.04 : 0) + (background ? 0.03 : 0);
  const cache = clamp(cacheMb / 256, 0.6, 2) * (0.9 + 0.1 * rate);
  const bandwidth = 0.82 + 0.18 * rate + (prefetch ? 0.05 : 0);
  return { cpu, memory, cache, bandwidth };
}

/** Resource multipliers relative to Balanced 1080p. */
export function capacityProfileWeights(
  hls: CapacityHlsLike | undefined
): CapacityProfileWeights {
  const profile = hls?.profile ?? 'default';
  if (profile === 'custom') return customProfileWeights(hls ?? {});
  return PROFILE_WEIGHTS[profile] ?? PROFILE_WEIGHTS.default!;
}

/**
 * Quality tier guaranteed by the preset's minimum resolution. Presets that
 * merely allow up to 2160p are estimated at 1080p; the guard charges actual
 * playback by the selected stream's resolution instead.
 */
export function capacityQualityTier(
  preset: Pick<CapacityPresetLike, 'minResolution' | 'maxResolution'>
): CapacityQualityTier {
  if (preset.minResolution === '2160p') return '2160p';
  if (preset.minResolution === '1440p') return '1440p';
  // Lower explicit floors are not scaled down: only 1080p, 1440p and 4K were
  // calibrated, and underestimating a lower request is safer than guessing.
  return '1080p';
}

/** Quality tier from a confirmed video height (probed or parsed). */
export function capacityQualityTierForHeight(
  height: number | null | undefined
): CapacityQualityTier {
  if (typeof height === 'number' && Number.isFinite(height)) {
    if (height >= 1800) return '2160p';
    if (height >= 1300) return '1440p';
  }
  return '1080p';
}

/** Full resource cost of one preset at the calibrated reference unit. */
export function capacityCostForPreset(
  preset: CapacityPresetLike | undefined,
  qualityTier?: CapacityQualityTier
): CapacityWeights {
  const profile = capacityProfileWeights(preset?.hls);
  const quality =
    QUALITY_WEIGHTS[qualityTier ?? capacityQualityTier(preset ?? {})];
  return {
    cpu: CAPACITY_REFERENCE_COST.cpu * profile.cpu * quality.cpu,
    memory: CAPACITY_REFERENCE_COST.memory * profile.memory * quality.memory,
    cache: CAPACITY_REFERENCE_COST.cache * profile.cache * quality.cache,
    bandwidth:
      CAPACITY_REFERENCE_COST.bandwidth * profile.bandwidth * quality.bandwidth,
  };
}

export function equivalentSessionsForCost(
  cost: CapacityWeights,
  options: { includeBandwidth?: boolean } = {}
): number {
  let equivalent = Math.max(
    cost.cpu / CAPACITY_REFERENCE_COST.cpu,
    cost.memory / CAPACITY_REFERENCE_COST.memory,
    cost.cache / CAPACITY_REFERENCE_COST.cache
  );
  if (options.includeBandwidth !== false) {
    equivalent = Math.max(
      equivalent,
      cost.bandwidth / CAPACITY_REFERENCE_COST.bandwidth
    );
  }
  return equivalent;
}

/**
 * Equivalent simultaneous Balanced 1080p sessions for one preset. Bandwidth is
 * ignored when no uplink is configured, so the estimate never guesses a link.
 */
export function presetEquivalentSessions(
  preset: CapacityPresetLike | undefined,
  options: {
    includeBandwidth?: boolean;
    qualityTier?: CapacityQualityTier;
  } = {}
): number {
  return equivalentSessionsForCost(
    capacityCostForPreset(preset, options.qualityTier),
    options
  );
}

export interface CapacityHardwareInput {
  cpuCores: number;
  memoryTotalBytes: number;
  memoryBaselineBytes?: number;
  diskFreeBytes: number;
  uplinkMbps?: number | null;
}

export interface CapacityResourceEstimate {
  resource: CapacityResource;
  /** Raw resource amount (cores, bytes, bytes, Mbps). */
  total: number;
  /** Resource available after the safety reserve (Infinity when unconfigured). */
  usable: number;
  /** Reference cost per Balanced 1080p session. */
  perSession: number;
  /** Raw simultaneous sessions before the safety reserve. */
  rawSessions: number;
  /** Safe simultaneous sessions after the safety reserve. */
  safeSessions: number;
}

export interface CapacityBudget {
  reference: string;
  reserve: number;
  rawSessions: number;
  safeSessions: number;
  bottleneck: CapacityResource | null;
  bandwidthConfigured: boolean;
  resources: Record<CapacityResource, CapacityResourceEstimate>;
}

export function normalizeCapacityReserve(
  reserve: number | undefined | null
): number {
  const value = finiteOr(
    reserve,
    AIOMUX_CAPACITY_DEFAULT_RESERVE_PERCENT / 100
  );
  return clamp(value, 0, 0.6);
}

/** Compute raw/safe simultaneous capacity for the limiting resource. */
export function computeCapacityBudget(
  hardware: CapacityHardwareInput,
  options: { reserve?: number } = {}
): CapacityBudget {
  const reserve = normalizeCapacityReserve(options.reserve);
  const keep = 1 - reserve;
  const cpuCores = Math.max(0, finiteOr(hardware.cpuCores, 0));
  const memoryTotal = Math.max(0, finiteOr(hardware.memoryTotalBytes, 0));
  const memoryBaseline = Math.max(0, finiteOr(hardware.memoryBaselineBytes, 0));
  const memoryPool = Math.max(0, memoryTotal - memoryBaseline);
  const diskFree = Math.max(0, finiteOr(hardware.diskFreeBytes, 0));
  const uplinkRaw = hardware.uplinkMbps;
  const uplink =
    typeof uplinkRaw === 'number' && Number.isFinite(uplinkRaw) && uplinkRaw > 0
      ? uplinkRaw
      : null;

  const rawPool: Record<CapacityResource, number> = {
    cpu: cpuCores,
    memory: memoryPool,
    cache: diskFree,
    bandwidth: uplink ?? Infinity,
  };
  const total: Record<CapacityResource, number> = {
    cpu: cpuCores,
    memory: memoryTotal,
    cache: diskFree,
    bandwidth: uplink ?? Infinity,
  };

  const resources = {} as Record<CapacityResource, CapacityResourceEstimate>;
  for (const resource of CAPACITY_RESOURCES) {
    const perSession = CAPACITY_REFERENCE_COST[resource];
    const configured = Number.isFinite(rawPool[resource]);
    const rawSessions = configured
      ? Math.floor(rawPool[resource] / perSession)
      : Infinity;
    const safeSessions = configured ? Math.floor(rawSessions * keep) : Infinity;
    resources[resource] = {
      resource,
      total: total[resource],
      usable: configured ? rawPool[resource] * keep : Infinity,
      perSession,
      rawSessions,
      safeSessions,
    };
  }

  let bottleneck: CapacityResource | null = null;
  let rawSessions = Infinity;
  for (const resource of CAPACITY_RESOURCES) {
    const estimate = resources[resource];
    if (estimate.rawSessions < rawSessions) {
      rawSessions = estimate.rawSessions;
      bottleneck = resource;
    }
  }
  if (!Number.isFinite(rawSessions)) {
    rawSessions = 0;
    bottleneck = 'cpu';
  }
  const safeSessions = Math.floor(rawSessions * keep);
  return {
    reference: AIOMUX_CAPACITY_REFERENCE_LABEL,
    reserve,
    rawSessions,
    safeSessions,
    bottleneck,
    bandwidthConfigured: uplink !== null,
    resources,
  };
}

export interface CapacityPresetImpact {
  index: number;
  id: string;
  name: string;
  enabled: boolean;
  profile: string;
  quality: CapacityQualityTier;
  weights: CapacityWeights;
  /** Cost in Balanced 1080p equivalent sessions (0 when hidden). */
  equivalent: number;
}

export interface CapacityConfigImpact {
  visibleCount: number;
  totalEquivalent: number;
  presets: CapacityPresetImpact[];
}

/** Estimate the listing/card load of the visible presets. Hidden = zero. */
export function estimatePresetConfig(
  presets: readonly CapacityPresetLike[],
  options: { bandwidthConfigured?: boolean } = {}
): CapacityConfigImpact {
  const includeBandwidth = options.bandwidthConfigured === true;
  const impacts = presets.map((preset, index): CapacityPresetImpact => {
    const weights = capacityCostForPreset(preset);
    const enabled = preset.enabled !== false;
    return {
      index,
      id: preset.id ?? `preset-${index}`,
      name: preset.name ?? `Preset ${index + 1}`,
      enabled,
      profile: preset.hls?.profile ?? 'default',
      quality: capacityQualityTier(preset),
      weights,
      equivalent: enabled
        ? equivalentSessionsForCost(weights, { includeBandwidth })
        : 0,
    };
  });
  return {
    visibleCount: impacts.filter((entry) => entry.enabled).length,
    totalEquivalent: impacts.reduce((sum, entry) => sum + entry.equivalent, 0),
    presets: impacts,
  };
}

/** Public capacity payload shared by the endpoint and the configuration UI. */
export interface AiomuxCapacityHardware {
  source: 'cgroup-v2' | 'cgroup-v1' | 'host';
  cpuCores: number;
  cpuUsageCores: number;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryCacheBytes: number;
  memoryAvailableBytes: number;
  memoryBaselineBytes: number;
  diskTotalBytes: number;
  diskFreeBytes: number;
  bandwidthMbps: number | null;
  ffmpegAvailable: boolean;
  oomCounterStatus: 'available' | 'unavailable' | 'reset';
}

export interface AiomuxCapacityLive {
  playbackSessions: number;
  playbackEquivalent: number;
  selectionCount: number;
  selectionEquivalent: number;
}

export interface AiomuxCapacitySnapshot {
  ts: number;
  capacityEnabled: boolean;
  guardEnabled: boolean;
  reference: string;
  reserve: number;
  budget: CapacityBudget;
  /** Safe limit after any temporary recent-OOM reduction. */
  effectiveSafeSessions: number;
  recentOom: boolean;
  oomCooldownRemainingMs: number;
  bandwidthConfigured: boolean;
  hardware: AiomuxCapacityHardware;
  live: AiomuxCapacityLive;
}
