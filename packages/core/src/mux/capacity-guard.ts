/**
 * AIOMux adaptive capacity guard and safe diagnostic catalog.
 *
 * Admission is synchronous: callers reserve a lease before any await/probing
 * or ffmpeg spawn, then release it exactly once. The guard reacts to real
 * demand: it projects current CPU/RAM/disk/bandwidth load (measured metrics
 * plus active-stream forecasts) and only holds a new playback when that
 * projection reaches the configured reserve threshold. Listing/probing leases
 * are tracked separately from playback load. Hidden presets never reach the
 * guard at all.
 *
 * Leases are always tracked while the guard is called, even when enforcement
 * is off, so the capacity panel reports live plays and probing accurately.
 */
import { randomUUID } from 'node:crypto';
import { settingsStore } from '../config/index.js';
import {
  CAPACITY_STARTUP_WINDOW_MS,
  capacityCostForPreset,
  capacityForecastForPreset,
  capacityProjectedEquivalent,
  computeCapacityBudget,
  equivalentSessionsForCost,
  normalizeCapacityReserve,
  type AiomuxCapacitySnapshot,
  type CapacityBudget,
  type CapacityForecast,
  type CapacityPresetLike,
  type CapacityQualityTier,
  type CapacityWeights,
} from '../utils/capacity-model.js';
import {
  probeCapacityHardwareSync,
  type CapacityHardwareProbe,
} from './capacity-probe.js';

export type CapacityDiagnosticCode =
  | 'server_memory'
  | 'server_cpu'
  | 'session_limit'
  | 'disk_full'
  | 'ffmpeg_unavailable'
  | 'selection_timeout'
  | 'server_error';

export interface CapacityDiagnosticMessage {
  code: CapacityDiagnosticCode;
  title: string;
  description: string;
  retryable: boolean;
}

/** Fixed, server-controlled copy safe to render in cards and API errors. */
export const CAPACITY_DIAGNOSTIC_MESSAGES: Record<
  CapacityDiagnosticCode,
  CapacityDiagnosticMessage
> = {
  server_memory: {
    code: 'server_memory',
    title: 'Temporarily unavailable',
    description:
      'The server is low on memory. Try again shortly or hide another AIOMux preset.',
    retryable: true,
  },
  server_cpu: {
    code: 'server_cpu',
    title: 'Temporarily unavailable',
    description:
      'The server is busy right now. Try again shortly or hide another AIOMux preset.',
    retryable: true,
  },
  session_limit: {
    code: 'session_limit',
    title: 'Temporarily unavailable',
    description:
      'The server reached its safe limit of simultaneous AIOMux sessions. Try again when another stream stops.',
    retryable: true,
  },
  disk_full: {
    code: 'disk_full',
    title: 'Temporarily unavailable',
    description:
      'The playback cache has little free space right now. Try again after the cache is cleaned.',
    retryable: true,
  },
  ffmpeg_unavailable: {
    code: 'ffmpeg_unavailable',
    title: 'Playback unavailable',
    description:
      'The playback engine is unavailable on the server. Ask the administrator to check the AIOMux installation.',
    retryable: false,
  },
  selection_timeout: {
    code: 'selection_timeout',
    title: 'Still preparing',
    description:
      'Selection did not finish in time (server busy or slow sources). It keeps preparing in the background; refresh in a moment.',
    retryable: true,
  },
  server_error: {
    code: 'server_error',
    title: 'Temporarily unavailable',
    description:
      'AIOMux could not prepare this card right now. Try again shortly.',
    retryable: true,
  },
};

export function capacityDiagnosticMessage(
  code: CapacityDiagnosticCode
): CapacityDiagnosticMessage {
  return (
    CAPACITY_DIAGNOSTIC_MESSAGES[code] ??
    CAPACITY_DIAGNOSTIC_MESSAGES.server_error
  );
}

function envFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const lower = value.trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(lower);
}

export function aiomuxCapacityEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return envFlag(env.AIOMUX_CAPACITY_ENABLED);
}

