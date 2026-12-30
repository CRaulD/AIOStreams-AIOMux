import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; config.ts and the services import each other.
import '../index.js';
import { UserDataSchema, type StatusResponse } from './schemas.js';
import { FORMATTERS } from '../utils/constants.js';
import { STREAM_MERGE_HLS_CUSTOM_DEFAULTS } from '../utils/stream-merge-hls.js';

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

  it('drops a legacy independentPool field without clearing saved filters', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: {
        independentPool: false,
        minResolution: '1080p',
        filters: { qualities: { required: ['BluRay REMUX'] } },
      },
    });
    assert.equal(
      'independentPool' in (parsed.streamMerge ?? {}),
      false,
      'the pool is no longer configurable per user'
    );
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
      streamMerge: { enabled: true, language: 'Portuguese' },
    });
    const merge = parsed.streamMerge;
    assert.equal(merge?.onlyMerged, false);
    assert.equal(merge?.selfAudioDelivery, 'hls');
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
      selfAudioDelivery: 'direct',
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
    assert.deepEqual(parsed.streamMerge, {
      ...streamMerge,
      presets: [
        {
          id: 'default',
          name: 'Default',
          enabled: true,
          mode: 'hls',
          language: 'Portuguese',
          trustedAudioAddons: ['trusted-addon'],
          minResolution: '1080p',
          maxResolution: '2160p',
          videoAddons: ['video-addon'],
          audioAddons: ['audio-addon'],
          streamTypes: ['http', 'debrid'],
          filters: streamMerge.filters,
          hls: {
            profile: 'default',
            custom: { ...STREAM_MERGE_HLS_CUSTOM_DEFAULTS },
          },
        },
      ],
    });
  });

  it('keeps every legacy field inside the migrated default preset', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: {
        enabled: true,
        mode: 'hls',
        language: 'Portuguese (Brazil)',
        pinToTop: true,
        minResolution: '1080p',
        maxResolution: '2160p',
        videoAddons: ['video-a'],
        audioAddons: ['audio-a'],
        streamTypes: ['debrid', 'http'],
      },
    });
    assert.equal(parsed.streamMerge?.presets.length, 1);
    const preset = parsed.streamMerge?.presets[0];
    assert.equal(preset?.id, 'default');
    assert.equal(preset?.enabled, true);
    assert.equal(preset?.mode, 'hls');
    assert.equal(preset?.language, 'Portuguese (Brazil)');
    assert.deepEqual(preset?.videoAddons, ['video-a']);
    assert.deepEqual(preset?.audioAddons, ['audio-a']);
    assert.deepEqual(preset?.streamTypes, ['debrid', 'http']);
    assert.equal(preset?.minResolution, '1080p');
    assert.equal(preset?.maxResolution, '2160p');
    assert.equal(preset?.hls.profile, 'default');
    assert.equal(parsed.streamMerge?.pinToTop, true);
  });

  it('accepts multiple presets and mirrors the first enabled one', () => {
    const parsed = UserDataSchema.parse({
      ...BASE,
      streamMerge: {
        enabled: true,
        pinToTop: true,
        onlyMerged: false,
        // Stale legacy mirror values must be replaced by the first enabled preset.
        mode: 'client',
        language: 'English',
        minResolution: '720p',
        presets: [
          {
            id: 'hidden-first',
            name: 'Hidden',
            enabled: false,
            mode: 'hls',
            language: 'English',
            minResolution: '720p',
            filters: {},
            hls: { profile: 'eco' },
          },
          {
            id: 'full-hd',
            name: 'Full HD',
            enabled: true,
            mode: 'server',
            language: 'Portuguese (Brazil)',
            minResolution: '1080p',
            maxResolution: '2160p',
            videoAddons: ['v1'],
            filters: { qualities: { required: ['BluRay REMUX'] } },
            hls: { profile: 'balanced' },
          },
          {
            id: 'four-k',
            name: '4K',
            enabled: true,
            mode: 'hls',
            language: 'Portuguese',
            minResolution: '2160p',
            filters: {},
            hls: {
              profile: 'custom',
              custom: { syncWaitSec: 9, cacheMb: 512, prefetch: false },
            },
          },
        ],
      },
    });
    const merge = parsed.streamMerge;
    assert.equal(merge?.presets.length, 3);
    assert.equal(merge?.mode, 'server');
    assert.equal(merge?.language, 'Portuguese (Brazil)');
    assert.equal(merge?.minResolution, '1080p');
    assert.equal(merge?.maxResolution, '2160p');
    assert.deepEqual(merge?.videoAddons, ['v1']);
    assert.deepEqual(merge?.filters.qualities?.required, ['BluRay REMUX']);
    const custom = merge?.presets[2]?.hls.custom;
    assert.equal(custom?.syncWaitSec, 9);
    assert.equal(custom?.cacheMb, 512);
    assert.equal(custom?.prefetch, false);
    // Unspecified custom values keep their defaults.
    assert.equal(custom?.prefetchAhead, 2);
    assert.equal(custom?.backgroundSeconds, 180);
    assert.equal(merge?.presets[0]?.hls.custom.syncWaitSec, 12);
  });

  it('rejects invalid preset collections and HLS custom values', () => {
    const preset = (id: string, enabled = true) => ({
      id,
      name: id,
      enabled,
      mode: 'server',
      filters: {},
      hls: { profile: 'default' },
    });
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: { presets: [] },
      })
    );
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: {
          presets: ['1', '2', '3', '4', '5', '6'].map((id) => preset(id)),
        },
      })
    );
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: { presets: [preset('same'), preset('same')] },
      })
    );
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: {
          presets: [preset('a'), preset('b'), preset('c'), preset('d')],
        },
      })
    );
    // Five saved presets are accepted as long as at most three are shown.
    const saved = UserDataSchema.parse({
      ...BASE,
      streamMerge: {
        presets: [
          preset('a'),
          preset('b'),
          preset('c'),
          preset('d', false),
          preset('e', false),
        ],
      },
    });
    assert.equal(saved.streamMerge?.presets.length, 5);
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: {
          presets: [
            {
              ...preset('a'),
              hls: { profile: 'custom', custom: { syncWaitSec: 15 } },
            },
          ],
        },
      })
    );
    assert.throws(() =>
      UserDataSchema.parse({
        ...BASE,
        streamMerge: {
          presets: [
            {
              ...preset('a'),
              hls: { profile: 'custom', custom: { cacheMb: 128 } },
            },
          ],
        },
      })
    );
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
