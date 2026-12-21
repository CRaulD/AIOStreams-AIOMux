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

  it('defaults mode to server and the independent pool on', () => {
    const parsed = UserDataSchema.parse({ ...BASE, streamMerge: {} });
    assert.equal(parsed.streamMerge?.mode, 'server');
    assert.equal(parsed.streamMerge?.independentPool, true);
  });

  it('accepts independentPool false without clearing saved filters', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: {
        independentPool: false,
        minResolution: '1080p',
        filters: { qualities: { required: ['BluRay REMUX'] } },
      },
    });
    assert.equal(parsed.streamMerge?.independentPool, false);
    assert.equal(parsed.streamMerge?.minResolution, '1080p');
    assert.deepEqual(parsed.streamMerge?.filters?.qualities?.required, [
      'BluRay REMUX',
    ]);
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

  it('applies neutral defaults to a legacy streamMerge config', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: { enabled: true },
    });
    const merge = parsed.streamMerge;
    assert.equal(merge?.onlyMerged, false);
    assert.equal(merge?.minResolution, undefined);
    assert.equal(merge?.maxResolution, undefined);
    assert.equal(merge?.videoAddons, undefined);
    assert.equal(merge?.audioAddons, undefined);
    assert.equal(merge?.streamTypes, undefined);
    assert.deepEqual(merge?.filters, {
      qualities: { required: [], excluded: [], preferred: [] },
      videoCodecs: { required: [], excluded: [], preferred: [] },
      visualTags: { required: [], excluded: [], preferred: [] },
      audioCodecs: { required: [], excluded: [], preferred: [] },
      audioChannels: { required: [], excluded: [], preferred: [] },
    });
  });

  it('accepts onlyMerged', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: { onlyMerged: true },
    });
    assert.equal(parsed.streamMerge?.onlyMerged, true);
  });

  it('round-trips a full streamMerge config', () => {
    const streamMerge = {
      enabled: true,
      mode: 'hls',
      language: 'Portuguese',
      pinToTop: true,
      trustedAudioAddons: ['trusted-addon'],
      onlyMerged: true,
      independentPool: true,
      minResolution: '1080p',
      maxResolution: '2160p',
      videoAddons: ['video-addon'],
      audioAddons: ['audio-addon'],
      streamTypes: ['http', 'debrid'],
      filters: {
        qualities: {
          required: ['BluRay'],
          excluded: ['CAM'],
          preferred: ['WEB-DL'],
        },
        videoCodecs: {
          required: ['HEVC'],
          excluded: ['XviD'],
          preferred: ['AV1'],
        },
        visualTags: {
          required: ['HDR'],
          excluded: ['3D'],
          preferred: ['DV'],
        },
        audioCodecs: {
          required: ['Atmos'],
          excluded: ['DD'],
          preferred: ['DTS-HD MA'],
        },
        audioChannels: {
          required: ['7.1'],
          excluded: ['2.0'],
          preferred: ['5.1'],
        },
      },
    };
    const parsed = UserDataSchema.parse({ ...BASE, streamMerge });
    assert.deepEqual(parsed.streamMerge, streamMerge);
  });

  it('defaults missing filter buckets to empty lists', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: {
        filters: { audioCodecs: { required: ['Atmos'] } },
      },
    });
    assert.deepEqual(parsed.streamMerge?.filters?.audioCodecs, {
      required: ['Atmos'],
      excluded: [],
      preferred: [],
    });
    assert.deepEqual(parsed.streamMerge?.filters?.qualities, {
      required: [],
      excluded: [],
      preferred: [],
    });
  });

  it('rejects an invalid resolution', () => {
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: { minResolution: '4320p' },
      }),
    );
  });

  it('rejects a filter value outside its enum', () => {
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: {
          filters: { qualities: { required: ['NotAQuality'] } },
        },
      }),
    );
  });

  it('rejects an invalid stream type', () => {
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: { streamTypes: ['not-a-stream-type'] },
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
