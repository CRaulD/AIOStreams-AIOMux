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

/**
 * Steady-state incremental cost of one stream, used by the adaptive guard's
 * live forecast. The planning budget above keeps a deliberately conservative
 * CPU reference (0.5 core) to absorb startup bursts; once streams are running
 * the measured CPU is what matters, and the forecast only needs to represent
 * the incremental steady load while measured samples catch up.
 */
export const CAPACITY_FORECAST_REFERENCE_COST: CapacityWeights = {
  cpu: 0.12,
  memory: 48 * 1024 * 1024,
  cache: 96 * 1024 * 1024,
  bandwidth: 12,
};

/** Extra CPU reserved while a new stream starts and settles. */
export const CAPACITY_STARTUP_CPU_REFERENCE_CORES = 0.1;

/** Extra steady/startup CPU reserved when fallback audio-only transcode runs. */
export const CAPACITY_AUDIO_TRANSCODE_STEADY_CPU_CORES = 0.12;
export const CAPACITY_AUDIO_TRANSCODE_STARTUP_CPU_CORES = 0.05;

/** Window over which the startup CPU reservation decays to steady state. */
export const CAPACITY_STARTUP_WINDOW_MS = 15_000;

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
  // Foreground prefetch only runs when the background worker is off.
  const foregroundPrefetch = prefetch && !background;

  const cpu =
    0.78 +
    0.12 * rate +
    (foregroundPrefetch ? 0.1 + 0.015 * (prefetchAhead - 1) : 0) +
    // The worker adds its own load, calibrated like Eco (rate 1) and Fast (rate 4).
    (background ? 0.03 + 0.27 * rate : 0);
  const memory = 0.9 + (foregroundPrefetch ? 0.04 : 0) + (background ? 0.03 : 0);
  const cache = clamp(cacheMb / 256, 0.6, 2) * (0.9 + 0.1 * rate);
  const bandwidth = 0.82 + 0.18 * rate + (foregroundPrefetch ? 0.05 : 0);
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

export interface CapacityForecast {
  /** Incremental steady-state cost of one stream. */
  steady: CapacityWeights;
  /** Extra CPU reserved while the stream starts and settles. */
  startupCpu: number;
}

/** Forecast cost of one stream, used by the adaptive live-headroom guard. */
export function capacityForecastForPreset(
  preset: CapacityPresetLike | undefined,
  qualityTier?: CapacityQualityTier,
  options?: { audioTranscode?: boolean }
): CapacityForecast {
  const profile = capacityProfileWeights(preset?.hls);
  const quality =
    QUALITY_WEIGHTS[qualityTier ?? capacityQualityTier(preset ?? {})]!;
  const txSteady = options?.audioTranscode
    ? CAPACITY_AUDIO_TRANSCODE_STEADY_CPU_CORES
    : 0;
  const txStartup = options?.audioTranscode
    ? CAPACITY_AUDIO_TRANSCODE_STARTUP_CPU_CORES
    : 0;
  return {
    steady: {
      cpu:
        CAPACITY_FORECAST_REFERENCE_COST.cpu * profile.cpu * quality.cpu +
        txSteady,
      memory:
        CAPACITY_FORECAST_REFERENCE_COST.memory *
        profile.memory *
        quality.memory,
      cache:
        CAPACITY_FORECAST_REFERENCE_COST.cache * profile.cache * quality.cache,
      bandwidth:
        CAPACITY_FORECAST_REFERENCE_COST.bandwidth *
        profile.bandwidth *
        quality.bandwidth,
    },
    startupCpu:
      CAPACITY_STARTUP_CPU_REFERENCE_CORES * profile.cpu * quality.cpu +
      txStartup,
  };
}

/**
 * Maximum quality tier a preset can select, for the planning range shown next
 * to each preset. A missing maxResolution means "Any", which can be 4K.
 */
