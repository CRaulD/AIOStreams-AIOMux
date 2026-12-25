import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { applyMigrations, validateOption, type Option } from './config.js';
import { encryptString } from './crypto.js';

// getEnvironmentServiceDetails() hands DEFAULT_SERVICE_CREDENTIALS and
// FORCED_SERVICE_CREDENTIALS values to the config encrypted, whatever the
// credential's type.
const encrypted = (value: string) => encryptString(value).data!;
const url = 'http://altmount:8080';

const option = (type: 'string' | 'password' | 'url', extra = {}): Option =>
  ({ id: 'url', name: 'URL', type, required: true, ...extra }) as Option;

describe('validateOption', () => {
  for (const type of ['string', 'password', 'url'] as const) {
    it(`decrypts an encrypted default in a ${type} option`, () => {
      assert.equal(validateOption(option(type), encrypted(url), true), url);
    });

    it(`decrypts an encrypted forced value in a ${type} option`, () => {
      const forced = option(type, { forced: encrypted(url) });
      assert.equal(validateOption(forced, 'http://other', true), url);
    });

    it(`keeps a ${type} value encrypted when not asked to decrypt`, () => {
      const value = encrypted(url);
      assert.equal(validateOption(option(type), value, false), value);
    });
  }

  it('leaves plain values alone', () => {
    assert.equal(validateOption(option('string'), url, true), url);
  });

  it('rejects an encrypted value it cannot decrypt', () => {
    const wrongKey = encryptString(url, Buffer.alloc(32, 1)).data!;
    assert.throws(() => validateOption(option('string'), wrongKey, true));
  });
});

describe('applyMigrations AIOMux presets', () => {
  it('migrates legacy streamMerge settings into a Default preset', () => {
    const config: any = {
      streamMerge: {
        enabled: true,
        pinToTop: true,
        onlyMerged: false,
        mode: 'server',
        language: 'Portuguese (Brazil)',
        minResolution: '1080p',
        maxResolution: '2160p',
        streamTypes: ['debrid', 'http'],
        videoAddons: ['27a'],
        audioAddons: ['b81'],
        filters: { qualities: { required: ['BluRay REMUX'] } },
      },
    };
    applyMigrations(config);
    assert.equal(config.streamMerge.presets.length, 1);
    const preset = config.streamMerge.presets[0];
    assert.equal(preset.id, 'default');
    assert.equal(preset.name, 'Default');
    assert.equal(preset.enabled, true);
    assert.equal(preset.mode, 'hls');
    assert.equal(preset.language, 'Portuguese (Brazil)');
    assert.equal(preset.minResolution, '1080p');
    assert.equal(preset.maxResolution, '2160p');
    assert.deepEqual(preset.streamTypes, ['debrid', 'http']);
    assert.deepEqual(preset.videoAddons, ['27a']);
    assert.deepEqual(preset.audioAddons, ['b81']);
    assert.deepEqual(preset.filters.qualities.required, ['BluRay REMUX']);
    assert.equal(preset.hls.profile, 'default');
    // The legacy top-level fields stay in place for the legacy code paths.
    assert.equal(config.streamMerge.mode, 'hls');
    assert.equal(config.streamMerge.language, 'Portuguese (Brazil)');
    assert.deepEqual(config.streamMerge.videoAddons, ['27a']);
  });

  it('fills an empty presets list and upgrades legacy server mode while preserving client mode', () => {
    const empty: any = {
      streamMerge: { enabled: true, mode: 'client', presets: [] },
    };
    applyMigrations(empty);
    assert.equal(empty.streamMerge.presets.length, 1);
    assert.equal(empty.streamMerge.presets[0].mode, 'hls');
    assert.equal(empty.streamMerge.mode, 'client');

    const existing: any = {
      streamMerge: {
        enabled: true,
        mode: 'server',
        presets: [
          { id: 'a', name: 'A', enabled: true, mode: 'client' },
          { id: 'b', name: 'B', enabled: false, mode: 'server' },
        ],
      },
    };
    applyMigrations(existing);
    assert.equal(existing.streamMerge.presets[0].mode, 'client');
    assert.equal(existing.streamMerge.presets[1].mode, 'hls');
    assert.equal(existing.streamMerge.mode, 'hls');
  });
});