export function aiomuxGuardEnabled(env?: NodeJS.ProcessEnv): boolean {
  if (!env && settingsStore.initialised) {
    return settingsStore.current.aiomux.guardEnabled;
  }
  return envFlag((env ?? process.env).AIOMUX_GUARD_ENABLED);
}

/** Configured reserve fraction (0..0.6) from admin settings or the env. */
export function capacityReserveFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number {
  if (env === process.env && settingsStore.initialised) {
    return normalizeCapacityReserve(
      settingsStore.current.aiomux.reservePercent / 100
    );
  }
  const raw = env.AIOMUX_CAPACITY_RESERVE_PERCENT?.trim();
  if (!raw) return 0.25;
  const value = Number(raw);
  if (!Number.isFinite(value)) return 0.25;
  return normalizeCapacityReserve(value / 100);
}

function maxPlaybacksFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  if (env === process.env && settingsStore.initialised) {
    return settingsStore.current.aiomux.maxPlaybacks;
  }
  const raw = env.AIOMUX_GUARD_MAX_PLAYBACKS?.trim();
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 64) return 0;
  return value;
}

export type CapacityLeaseKind = 'session' | 'request' | 'selection';

export interface CapacityLease {
  id: string;
  weight: number;
  kind: CapacityLeaseKind;
  sessionId?: string;
  presetId?: string;
  createdAt: number;
  /** Steady/startup forecast reserved for a playback lease. */
  forecast?: CapacityForecast;
  release(): void;
}

export interface CapacityDenial {
  ok: false;
  code: CapacityDiagnosticCode;
  title: string;
  description: string;
  retryable: boolean;
}

export type CapacityAdmission =
  { ok: true; lease: CapacityLease; weight: number } | CapacityDenial;

export interface PlaybackAdmissionOptions {
  kind?: 'session' | 'request';
  sessionId?: string;
  presetId?: string;
  /** Actual selected video quality; omitted falls back to the preset estimate. */
  qualityTier?: CapacityQualityTier;
  /** True when fallback audio-only transcode is active for the session. */
  audioTranscode?: boolean;
}

export interface SelectionAdmissionOptions {
  presetId?: string;
  requireFfmpeg?: boolean;
}

export interface CapacityGuardConfig {
  guardEnabled: boolean;
  reservePercent: number;
  maxPlaybacks: number;
}

const MIN_MEMORY_HEADROOM_BYTES = 128 * 1024 * 1024;
const MIN_DISK_HEADROOM_BYTES = 256 * 1024 * 1024;
const CPU_BUSY_RATIO = 0.95;

interface GuardState {
  probe: CapacityHardwareProbe;
  budget: CapacityBudget;
  guardEnabled: boolean;
  recentOom: boolean;
  effectiveSafeSessions: number;
  oomCooldownRemainingMs: number;
  reserve: number;
  /** Reserve applied to live thresholds (tightened during OOM cooldown). */
  effectiveReserve: number;
  maxPlaybacks: number;
  bandwidthConfigured: boolean;
  playbackEquivalent: number;
  selectionEquivalent: number;
  selectionCount: number;
  playbackSessions: number;
  /** Current forecast (steady + decaying startup) of active playback leases. */
  leasesCpuCurrent: number;
  /** Startup reservation still pending for active playback leases. */
  leasesYoungReserveCpu: number;
  leasesMemory: number;
  leasesCache: number;
  leasesBandwidth: number;
}

class CapacityGuard {
  private leases = new Map<string, CapacityLease>();
  private testProbe: CapacityHardwareProbe | null = null;
  private testConfig: Partial<CapacityGuardConfig> | null = null;
  private testNow: number | null = null;

  private now(): number {
    return this.testNow ?? Date.now();
  }

  private currentProbe(): CapacityHardwareProbe {
    if (this.testProbe) return this.testProbe;
    if (!settingsStore.initialised) return probeCapacityHardwareSync();
    return probeCapacityHardwareSync({
      uplinkMbpsOverride: settingsStore.current.aiomux.uplinkMbps,
    });
  }