export function capacityQualityTierForPresetMax(
  preset: Pick<CapacityPresetLike, 'minResolution' | 'maxResolution'>
): CapacityQualityTier {
  const minTier = capacityQualityTier(preset);
  let maxTier: CapacityQualityTier = '2160p';
  if (preset.maxResolution === '1440p') maxTier = '1440p';
  else if (
    preset.maxResolution === '1080p' ||
    (preset.maxResolution !== undefined &&
      preset.maxResolution !== '2160p' &&
      preset.maxResolution !== '1440p')
  ) {
    maxTier = '1080p';
  }
  const rank: Record<CapacityQualityTier, number> = {
    '1080p': 0,
    '1440p': 1,
    '2160p': 2,
  };
  return rank[maxTier] < rank[minTier] ? minTier : maxTier;
}

/** Full resource cost of one preset at the calibrated reference unit. */
export function capacityCostForPreset(
  preset: CapacityPresetLike | undefined,
  qualityTier?: CapacityQualityTier,
  options?: { audioTranscode?: boolean }
): CapacityWeights {
  const profile = capacityProfileWeights(preset?.hls);
  const quality =
    QUALITY_WEIGHTS[qualityTier ?? capacityQualityTier(preset ?? {})];
  return {
    cpu:
      CAPACITY_REFERENCE_COST.cpu * profile.cpu * quality.cpu +
      (options?.audioTranscode
        ? CAPACITY_AUDIO_TRANSCODE_STEADY_CPU_CORES
        : 0),
    memory: CAPACITY_REFERENCE_COST.memory * profile.memory * quality.memory,
    cache: CAPACITY_REFERENCE_COST.cache * profile.cache * quality.cache,
    bandwidth:
      CAPACITY_REFERENCE_COST.bandwidth * profile.bandwidth * quality.bandwidth,
  };
}

