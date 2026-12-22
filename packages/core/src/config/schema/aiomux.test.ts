import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeSettings } from '../describe.js';
import { aiomuxSchema } from './aiomux.js';
import { runtimeSchemas } from '../index.js';

describe('aiomux runtime settings schema', () => {
  it('is registered as a runtime config section', () => {
    assert.ok(runtimeSchemas.aiomux);
    assert.equal(aiomuxSchema.guardEnabled.env, 'AIOMUX_GUARD_ENABLED');
    assert.equal(
      aiomuxSchema.reservePercent.env,
      'AIOMUX_CAPACITY_RESERVE_PERCENT'
    );
    assert.equal(aiomuxSchema.maxPlaybacks.env, 'AIOMUX_GUARD_MAX_PLAYBACKS');
    assert.equal(aiomuxSchema.uplinkMbps.env, 'AIOMUX_UPLINK_MBPS');
    assert.equal(aiomuxSchema.guardEnabled.default, false);
    assert.equal(aiomuxSchema.reservePercent.default, 25);
    assert.equal(aiomuxSchema.maxPlaybacks.default, 0);
    assert.equal(aiomuxSchema.uplinkMbps.default, 0);
    assert.equal(aiomuxSchema.guardEnabled.requiresRestart, false);
    assert.equal(aiomuxSchema.reservePercent.requiresRestart, false);
    assert.equal(aiomuxSchema.maxPlaybacks.requiresRestart, false);
    assert.equal(aiomuxSchema.uplinkMbps.requiresRestart, false);
  });

  it('accepts booleans and 1/0 env values for the guard flag', () => {
    const parse = aiomuxSchema.guardEnabled.schema;
    assert.equal(parse.parse(true), true);
    assert.equal(parse.parse(false), false);
    assert.equal(parse.parse(1), true);
    assert.equal(parse.parse(0), false);
    assert.equal(parse.parse('1'), true);
    assert.equal(parse.parse('0'), false);
    assert.equal(parse.parse('true'), true);
    assert.equal(parse.parse('false'), false);
    assert.equal(parse.parse('ON'), true);
    assert.equal(parse.parse('off'), false);
    assert.equal(parse.parse(''), false);
    assert.throws(() => parse.parse('maybe'));
    assert.throws(() => parse.parse(2));
  });

  it('validates reserve percent and max playbacks ranges', () => {
    const reserve = aiomuxSchema.reservePercent.schema;
    assert.equal(reserve.parse(25), 25);
    assert.equal(reserve.parse('40'), 40);
    assert.equal(reserve.parse(0), 0);
    assert.equal(reserve.parse(60), 60);
    assert.throws(() => reserve.parse(-1));
    assert.throws(() => reserve.parse(61));
    assert.throws(() => reserve.parse('abc'));

    const max = aiomuxSchema.maxPlaybacks.schema;
    assert.equal(max.parse(0), 0);
    assert.equal(max.parse(4), 4);
    assert.equal(max.parse('6'), 6);
    assert.throws(() => max.parse(-1));
    assert.throws(() => max.parse(65));
    assert.throws(() => max.parse(1.5));
    assert.throws(() => max.parse('two'));

    const uplink = aiomuxSchema.uplinkMbps.schema;
    assert.equal(uplink.parse(0), 0);
    assert.equal(uplink.parse(120), 120);
    assert.equal(uplink.parse('50.5'), 50.5);
    assert.throws(() => uplink.parse(-1));
    assert.throws(() => uplink.parse(100001));
    assert.throws(() => uplink.parse('fast'));
  });

  it('describes the settings for the dashboard renderer', () => {
    const hints = describeSettings();
    assert.equal(hints['aiomux.guardEnabled']?.kind, 'boolean');
    assert.equal(hints['aiomux.reservePercent']?.kind, 'number');
    assert.equal(hints['aiomux.reservePercent']?.min, 0);
    assert.equal(hints['aiomux.reservePercent']?.max, 60);
    assert.equal(hints['aiomux.maxPlaybacks']?.kind, 'number');
    assert.equal(hints['aiomux.maxPlaybacks']?.min, 0);
    assert.equal(hints['aiomux.maxPlaybacks']?.max, 64);
    assert.equal(hints['aiomux.uplinkMbps']?.kind, 'number');
    assert.equal(hints['aiomux.uplinkMbps']?.min, 0);
    assert.equal(hints['aiomux.uplinkMbps']?.max, 100000);
  });
});