  private configured(): CapacityGuardConfig {
    let base: CapacityGuardConfig;
    if (settingsStore.initialised) {
      const settings = settingsStore.current.aiomux;
      base = {
        guardEnabled: settings.guardEnabled,
        reservePercent: settings.reservePercent,
        maxPlaybacks: settings.maxPlaybacks,
      };
    } else {
      base = {
        guardEnabled: aiomuxGuardEnabled(),
        reservePercent: capacityReserveFromEnv() * 100,
        maxPlaybacks: maxPlaybacksFromEnv(),
      };
    }
    if (!this.testConfig) return base;
    return {
      guardEnabled: this.testConfig.guardEnabled ?? base.guardEnabled,
      reservePercent: this.testConfig.reservePercent ?? base.reservePercent,
      maxPlaybacks: this.testConfig.maxPlaybacks ?? base.maxPlaybacks,
    };
  }

  private buildState(probe = this.currentProbe()): GuardState {
    const config = this.configured();
    const reserve = normalizeCapacityReserve(config.reservePercent / 100);
    const budget = computeCapacityBudget(
      {
        cpuCores: probe.cpuCores,
        memoryTotalBytes: probe.memoryTotalBytes,
        memoryBaselineBytes: probe.memoryBaselineBytes,
        diskFreeBytes: probe.diskFreeBytes,
        uplinkMbps: probe.bandwidthMbps,
      },
      { reserve }
    );
    const recentOom = probe.recentOom === true;
    const oomCooldownRemainingMs =
      recentOom && probe.oomDetectedAt !== null
        ? Math.max(0, probe.oomCooldownMs - (probe.ts - probe.oomDetectedAt))
        : recentOom
          ? probe.oomCooldownMs
          : 0;
    const effectiveSafeSessions = recentOom
      ? Math.floor(budget.safeSessions * 0.5)
      : budget.safeSessions;
    // During an OOM cooldown, halve the usable headroom (double the reserve
    // effect, capped by the same 0..60% normalisation).
    const effectiveReserve = recentOom
      ? normalizeCapacityReserve(1 - (1 - reserve) * 0.5)
      : reserve;

    let playbackEquivalent = 0;
    let playbackSessions = 0;
    let selectionEquivalent = 0;
    let selectionCount = 0;
    let leasesCpuCurrent = 0;
    let leasesYoungReserveCpu = 0;
    let leasesMemory = 0;
    let leasesCache = 0;
    let leasesBandwidth = 0;
    const now = this.now();
    for (const lease of this.leases.values()) {
      if (lease.kind === 'selection') {
        selectionEquivalent += lease.weight;
        selectionCount += 1;
        continue;
      }
      playbackEquivalent += lease.weight;
      playbackSessions += 1;
      if (!lease.forecast) continue;
      const age = Math.max(0, now - lease.createdAt);
      const decay = Math.max(0, 1 - age / CAPACITY_STARTUP_WINDOW_MS);
      const cpuCurrent =
        lease.forecast.steady.cpu + lease.forecast.startupCpu * decay;
      leasesCpuCurrent += cpuCurrent;
      if (age < CAPACITY_STARTUP_WINDOW_MS) {
        // The measured OS/cgroup sample may not include this stream's CPU, RSS,
        // or written cache segments yet, so reserve them only while settling
        // instead of double-counting steady sessions forever.
        leasesYoungReserveCpu += cpuCurrent;
        leasesMemory += lease.forecast.steady.memory * decay;
        leasesCache += lease.forecast.steady.cache * decay;
      }
      leasesBandwidth += lease.forecast.steady.bandwidth;
    }
    return {
      probe,
      budget,
      guardEnabled: config.guardEnabled,
      recentOom,
      effectiveSafeSessions,
      oomCooldownRemainingMs,
      reserve,
      effectiveReserve,
      maxPlaybacks: config.maxPlaybacks,
      bandwidthConfigured: budget.bandwidthConfigured,
      playbackEquivalent,
      selectionEquivalent,
      selectionCount,
      playbackSessions,
      leasesCpuCurrent,
      leasesYoungReserveCpu,
      leasesMemory,
      leasesCache,
      leasesBandwidth,
    };
  }

