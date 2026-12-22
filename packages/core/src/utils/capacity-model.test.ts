import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPACITY_REFERENCE_COST,
  capacityCostForPreset,
  capacityQualityTier,
  capacityQualityTierForHeight,
  computeCapacityBudget,
  estimatePresetConfig,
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
    assert.ok(fastEq >= 1.5 && fastEq <= 1.7);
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
});
