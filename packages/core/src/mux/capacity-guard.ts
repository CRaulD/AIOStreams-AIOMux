/**
 * AIOMux capacity guard and safe diagnostic catalog.
 *
 * Admission is synchronous: callers reserve a lease before any await/probing
 * or ffmpeg spawn, then release it exactly once. Listing/probing reservations
 * are tracked separately from playback (HLS) reservations so the configuration
 * panel can show both loads independently. Hidden presets never reach the
 * guard at all.
 */
import { randomUUID } from 'node:crypto';
import {
  capacityCostForPreset,
  computeCapacityBudget,
  equivalentSessionsForCost,
  normalizeCapacityReserve,
  type AiomuxCapacitySnapshot,
  type CapacityBudget,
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

export function aiomuxCapacityEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.AIOMUX_CAPACITY_ENABLED === '1';
}

export function aiomuxGuardEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.AIOMUX_GUARD_ENABLED === '1';
}

/** Reserve as a fraction from AIOMUX_CAPACITY_RESERVE_PERCENT (default 25%). */
export function capacityReserveFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.AIOMUX_CAPACITY_RESERVE_PERCENT?.trim();
  if (!raw) return 0.25;
  const value = Number(raw);
  if (!Number.isFinite(value)) return 0.25;
  return normalizeCapacityReserve(value / 100);
}

export type CapacityLeaseKind = 'session' | 'request' | 'selection';

export interface CapacityLease {
  id: string;
  weight: number;
  kind: CapacityLeaseKind;
  sessionId?: string;
  presetId?: string;
  createdAt: number;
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
}

export interface SelectionAdmissionOptions {
  presetId?: string;
  requireFfmpeg?: boolean;
}

const MIN_MEMORY_HEADROOM_BYTES = 128 * 1024 * 1024;
const MIN_DISK_HEADROOM_BYTES = 256 * 1024 * 1024;
const CPU_BUSY_RATIO = 0.95;

interface GuardState {
  probe: CapacityHardwareProbe;
  budget: CapacityBudget;
  recentOom: boolean;
  effectiveSafeSessions: number;
  oomCooldownRemainingMs: number;
  reserve: number;
  bandwidthConfigured: boolean;
  playbackEquivalent: number;
  selectionEquivalent: number;
  selectionCount: number;
  playbackSessions: number;
}

class CapacityGuard {
  private leases = new Map<string, CapacityLease>();
  private testProbe: CapacityHardwareProbe | null = null;

  private currentProbe(): CapacityHardwareProbe {
    return this.testProbe ?? probeCapacityHardwareSync();
  }

  private buildState(probe = this.currentProbe()): GuardState {
    const reserve = capacityReserveFromEnv();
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

    let playbackEquivalent = 0;
    let playbackSessions = 0;
    let selectionEquivalent = 0;
    let selectionCount = 0;
    for (const lease of this.leases.values()) {
      if (lease.kind === 'selection') {
        selectionEquivalent += lease.weight;
        selectionCount += 1;
      } else {
        playbackEquivalent += lease.weight;
        playbackSessions += 1;
      }
    }
    return {
      probe,
      budget,
      recentOom,
      effectiveSafeSessions,
      oomCooldownRemainingMs,
      reserve,
      bandwidthConfigured: budget.bandwidthConfigured,
      playbackEquivalent,
      selectionEquivalent,
      selectionCount,
      playbackSessions,
    };
  }

