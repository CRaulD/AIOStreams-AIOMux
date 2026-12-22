import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPACITY_DIAGNOSTIC_MESSAGES,
  capacityGuard,
  resetCapacityGuardForTesting,
  type CapacityLease,
} from './capacity-guard.js';
import type { CapacityHardwareProbe } from './capacity-probe.js';
import { presetEquivalentSessions } from '../utils/capacity-model.js';

const balanced = {
  id: 'balanced',
  name: 'Balanced',
  hls: { profile: 'balanced' },
};
const fast = { id: 'fast', name: 'Fast', hls: { profile: 'fast' } };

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

beforeEach(() => {
  resetCapacityGuardForTesting();
  process.env.AIOMUX_GUARD_ENABLED = '1';
  delete process.env.AIOMUX_CAPACITY_RESERVE_PERCENT;
  delete process.env.AIOMUX_CAPACITY_ENABLED;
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
});

describe('capacity guard', () => {
  it('stays out of the way while AIOMUX_GUARD_ENABLED is off', () => {
    delete process.env.AIOMUX_GUARD_ENABLED;
    capacityGuard.setProbeForTesting(fakeProbe({ ffmpegAvailable: false }));
    const admission = capacityGuard.acquirePlayback(balanced);
    assert.equal(admission.ok, true);
    assert.equal(capacityGuard.enforcementEnabled(), false);
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.guardEnabled, false);
    assert.equal(snapshot.live.playbackSessions, 0);
    admission.lease.release();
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
    assert.equal(snapshot.effectiveSafeSessions, 3);
    assert.equal(snapshot.bandwidthConfigured, false);
    assert.equal(snapshot.hardware.source, 'cgroup-v1');
    assert.equal(snapshot.hardware.oomCounterStatus, 'available');
    const serialized = JSON.stringify(snapshot);
    assert.ok(!serialized.includes('/sys/'));
    assert.ok(!serialized.includes('/home/'));
    assert.ok(!/https?:\/\//.test(serialized));
  });

  it('admits playback leases until the safe limit and releases them', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const admitted: CapacityLease[] = [];
    for (let i = 0; i < 3; i += 1) {
      const admission = capacityGuard.acquirePlayback(balanced, {
        sessionId: `session-${i}`,
      });
      assert.equal(admission.ok, true);
      if (admission.ok) admitted.push(admission.lease);
    }
    const blocked = capacityGuard.acquirePlayback(balanced);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.code, 'session_limit');
      assert.equal(blocked.retryable, true);
      assert.equal(
        blocked.description,
        CAPACITY_DIAGNOSTIC_MESSAGES.session_limit.description
      );
    }
    const snapshot = capacityGuard.snapshot();
    assert.equal(snapshot.live.playbackSessions, 3);
    assert.equal(snapshot.live.playbackEquivalent, 3);

    admitted[0]!.release();
    const afterRelease = capacityGuard.snapshot();
    assert.equal(afterRelease.live.playbackSessions, 2);
    assert.equal(capacityGuard.acquirePlayback(balanced).ok, true);
  });

  it('accounts by weighted equivalent sessions so heavier presets block sooner', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const first = capacityGuard.acquirePlayback(fast);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.weight, presetEquivalentSessions(fast));
    const second = capacityGuard.acquirePlayback(fast);
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.code, 'session_limit');
    // 1.6 + 1.0 = 2.6 fits the safe limit of 3; another Fast would not.
    const balancedAdmission = capacityGuard.acquirePlayback(balanced);
    assert.equal(balancedAdmission.ok, true);
    if (balancedAdmission.ok) balancedAdmission.lease.release();
    const third = capacityGuard.acquirePlayback(fast);
    assert.equal(third.ok, false);
    first.lease.release();
  });

  it('charges playback by the selected stream resolution, with one heavy stream allowed up to raw', () => {
    capacityGuard.setProbeForTesting(fakeProbe());
    const flexible = {
      id: 'flexible',
      name: 'Default',
      minResolution: '1080p',
      maxResolution: '2160p',
      hls: { profile: 'default' },
    };
    assert.equal(
      presetEquivalentSessions(flexible),
      presetEquivalentSessions({ hls: { profile: 'default' } })
    );

    // A confirmed 4K stream from the flexible preset exceeds safe 3 on its own,
    // but fits raw 4 and is admitted once while the server is idle.
    const uhd = capacityGuard.acquirePlayback(flexible, {
      kind: 'session',
      qualityTier: '2160p',
    });
    assert.equal(uhd.ok, true);
    if (!uhd.ok) return;
    assert.ok(uhd.weight > 3 && uhd.weight <= 4);
    const during = capacityGuard.acquirePlayback(flexible, {
      qualityTier: '1080p',
    });
    assert.equal(during.ok, false);
    if (!during.ok) assert.equal(during.code, 'session_limit');
    uhd.lease.release();

    // A 4K stream above raw capacity stays blocked even when idle.
    const tooHeavy = capacityGuard.acquirePlayback(
      { id: 'fast-uhd', name: 'Fast', hls: { profile: 'fast' } },
      { kind: 'session', qualityTier: '2160p' }
    );
    assert.equal(tooHeavy.ok, false);
    if (!tooHeavy.ok) assert.equal(tooHeavy.code, 'session_limit');

    // A 1080p stream from the same preset is charged as 1080p: two fit, a third does not.
    const first = capacityGuard.acquirePlayback(flexible, {
      kind: 'session',
      qualityTier: '1080p',
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.ok(first.weight < 1.3);
    const second = capacityGuard.acquirePlayback(flexible, {
      qualityTier: '1080p',
    });
    assert.equal(second.ok, true);
    const third = capacityGuard.acquirePlayback(flexible, {
      qualityTier: '1080p',
    });
    assert.equal(third.ok, false);
    if (!third.ok) assert.equal(third.code, 'session_limit');
    if (second.ok) second.lease.release();
    first.lease.release();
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
    assert.ok(snapshot.live.selectionEquivalent > 2);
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
    assert.equal(
      capacityGuard.acquireSelection(balanced, { requireFfmpeg: false }).ok,
      true
    );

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

  it('reduces the temporary budget after a recent OOM and returns server_memory', () => {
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

  it('keeps diagnostic copy fixed and safe', () => {
    for (const message of Object.values(CAPACITY_DIAGNOSTIC_MESSAGES)) {
      assert.ok(message.title.length > 0);
      assert.ok(message.description.length > 0);
      assert.ok(!/https?:\/\//.test(message.description));
      assert.ok(!message.description.includes('/sys/'));
    }
  });
});
