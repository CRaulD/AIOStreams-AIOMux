import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPACITY_DIAGNOSTIC_MESSAGES,
  capacityGuard,
  resetCapacityGuardForTesting,
  type CapacityLease,
} from './capacity-guard.js';
import type { CapacityHardwareProbe } from './capacity-probe.js';
import {
  capacityCostForPreset,
  estimatePresetFitsNow,
  presetEquivalentSessions,
} from '../utils/capacity-model.js';

const balanced = {
  id: 'balanced',
  name: 'Balanced',
  hls: { profile: 'balanced' },
};
const fast = { id: 'fast', name: 'Fast', hls: { profile: 'fast' } };
const flexibleDefault = {
  id: 'flexible',
  name: 'Default',
  minResolution: '1080p',
  maxResolution: '2160p',
  hls: { profile: 'default' },
};

const CPU_TARGET = 1.5; // 2 vCPU * (1 - 0.25 reserve)
const BALANCED_COST = 0.12 + 0.1; // steady + startup forecast

function fakeProbe(
  overrides: Partial<CapacityHardwareProbe> = {}
): CapacityHardwareProbe {
  return {
    ts: 1_000_000,
    source: 'cgroup-v1',
    cpuCores: 2,
    cpuUsageCores: 0,
    memoryTotalBytes: 12 * 1024 ** 3,
    memoryUsedBytes: 1 * 1024 ** 3,
    memoryCacheBytes: 512 * 1024 ** 2,
    memoryAvailableBytes: 11 * 1024 ** 3,
    memoryBaselineBytes: 300 * 1024 ** 2,
    diskTotalBytes: 97 * 1024 ** 3,
    diskFreeBytes: 56 * 1024 ** 3,
    bandwidthMbps: null,
    ffmpegAvailable: true,
    oomKillCount: 0,
    recentOom: false,
    oomCounterStatus: 'available',
    oomDetectedAt: null,
    oomCooldownMs: 10 * 60 * 1000,
    ...overrides,
  };
}

const originalGuard = process.env.AIOMUX_GUARD_ENABLED;
const originalReserve = process.env.AIOMUX_CAPACITY_RESERVE_PERCENT;
const originalCapacity = process.env.AIOMUX_CAPACITY_ENABLED;
const originalMaxPlaybacks = process.env.AIOMUX_GUARD_MAX_PLAYBACKS;

beforeEach(() => {
  resetCapacityGuardForTesting();
  process.env.AIOMUX_GUARD_ENABLED = '1';
  delete process.env.AIOMUX_CAPACITY_RESERVE_PERCENT;
  delete process.env.AIOMUX_CAPACITY_ENABLED;
  delete process.env.AIOMUX_GUARD_MAX_PLAYBACKS;
});

afterEach(() => {
  resetCapacityGuardForTesting();
  if (originalGuard === undefined) delete process.env.AIOMUX_GUARD_ENABLED;
  else process.env.AIOMUX_GUARD_ENABLED = originalGuard;
  if (originalReserve === undefined)
    delete process.env.AIOMUX_CAPACITY_RESERVE_PERCENT;
  else process.env.AIOMUX_CAPACITY_RESERVE_PERCENT = originalReserve;
  if (originalCapacity === undefined)
    delete process.env.AIOMUX_CAPACITY_ENABLED;
  else process.env.AIOMUX_CAPACITY_ENABLED = originalCapacity;
  if (originalMaxPlaybacks === undefined)
    delete process.env.AIOMUX_GUARD_MAX_PLAYBACKS;
  else process.env.AIOMUX_GUARD_MAX_PLAYBACKS = originalMaxPlaybacks;
});

