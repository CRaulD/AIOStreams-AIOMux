import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { UserDataSchema, type StatusResponse } from './schemas.js';
import { FORMATTERS } from '../utils/constants.js';

const BASE = {
  sortCriteria: { global: [] },
  formatter: { id: FORMATTERS[0] },
  presets: [
    { type: 'torrentio', instanceId: 'test', enabled: true, options: {} },
  ],
};

describe('UserDataSchema streamMerge', () => {
  it('defaults enabled to false when streamMerge is present', () => {
    const parsed = UserDataSchema.parse({ ...BASE, streamMerge: {} });
    assert.equal(parsed.streamMerge?.enabled, false);
    assert.equal(parsed.streamMerge?.language, undefined);
  });

  it('defaults mode to server', () => {
    const parsed = UserDataSchema.parse({ ...BASE, streamMerge: {} });
    assert.equal(parsed.streamMerge?.mode, 'server');
  });

  it('accepts client mode', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: { mode: 'client' },
    });
    assert.equal(parsed.streamMerge?.mode, 'client');
  });

  it('rejects an invalid mode', () => {
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: { mode: 'invalid' },
      })
    );
  });

  it('accepts an optional language', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: { enabled: true, language: 'Portuguese' },
    });
    assert.equal(parsed.streamMerge?.enabled, true);
    assert.equal(parsed.streamMerge?.language, 'Portuguese');
  });

  it('rejects an invalid language', () => {
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: { enabled: true, language: 'xx' },
      }),
    );
  });

  it('leaves streamMerge undefined when absent', () => {
    const parsed = UserDataSchema.parse(BASE);
    assert.equal(parsed.streamMerge, undefined);
  });
});

describe('StatusResponse streamMerge', () => {
  it('exposes only the availability boolean', () => {
    const status = {
      version: '0',
      tag: 't',
      channel: 'dev',
      commit: 'c',
      buildTime: 'b',
      commitTime: 'ct',
      users: null,
      settings: {
        addonName: 'a',
        streamMerge: { available: true },
      },
    } satisfies StatusResponse;
    assert.deepEqual(Object.keys(status.settings.streamMerge), ['available']);
  });
});