  private weightFor(
    preset: CapacityPresetLike | undefined,
    state: GuardState,
    qualityTier?: CapacityQualityTier,
    options?: { audioTranscode?: boolean }
  ): number {
    const cost = capacityCostForPreset(preset, qualityTier, options);
    return equivalentSessionsForCost(cost, {
      includeBandwidth: state.bandwidthConfigured,
      budget: state.budget,
    });
  }

  private denial(code: CapacityDiagnosticCode): CapacityDenial {
    const message = capacityDiagnosticMessage(code);
    return {
      ok: false,
      code: message.code,
      title: message.title,
      description: message.description,
      retryable: message.retryable,
    };
  }

  private memoryFloor(state: GuardState): number {
    const rawPool = state.budget.resources.memory.rawPool;
    return Math.max(
      MIN_MEMORY_HEADROOM_BYTES,
      (Number.isFinite(rawPool) ? rawPool : state.probe.memoryTotalBytes) *
        state.effectiveReserve
    );
  }

  private diskFloor(state: GuardState): number {
    // OOM cooldown tightens CPU/memory headroom; disk keeps the configured
    // reserve so a full cache never turns a memory pressure event into a
    // permanent disk_full denial.
    const rawPool = state.budget.resources.cache.rawPool;
    return Math.max(
      MIN_DISK_HEADROOM_BYTES,
      (Number.isFinite(rawPool) ? rawPool : state.probe.diskFreeBytes) *
        state.reserve
    );
  }

  /** Operational checks shared by selection/probing and playback. */
  private precheckOperational(
    state: GuardState,
    options: { requireFfmpeg: boolean }
  ): CapacityDenial | null {
    const { probe } = state;
    if (options.requireFfmpeg && !probe.ffmpegAvailable) {
      return this.denial('ffmpeg_unavailable');
    }
    if (
      probe.memoryAvailableBytes - state.leasesMemory <
      this.memoryFloor(state)
    ) {
      return this.denial('server_memory');
    }
    if (probe.diskFreeBytes - state.leasesCache < this.diskFloor(state)) {
      return this.denial('disk_full');
    }
    if (
      probe.cpuCores > 0 &&
      probe.cpuUsageCores >= probe.cpuCores * CPU_BUSY_RATIO
    ) {
      return this.denial('server_cpu');
    }
    return null;
  }

  /**
   * Adaptive admission: project the new stream against live headroom instead
   * of enforcing a fixed equivalent-session cap.
   */
  private precheckPlayback(
    state: GuardState,
    forecast: CapacityForecast
  ): CapacityDenial | null {
    const operational = this.precheckOperational(state, {
      requireFfmpeg: true,
    });
    if (operational) return operational;

    const { probe } = state;
    const memoryProjected = state.leasesMemory + forecast.steady.memory;
    if (
      probe.memoryAvailableBytes - memoryProjected <
      this.memoryFloor(state)
    ) {
      return this.denial('server_memory');
    }
    const cacheProjected = state.leasesCache + forecast.steady.cache;
    if (probe.diskFreeBytes - cacheProjected < this.diskFloor(state)) {
      return this.denial('disk_full');
    }
    if (probe.cpuCores > 0) {
      const cpuTarget = probe.cpuCores * (1 - state.effectiveReserve);
      const projectedCpu =
        probe.cpuUsageCores +
        state.leasesYoungReserveCpu +
        forecast.steady.cpu +
        forecast.startupCpu;
      if (projectedCpu > cpuTarget + 1e-9) {
        return this.denial('server_cpu');
      }
    }
    if (
      state.bandwidthConfigured &&
      typeof probe.bandwidthMbps === 'number' &&
      Number.isFinite(probe.bandwidthMbps) &&
      probe.bandwidthMbps > 0
    ) {
      const bandwidthTarget =
        probe.bandwidthMbps * (1 - state.effectiveReserve);
      const projectedBandwidth =
        state.leasesBandwidth + forecast.steady.bandwidth;
      if (projectedBandwidth > bandwidthTarget + 1e-9) {
        return this.denial('session_limit');
      }
    }
    return null;
  }