  private weightFor(
    preset: CapacityPresetLike | undefined,
    state: GuardState,
    qualityTier?: CapacityQualityTier
  ): number {
    const cost = capacityCostForPreset(preset, qualityTier);
    return equivalentSessionsForCost(cost, {
      includeBandwidth: state.bandwidthConfigured,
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

  private precheck(
    preset: CapacityPresetLike | undefined,
    state: GuardState,
    options: { requireFfmpeg: boolean; qualityTier?: CapacityQualityTier }
  ): CapacityDenial | null {
    const { probe } = state;
    const cost: CapacityWeights = capacityCostForPreset(
      preset,
      options.qualityTier
    );
    if (options.requireFfmpeg && !probe.ffmpegAvailable) {
      return this.denial('ffmpeg_unavailable');
    }
    if (
      probe.memoryAvailableBytes <
      Math.max(MIN_MEMORY_HEADROOM_BYTES, cost.memory)
    ) {
      return this.denial('server_memory');
    }
    if (probe.diskFreeBytes < Math.max(MIN_DISK_HEADROOM_BYTES, cost.cache)) {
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

  private limitDenial(state: GuardState): CapacityDenial {
    if (state.recentOom) return this.denial('server_memory');
    if (state.budget.safeSessions <= 0) {
      if (state.budget.bottleneck === 'memory')
        return this.denial('server_memory');
      if (state.budget.bottleneck === 'cache') return this.denial('disk_full');
      if (state.budget.bottleneck === 'cpu') return this.denial('server_cpu');
    }
    return this.denial('session_limit');
  }

  private addLease(
    weight: number,
    kind: CapacityLeaseKind,
    options: { sessionId?: string; presetId?: string }
  ): CapacityLease {
    const id = randomUUID();
    const lease: CapacityLease = {
      id,
      weight,
      kind,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.presetId ? { presetId: options.presetId } : {}),
      createdAt: Date.now(),
      release: () => {
        this.leases.delete(id);
      },
    };
    this.leases.set(id, lease);
    return lease;
  }

  /** Whether enforcement is active right now. */
  enforcementEnabled(): boolean {
    return aiomuxGuardEnabled();
  }

  /** Reserve before starting a preset selection/probing pass. */
  acquireSelection(
    preset: CapacityPresetLike | undefined,
    options: SelectionAdmissionOptions = {}
  ): CapacityAdmission {
    const state = this.buildState();
    const weight = this.weightFor(preset, state);
    if (!aiomuxGuardEnabled()) {
      return {
        ok: true,
        weight,
        lease: this.noopLease(weight, 'selection', preset?.id),
      };
    }
    const blocked = this.precheck(preset, state, {
      requireFfmpeg: options.requireFfmpeg !== false,
    });
    if (blocked) return blocked;
    // Listing/probing is separate from playback, with its own small ceiling.
    const maxSelections = Math.max(2, Math.ceil(state.probe.cpuCores * 2));
    if (state.selectionCount >= maxSelections) {
      return this.denial('server_cpu');
    }
    const limit = this.perPlaybackLimit(state, weight);
    if (limit) return limit;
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
    const weight = this.weightFor(preset, state, options.qualityTier);
    if (!aiomuxGuardEnabled()) {
      return {
        ok: true,
        weight,
        lease: this.noopLease(weight, options.kind ?? 'session', preset?.id),
      };
    }
    const blocked = this.precheck(preset, state, {
      requireFfmpeg: true,
      qualityTier: options.qualityTier,
    });
    if (blocked) return blocked;
    const limit = this.perPlaybackLimit(state, weight, {
      allowSingleOverSafe: true,
    });
    if (limit) return limit;
    const lease = this.addLease(weight, options.kind ?? 'session', {
      sessionId: options.sessionId,
      presetId: options.presetId ?? preset?.id,
    });
    return { ok: true, lease, weight };
  }

  private perPlaybackLimit(
    state: GuardState,
    newWeight: number,
    options: { allowSingleOverSafe?: boolean } = {}
  ): CapacityDenial | null {
    // Both selections and playback openings must fit the current safe budget.
    // Selection leases themselves are not counted as playback load.
    if (
      state.playbackEquivalent + newWeight >
      state.effectiveSafeSessions + 1e-9
    ) {
      // A heavy stream (for example 4K) can weigh more than the safe budget on
      // its own. On an idle, healthy server it is still allowed as long as it
      // fits the raw capacity; every following playback must stay within safe.
      if (
        options.allowSingleOverSafe &&
        state.playbackEquivalent <= 1e-9 &&
        !state.recentOom &&
        newWeight <= state.budget.rawSessions + 1e-9
      ) {
        return null;
      }
      return this.limitDenial(state);
    }
    return null;
  }

  private noopLease(
    weight: number,
    kind: CapacityLeaseKind,
    presetId?: string
  ): CapacityLease {
    return {
      id: `noop-${randomUUID()}`,
      weight,
      kind,
      ...(presetId ? { presetId } : {}),
      createdAt: Date.now(),
      release: () => undefined,
    };
  }

  /** Weight of a preset under the current hardware/uplink configuration. */
  presetWeight(preset: CapacityPresetLike | undefined): number {
    return this.weightFor(preset, this.buildState());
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
    return {
      ts: probe.ts,
      capacityEnabled: aiomuxCapacityEnabled(),
      guardEnabled: aiomuxGuardEnabled(),
      reference: budget.reference,
      reserve: state.reserve,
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
      },
    };
  }

  /** Test hook: pin a fake probe instead of reading the real host. */
  setProbeForTesting(probe: CapacityHardwareProbe | null): void {
    this.testProbe = probe;
  }

  /** Test hook: clear leases and the fake probe. */
  resetForTesting(): void {
    this.leases.clear();
    this.testProbe = null;
  }
}

export const capacityGuard = new CapacityGuard();

export function resetCapacityGuardForTesting(): void {
  capacityGuard.resetForTesting();
}
