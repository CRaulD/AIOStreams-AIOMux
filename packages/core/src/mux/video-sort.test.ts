import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  bestMuxVideo,
  isMergeVideoCandidate,
  muxProbe,
  probedResolutionBucket,
  resetMuxProbeState,
  selectMuxPairAsync,
} from './index.js';
import { StreamMergeSchema, type ParsedStream, type UserData } from '../db/schemas.js';
import StreamSorter from '../streams/sorter.js';
import { migrateStreamMergePresets } from '../utils/stream-merge-hls.js';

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

  it('re-ranks post-probe with real size and ultrawide resolution in custom mode', async (t) => {
    const prevConc = process.env.AIOMUX_PROBE_CONCURRENCY;
    process.env.AIOMUX_PROBE_CONCURRENCY = '3';
    t.after(() => {
      if (prevConc === undefined) delete process.env.AIOMUX_PROBE_CONCURRENCY;
      else process.env.AIOMUX_PROBE_CONCURRENCY = prevConc;
    });
    resetMuxProbeState();
    const urlA = 'https://postprobe-sort.test/a.mkv';
    const urlB = 'https://postprobe-sort.test/b.mkv';
    const audioUrl = 'https://postprobe-sort.test/audio.mkv';

    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: url === urlA ? 2e9 : url === urlB ? 12e9 : 5e8,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url) => {
      if (url === urlA) {
        return {
          chapters: false,
          duration: 3600,
          tracks: [{ type: 'video', index: 0, width: 3840, height: 1600 }],
        };
      }
      if (url === urlB) {
        return {
          chapters: false,
          duration: 3600,
          tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
        };
      }
      return {
        chapters: false,
        duration: 3600,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'aac',
            channels: 2,
          },
        ],
      };
    });

    const streamA = makeStream({
      id: 'a',
      url: urlA,
      filename: 'Movie.2160p.A.mkv',
      size: 80e9, // season-pack size metadata (should be overridden by real 2e9)
      parsedFile: {
        resolution: '2160p',
        quality: 'WEB-DL',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: ['English'],
        subtitles: [],
      },
    });
    const streamB = makeStream({
      id: 'b',
      url: urlB,
      filename: 'Movie.2160p.B.mkv',
      size: 10e9,
      parsedFile: {
        resolution: '2160p',
        quality: 'WEB-DL',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: ['English'],
        subtitles: [],
      },
    });
    const audio = makeStream({
      id: 'audio-pt',
      url: audioUrl,
      filename: 'Movie.PT.mkv',
      parsedFile: {
        resolution: '1080p',
        languages: ['Portuguese'],
        visualTags: [],
        audioTags: ['AAC'],
        audioChannels: ['2.0'],
        subtitles: [],
      },
    });

    const sizePair = await selectMuxPairAsync([streamA, streamB, audio], {
      language: 'Portuguese',
      videoSort: {
        mode: 'custom',
        criteria: [{ key: 'size', direction: 'asc' }],
      },
    });
    assert.ok(sizePair);
    assert.equal(sizePair.video.url, urlA);

    const resPair = await selectMuxPairAsync([streamA, streamB, audio], {
      language: 'Portuguese',
      videoSort: {
        mode: 'custom',
        criteria: [{ key: 'resolution', direction: 'desc' }],
      },
    });
    assert.ok(resPair);
    assert.equal(resPair.video.url, urlA);
  });

  it('rejects post-probe candidates exceeding maxSizeGb or maxBitrateMbps', async (t) => {
    resetMuxProbeState();
    const urlBig = 'https://postprobe-limits.test/big.mkv';
    const urlSmall = 'https://postprobe-limits.test/small.mkv';
    const audioUrl = 'https://postprobe-limits.test/audio.mkv';

    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: url === urlBig ? 20e9 : url === urlSmall ? 4e9 : 5e8,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url) => {
      if (url === audioUrl) {
        return {
          chapters: false,
          duration: 3600,
          tracks: [
            {
              type: 'audio',
              index: 0,
              language: 'por',
              codec: 'aac',
              channels: 2,
            },
          ],
        };
      }
      return {
        chapters: false,
        duration: 3600,
        tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
      };
    });

    const bigVideo = makeStream({
      id: 'big',
      url: urlBig,
      filename: 'Movie.1080p.Big.mkv',
      parsedFile: {
        resolution: '1080p',
        quality: 'BluRay REMUX',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: ['English'],
        subtitles: [],
      },
    });
    const smallVideo = makeStream({
      id: 'small',
      url: urlSmall,
      filename: 'Movie.1080p.Small.mkv',
      parsedFile: {
        resolution: '1080p',
        quality: 'WEB-DL',
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        languages: ['English'],
        subtitles: [],
      },
    });
    const audio = makeStream({
      id: 'audio-pt',
      url: audioUrl,
      filename: 'Movie.PT.mkv',
      parsedFile: {
        resolution: '1080p',
        languages: ['Portuguese'],
        visualTags: [],
        audioTags: ['AAC'],
        audioChannels: ['2.0'],
        subtitles: [],
      },
    });

    const sizeLimited = await selectMuxPairAsync([bigVideo, smallVideo, audio], {
      language: 'Portuguese',
      maxSizeGb: 10,
    });
    assert.ok(sizeLimited);
    assert.equal(sizeLimited.video.url, urlSmall);

    const bitrateLimited = await selectMuxPairAsync([bigVideo, smallVideo, audio], {
      language: 'Portuguese',
      maxBitrateMbps: 15,
    });
    assert.ok(bitrateLimited);
    assert.equal(bitrateLimited.video.url, urlSmall);
  });

  it('enforces maxSizeGb even when audio prewarm opens the shared URL first', async (t) => {
    resetMuxProbeState();
    const sharedBigUrl = 'https://shared-prewarm.test/big.mkv';
    const smallVideoUrl = 'https://shared-prewarm.test/small.mkv';

    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: url === sharedBigUrl ? 20e9 : 4e9,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url) => {
      if (url === sharedBigUrl) {
        return {
          chapters: false,
          duration: 3600,
          tracks: [
            { type: 'video', index: 0, width: 3840, height: 2160 },
            {
              type: 'audio',
              index: 0,
              language: 'por',
              codec: 'aac',
              channels: 2,
            },
          ],
        };
      }
      return {
        chapters: false,
        duration: 3600,
        tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
      };
    });

    const sharedBig = makeStream({
      id: 'shared-big',
      url: sharedBigUrl,
      filename: 'Movie.2160p.PT.Big.mkv',
      parsedFile: {
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['Portuguese'],
        visualTags: [],
        audioTags: ['AAC'],
        audioChannels: ['2.0'],
        subtitles: [],
      },
    });
    const smallVideo = makeStream({
      id: 'small-video',
      url: smallVideoUrl,
      filename: 'Movie.1080p.Small.mkv',
      parsedFile: {
        resolution: '1080p',
        quality: 'WEB-DL',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        subtitles: [],
      },
    });

    const pair = await selectMuxPairAsync([sharedBig, smallVideo], {
      language: 'Portuguese',
      maxSizeGb: 10,
      parallelAudioPrewarm: true,
    });
    assert.ok(pair);
    assert.equal(pair.video.url, smallVideoUrl);
    assert.equal(pair.audio.url, sharedBigUrl);
  });

  it('migrates all 5 new fields from flat legacy configs', () => {
    const config: any = {
      streamMerge: {
        enabled: true,
        mode: 'hls',
        language: 'Portuguese',
        preferredResolutions: ['1080p', '2160p'],
        maxSizeGb: 15,
        maxBitrateMbps: 25,
        sortMode: 'custom',
        sortCriteria: [
          { key: 'visualTag', direction: 'desc' },
          { key: 'resolution', direction: 'desc' },
        ],
      },
    };
    assert.equal(migrateStreamMergePresets(config), true);
    const preset = config.streamMerge.presets[0];
    assert.equal(preset.language, 'Portuguese');
    assert.deepEqual(preset.preferredResolutions, ['1080p', '2160p']);
    assert.equal(preset.maxSizeGb, 15);
    assert.equal(preset.maxBitrateMbps, 25);
    assert.equal(preset.sortMode, 'custom');
    assert.deepEqual(preset.sortCriteria, [
      { key: 'visualTag', direction: 'desc' },
      { key: 'resolution', direction: 'desc' },
    ]);
  });

  it('demotes unknown size and bitrate to the end in asc video sort without mutating streams', async (t) => {
    resetMuxProbeState();
    const unknownUrl = 'https://sort-asc.test/unknown.mkv';
    const smallUrl = 'https://sort-asc.test/small.mkv';
    const bigUrl = 'https://sort-asc.test/big.mkv';
    const audioUrl = 'https://sort-asc.test/audio.mkv';

    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size:
          url === smallUrl
            ? 2e9
            : url === bigUrl
              ? 10e9
              : url === audioUrl
                ? 5e8
                : 0,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url: string) => {
      if (url === audioUrl) {
        return {
          reportedBy: 'ffprobe',
          chapters: false,
          duration: 6000,
          tracks: [{ index: 0, type: 'audio', codec: 'aac', language: 'por' }],
        };
      }
      const bitrate =
        url === smallUrl ? 3_000_000 : url === bigUrl ? 12_000_000 : undefined;
      return {
        reportedBy: 'ffprobe',
        chapters: false,
        duration: 6000,
        tracks: [
          {
            index: 0,
            type: 'video',
            codec: 'hevc',
            width: 1920,
            height: 1080,
            ...(bitrate !== undefined ? { bitrate } : {}),
          },
          { index: 1, type: 'audio', codec: 'eac3', language: 'eng' },
        ],
      };
    });

    const unknownStream = makeStream({
      id: 'asc-unknown',
      url: unknownUrl,
      filename: 'Movie.1080p.Unknown.mkv',
      size: undefined,
      bitrate: undefined,
      parsedFile: {
        resolution: '1080p',
        quality: 'WEB-DL',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        subtitles: [],
      },
    });
    const smallStream = makeStream({
      id: 'asc-small',
      url: smallUrl,
      filename: 'Movie.1080p.Small.mkv',
      size: 2e9,
      bitrate: 3_000_000,
      parsedFile: {
        resolution: '1080p',
        quality: 'WEB-DL',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        subtitles: [],
      },
    });
    const bigStream = makeStream({
      id: 'asc-big',
      url: bigUrl,
      filename: 'Movie.1080p.Big.mkv',
      size: 10e9,
      bitrate: 12_000_000,
      parsedFile: {
        resolution: '1080p',
        quality: 'WEB-DL',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
        subtitles: [],
      },
    });
    const audioStream = makeStream({
      id: 'asc-audio',
      url: audioUrl,
      filename: 'Movie.1080p.PTBR.mkv',
      size: 5e8,
      parsedFile: {
        resolution: '1080p',
        quality: 'WEB-DL',
        languages: ['Portuguese'],
        visualTags: [],
        audioTags: ['AAC'],
        audioChannels: ['2.0'],
        subtitles: [],
      },
    });

    const sizeAscBest = bestMuxVideo([unknownStream, bigStream, smallStream], {
      videoSort: {
        mode: 'custom',
        criteria: [{ key: 'size', direction: 'asc' }],
      },
    });
    assert.equal(sizeAscBest?.url, smallUrl);
    assert.equal(unknownStream.size, undefined);

    const bitrateAscBest = bestMuxVideo(
      [unknownStream, bigStream, smallStream],
      {
        videoSort: {
          mode: 'custom',
          criteria: [{ key: 'bitrate', direction: 'asc' }],
        },
      }
    );
    assert.equal(bitrateAscBest?.url, smallUrl);
    assert.equal(unknownStream.bitrate, undefined);

    const sizeDescBest = bestMuxVideo([unknownStream, smallStream, bigStream], {
      videoSort: {
        mode: 'custom',
        criteria: [{ key: 'size', direction: 'desc' }],
      },
    });
    assert.equal(sizeDescBest?.url, bigUrl);

    const postProbePair = await selectMuxPairAsync(
      [unknownStream, bigStream, smallStream, audioStream],
      {
        language: 'Portuguese',
        videoSort: {
          mode: 'custom',
          criteria: [{ key: 'size', direction: 'asc' }],
        },
      }
    );
    assert.ok(postProbePair);
    assert.equal(postProbePair.video.url, smallUrl);
    assert.equal(unknownStream.size, undefined);
  });

  it('ignores cached criterion in custom video sort while keeping global split', () => {
    const small = makeStream({
      id: 'cached-small',
      url: 'https://cached-sort.test/small.mkv',
      size: 2e9,
      service: { id: 'realdebrid', cached: true },
    });
    const big = makeStream({
      id: 'cached-big',
      url: 'https://cached-sort.test/big.mkv',
      size: 10e9,
      service: { id: 'realdebrid', cached: true },
    });
    const best = bestMuxVideo([small, big], {
      videoSort: {
        mode: 'custom',
        criteria: [
          { key: 'cached', direction: 'asc' },
          { key: 'size', direction: 'desc' },
        ],
      },
    });
    assert.equal(best?.url, big.url);

    const sorter = new StreamSorter({
      sortCriteria: {
        global: [
          { key: 'cached', direction: 'desc' },
          { key: 'resolution', direction: 'desc' },
        ],
        cached: [{ key: 'size', direction: 'desc' }],
        uncached: [{ key: 'bitrate', direction: 'desc' }],
      },
    } as any);
    assert.deepEqual(sorter.resolvePrimaryCriteria('movie'), [
      { key: 'size', direction: 'desc' },
    ]);
  });
});