  private countCapDenial(state: GuardState): CapacityDenial | null {
    if (
      state.maxPlaybacks > 0 &&
      state.playbackSessions + 1 > state.maxPlaybacks
    ) {
      return state.recentOom
        ? this.denial('server_memory')
        : this.denial('session_limit');
    }
    if (
      state.recentOom &&
      state.playbackSessions >= Math.max(1, state.effectiveSafeSessions)
    ) {
      return this.denial('server_memory');
    }
    return null;
  }

  private addLease(
    weight: number,
    kind: CapacityLeaseKind,
    options: {
      sessionId?: string;
      presetId?: string;
      forecast?: CapacityForecast;
    }
  ): CapacityLease {
    const id = randomUUID();
    const lease: CapacityLease = {
      id,
      weight,
      kind,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.presetId ? { presetId: options.presetId } : {}),
      ...(options.forecast ? { forecast: options.forecast } : {}),
      createdAt: this.now(),
      release: () => {
        this.leases.delete(id);
      },
    };
    this.leases.set(id, lease);
    return lease;
  }

  /** Whether enforcement is active right now. */
  enforcementEnabled(): boolean {
    return this.configured().guardEnabled;
  }

  /** Reserve before starting a preset selection/probing pass. */
  acquireSelection(
    preset: CapacityPresetLike | undefined,
    options: SelectionAdmissionOptions = {}
  ): CapacityAdmission {
    const state = this.buildState();
    const weight = this.weightFor(preset, state);
    if (!state.guardEnabled) {
      // Still tracked so the capacity panel knows probing is in progress.
      const lease = this.addLease(weight, 'selection', {
        presetId: options.presetId ?? preset?.id,
      });
      return { ok: true, lease, weight };
    }
    const blocked = this.precheckOperational(state, {
      requireFfmpeg: options.requireFfmpeg !== false,
    });
    if (blocked) return blocked;
    // Listing/probing is separate from playback, with its own small ceiling.
    const maxSelections = Math.max(2, Math.ceil(state.probe.cpuCores * 2));
    if (state.selectionCount >= maxSelections) {
      return this.denial('server_cpu');
    }
    if (
      state.recentOom &&
      state.playbackSessions >= Math.max(1, state.effectiveSafeSessions)
    ) {
      return this.denial('server_memory');
    }
    const lease = this.addLease(weight, 'selection', {
      presetId: options.presetId ?? preset?.id,
    });
    return { ok: true, lease, weight };
  }

  /** Reserve before opening a playback session or serving stateless HLS. */
  acquirePlayback(
    preset: CapacityPresetLike | undefined,
    options: PlaybackAdmissionOptions = {}
  ): CapacityAdmission {
    const state = this.buildState();
    const forecast = capacityForecastForPreset(preset, options.qualityTier, {
      audioTranscode: options.audioTranscode,
    });
    const weight = this.weightFor(preset, state, options.qualityTier, {
      audioTranscode: options.audioTranscode,
    });
    if (!state.guardEnabled) {
      // Metering stays active while enforcement is off.
      const lease = this.addLease(weight, options.kind ?? 'session', {
        sessionId: options.sessionId,
        presetId: options.presetId ?? preset?.id,
        forecast,
      });
      return { ok: true, lease, weight };
    }
    const blocked = this.precheckPlayback(state, forecast);
    if (blocked) return blocked;
    const cap = this.countCapDenial(state);
    if (cap) return cap;
    const lease = this.addLease(weight, options.kind ?? 'session', {
      sessionId: options.sessionId,
      presetId: options.presetId ?? preset?.id,
      forecast,
    });
    return { ok: true, lease, weight };
  }

  /** Weight of a preset under the current hardware/uplink configuration. */
  presetWeight(
    preset: CapacityPresetLike | undefined,
    options: { qualityTier?: CapacityQualityTier; audioTranscode?: boolean } = {}
  ): number {
    return this.weightFor(preset, this.buildState(), options.qualityTier, {
      audioTranscode: options.audioTranscode,
    });
  }

  /** Release a specific lease (idempotent). */
  release(lease: CapacityLease | undefined | null): void {
    if (!lease) return;
    lease.release();
  }

  /** Public, sanitized snapshot used by /aiomux/capacity and /status. */
  snapshot(): AiomuxCapacitySnapshot {
    const state = this.buildState();
    const { probe, budget } = state;
    const projectedLoad: CapacityWeights = {
      // Measured CPU plus the still-settling startup reservation of young
      // streams (the same projection admission uses for a new playback).
      cpu: probe.cpuUsageCores + state.leasesYoungReserveCpu,
      memory:
        Math.max(0, probe.memoryTotalBytes - probe.memoryAvailableBytes) +
        state.leasesMemory,
      cache: state.leasesCache,
      bandwidth: state.leasesBandwidth,
    };
    const projectedEquivalent = capacityProjectedEquivalent(
      budget,
      projectedLoad,
      { includeBandwidth: state.bandwidthConfigured }
    );
    return {
      ts: probe.ts,
      capacityEnabled: aiomuxCapacityEnabled(),
      guardEnabled: state.guardEnabled,
      reference: budget.reference,
      reserve: state.reserve,
      effectiveReserve: state.effectiveReserve,
      guardMaxPlaybacks: state.maxPlaybacks,
      budget,
      effectiveSafeSessions: state.effectiveSafeSessions,
      recentOom: state.recentOom,
      oomCooldownRemainingMs: state.oomCooldownRemainingMs,
      bandwidthConfigured: state.bandwidthConfigured,
      hardware: {
        source: probe.source,
        cpuCores: probe.cpuCores,
        cpuUsageCores: Math.round(probe.cpuUsageCores * 1000) / 1000,
        memoryTotalBytes: probe.memoryTotalBytes,
        memoryUsedBytes: probe.memoryUsedBytes,
        memoryCacheBytes: probe.memoryCacheBytes,
        memoryAvailableBytes: probe.memoryAvailableBytes,
        memoryBaselineBytes: probe.memoryBaselineBytes,
        diskTotalBytes: probe.diskTotalBytes,
        diskFreeBytes: probe.diskFreeBytes,
        bandwidthMbps: probe.bandwidthMbps,
        ffmpegAvailable: probe.ffmpegAvailable,
        oomCounterStatus: probe.oomCounterStatus,
      },
      live: {
        playbackSessions: state.playbackSessions,
        playbackEquivalent: state.playbackEquivalent,
        selectionCount: state.selectionCount,
        selectionEquivalent: state.selectionEquivalent,
        projectedLoad: {
          cpu: Math.round(projectedLoad.cpu * 1000) / 1000,
          memory: Math.round(projectedLoad.memory),
          cache: Math.round(projectedLoad.cache),
          bandwidth: Math.round(projectedLoad.bandwidth * 1000) / 1000,
        },
        projectedEquivalent: Math.round(projectedEquivalent * 1000) / 1000,
      },
    };
  }

  /** Test hook: pin a fake probe instead of reading the real host. */
  setProbeForTesting(probe: CapacityHardwareProbe | null): void {
    this.testProbe = probe;
  }

  /** Test hook: override guard configuration without a settings store. */
  setConfigForTesting(config: Partial<CapacityGuardConfig> | null): void {
    this.testConfig = config;
  }

  /** Test hook: pin the clock used for startup-forecast decay. */
  setNowForTesting(now: number | null): void {
    this.testNow = now;
  }

  /** Test hook: clear leases, fake probe and config overrides. */
  resetForTesting(): void {
    this.leases.clear();
    this.testProbe = null;
    this.testConfig = null;
    this.testNow = null;
  }
}

export const capacityGuard = new CapacityGuard();

export function resetCapacityGuardForTesting(): void {
  capacityGuard.resetForTesting();
}
