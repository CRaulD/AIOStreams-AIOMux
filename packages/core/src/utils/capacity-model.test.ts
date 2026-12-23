import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPACITY_REFERENCE_COST,
  capacityBottleneckForLoad,
  capacityCostForPreset,
  capacityProfileWeights,
  capacityProjectedEquivalent,
  capacityQualityTier,
  capacityQualityTierForHeight,
  computeCapacityBudget,
  estimateAdditionalScreens,
  estimatePresetConfig,
  estimateScenarioCapacity,
  estimateStaggeredCapacity,
  presetEquivalentSessions,
} from './capacity-model.js';

const balanced = {
  id: 'b',
  name: 'Balanced',
  enabled: true,
  hls: { profile: 'balanced' },
};

const eco = { id: 'e', name: 'Eco', enabled: true, hls: { profile: 'eco' } };
const fast = {
  id: 'f',
  name: 'Fast',
  enabled: true,
  hls: { profile: 'fast' },
};
const defaultPreset = {
  id: 'd',
  name: 'Default',
  enabled: true,
  hls: { profile: 'default' },
};

describe('capacity model', () => {
  it('uses the reference VM calibration: 2 vCPU gives 4 raw / 3 safe sessions', () => {
    const budget = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskFreeBytes: 56 * 1024 ** 3,
      uplinkMbps: null,
    });
    assert.equal(budget.rawSessions, 4);
    assert.equal(budget.safeSessions, 3);
    assert.equal(budget.bottleneck, 'cpu');
    assert.equal(budget.bandwidthConfigured, false);
    assert.equal(budget.resources.bandwidth.rawSessions, Infinity);
    assert.equal(budget.resources.bandwidth.safeSessions, Infinity);
    assert.equal(budget.resources.cpu.rawPool, 2);
    assert.equal(budget.resources.bandwidth.rawPool, Infinity);
    assert.equal(budget.reserve, 0.25);
    assert.equal(budget.reference, 'Balanced · 1080p');
  });

  it('evaluates bandwidth only when an uplink is configured', () => {
    const budget = computeCapacityBudget({
      cpuCores: 8,
      memoryTotalBytes: 16 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      uplinkMbps: 48,
    });
    assert.equal(budget.bandwidthConfigured, true);
    assert.equal(budget.resources.bandwidth.rawSessions, 4);
    assert.equal(budget.resources.bandwidth.safeSessions, 3);
    assert.equal(budget.bottleneck, 'bandwidth');
    assert.equal(budget.rawSessions, 4);

    const withoutUplink = computeCapacityBudget({
      cpuCores: 8,
      memoryTotalBytes: 16 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      uplinkMbps: 0,
    });
    assert.equal(withoutUplink.bandwidthConfigured, false);
  });

  it('applies the configured reserve and clamps invalid values', () => {
    const budget = computeCapacityBudget(
      {
        cpuCores: 4,
        memoryTotalBytes: 16 * 1024 ** 3,
        diskFreeBytes: 200 * 1024 ** 3,
      },
      { reserve: 0.5 }
    );
    assert.equal(budget.rawSessions, 8);
    assert.equal(budget.safeSessions, 4);
    const clamped = computeCapacityBudget(
      {
        cpuCores: 4,
        memoryTotalBytes: 16 * 1024 ** 3,
        diskFreeBytes: 200 * 1024 ** 3,
      },
      { reserve: 4 }
    );
    assert.equal(clamped.reserve, 0.6);
  });

  it('keeps Balanced 1080p as 1.0 equivalent and orders the calibrated profiles', () => {
    assert.equal(presetEquivalentSessions(balanced), 1);
    const ecoEq = presetEquivalentSessions(eco);
    const defaultEq = presetEquivalentSessions(defaultPreset);
    const fastEq = presetEquivalentSessions(fast);
    assert.ok(ecoEq < 1, `Eco (${ecoEq}) should be lighter than Balanced`);
    assert.ok(defaultEq > 1 && defaultEq < fastEq);
    assert.ok(fastEq > defaultEq, `Fast (${fastEq}) should be heaviest`);
    assert.ok(ecoEq >= 0.8 && ecoEq <= 0.9);
    // Without a hardware budget this is the un-normalized profile fallback
    // (cache ratio dominates); live weights normalize by each resource pool.
    assert.ok(fastEq >= 1.5 && fastEq <= 1.7);
  });

  it('normalizes preset weights by each resource raw pool so a disk-rich host charges CPU, not idle cache', () => {
    const cpuBound = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskFreeBytes: 56 * 1024 ** 3,
      uplinkMbps: null,
    });
    const flexible = {
      minResolution: '1080p',
      maxResolution: '2160p',
      hls: { profile: 'default' },
    };
    const hd = presetEquivalentSessions(flexible, { budget: cpuBound });
    const uhd = presetEquivalentSessions(flexible, {
      budget: cpuBound,
      qualityTier: '2160p',
    });
    assert.ok(Math.abs(hd - 1.08) < 1e-9);
    assert.ok(Math.abs(uhd - 2.376) < 1e-9);
    assert.ok(
      Math.abs(presetEquivalentSessions(fast, { budget: cpuBound }) - 1.2) <
        1e-9
    );
    assert.ok(
      Math.abs(
        presetEquivalentSessions(fast, {
          budget: cpuBound,
          qualityTier: '2160p',
        }) - 2.64
      ) < 1e-9
    );

    // A much larger cache pool must not make the same 4K stream look heavier.
    const diskRich = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 16 * 1024 ** 3,
      diskFreeBytes: 500 * 1024 ** 3,
      uplinkMbps: null,
    });
    assert.equal(
      presetEquivalentSessions(flexible, {
        budget: diskRich,
        qualityTier: '2160p',
      }),
      uhd
    );
    assert.equal(diskRich.bottleneck, 'cpu');

    // On a disk-bound host the cache pool becomes the limiting share.
    const diskBound = computeCapacityBudget({
      cpuCores: 8,
      memoryTotalBytes: 32 * 1024 ** 3,
      diskFreeBytes: 512 * 1024 ** 2,
      uplinkMbps: null,
    });
    assert.equal(diskBound.bottleneck, 'cache');
    assert.equal(diskBound.rawSessions, 4);
    const diskUhd = presetEquivalentSessions(flexible, {
      budget: diskBound,
      qualityTier: '2160p',
    });
    assert.ok(diskUhd > 3 && diskUhd <= 4);
    assert.ok(
      diskUhd >
        presetEquivalentSessions(flexible, {
          budget: diskBound,
          qualityTier: '1080p',
        })
    );
  });

  it('only counts bandwidth when an uplink is configured, normalized against its pool', () => {
    const noUplink = computeCapacityBudget({
      cpuCores: 8,
      memoryTotalBytes: 32 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      uplinkMbps: null,
    });
    const withUplink = computeCapacityBudget({
      cpuCores: 8,
      memoryTotalBytes: 32 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      uplinkMbps: 48,
    });
    const flexible = {
      minResolution: '1080p',
      maxResolution: '2160p',
      hls: { profile: 'default' },
    };
    assert.equal(withUplink.bottleneck, 'bandwidth');
    assert.equal(withUplink.rawSessions, 4);
    const uhdNoUplink = presetEquivalentSessions(flexible, {
      budget: noUplink,
      qualityTier: '2160p',
    });
    const uhdWithUplink = presetEquivalentSessions(flexible, {
      budget: withUplink,
      qualityTier: '2160p',
      includeBandwidth: true,
    });
    assert.ok(uhdWithUplink > uhdNoUplink);
    assert.ok(Math.abs(uhdWithUplink - 3.045) < 1e-2);
  });

  it('projects live load in equivalent units and reports preset min/max ranges', () => {
    const budget = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskFreeBytes: 56 * 1024 ** 3,
    });
    // Half the CPU raw pool used -> half of the raw sessions.
    assert.equal(
      capacityProjectedEquivalent(budget, {
        cpu: 1,
        memory: 0,
        cache: 0,
        bandwidth: 0,
      }),
      2
    );
    // Unconfigured bandwidth is ignored even if a value is present.
    assert.equal(
      capacityProjectedEquivalent(budget, {
        cpu: 1,
        memory: 0,
        cache: 0,
        bandwidth: 999,
      }),
      2
    );

    const flexible = {
      id: 'flex',
      name: 'Default',
      enabled: true,
      minResolution: '1080p',
      maxResolution: '2160p',
      hls: { profile: 'default' },
    };
    const fixed = {
      id: 'hd',
      name: 'Balanced',
      enabled: true,
      minResolution: '1080p',
      maxResolution: '1080p',
      hls: { profile: 'balanced' },
    };
    const impact = estimatePresetConfig([flexible, fixed], {
      budget,
      bandwidthConfigured: false,
    });
    assert.equal(impact.presets[0]!.quality, '1080p');
    assert.equal(impact.presets[0]!.qualityMax, '2160p');
    assert.ok(impact.presets[0]!.equivalentMax > impact.presets[0]!.equivalent);
    assert.equal(impact.presets[1]!.qualityMax, '1080p');
    assert.equal(
      impact.presets[1]!.equivalentMax,
      impact.presets[1]!.equivalent
    );
    assert.equal(impact.totalEquivalentMax > impact.totalEquivalent, true);
  });

  it('derives custom profile weights from its HLS controls', () => {
    const light = {
      hls: {
        profile: 'custom',
        custom: {
          backgroundReadRate: 1,
          prefetch: false,
          prefetchAhead: 1,
          background: false,
          cacheMb: 256,
        },
      },
    };
    const heavy = {
      hls: {
        profile: 'custom',
        custom: {
          backgroundReadRate: 4,
          prefetch: true,
          prefetchAhead: 4,
          background: true,
          cacheMb: 512,
        },
      },
    };
    assert.ok(
      presetEquivalentSessions(light) < presetEquivalentSessions(heavy)
    );
    const cost = capacityCostForPreset(heavy);
    assert.ok(cost.cpu > CAPACITY_REFERENCE_COST.cpu);
    assert.ok(cost.cache > CAPACITY_REFERENCE_COST.cache);
  });

  it('ignores foreground prefetch controls while the background worker is on', () => {
    const custom = (prefetch: boolean, prefetchAhead: number) => ({
      profile: 'custom',
      custom: { background: true, prefetch, prefetchAhead },
    });
    assert.deepEqual(
      capacityProfileWeights(custom(false, 1)),
      capacityProfileWeights(custom(true, 4))
    );
  });

  it('estimates a flexible 1080p-2160p preset at 1080p and only forces 4K from minResolution', () => {
    assert.equal(
      capacityQualityTier({ maxResolution: '2160p' }),
      '1080p',
      'allowing 4K alone does not make a preset 4K'
    );
    assert.equal(
      capacityQualityTier({
        minResolution: '1080p',
        maxResolution: '2160p',
      }),
      '1080p'
    );
    assert.equal(capacityQualityTier({ minResolution: '2160p' }), '2160p');
    assert.equal(capacityQualityTier({ maxResolution: '1440p' }), '1080p');
    assert.equal(
      capacityQualityTier({ minResolution: '1440p', maxResolution: '1440p' }),
      '1440p'
    );
    assert.equal(capacityQualityTier({ maxResolution: '1080p' }), '1080p');
    assert.equal(capacityQualityTierForHeight(2160), '2160p');
    assert.equal(capacityQualityTierForHeight(1440), '1440p');
    assert.equal(capacityQualityTierForHeight(1080), '1080p');
    assert.equal(capacityQualityTierForHeight(undefined), '1080p');

    const flexible = {
      hls: { profile: 'default' },
      minResolution: '1080p',
      maxResolution: '2160p',
    };
    assert.equal(
      presetEquivalentSessions(flexible),
      presetEquivalentSessions(defaultPreset)
    );
    assert.ok(presetEquivalentSessions(flexible) < 1.3);
    const forced4k = { ...flexible, minResolution: '2160p' };
    assert.ok(presetEquivalentSessions(forced4k) > 2);
    assert.ok(estimatePresetConfig([flexible]).presets[0]!.quality === '1080p');
    assert.ok(estimatePresetConfig([forced4k]).presets[0]!.quality === '2160p');
  });

  it('scales measured 4K playback using the actual quality tier', () => {
    const normalized = capacityCostForPreset(
      { hls: { profile: 'balanced' } },
      '1080p'
    );
    const uhd = capacityCostForPreset(
      { hls: { profile: 'balanced' } },
      '2160p'
    );
    assert.ok(uhd.cpu / normalized.cpu >= 2);
    assert.ok(uhd.cache / normalized.cache >= 2.5);
    assert.ok(uhd.bandwidth / normalized.bandwidth >= 2.8);
    assert.ok(
      presetEquivalentSessions(
        { hls: { profile: 'balanced' } },
        { qualityTier: '2160p' }
      ) > 2
    );
  });

  it('sums only visible presets and ignores bandwidth when it is not configured', () => {
    const presets = [
      balanced,
      eco,
      { ...fast, enabled: false },
      { ...defaultPreset, enabled: false },
    ];
    const noBandwidth = estimatePresetConfig(presets, {
      bandwidthConfigured: false,
    });
    assert.equal(noBandwidth.visibleCount, 2);
    assert.equal(
      noBandwidth.totalEquivalent,
      1 + presetEquivalentSessions(eco)
    );
    assert.equal(noBandwidth.presets[2]?.equivalent, 0);
    assert.equal(noBandwidth.presets[3]?.equivalent, 0);

    const withBandwidth = estimatePresetConfig(
      [fast, { ...balanced, enabled: false }],
      { bandwidthConfigured: true }
    );
    assert.equal(withBandwidth.visibleCount, 1);
    assert.equal(withBandwidth.totalEquivalent, presetEquivalentSessions(fast));
  });

  it('translates scenario costs into whole safe and raw screen counts', () => {
    const budget = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskFreeBytes: 56 * 1024 ** 3,
      uplinkMbps: null,
    });
    const hd = estimateScenarioCapacity(
      capacityCostForPreset({ hls: { profile: 'balanced' } }, '1080p'),
      budget,
      { includeBandwidth: false }
    );
    assert.ok(Math.abs(hd.weight - 1) < 1e-9);
    assert.equal(hd.rawScreens, 4);
    assert.equal(hd.safeScreens, 3);

    const uhd = estimateScenarioCapacity(
      capacityCostForPreset({ hls: { profile: 'balanced' } }, '2160p'),
      budget,
      { includeBandwidth: false }
    );
    assert.ok(Math.abs(uhd.weight - 2.2) < 1e-9);
    assert.equal(uhd.rawScreens, 1);
    assert.equal(uhd.safeScreens, 1);

    const uhdTightened = estimateScenarioCapacity(
      capacityCostForPreset({ hls: { profile: 'balanced' } }, '2160p'),
      budget,
      { includeBandwidth: false, safeLimit: 1 }
    );
    assert.equal(uhdTightened.rawScreens, 1);
    assert.equal(uhdTightened.safeScreens, 0);

    const eco = estimateScenarioCapacity(
      capacityCostForPreset({ hls: { profile: 'eco' } }, '1080p'),
      budget,
      { includeBandwidth: false }
    );
    assert.equal(eco.rawScreens, 5);
    assert.equal(eco.safeScreens, 3);
  });

  it('counts additional screens that still fit inside a limit for a mixed load', () => {
    const budget = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskFreeBytes: 56 * 1024 ** 3,
      uplinkMbps: null,
    });
    const hd = capacityCostForPreset(
      { hls: { profile: 'balanced' } },
      '1080p'
    );
    const uhd = capacityCostForPreset(
      { hls: { profile: 'balanced' } },
      '2160p'
    );
    const empty = { cpu: 0, memory: 0, cache: 0, bandwidth: 0 };
    assert.equal(
      estimateAdditionalScreens(hd, empty, budget, budget.safeSessions),
      3
    );
    assert.equal(
      estimateAdditionalScreens(uhd, empty, budget, budget.safeSessions),
      1
    );

    const oneHd = { ...empty, ...hd };
    assert.equal(
      estimateAdditionalScreens(hd, oneHd, budget, budget.safeSessions),
      2
    );
    assert.equal(
      estimateAdditionalScreens(uhd, oneHd, budget, budget.safeSessions),
      0
    );
    // At the raw ceiling, one 1080p play leaves room for one 4K play (3.2 of 4).
    assert.equal(
      estimateAdditionalScreens(uhd, oneHd, budget, budget.rawSessions),
      1
    );
    assert.equal(
      estimateAdditionalScreens(uhd, empty, budget, budget.rawSessions),
      1
    );
  });

  it('identifies which resource reaches its ceiling first for a simulated mix', () => {
    const cpuBound = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskFreeBytes: 56 * 1024 ** 3,
      uplinkMbps: null,
    });
    assert.equal(
      capacityBottleneckForLoad(
        { cpu: 1, memory: 0, cache: 0, bandwidth: 0 },
        cpuBound,
        { includeBandwidth: false }
      ),
      'cpu'
    );

    const netBound = computeCapacityBudget({
      cpuCores: 8,
      memoryTotalBytes: 32 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      uplinkMbps: 48,
    });
    assert.equal(netBound.bottleneck, 'bandwidth');
    assert.equal(
      capacityBottleneckForLoad(
        { cpu: 0.1, memory: 0, cache: 0, bandwidth: 30 },
        netBound,
        { includeBandwidth: true }
      ),
      'bandwidth'
    );
    assert.equal(
      capacityBottleneckForLoad(
        { cpu: 0.1, memory: 0, cache: 0, bandwidth: 30 },
        netBound,
        { includeBandwidth: false }
      ),
      'cpu'
    );
  });

  it('estimates staggered simultaneous screens (N steady + 1 startup burst)', () => {
    const budget = computeCapacityBudget({
      cpuCores: 2,
      memoryTotalBytes: 12 * 1024 ** 3,
      memoryBaselineBytes: 300 * 1024 ** 2,
      diskFreeBytes: 34 * 1024 ** 3,
      uplinkMbps: null,
    });
    const uhd = estimateStaggeredCapacity(defaultPreset, budget, {
      qualityTier: '2160p',
      includeBandwidth: false,
    });
    const hd = estimateStaggeredCapacity(defaultPreset, budget, {
      qualityTier: '1080p',
      includeBandwidth: false,
    });
    // N steady forecasts + one guard startup reserve (0.1 core scaled by
    // profile and quality) against the CPU safe/raw pools.
    assert.equal(uhd.safeScreens, 4);
    assert.equal(uhd.rawScreens, 6);
    assert.equal(uhd.bottleneck, 'cpu');
    assert.equal(hd.safeScreens, 10);
    assert.equal(hd.rawScreens, 14);

    // Configured uplink caps 4K by bandwidth when tighter than CPU.
    const netBudget = computeCapacityBudget({
      cpuCores: 8,
      memoryTotalBytes: 16 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      uplinkMbps: 60,
    });
    const netUhd = estimateStaggeredCapacity(defaultPreset, netBudget, {
      qualityTier: '2160p',
      includeBandwidth: true,
    });
    assert.equal(netUhd.safeScreens, 1);
    assert.equal(netUhd.rawScreens, 1);
    assert.equal(netUhd.bottleneck, 'bandwidth');

    // Optional hard cap clamps both safe and raw screens.
    const capped = estimateStaggeredCapacity(defaultPreset, budget, {
      qualityTier: '1080p',
      includeBandwidth: false,
      maxPlaybacks: 4,
    });
    assert.equal(capped.safeScreens, 4);
    assert.equal(capped.rawScreens, 4);
  });
});
