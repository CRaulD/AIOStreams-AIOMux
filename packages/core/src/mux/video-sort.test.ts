import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bestMuxVideo,
  isMergeVideoCandidate,
  probedResolutionBucket,
} from './index.js';
import { StreamMergeSchema, type ParsedStream, type UserData } from '../db/schemas.js';
import StreamSorter from '../streams/sorter.js';

function makeStream(overrides: Partial<ParsedStream>): ParsedStream {
  return {
    id: overrides.id ?? Math.random().toString(),
    type: overrides.type ?? 'http',
    url: overrides.url ?? 'https://example.com/file.mkv',
    addon: overrides.addon ?? {
      instanceId: 'test',
      preset: { id: 'test', type: 'test', options: {} },
      manifestUrl: 'https://example.com/manifest.json',
      enabled: true,
      name: 'Test',
      timeout: 30,
    },
    parsedFile: {
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: [],
      subtitles: [],
      ...(overrides.parsedFile ?? {}),
    },
    ...overrides,
  } as ParsedStream;
}

describe('AIOMux video sort order', () => {
  const prevBestOfBoth = process.env.STREAM_MERGE_BEST_OF_BOTH;
  before(() => {
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
  });
  after(() => {
    if (prevBestOfBoth === undefined) {
      delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    } else {
      process.env.STREAM_MERGE_BEST_OF_BOTH = prevBestOfBoth;
    }
  });

  it('parses legacy StreamMerge configs without sortMode or sortCriteria', () => {
    const parsed = StreamMergeSchema.parse({
      enabled: true,
      mode: 'hls',
      language: 'Portuguese',
      filters: {
        qualities: { required: [], excluded: [], preferred: [] },
        videoCodecs: { required: [], excluded: [], preferred: [] },
        visualTags: { required: [], excluded: [], preferred: [] },
        audioCodecs: { required: [], excluded: [], preferred: [] },
        audioChannels: { required: [], excluded: [], preferred: [] },
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.presets[0]?.sortMode, undefined);
    assert.equal(parsed.presets[0]?.sortCriteria, undefined);
  });

  it('mirrors sortMode and sortCriteria from first visible preset', () => {
    const parsed = StreamMergeSchema.parse({
      enabled: true,
      mode: 'hls',
      filters: {
        qualities: { required: [], excluded: [], preferred: [] },
        videoCodecs: { required: [], excluded: [], preferred: [] },
        visualTags: { required: [], excluded: [], preferred: [] },
        audioCodecs: { required: [], excluded: [], preferred: [] },
        audioChannels: { required: [], excluded: [], preferred: [] },
      },
      presets: [
        {
          id: 'p1',
          name: 'DV First',
          enabled: true,
          mode: 'hls',
          language: 'Portuguese',
          sortMode: 'custom',
          sortCriteria: [
            { key: 'visualTag', direction: 'desc' },
            { key: 'resolution', direction: 'desc' },
          ],
          filters: {
            qualities: { required: [], excluded: [], preferred: [] },
            videoCodecs: { required: [], excluded: [], preferred: [] },
            visualTags: { required: [], excluded: [], preferred: ['DV'] },
            audioCodecs: { required: [], excluded: [], preferred: [] },
            audioChannels: { required: [], excluded: [], preferred: [] },
          },
        },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed.sortMode, 'custom');
    assert.deepEqual(parsed.sortCriteria, [
      { key: 'visualTag', direction: 'desc' },
      { key: 'resolution', direction: 'desc' },
    ]);
  });

  it('ranks visualTag above resolution and streamExpressionScore/regexScore in custom mode', () => {
    const s4k = makeStream({
      id: '4k-plain',
      url: 'https://example.com/4k.mkv',
      parsedFile: { resolution: '2160p', quality: 'BluRay REMUX', visualTags: [], audioTags: [], audioChannels: [], languages: [], subtitles: [] },
      streamExpressionScore: 10,
      regexScore: 0,
    });
    const s1080Dv = makeStream({
      id: '1080p-dv',
      url: 'https://example.com/1080p-dv.mkv',
      parsedFile: { resolution: '1080p', quality: 'WEB-DL', visualTags: ['DV'], audioTags: [], audioChannels: [], languages: [], subtitles: [] },
      streamExpressionScore: 5,
      regexScore: 20,
    });
    const s1080Sel = makeStream({
      id: '1080p-sel',
      url: 'https://example.com/1080p-sel.mkv',
      parsedFile: { resolution: '1080p', quality: 'WEB-DL', visualTags: [], audioTags: [], audioChannels: [], languages: [], subtitles: [] },
      streamExpressionScore: 100,
      regexScore: 50,
    });

    const winnerDv = bestMuxVideo([s4k, s1080Dv, s1080Sel], {
      filters: {
        visualTags: { preferred: ['DV'] },
      },
      videoSort: {
        mode: 'custom',
        criteria: [
          { key: 'visualTag', direction: 'desc' },
          { key: 'resolution', direction: 'desc' },
        ],
      },
    });
    assert.equal(winnerDv?.id, '1080p-dv');

    const winnerSel = bestMuxVideo([s4k, s1080Dv, s1080Sel], {
      videoSort: {
        mode: 'custom',
        criteria: [
          { key: 'streamExpressionScore', direction: 'desc' },
          { key: 'resolution', direction: 'desc' },
        ],
      },
    });
    assert.equal(winnerSel?.id, '1080p-sel');

    const winnerRegex = bestMuxVideo([s4k, s1080Dv], {
      videoSort: {
        mode: 'custom',
        criteria: [{ key: 'regexScore', direction: 'desc' }],
      },
    });
    assert.equal(winnerRegex?.id, '1080p-dv');
  });

  it('ignores language and addon.pinPosition in global mode', () => {
    const pinnedDub = makeStream({
      id: 'pinned-dub-720',
      url: 'https://example.com/dub.mkv',
      addon: {
        instanceId: 'dub',
        preset: { id: 'dub', type: 'test', options: {} },
        manifestUrl: 'https://example.com/dub.json',
        enabled: true,
        name: 'Dub',
        timeout: 30,
        pinPosition: 'top',
      },
      parsedFile: {
        resolution: '720p',
        quality: 'WEB-DL',
        languages: ['Portuguese'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        subtitles: [],
      },
    });
    const orig4k = makeStream({
      id: 'orig-4k',
      url: 'https://example.com/4k.mkv',
      parsedFile: {
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        subtitles: [],
      },
    });
    const userData = {
      preferredLanguages: ['Portuguese'],
      sortCriteria: {
        global: [
          { key: 'language', direction: 'desc' },
          { key: 'resolution', direction: 'desc' },
        ],
      },
    } as unknown as UserData;

    const winner = bestMuxVideo([pinnedDub, orig4k], {
      videoSort: {
        mode: 'global',
        userData,
        mediaType: 'movie',
      },
    });
    assert.equal(winner?.id, 'orig-4k');
  });

  it('resolves movie/series/anime and cached split criteria properly', () => {
    const sorter = new StreamSorter({
      sortCriteria: {
        global: [{ key: 'cached', direction: 'desc' }, { key: 'resolution', direction: 'desc' }],
        cached: [{ key: 'seeders', direction: 'desc' }],
        uncached: [{ key: 'bitrate', direction: 'desc' }],
        movies: [{ key: 'bitrate', direction: 'desc' }],
        anime: [{ key: 'seadex', direction: 'desc' }],
      },
    } as unknown as UserData);

    assert.deepEqual(sorter.resolvePrimaryCriteria('series'), [
      { key: 'seeders', direction: 'desc' },
    ]);
    assert.deepEqual(sorter.resolvePrimaryCriteria('movie'), [
      { key: 'bitrate', direction: 'desc' },
    ]);
    assert.deepEqual(sorter.resolvePrimaryCriteria('anime'), [
      { key: 'seadex', direction: 'desc' },
    ]);

    const withoutUncached = new StreamSorter({
      sortCriteria: {
        global: [{ key: 'cached', direction: 'desc' }, { key: 'resolution', direction: 'desc' }],
        cached: [{ key: 'seeders', direction: 'desc' }],
      },
    } as unknown as UserData);
    assert.deepEqual(withoutUncached.resolvePrimaryCriteria('series'), [
      { key: 'cached', direction: 'desc' },
      { key: 'resolution', direction: 'desc' },
    ]);
  });

  it('normalizes ultrawide probed heights into standard resolution buckets', () => {
    assert.equal(probedResolutionBucket(1600, 3840), '2160p');
    assert.equal(probedResolutionBucket(800, 1920), '1080p');
    assert.equal(probedResolutionBucket(1080, 1920), '1080p');
    assert.equal(probedResolutionBucket(720, 1280), '720p');
    assert.equal(probedResolutionBucket(536, 1280), '720p');
    assert.equal(probedResolutionBucket(480), '480p');
  });

  it('preserves AIOMux default order when sortMode is aiomux or omitted', () => {
    const qualityPreferred = makeStream({
      id: '1080p-remux',
      url: 'https://example.com/1080p-remux.mkv',
      parsedFile: {
        resolution: '1080p',
        quality: 'BluRay REMUX',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: [],
        subtitles: [],
      },
    });
    const higherRes = makeStream({
      id: '2160p-web',
      url: 'https://example.com/2160p-web.mkv',
      parsedFile: {
        resolution: '2160p',
        quality: 'WEB-DL',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: [],
        subtitles: [],
      },
    });
    const filters = { qualities: { preferred: ['BluRay REMUX'] } };
    assert.equal(
      bestMuxVideo([higherRes, qualityPreferred], { filters })?.id,
      '1080p-remux'
    );
    assert.equal(
      bestMuxVideo([higherRes, qualityPreferred], {
        filters,
        videoSort: { mode: 'aiomux' },
      })?.id,
      '1080p-remux'
    );
  });

  it('requires language on enabled presets when AIOMux is enabled', () => {
    const emptyFilters = {
      qualities: { required: [], excluded: [], preferred: [] },
      videoCodecs: { required: [], excluded: [], preferred: [] },
      visualTags: { required: [], excluded: [], preferred: [] },
      audioCodecs: { required: [], excluded: [], preferred: [] },
      audioChannels: { required: [], excluded: [], preferred: [] },
    };

    const missingLang = StreamMergeSchema.safeParse({
      enabled: true,
      mode: 'hls',
      filters: emptyFilters,
      presets: [
        {
          id: 'p1',
          name: '4K HDR',
          enabled: true,
          mode: 'hls',
          filters: emptyFilters,
        },
      ],
    });
    assert.equal(missingLang.success, false);

    const disabledMerge = StreamMergeSchema.safeParse({
      enabled: false,
      mode: 'hls',
      filters: emptyFilters,
      presets: [
        {
          id: 'p1',
          name: '4K HDR',
          enabled: true,
          mode: 'hls',
          filters: emptyFilters,
        },
      ],
    });
    assert.equal(disabledMerge.success, true);

    const disabledPreset = StreamMergeSchema.safeParse({
      enabled: true,
      mode: 'hls',
      filters: emptyFilters,
      presets: [
        {
          id: 'p1',
          name: 'Draft',
          enabled: false,
          mode: 'hls',
          filters: emptyFilters,
        },
      ],
    });
    assert.equal(disabledPreset.success, true);

    const withLang = StreamMergeSchema.safeParse({
      enabled: true,
      mode: 'hls',
      filters: emptyFilters,
      presets: [
        {
          id: 'p1',
          name: '4K HDR',
          enabled: true,
          mode: 'hls',
          language: 'English',
          filters: emptyFilters,
        },
      ],
    });
    assert.equal(withLang.success, true);
  });

  it('prefers preferredResolutions order in both aiomux and custom modes', () => {
    const s2160 = makeStream({
      id: '2160p',
      url: 'https://example.com/2160p.mkv',
      parsedFile: {
        resolution: '2160p',
        quality: 'WEB-DL',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: [],
        subtitles: [],
      },
    });
    const s1080 = makeStream({
      id: '1080p',
      url: 'https://example.com/1080p.mkv',
      parsedFile: {
        resolution: '1080p',
        quality: 'WEB-DL',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: [],
        subtitles: [],
      },
    });

    assert.equal(
      bestMuxVideo([s2160, s1080], {
        preferredResolutions: ['1080p', '2160p'],
      })?.id,
      '1080p'
    );

    assert.equal(
      bestMuxVideo([s2160, s1080], {
        preferredResolutions: ['1080p', '2160p'],
        videoSort: {
          mode: 'custom',
          criteria: [{ key: 'resolution', direction: 'desc' }],
        },
      })?.id,
      '1080p'
    );
  });

  it('enforces maxSizeGb and maxBitrateMbps and fails open when unknown', () => {
    const bigFile = makeStream({
      id: 'big',
      url: 'https://example.com/big.mkv',
      size: 25e9,
      bitrate: 40e6,
    });
    const smallFile = makeStream({
      id: 'small',
      url: 'https://example.com/small.mkv',
      size: 8e9,
      bitrate: 12e6,
    });
    const unknownFile = makeStream({
      id: 'unknown',
      url: 'https://example.com/unknown.mkv',
    });

    assert.equal(isMergeVideoCandidate(bigFile, { maxSizeGb: 15 }), false);
    assert.equal(isMergeVideoCandidate(smallFile, { maxSizeGb: 15 }), true);
    assert.equal(isMergeVideoCandidate(unknownFile, { maxSizeGb: 15 }), true);

    assert.equal(isMergeVideoCandidate(bigFile, { maxBitrateMbps: 20 }), false);
    assert.equal(isMergeVideoCandidate(smallFile, { maxBitrateMbps: 20 }), true);
    assert.equal(
      isMergeVideoCandidate(unknownFile, { maxBitrateMbps: 20 }),
      true
    );

    assert.equal(bestMuxVideo([bigFile, smallFile], { maxSizeGb: 15 })?.id, 'small');
  });
});
