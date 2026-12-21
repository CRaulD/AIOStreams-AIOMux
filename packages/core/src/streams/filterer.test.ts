import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import StreamFilterer from './filterer.js';
import type { ParsedStream, UserData } from '../db/schemas.js';
import type { ExtendedMetadata, StreamContext } from './context.js';

function makeStream(
  id: string,
  overrides: Partial<ParsedStream> = {}
): ParsedStream {
  return {
    id,
    type: 'http',
    url: `https://example.test/${id}.mkv`,
    filename: 'Test.Movie.2020.1080p.BluRay.REMUX.mkv',
    size: 1_000,
    addon: {
      instanceId: 'video',
      preset: { id: 'video', type: 'test', options: {} },
      manifestUrl: 'https://example.com/video/manifest.json',
      enabled: true,
      name: 'Video Addon',
      timeout: 60,
      formatPassthrough: true,
    },
    parsedFile: {
      title: 'Test Movie',
      year: '2020',
      resolution: '1080p',
      quality: 'BluRay REMUX',
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: ['Portuguese'],
    },
    ...overrides,
  };
}

function makeContext(metadata: ExtendedMetadata): StreamContext {
  return {
    type: 'movie',
    id: 'tt1234567',
    parsedId: null,
    isAnime: false,
    queryType: 'movie',
    getPermittedPatterns: async () => [],
    getMetadata: async () => metadata,
    getReleaseDates: async () => undefined,
    getEpisodeAirDate: async () => undefined,
    getEpisodeRuntime: async () => undefined,
    toExpressionContext: () => ({}),
  } as unknown as StreamContext;
}

function makeUserData(overrides: Partial<UserData> = {}): UserData {
  return {
    uuid: 'test-user',
    preferredLanguages: ['Portuguese'],
    requiredLanguages: ['Portuguese'],
    requiredQualities: ['BluRay REMUX'],
    titleMatching: { enabled: true },
    yearMatching: { enabled: true, strict: true },
    ...overrides,
  } as UserData;
}

describe('StreamFilterer structural donors', () => {
  it('collects globally rejected streams that still pass structural validation', async () => {
    const metadata = {
      title: 'Test Movie',
      titles: [{ title: 'Test Movie' }],
      year: 2020,
      releaseYears: [2020],
    } as ExtendedMetadata;
    const filterer = new StreamFilterer(makeUserData());

    const kept = makeStream('kept');
    const hiddenLanguage = makeStream('hidden-language', {
      parsedFile: {
        ...kept.parsedFile!,
        languages: ['English'],
      },
    });
    const hiddenQuality = makeStream('hidden-quality', {
      parsedFile: {
        ...kept.parsedFile!,
        quality: 'WEB-DL',
      },
    });
    const torrentOnly = makeStream('torrent-only', {
      url: undefined,
      torrent: { infoHash: 'ABC123' },
      parsedFile: {
        ...kept.parsedFile!,
        languages: ['English'],
      },
    });
    const wrongTitle = makeStream('wrong-title', {
      filename: 'Other.Movie.2020.1080p.mkv',
      parsedFile: {
        ...kept.parsedFile!,
        title: 'Other Movie',
        languages: ['English'],
      },
    });
    const wrongYear = makeStream('wrong-year', {
      filename: 'Test.Movie.2015.1080p.mkv',
      parsedFile: {
        ...kept.parsedFile!,
        year: '2015',
        languages: ['English'],
      },
    });
    const noUrl = makeStream('no-url', {
      url: undefined,
      parsedFile: { ...kept.parsedFile!, languages: ['English'] },
    });
    const noPreset = makeStream('no-preset', {
      addon: {
        ...kept.addon,
        preset: undefined as unknown as ParsedStream['addon']['preset'],
      },
      parsedFile: { ...kept.parsedFile!, languages: ['English'] },
    });

    let donors: ParsedStream[] = [];
    const result = await filterer.filter(
      [
        kept,
        hiddenLanguage,
        hiddenQuality,
        torrentOnly,
        wrongTitle,
        wrongYear,
        noUrl,
        noPreset,
      ],
      makeContext(metadata),
      { onStructuralDonors: (collected) => (donors = collected) }
    );

    assert.deepEqual(
      result.map((stream) => stream.id),
      ['kept']
    );
    assert.deepEqual(
      donors.map((stream) => stream.id).sort(),
      ['hidden-language', 'hidden-quality', 'torrent-only']
    );
  });

  it('does not invoke the donor callback when no hidden stream qualifies', async () => {
    const metadata = {
      title: 'Test Movie',
      titles: [{ title: 'Test Movie' }],
      year: 2020,
      releaseYears: [2020],
    } as ExtendedMetadata;
    const filterer = new StreamFilterer(makeUserData());
    const kept = makeStream('kept');
    const wrongYear = makeStream('wrong-year', {
      filename: 'Test.Movie.2015.1080p.mkv',
      parsedFile: {
        ...kept.parsedFile!,
        year: '2015',
        languages: ['English'],
      },
    });

    let called = false;
    const result = await filterer.filter([kept, wrongYear], makeContext(metadata), {
      onStructuralDonors: () => {
        called = true;
      },
    });

    assert.deepEqual(
      result.map((stream) => stream.id),
      ['kept']
    );
    assert.equal(called, false);
  });
});
