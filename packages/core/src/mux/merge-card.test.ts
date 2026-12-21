import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ParsedStream, UserData } from '../db/schemas.js';
import {
  buildClientMergeStream,
  buildServerOrHlsMergeStream,
} from './inject.js';
import {
  formatStreamForDisplay,
  mergeDisplayStream,
  type MergeFormatterLike,
} from './merge-card.js';
import { createFormatter } from '../formatters/index.js';
import type { MuxPair } from './index.js';

function makeStream(overrides: Partial<ParsedStream>): ParsedStream {
  return {
    id: Math.random().toString(),
    type: 'http',
    url: 'https://example.com/file.mkv',
    filename: 'Movie.2160p.mkv',
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: ['English'],
      resolution: '2160p',
      quality: 'WEB-DL',
    },
    addon: {
      instanceId: 'test',
      preset: { id: 'test', type: 'test', options: {} },
      manifestUrl: 'https://example.com/manifest.json',
      enabled: true,
      name: 'Test',
      timeout: 60,
    },
    ...overrides,
  } as ParsedStream;
}

function makePair(): MuxPair {
  const video = makeStream({
    id: 'video',
    filename: 'Movie.1080p.BluRay.REMUX.mkv',
    addon: {
      instanceId: '27a',
      preset: { id: '27a', type: 'comet', options: {} },
      manifestUrl: 'https://comet.example/manifest.json',
      enabled: true,
      name: 'Comet | ElfHosted',
      timeout: 60,
    },
    service: { id: 'torbox', cached: true },
    parsedFile: {
      audioChannels: ['5.1'],
      visualTags: ['DV', 'HDR'],
      audioTags: ['DD+', 'Atmos'],
      languages: ['English'],
      resolution: '1080p',
      quality: 'BluRay REMUX',
    },
  });
  const audio = makeStream({
    id: 'audio',
    filename: 'Movie.DUAL.Dublado.mkv',
    addon: {
      instanceId: '96b',
      preset: { id: '96b', type: 'custom', options: {} },
      manifestUrl: 'https://cine.example/manifest.json',
      enabled: true,
      name: 'Sessão Fechada',
      timeout: 60,
    },
    service: { id: 'torbox', cached: true },
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: ['Portuguese (Brazil)'],
    },
  });
  return {
    video,
    audio,
    audioTrackIndex: 1,
    audioLanguage: 'Portuguese (Brazil)',
    audioTrack: {
      codec: 'eac3',
      profile: null,
      channels: 6,
      channelLayout: '5.1',
      channelLabel: '5.1',
      bitrate: 768000,
      atmos: false,
      default: true,
      forced: false,
      commentary: false,
      copyCompatible: true,
    },
  };
}

function withBestOfBoth<T>(value: string | undefined, fn: () => Promise<T> | T) {
  return async () => {
    const previous = process.env.STREAM_MERGE_BEST_OF_BOTH;
    if (value === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = value;
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = previous;
    }
  };
}