export function equivalentSessionsForCost(
  cost: CapacityWeights,
  options: {
    includeBandwidth?: boolean;
    budget?: CapacityBudget;
  } = {}
): number {
  const includeBandwidth = options.includeBandwidth !== false;
  const budget = options.budget;
  if (budget && Number.isFinite(budget.rawSessions) && budget.rawSessions > 0) {
    // Bottleneck-aware weight: each resource contributes its share of the
    // real raw pool, then is expressed in the bottleneck's raw session count.
    // A disk-rich / CPU-bound host therefore charges a 4K stream by CPU, not
    // by an idle cache estimate.
    let worstShare = 0;
    for (const resource of CAPACITY_RESOURCES) {
      if (resource === 'bandwidth' && !includeBandwidth) continue;
      const rawPool = budget.resources[resource]?.rawPool;
      if (
        typeof rawPool !== 'number' ||
        !Number.isFinite(rawPool) ||
        rawPool <= 0
      ) {
        continue;
      }
      worstShare = Math.max(worstShare, cost[resource] / rawPool);
    }
    if (worstShare > 0) return budget.rawSessions * worstShare;
  }

  let equivalent = Math.max(
    cost.cpu / CAPACITY_REFERENCE_COST.cpu,
    cost.memory / CAPACITY_REFERENCE_COST.memory,
    cost.cache / CAPACITY_REFERENCE_COST.cache
  );
  if (includeBandwidth) {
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
 * Pass the live budget to normalize by each resource's real raw capacity.
 */
export function presetEquivalentSessions(
  preset: CapacityPresetLike | undefined,
  options: {
    includeBandwidth?: boolean;
    qualityTier?: CapacityQualityTier;
    audioTranscode?: boolean;
    budget?: CapacityBudget;
  } = {}
): number {
  return equivalentSessionsForCost(
    capacityCostForPreset(preset, options.qualityTier, {
      audioTranscode: options.audioTranscode,
    }),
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
  /** Raw pool available to sessions before the safety reserve. */
  rawPool: number;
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
      rawPool: rawPool[resource],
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
  /** Guaranteed minimum tier used for the planning estimate. */
  quality: CapacityQualityTier;
  /** Highest tier this preset can still select (for the displayed range). */
  qualityMax: CapacityQualityTier;
  weights: CapacityWeights;
  /** Cost in Balanced 1080p equivalent sessions (0 when hidden). */
  equivalent: number;
  /** Cost at the maximum selectable quality tier (0 when hidden). */
  equivalentMax: number;
}

export interface CapacityConfigImpact {
  visibleCount: number;
  totalEquivalent: number;
  totalEquivalentMax: number;
  presets: CapacityPresetImpact[];
}

/** Estimate the listing/card load of the visible presets. Hidden = zero. */
export function estimatePresetConfig(
  presets: readonly CapacityPresetLike[],
  options: {
    bandwidthConfigured?: boolean;
    budget?: CapacityBudget;
  } = {}
): CapacityConfigImpact {
  const includeBandwidth = options.bandwidthConfigured === true;
  const impacts = presets.map((preset, index): CapacityPresetImpact => {
    const weights = capacityCostForPreset(preset);
    const enabled = preset.enabled !== false;
    const quality = capacityQualityTier(preset);
    const qualityMax = capacityQualityTierForPresetMax(preset);
    const equivalent = enabled
      ? equivalentSessionsForCost(weights, {
          includeBandwidth,
          budget: options.budget,
        })
      : 0;
    const equivalentMax = enabled
      ? equivalentSessionsForCost(capacityCostForPreset(preset, qualityMax), {
          includeBandwidth,
          budget: options.budget,
        })
      : 0;
    return {
      index,
      id: preset.id ?? `preset-${index}`,
      name: preset.name ?? `Preset ${index + 1}`,
      enabled,
      profile: preset.hls?.profile ?? 'default',
      quality,
      qualityMax,
      weights,
      equivalent,
      equivalentMax,
    };
  });
  return {
    visibleCount: impacts.filter((entry) => entry.enabled).length,
    totalEquivalent: impacts.reduce((sum, entry) => sum + entry.equivalent, 0),
    totalEquivalentMax: impacts.reduce(
      (sum, entry) => sum + entry.equivalentMax,
      0
    ),
    presets: impacts,
  };
}

/**
 * Projected server load expressed in raw-session equivalent units, using the
 * same bottleneck normalization as preset weights. `rawSessions` is the full
 * bar, `rawSessions * (1 - reserve)` the adaptive guard's admission target.
 */
export function capacityProjectedEquivalent(
  budget: CapacityBudget,
  load: CapacityWeights,
  options: { includeBandwidth?: boolean } = {}
): number {
  if (!Number.isFinite(budget.rawSessions) || budget.rawSessions <= 0) {
    return 0;
  }
  let worstShare = 0;
  for (const resource of CAPACITY_RESOURCES) {
    if (resource === 'bandwidth' && options.includeBandwidth !== true) continue;
    const rawPool = budget.resources[resource]?.rawPool;
    if (
      typeof rawPool !== 'number' ||
      !Number.isFinite(rawPool) ||
      rawPool <= 0
    ) {
      continue;
    }
    const value = typeof load[resource] === 'number' ? load[resource] : 0;
    worstShare = Math.max(worstShare, Math.max(0, value) / rawPool);
  }
  return budget.rawSessions * worstShare;
}

export interface CapacityScenarioEstimate {
  /** Bottleneck-normalized equivalent sessions of one screen in this scenario. */
  weight: number;
  /** Whole simultaneous screens before the safety reserve (raw ceiling). */
  rawScreens: number;
  /** Whole simultaneous screens inside the safe limit. */
  safeScreens: number;
}

/**
 * Translate one scenario's per-screen cost into whole simultaneous screens
 * using the same raw/safe ceilings as the guard. `safeLimit` defaults to the
 * budget safe limit; pass `effectiveSafeSessions` to reflect an OOM cooldown.
 */
export function estimateScenarioCapacity(
  cost: CapacityWeights,
  budget: CapacityBudget,
  options: {
    includeBandwidth?: boolean;
    safeLimit?: number;
  } = {}
): CapacityScenarioEstimate {
  const weight = equivalentSessionsForCost(cost, {
    includeBandwidth: options.includeBandwidth,
    budget,
  });
  const rawLimit = budget.rawSessions;
  const safeLimit = options.safeLimit ?? budget.safeSessions;
  if (
    !Number.isFinite(weight) ||
    weight <= 0 ||
    !Number.isFinite(rawLimit) ||
    rawLimit <= 0
  ) {
    return { weight: Math.max(0, weight), rawScreens: 0, safeScreens: 0 };
  }
  const rawScreens = Math.floor(rawLimit / weight + 1e-9);
  const safeScreens = Math.max(
    0,
    Math.min(
      rawScreens,
      Number.isFinite(safeLimit) && safeLimit > 0
        ? Math.floor(safeLimit / weight + 1e-9)
        : 0
    )
  );
  return { weight, rawScreens, safeScreens };
}

/**
 * How many more screens of one scenario fit inside an equivalent limit
 * (usually the safe limit) given an existing simulated load. Uses the exact
 * per-resource inequality behind capacityProjectedEquivalent, so mixed
 * scenarios remain consistent with the guard.
 */
export function estimateAdditionalScreens(
  cost: CapacityWeights,
  load: CapacityWeights,
  budget: CapacityBudget,
  limitEquivalent: number,
  options: { includeBandwidth?: boolean } = {}
): number {
  if (
    !Number.isFinite(budget.rawSessions) ||
    budget.rawSessions <= 0 ||
    !Number.isFinite(limitEquivalent) ||
    limitEquivalent < 0
  ) {
    return 0;
  }
  const includeBandwidth = options.includeBandwidth === true;
  const limitShare = limitEquivalent / budget.rawSessions;
  let maxScreens = Infinity;
  for (const resource of CAPACITY_RESOURCES) {
    if (resource === 'bandwidth' && !includeBandwidth) continue;
    const rawPool = budget.resources[resource]?.rawPool;
    if (
      typeof rawPool !== 'number' ||
      !Number.isFinite(rawPool) ||
      rawPool <= 0
    ) {
      continue;
    }
    const costValue = Math.max(0, cost[resource]);
    if (costValue <= 0) continue;
    const loadValue = Math.max(0, load[resource] ?? 0);
    const allowedLoad = limitShare * rawPool - loadValue;
    maxScreens = Math.min(maxScreens, Math.floor(allowedLoad / costValue + 1e-9));
  }
  return Number.isFinite(maxScreens) ? Math.max(0, maxScreens) : 0;
}

/**
 * Resource that reaches its ceiling first for a given load mix. Returns null
 * when there is no configured load; callers can then fall back to the
 * configuration bottleneck.
 */
export function capacityBottleneckForLoad(
  load: CapacityWeights,
  budget: CapacityBudget,
  options: { includeBandwidth?: boolean } = {}
): CapacityResource | null {
  if (
    !Number.isFinite(budget.rawSessions) ||
    budget.rawSessions <= 0
  ) {
    return budget.bottleneck;
  }
  const includeBandwidth = options.includeBandwidth === true;
  let bottleneck: CapacityResource | null = null;
  let worstShare = 0;
  for (const resource of CAPACITY_RESOURCES) {
    if (resource === 'bandwidth' && !includeBandwidth) continue;
    const rawPool = budget.resources[resource]?.rawPool;
    if (
      typeof rawPool !== 'number' ||
      !Number.isFinite(rawPool) ||
      rawPool <= 0
    ) {
      continue;
    }
    const shared = Math.max(0, load[resource] ?? 0) / rawPool;
    if (shared > worstShare + 1e-12) {
      worstShare = shared;
      bottleneck = resource;
    }
  }
  return bottleneck ?? budget.bottleneck;
}

export interface StaggeredCapacityEstimate {
  /** Whole simultaneous screens inside the safe reserve (N steady + 1 startup burst). */
  safeScreens: number;
  /** Whole simultaneous screens before 100% of the limiting resource. */
  rawScreens: number;
  /** Resource that reaches its ceiling first for staggered playback. */
  bottleneck: CapacityResource | null;
}

/**
 * Realistic simultaneous screen ceiling assuming staggered playback starts:
 * all N screens pay steady-state resource cost, while only 1 screen at a time
 * pays the ~15s startup CPU burst above steady state.
 */
export function estimateStaggeredCapacity(
  preset: CapacityPresetLike | undefined,
  budget: CapacityBudget,
  options: {
    qualityTier?: CapacityQualityTier;
    includeBandwidth?: boolean;
    reserve?: number;
    maxPlaybacks?: number;
  } = {}
): StaggeredCapacityEstimate {
  const tier = options.qualityTier ?? capacityQualityTier(preset ?? {});
  const forecast = capacityForecastForPreset(preset, tier);
  // Use the same ~15s startup CPU reserve the guard adds on admission.
  const startupExtraCpu = Math.max(0, forecast.startupCpu);
  const reserve = normalizeCapacityReserve(options.reserve ?? budget.reserve);
  const keep = 1 - reserve;
  const includeBandwidth =
    options.includeBandwidth ?? budget.bandwidthConfigured;
  const hardCap =
    typeof options.maxPlaybacks === 'number' &&
    Number.isFinite(options.maxPlaybacks) &&
    options.maxPlaybacks > 0
      ? Math.floor(options.maxPlaybacks)
      : Infinity;

  let safeScreens = Infinity;
  let rawScreens = Infinity;
  let bottleneck: CapacityResource | null = null;

  for (const resource of CAPACITY_RESOURCES) {
    if (resource === 'bandwidth' && !includeBandwidth) continue;
    const rawPool = budget.resources[resource]?.rawPool;
    if (
      typeof rawPool !== 'number' ||
      !Number.isFinite(rawPool) ||
      rawPool <= 0
    ) {
      continue;
    }
    const steady = forecast.steady[resource];
    if (!Number.isFinite(steady) || steady <= 0) continue;

    const extra = resource === 'cpu' ? startupExtraCpu : 0;
    const safePool = rawPool * keep;
    const resRaw =
      rawPool + 1e-9 < steady + extra
        ? 0
        : Math.floor((rawPool - extra) / steady + 1e-9);
    const resSafe =
      safePool + 1e-9 < steady + extra
        ? 0
        : Math.floor((safePool - extra) / steady + 1e-9);

    if (
      resSafe < safeScreens ||
      (resSafe === safeScreens && resRaw < rawScreens)
    ) {
      safeScreens = resSafe;
      rawScreens = resRaw;
      bottleneck = resource;
    }
  }

  if (!Number.isFinite(safeScreens) || !Number.isFinite(rawScreens)) {
    return { safeScreens: 0, rawScreens: 0, bottleneck: budget.bottleneck };
  }

  return {
    safeScreens: Math.max(0, Math.min(safeScreens, rawScreens, hardCap)),
    rawScreens: Math.max(0, Math.min(rawScreens, hardCap)),
    bottleneck: bottleneck ?? budget.bottleneck,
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
  /** Estimated current load per resource (measured or active-stream forecast). */
  projectedLoad: CapacityWeights;
  /** Projected load in raw-session equivalent units (for the capacity bar). */
  projectedEquivalent: number;
}

export interface AiomuxCapacitySnapshot {
  ts: number;
  capacityEnabled: boolean;
  guardEnabled: boolean;
  reference: string;
  /** Configured reserve fraction (0..0.6). */
  reserve: number;
  /** Reserve currently applied (tightened during a recent-OOM cooldown). */
  effectiveReserve: number;
  /** Optional hard count cap; 0 means no extra cap. */
  guardMaxPlaybacks: number;
  budget: CapacityBudget;
  /** Safe limit after any temporary recent-OOM reduction. */
  effectiveSafeSessions: number;
  recentOom: boolean;
  oomCooldownRemainingMs: number;
  bandwidthConfigured: boolean;
  hardware: AiomuxCapacityHardware;
  live: AiomuxCapacityLive;
}

/**
 * Estimate how many more streams of a preset fit right now under the adaptive
 * guard, using the same forecast costs and resource checks as admission. The
 * result is the tightest resource headroom, floored to whole playbacks.
 */
export function estimatePresetFitsNow(
  snapshot: AiomuxCapacitySnapshot,
  preset: CapacityPresetLike | undefined,
  qualityTier?: CapacityQualityTier
): number {
  if (!snapshot.guardEnabled) return 0;
  const forecast = capacityForecastForPreset(
    preset,
    qualityTier ?? capacityQualityTier(preset ?? {})
  );
  const { hardware: hw, budget } = snapshot;
  const reserve = snapshot.effectiveReserve;
  const counts: number[] = [];

  if (hw.cpuCores > 0) {
    const target = hw.cpuCores * (1 - reserve);
    const remaining = target - snapshot.live.projectedLoad.cpu;
    const cost = forecast.steady.cpu + forecast.startupCpu;
    counts.push(
      cost > 0 ? Math.max(0, Math.floor((remaining + 1e-9) / cost)) : 999
    );
  }

  const memoryPool = budget.resources.memory.rawPool;
  if (typeof memoryPool === 'number' && Number.isFinite(memoryPool)) {
    const floor = Math.max(128 * 1024 * 1024, memoryPool * reserve);
    const measuredMemory = Math.max(
      0,
      hw.memoryTotalBytes - hw.memoryAvailableBytes
    );
    const leasesMemory = Math.max(
      0,
      snapshot.live.projectedLoad.memory - measuredMemory
    );
    const remaining = hw.memoryAvailableBytes - leasesMemory - floor;
    counts.push(
      forecast.steady.memory > 0
        ? Math.max(0, Math.floor(remaining / forecast.steady.memory))
        : 999
    );
  }

  if (
    typeof hw.diskFreeBytes === 'number' &&
    Number.isFinite(hw.diskFreeBytes) &&
    hw.diskFreeBytes > 0
  ) {
    const floor = Math.max(
      256 * 1024 * 1024,
      hw.diskFreeBytes * snapshot.reserve
    );
    const remaining =
      hw.diskFreeBytes - snapshot.live.projectedLoad.cache - floor;
    counts.push(
      forecast.steady.cache > 0
        ? Math.max(0, Math.floor(remaining / forecast.steady.cache))
        : 999
    );
  }

  if (
    snapshot.bandwidthConfigured &&
    typeof hw.bandwidthMbps === 'number' &&
    Number.isFinite(hw.bandwidthMbps) &&
    hw.bandwidthMbps > 0
  ) {
    const target = hw.bandwidthMbps * (1 - reserve);
    const remaining = target - snapshot.live.projectedLoad.bandwidth;
    counts.push(
      forecast.steady.bandwidth > 0
        ? Math.max(0, Math.floor(remaining / forecast.steady.bandwidth))
        : 999
    );
  }

  if (snapshot.guardMaxPlaybacks > 0) {
    counts.push(
      Math.max(0, snapshot.guardMaxPlaybacks - snapshot.live.playbackSessions)
    );
  }
  if (snapshot.recentOom) {
    counts.push(
      Math.max(
        0,
        snapshot.effectiveSafeSessions - snapshot.live.playbackSessions
      )
    );
  }
  return counts.length > 0 ? Math.max(0, Math.min(...counts)) : 0;
}