describe('capacity guard', () => {
  it('never blocks while AIOMUX_GUARD_ENABLED is off, but still meters active plays', () => {
    delete process.env.AIOMUX_GUARD_ENABLED;
    capacityGuard.setProbeForTesting(
      fakeProbe({
        ffmpegAvailable: false,
        cpuUsageCores: 2,
        diskFreeBytes: 4 * 1024 ** 3,
        memoryAvailableBytes: 1 * 1024 ** 3,
      })
    );
    const admission = capacityGuard.acquirePlayback(balanced, {
      sessionId: 'off-session',
    });
    assert.equal(admission.ok, true);
    assert.equal(capacityGuard.enforcementEnabled(), false);
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.guardEnabled, false);
    assert.equal(snapshot.live.playbackSessions, 1);
    assert.equal(snapshot.live.playbackEquivalent, 1);
    assert.ok(snapshot.live.projectedEquivalent > 0);

    const selection = capacityGuard.acquireSelection(balanced);
    assert.equal(selection.ok, true);
    assert.equal(capacityGuard.snapshot().live.selectionCount, 1);

    if (selection.ok) selection.lease.release();
    admission.lease.release();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);
    assert.equal(capacityGuard.snapshot().live.selectionCount, 0);
  });

  it('reports the sanitized hardware/budget snapshot with no paths or URLs', () => {
    process.env.AIOMUX_CAPACITY_ENABLED = '1';
    capacityGuard.setProbeForTesting(fakeProbe());
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.capacityEnabled, true);
    assert.equal(snapshot.guardEnabled, true);
    assert.equal(snapshot.budget.rawSessions, 4);
    assert.equal(snapshot.budget.safeSessions, 3);
    assert.equal(snapshot.budget.bottleneck, 'cpu');
    assert.equal(snapshot.budget.resources.cpu.rawPool, 2);
    assert.equal(snapshot.effectiveSafeSessions, 3);
    assert.equal(snapshot.reserve, 0.25);
    assert.equal(snapshot.effectiveReserve, 0.25);
    assert.equal(snapshot.guardMaxPlaybacks, 0);
    assert.equal(snapshot.bandwidthConfigured, false);
    assert.equal(snapshot.hardware.source, 'cgroup-v1');
    assert.equal(snapshot.hardware.oomCounterStatus, 'available');
    assert.ok(
      snapshot.live.projectedEquivalent >= 0 &&
        snapshot.live.projectedEquivalent < 1,
      'idle server reports only its small baseline memory load'
    );
    const serialized = JSON.stringify(snapshot);
    assert.ok(!serialized.includes('/sys/'));
    assert.ok(!serialized.includes('/home/'));
    assert.ok(!/https?:\/\//.test(serialized));
  });

  it('admits playbacks adaptively until projected CPU reaches the reserve threshold, then releases them', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const admitted: CapacityLease[] = [];
    const maxAtIdle = Math.floor(CPU_TARGET / BALANCED_COST);
    assert.equal(maxAtIdle, 6);
    for (let i = 0; i < maxAtIdle; i += 1) {
      const admission = capacityGuard.acquirePlayback(balanced, {
        sessionId: `session-${i}`,
      });
      assert.equal(admission.ok, true);
      if (admission.ok) admitted.push(admission.lease);
    }
    const blocked = capacityGuard.acquirePlayback(balanced);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.code, 'server_cpu');
      assert.equal(blocked.retryable, true);
      assert.equal(
        blocked.description,
        CAPACITY_DIAGNOSTIC_MESSAGES.server_cpu.description
      );
    }
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.live.playbackSessions, 6);
    assert.equal(snapshot.live.playbackEquivalent, 6);
    assert.ok(snapshot.live.projectedLoad.cpu <= CPU_TARGET);
    // Young leases reserve their startup cost until measured CPU catches up.
    assert.ok(
      Math.abs(
        snapshot.live.projectedEquivalent - (4 * 6 * BALANCED_COST) / 2
      ) < 1e-6
    );

    admitted[0]!.release();
    const afterRelease = capacityGuard.snapshot();
    assert.equal(afterRelease.live.playbackSessions, 5);
    const readmitted = capacityGuard.acquirePlayback(balanced);
    assert.equal(readmitted.ok, true);
    if (readmitted.ok) readmitted.lease.release();
    for (const lease of admitted.slice(1)) lease.release();
  });

  it('blocks a new playback when measured CPU already consumes the target headroom', () => {
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.3 }));
    const blocked = capacityGuard.acquirePlayback(balanced);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, 'server_cpu');

    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.2 }));
    const admitted = capacityGuard.acquirePlayback(balanced);
    assert.equal(admitted.ok, true);
    if (admitted.ok) admitted.lease.release();
  });

  it('charges actual 4K playbacks by their higher forecast: two fit at idle, a third is held until load settles', () => {
    capacityGuard.setNowForTesting(1_000_000);
    capacityGuard.setProbeForTesting(fakeProbe());
    assert.equal(
      presetEquivalentSessions(flexibleDefault),
      presetEquivalentSessions({ hls: { profile: 'default' } })
    );

    const first = capacityGuard.acquirePlayback(flexibleDefault, {
      kind: 'session',
      qualityTier: '2160p',
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.ok(Math.abs(first.weight - 2.376) < 1e-9);
    assert.equal(
      first.weight,
      presetEquivalentSessions(flexibleDefault, {
        qualityTier: '2160p',
        budget: capacityGuard.snapshot().budget,
      })
    );

    const second = capacityGuard.acquirePlayback(flexibleDefault, {
      qualityTier: '2160p',
    });
    assert.equal(second.ok, true);

    const third = capacityGuard.acquirePlayback(flexibleDefault, {
      qualityTier: '2160p',
    });
    assert.equal(third.ok, false);
    if (!third.ok) assert.equal(third.code, 'server_cpu');

    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.live.playbackSessions, 2);
    assert.ok(Math.abs(snapshot.live.playbackEquivalent - 4.752) < 1e-9);
    // The live projection is based on the startup forecast, not the static sum.
    assert.ok(snapshot.live.projectedEquivalent < snapshot.budget.safeSessions);
    assert.equal(estimatePresetFitsNow(snapshot, flexibleDefault, '2160p'), 0);
    assert.equal(estimatePresetFitsNow(snapshot, flexibleDefault, '1080p'), 1);

    // Once the startup window settles the reservation decays; with the fake
    // probe still reporting idle CPU the next 4K playback is admitted again.
    capacityGuard.setNowForTesting(1_000_000 + 16_000);
    const settled = capacityGuard.snapshot();
    assert.ok(settled.live.projectedLoad.cpu < snapshot.live.projectedLoad.cpu);
    const again = capacityGuard.acquirePlayback(flexibleDefault, {
      qualityTier: '2160p',
    });
    assert.equal(again.ok, true);

    if (again.ok) again.lease.release();
    if (second.ok) second.lease.release();
    first.lease.release();

    // With measured CPU near the target, the same 4K stream is held again.
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.1 }));
    capacityGuard.setNowForTesting(1_000_000 + 40_000);
    const blockedByLoad = capacityGuard.acquirePlayback(flexibleDefault, {
      qualityTier: '2160p',
    });
    assert.equal(blockedByLoad.ok, false);
    if (!blockedByLoad.ok) assert.equal(blockedByLoad.code, 'server_cpu');
  });

  it('admits more 1080p Default playbacks than 4K at the same idle server', () => {
    capacityGuard.setNowForTesting(1_000_000);
    capacityGuard.setProbeForTesting(fakeProbe());
    const admitted: CapacityLease[] = [];
    for (let i = 0; i < 6; i += 1) {
      const entry = capacityGuard.acquirePlayback(flexibleDefault, {
        qualityTier: '1080p',
      });
      assert.equal(entry.ok, true);
      if (entry.ok) admitted.push(entry.lease);
    }
    const blocked = capacityGuard.acquirePlayback(flexibleDefault, {
      qualityTier: '1080p',
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, 'server_cpu');
    for (const lease of admitted) lease.release();
    assert.equal(capacityGuard.snapshot().live.playbackSessions, 0);
  });

  it('accounts heavier profiles with higher weights and state than lighter ones', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const budget = capacityGuard.snapshot().budget;
    assert.equal(
      capacityGuard.presetWeight(balanced),
      presetEquivalentSessions(balanced, { budget })
    );
    assert.equal(capacityGuard.presetWeight(balanced), 1);
    assert.ok(
      Math.abs(
        capacityGuard.presetWeight(fast) -
          presetEquivalentSessions(fast, { budget })
      ) < 1e-9
    );
    assert.equal(capacityGuard.presetWeight(fast), 1.2);
    assert.ok(
      capacityGuard.presetWeight({ hls: { profile: 'default' } }) <
        capacityGuard.presetWeight(fast)
    );

    // At the same measured CPU, Balanced and Fast 1080p still fit while a
    // Fast 4K stream is held.
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.2 }));
    const balancedFit = capacityGuard.acquirePlayback(balanced);
    assert.equal(balancedFit.ok, true);
    if (balancedFit.ok) balancedFit.lease.release();

    const fastFit = capacityGuard.acquirePlayback(fast);
    assert.equal(fastFit.ok, true);
    if (fastFit.ok) fastFit.lease.release();

    const fastUhd = capacityGuard.acquirePlayback(fast, {
      qualityTier: '2160p',
    });
    assert.equal(fastUhd.ok, false);
    if (!fastUhd.ok) assert.equal(fastUhd.code, 'server_cpu');
  });

  it('charges audio-transcode CPU only for playbacks that opt in', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const budget = capacityGuard.snapshot().budget;
    const baseWeight = capacityGuard.presetWeight(balanced);
    const transcodeWeight = capacityGuard.presetWeight(balanced, {
      audioTranscode: true,
    });
    assert.equal(baseWeight, 1);
    assert.ok(Math.abs(transcodeWeight - 1.24) < 1e-9);
    assert.ok(
      Math.abs(
        transcodeWeight -
          presetEquivalentSessions(balanced, { budget, audioTranscode: true })
      ) < 1e-9
    );
    const baseCost = capacityCostForPreset(balanced, '1080p');
    const transcodeCost = capacityCostForPreset(balanced, '1080p', {
      audioTranscode: true,
    });
    assert.ok(Math.abs(transcodeCost.cpu - baseCost.cpu - 0.12) < 1e-9);

    const plain = capacityGuard.acquirePlayback(balanced);
    assert.equal(plain.ok, true);
    if (!plain.ok) return;
    assert.equal(plain.weight, baseWeight);
    plain.lease.release();

    const transcode = capacityGuard.acquirePlayback(balanced, {
      audioTranscode: true,
    });
    assert.equal(transcode.ok, true);
    if (!transcode.ok) return;
    assert.equal(transcode.weight, transcodeWeight);
    transcode.lease.release();
  });

  it('tracks selection/probing load separately from playback load', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const playback = capacityGuard.acquirePlayback(balanced);
    assert.equal(playback.ok, true);
    const first = capacityGuard.acquireSelection(balanced, {
      presetId: 'balanced',
    });
    const second = capacityGuard.acquireSelection(fast, { presetId: 'fast' });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.live.playbackSessions, 1);
    assert.equal(snapshot.live.playbackEquivalent, 1);
    assert.equal(snapshot.live.selectionCount, 2);
    assert.ok(Math.abs(snapshot.live.selectionEquivalent - 2.2) < 1e-9);
    if (first.ok) first.lease.release();
    if (second.ok) second.lease.release();
    if (playback.ok) playback.lease.release();
    assert.equal(capacityGuard.snapshot().live.selectionCount, 0);
  });

  it('returns safe fixed diagnostics for every operational blocker', () => {
    capacityGuard.setProbeForTesting(fakeProbe({ ffmpegAvailable: false }));
    const noFfmpeg = capacityGuard.acquireSelection(balanced);
    assert.equal(noFfmpeg.ok, false);
    if (!noFfmpeg.ok) {
      assert.equal(noFfmpeg.code, 'ffmpeg_unavailable');
      assert.equal(noFfmpeg.retryable, false);
    }
    // Client-mode selection does not need ffmpeg.
    const client = capacityGuard.acquireSelection(balanced, {
      requireFfmpeg: false,
    });
    assert.equal(client.ok, true);
    if (client.ok) client.lease.release();

    resetCapacityGuardForTesting();
    capacityGuard.setProbeForTesting(
      fakeProbe({ memoryAvailableBytes: 64 * 1024 ** 2 })
    );
    const lowMemory = capacityGuard.acquireSelection(balanced);
    assert.equal(lowMemory.ok, false);
    if (!lowMemory.ok) assert.equal(lowMemory.code, 'server_memory');

    resetCapacityGuardForTesting();
    capacityGuard.setProbeForTesting(
      fakeProbe({ diskFreeBytes: 128 * 1024 ** 2 })
    );
    const disk = capacityGuard.acquirePlayback(balanced);
    assert.equal(disk.ok, false);
    if (!disk.ok) assert.equal(disk.code, 'disk_full');

    resetCapacityGuardForTesting();
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 1.95 }));
    const busy = capacityGuard.acquireSelection(balanced);
    assert.equal(busy.ok, false);
    if (!busy.ok) assert.equal(busy.code, 'server_cpu');
  });

  it('tightens CPU and memory headroom after a recent OOM and returns server_memory', () => {
    capacityGuard.setProbeForTesting(
      fakeProbe({
        ts: 1_000_000,
        recentOom: true,
        oomDetectedAt: 990_000,
        oomCooldownMs: 600_000,
      })
    );
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.budget.safeSessions, 3);
    assert.equal(snapshot.effectiveSafeSessions, 1);
    assert.equal(snapshot.reserve, 0.25);
    assert.ok(snapshot.effectiveReserve > snapshot.reserve);
    assert.equal(snapshot.recentOom, true);
    assert.equal(snapshot.oomCooldownRemainingMs, 590_000);

    const first = capacityGuard.acquirePlayback(balanced);
    assert.equal(first.ok, true);
    const second = capacityGuard.acquirePlayback(balanced);
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.code, 'server_memory');
    const selection = capacityGuard.acquireSelection(balanced);
    assert.equal(selection.ok, false);
    if (!selection.ok) assert.equal(selection.code, 'server_memory');
    if (first.ok) first.lease.release();
  });

  it('applies configured reserve and optional max playbacks in real time', () => {
    capacityGuard.setProbeForTesting(fakeProbe({ cpuUsageCores: 0.85 }));
    capacityGuard.setConfigForTesting({
      guardEnabled: true,
      reservePercent: 25,
      maxPlaybacks: 0,
    });
    const normal = capacityGuard.acquirePlayback(balanced);
    assert.equal(normal.ok, true);
    if (normal.ok) normal.lease.release();

    capacityGuard.setConfigForTesting({
      guardEnabled: true,
      reservePercent: 50,
      maxPlaybacks: 0,
    });
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.reserve, 0.5);
    assert.equal(snapshot.effectiveSafeSessions, 2);
    const tighter = capacityGuard.acquirePlayback(balanced);
    assert.equal(tighter.ok, false);
    if (!tighter.ok) assert.equal(tighter.code, 'server_cpu');

    capacityGuard.setProbeForTesting(fakeProbe());
    capacityGuard.setConfigForTesting({
      guardEnabled: true,
      reservePercent: 25,
      maxPlaybacks: 1,
    });
    assert.equal(capacityGuard.snapshot().guardMaxPlaybacks, 1);
    const only = capacityGuard.acquirePlayback(balanced);
    assert.equal(only.ok, true);
    const capped = capacityGuard.acquirePlayback(balanced);
    assert.equal(capped.ok, false);
    if (!capped.ok) assert.equal(capped.code, 'session_limit');
    if (only.ok) only.lease.release();
  });

  it('estimates right-now fits for a preset from live headroom', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const idle = capacityGuard.snapshot();
    assert.equal(estimatePresetFitsNow(idle, flexibleDefault, '1080p'), 6);
    assert.equal(estimatePresetFitsNow(idle, flexibleDefault, '2160p'), 2);

    capacityGuard.setConfigForTesting({ guardEnabled: false });
    assert.equal(
      estimatePresetFitsNow(capacityGuard.snapshot(), flexibleDefault),
      0
    );
  });

  it('keeps diagnostic copy fixed and safe', () => {
    for (const message of Object.values(CAPACITY_DIAGNOSTIC_MESSAGES)) {
      assert.ok(message.title.length > 0);
      assert.ok(message.description.length > 0);
      assert.ok(!/https?:\/\//.test(message.description));
      assert.ok(!message.description.includes('/sys/'));
    }
  });
});
