import { it } from 'node:test';
import assert from 'node:assert/strict';
import { MuxRegistry } from './index.js';

const TEN_MINUTES_MS = 10 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

it('keeps HLS sessions for six idle hours and renews them on get/touch', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const registry = new MuxRegistry();
  const id = registry.createPending(Promise.resolve(null), true);

  t.mock.timers.tick(TEN_MINUTES_MS + 1);
  assert.ok(registry.get(id), 'HLS must outlive the progressive mux TTL');

  t.mock.timers.tick(SIX_HOURS_MS - 1_000);
  registry.touch(id);
  t.mock.timers.tick(SIX_HOURS_MS - 1_000);
  assert.ok(registry.get(id), 'touch/get must restart the inactivity window');

  t.mock.timers.tick(SIX_HOURS_MS);
  assert.equal(registry.get(id), null, 'idle HLS sessions must still expire');
});

it('does not renew server/client sessions on get', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const registry = new MuxRegistry();
  const id = registry.createPending(Promise.resolve(null));

  t.mock.timers.tick(TEN_MINUTES_MS - 1);
  assert.ok(registry.get(id));
  t.mock.timers.tick(2);
  assert.equal(registry.get(id), null);
});