describe('merge card formatter integration', () => {
  it(
    'keeps legacy passthrough untouched when the flag is off',
    withBestOfBoth(undefined, async () => {
      const merged = buildClientMergeStream(makePair(), 'Portuguese (Brazil)');
      assert.equal(merged.addon.formatPassthrough, true);
      assert.equal(merged.streamMergeOrigin?.audio?.codec, 'EAC3');
      let called = false;
      const formatter: MergeFormatterLike = {
        format: async () => {
          called = true;
          return { name: 'nope', description: 'nope' };
        },
      };
      const out = await formatStreamForDisplay(merged, formatter);
      assert.equal(called, false);
      assert.equal(out.name, 'AIOMux (client)');
      assert.ok(out.description.includes('Movie.1080p.BluRay.REMUX.mkv'));
      assert.ok(out.description.includes('Movie.DUAL.Dublado.mkv'));
      assert.ok(!out.description.includes('🎬'));
      assert.ok(!out.description.includes('🔊'));
    })
  );

  it(
    'best-of-both merge card renders with the configured Formatter plus origin lines',
    withBestOfBoth('1', async () => {
      const merged = buildClientMergeStream(makePair(), 'Portuguese (Brazil)');
      assert.equal(merged.addon.formatPassthrough, false);
      assert.equal(merged.streamMergeOrigin?.video?.serviceId, 'torbox');
      assert.equal(merged.streamMergeOrigin?.audio?.codec, 'EAC3');
      assert.equal(merged.streamMergeOrigin?.audio?.summary, 'EAC3 5.1');

      const userData = { formatter: { id: 'gdrive' } } as unknown as UserData;
      const formatter = createFormatter({
        userData,
        addonName: 'AIOStreams',
      });
      const out = await formatStreamForDisplay(merged, formatter);
      assert.ok(out.name.includes('AIOMux'));
      assert.ok(out.name.includes('1080p'));
      assert.ok(
        out.description.includes(
          '🎬 Vídeo [Comet | ElfHosted / torbox: Movie.1080p.BluRay.REMUX.mkv]'
        )
      );
      assert.ok(
        out.description.includes(
          '🔊 Áudio Portuguese (Brazil) · EAC3 5.1 [Sessão Fechada / torbox: Movie.DUAL.Dublado.mkv]'
        )
      );
      // Formatter body shows the confirmed donor audio, not the video's tags.
      assert.ok(out.description.includes('EAC3'));
      assert.ok(!out.description.includes('Atmos'));
    })
  );

  it('passes only display metadata to the Formatter and never mutates the stream', withBestOfBoth('1', async () => {
    const merged = buildServerOrHlsMergeStream(
      makePair().video,
      'session-1',
      'https://aiomux.test',
      'Portuguese (Brazil)',
      'hls',
      false,
      makePair().audio,
      makePair().audioTrack
    );
    assert.equal(merged.addon.formatPassthrough, false);
    const display = mergeDisplayStream(merged);
    assert.deepEqual(display.parsedFile?.audioTags, ['EAC3']);
    assert.deepEqual(display.parsedFile?.audioChannels, ['5.1']);
    assert.deepEqual(display.parsedFile?.languages, ['Portuguese (Brazil)']);
    assert.equal(display.parsedFile?.quality, 'BluRay REMUX');
    assert.deepEqual(display.parsedFile?.visualTags, ['DV', 'HDR']);
    // The real stream keeps the video metadata used for sorting.
    assert.deepEqual(merged.parsedFile?.audioTags, ['DD+', 'Atmos']);
  }));

  it('exposes merge.* fields to custom Formatter templates without duplicating origins', withBestOfBoth('1', async () => {
    const merged = buildClientMergeStream(makePair(), 'Portuguese (Brazil)');
    const userData = {
      formatter: {
        id: 'custom',
        definitions: {
          custom: {
            name: '{addon.name} {stream.resolution}',
            description:
              'V: {merge.videoOrigin}\nA: {merge.audioOrigin} {merge.audioLanguage} {merge.audioTrack} {merge.audioCodec}',
          },
        },
      },
    } as unknown as UserData;
    const formatter = createFormatter({ userData, addonName: 'AIOStreams' });
    const out = await formatStreamForDisplay(merged, formatter);
    assert.equal(out.name.trim(), 'AIOMux 1080p');
    assert.ok(
      out.description.includes(
        'V: Comet | ElfHosted / torbox: Movie.1080p.BluRay.REMUX.mkv'
      )
    );
    assert.ok(
      out.description.includes(
        'A: Sessão Fechada / torbox: Movie.DUAL.Dublado.mkv Portuguese (Brazil) EAC3 5.1 EAC3'
      )
    );
    assert.ok(!out.description.includes('🎬'));
    assert.ok(!out.description.includes('🔊'));
  }));

  it('keeps legacy pending cards unchanged when the flag is off', withBestOfBoth(undefined, async () => {
    const pending = buildServerOrHlsMergeStream(
      makePair().video,
      'session-2',
      'https://aiomux.test',
      'Portuguese (Brazil)',
      'hls',
      false
    );
    assert.equal(pending.addon.formatPassthrough, true);
    assert.ok(pending.originalDescription?.includes('AIOMux pending'));
    const out = await formatStreamForDisplay(pending, {
      format: async () => {
        throw new Error('formatter must not run for legacy passthrough');
      },
    });
    assert.ok(out.description.includes('AIOMux pending'));
    assert.ok(!out.description.includes('⏳'));
  }));
});
