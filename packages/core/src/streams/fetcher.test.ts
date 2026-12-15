import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAddonFetchQuarantined,
  recordAddonFetchFailure,
  recordAddonFetchSuccess,
  resetAddonFetchQuarantine,
} from './fetcher.js';

describe('addon stream fetcher quarantine', () => {
  beforeEach(() => resetAddonFetchQuarantine());

  it('quarantines an addon after 2 transient failures and auto-recovers after TTL or success', () => {
    const url = 'https://flaky.addon.test/manifest.json';
    const t0 = 1_000_000;

    // 1st timeout does not quarantine yet.
    assert.equal(
      recordAddonFetchFailure(url, 'Flaky', 'timeout', 'aborted due to timeout', t0),
      false
    );
    assert.equal(isAddonFetchQuarantined(url, t0 + 100), false);

    // 2nd consecutive 502 triggers 60s quarantine.
    assert.equal(
      recordAddonFetchFailure(url, 'Flaky', 'upstream_5xx', '502 - Bad Gateway', t0 + 500),
      true
    );
    assert.equal(isAddonFetchQuarantined(url, t0 + 30_000), true);

    // Auto-recovers after 60s cooldown.
    assert.equal(isAddonFetchQuarantined(url, t0 + 61_000), false);

    // Success clears history completely so a single failure won't immediately re-quarantine.
    recordAddonFetchSuccess(url);
    assert.equal(
      recordAddonFetchFailure(url, 'Flaky', 'timeout', 'timeout', t0 + 62_000),
      false
    );
    assert.equal(isAddonFetchQuarantined(url, t0 + 62_500), false);
  });

  it('ignores non-transient errors (e.g. 404/validation)', () => {
    const url = 'https://notfound.addon.test/manifest.json';
    assert.equal(
      recordAddonFetchFailure(url, 'NotFound', 'upstream_4xx', '404 Not Found', 1000),
      false
    );
    assert.equal(
      recordAddonFetchFailure(url, 'NotFound', 'upstream_4xx', '404 Not Found', 2000),
      false
    );
    assert.equal(isAddonFetchQuarantined(url, 2500), false);
  });
});
