import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { muxProbe, resetMuxProbeState, selectMuxPairAsync } from './index.js';
import { closeDb, initDb } from '../db/db.js';
import {
  LOCAL_ORIGIN,
  MediaInfoRepository,
} from '../db/repositories/media-info.js';
import {
  mediaInfoIdentity,
  trustedProbeMediaInfoFor,
} from '../media-info/lookup.js';
import {
  MEDIA_INFO_VERSION,
  type MediaInfoRecord,
} from '../media-info/record.js';
import type { ParsedStream } from '../db/schemas.js';
let root = '';
let serial = 0;

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'mux-media-info-reuse-'));
  await initDb(`sqlite://${join(root, 'db.sqlite')}`);
});

after(async () => {
  await closeDb();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => resetMuxProbeState());

function makeStream(overrides: Partial<ParsedStream>): ParsedStream {
  return {
    id: Math.random().toString(),
    type: 'http',
    url: 'https://example.com/file.mkv',
    addon: {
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
    },
    ...overrides,
  } as unknown as ParsedStream;
}

function makeUsenetStream(
  url: string,
  filename: string,
  role: 'video' | 'audio'
): ParsedStream {
  serial += 1;
  const key =
    'wd1:' +
    createHash('sha1')
      .update(`${url}:${serial}`)
      .digest('hex')
      .slice(0, 32);
  return makeStream({
    type: 'usenet',
    releaseKey: key,
    url,
    filename,
    parsedFile:
      role === 'video'
        ? {
            audioChannels: [],
            visualTags: [],
            audioTags: [],
            languages: ['English'],
            resolution: '1080p',
          }
        : {
            audioChannels: ['2.0'],
            visualTags: [],
            audioTags: [],
            languages: ['Portuguese'],
            audioTracks: [{ lang: 'por', channels: '2.0' }],
          },
  });
}

function realisticProbeRecord(): MediaInfoRecord {
  return {
    chapters: false,
    duration: 3600,
    reportedBy: 'ffprobe',
    tracks: [
      {
        type: 'video',
        index: 0,
        codec: 'hevc',
        width: 1920,
        height: 1080,
      },
      {
        type: 'audio',
        index: 1,
        codec: 'eac3',
        language: 'por',
        channels: 6,
      },
      { type: 'audio', index: 2, codec: 'aac', channels: 2 },
      { type: 'subtitle', index: 3, codec: 'subrip' },
    ],
  };
}

function completeRecord(
  role: 'video' | 'audio',
  overrides: Partial<MediaInfoRecord> = {}
): MediaInfoRecord {
  const tracks: MediaInfoRecord['tracks'] =
    role === 'video'
      ? [
          {
            type: 'video',
            index: 0,
            codec: 'h264',
            language: 'eng',
            width: 1920,
            height: 1080,
          },
          {
            type: 'audio',
            index: 1,
            codec: 'aac',
            language: 'eng',
            channels: 2,
          },
        ]
      : [
          {
            type: 'audio',
            index: 0,
            codec: 'aac',
            language: 'por',
            channels: 2,
          },
        ];
  return {
    chapters: false,
    duration: 100,
    reportedBy: 'ffprobe',
    tracks,
    ...overrides,
  };
}

async function seedStoredRecord(
  stream: ParsedStream,
  record: MediaInfoRecord,
  origin = LOCAL_ORIGIN
): Promise<void> {
  const identity = mediaInfoIdentity(stream);
  assert.ok(identity, 'test stream must have a media info identity');
  const file = identity.file ?? identity.filename;
  assert.ok(file, 'test stream must carry a filename');
  await MediaInfoRepository.upsert(
    identity.releaseKeys.map((releaseKey) => ({
      releaseKey,
      file,
      origin,
      releaseFiles: 0,
      size: record.size ?? null,
      info: record,
      version: MEDIA_INFO_VERSION,
      title: identity.title ?? null,
    }))
  );
}

function mockOpen(t: TestContext): string[] {
  const opened: string[] = [];
  t.mock.method(muxProbe, 'open', async (url: string) => {
    opened.push(url);
    return {
      file: {
        size: 32 * 1024 * 1024,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    };
  });
  return opened;
}

describe('AIOMux stored MediaInfo reuse', () => {
  it('skips ffprobe on a trusted stored probe but still opens the origin link', async (t) => {
    const video = makeUsenetStream(
      'https://reuse.video.test/video.mkv',
      'Show.S01E01.1080p.mkv',
      'video'
    );
    const audio = makeUsenetStream(
      'https://reuse.audio.test/audio.mkv',
      'Show.S01E01.PT.mkv',
      'audio'
    );
    await seedStoredRecord(video, completeRecord('video'));
    await seedStoredRecord(audio, completeRecord('audio'));
    const opened = mockOpen(t);
    const mediaInfo = t.mock.method(muxProbe, 'mediaInfo', async () => {
      throw new Error('ffprobe must not run on a trusted stored probe');
    });

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.equal(pair.video, video);
    assert.equal(pair.audio, audio);
    assert.equal(mediaInfo.mock.callCount(), 0);
    assert.ok(opened.includes(video.url!), 'video origin was opened');
    assert.ok(opened.includes(audio.url!), 'audio origin was opened');
  });

  it('reuses a realistic probe with untagged video, subtitle and audio tracks', async (t) => {
    const video = makeUsenetStream(
      'https://realistic.video.test/video.mkv',
      'Show.S01E01.1080p.mkv',
      'video'
    );
    const audio = makeUsenetStream(
      'https://realistic.audio.test/audio.mkv',
      'Show.S01E01.PT.mkv',
      'audio'
    );
    await seedStoredRecord(video, realisticProbeRecord());
    await seedStoredRecord(audio, realisticProbeRecord());
    const opened = mockOpen(t);
    const mediaInfo = t.mock.method(muxProbe, 'mediaInfo', async () => {
      throw new Error('ffprobe must not run on a realistic trusted record');
    });

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.equal(pair.video, video);
    assert.equal(pair.audio, audio);
    assert.equal(mediaInfo.mock.callCount(), 0);
    assert.ok(opened.includes(video.url!), 'video origin was opened');
    assert.ok(opened.includes(audio.url!), 'audio origin was opened');
  });

  it('never turns a dead origin into a candidate when a stored probe exists', async (t) => {
    const video = makeUsenetStream(
      'https://dead.video.test/video.mkv',
      'Show.S01E01.1080p.mkv',
      'video'
    );
    const audio = makeUsenetStream(
      'https://dead.audio.test/audio.mkv',
      'Show.S01E01.PT.mkv',
      'audio'
    );
    await seedStoredRecord(video, completeRecord('video'));
    await seedStoredRecord(audio, completeRecord('audio'));
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      if (url === video.url) throw new Error('link expired');
      return {
        file: {
          size: 32 * 1024 * 1024,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    const mediaInfo = t.mock.method(muxProbe, 'mediaInfo', async () => {
      throw new Error('ffprobe must not run');
    });

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.equal(pair, null);
    assert.ok(opened.includes(video.url!), 'stored cache still checked the link');
    assert.equal(mediaInfo.mock.callCount(), 0);
  });

  it('only trusts complete records with real probe provenance', async () => {
    const cases: Array<{
      label: string;
      record: MediaInfoRecord;
      origin?: string;
      trusted: boolean;
    }> = [
      {
        label: 'complete ffprobe record',
        record: completeRecord('video'),
        trusted: true,
      },
      {
        label: 'older local row without reportedBy',
        record: completeRecord('video', { reportedBy: undefined }),
        trusted: true,
      },
      {
        label: 'missing duration',
        record: completeRecord('video', { duration: undefined }),
        trusted: false,
      },
      {
        label: 'video track without language',
        record: completeRecord('video', {
          tracks: [
            {
              type: 'video',
              index: 0,
              codec: 'h264',
              width: 1920,
              height: 1080,
            },
          ],
        }),
        trusted: true,
      },
      {
        label: 'audio track without language',
        record: completeRecord('audio', {
          tracks: [{ type: 'audio', index: 0, codec: 'aac', channels: 2 }],
        }),
        trusted: true,
      },
      {
        label: 'subtitle without language or codec',
        record: completeRecord('video', {
          tracks: [
            {
              type: 'video',
              index: 0,
              codec: 'h264',
              width: 1920,
              height: 1080,
            },
            { type: 'subtitle', index: 1 },
          ],
        }),
        trusted: true,
      },
      {
        label: 'subtitle-only record',
        record: completeRecord('video', {
          tracks: [{ type: 'subtitle', index: 0, codec: 'subrip' }],
        }),
        trusted: false,
      },
      {
        label: 'missing codec on an audio track',
        record: completeRecord('audio', {
          tracks: [
            { type: 'audio', index: 0, language: 'por', channels: 2 },
          ],
        }),
        trusted: false,
      },
      {
        label: 'negative track index on a video track',
        record: completeRecord('video', {
          tracks: [
            {
              type: 'video',
              index: -1,
              codec: 'h264',
              width: 1920,
              height: 1080,
            },
          ],
        }),
        trusted: false,
      },
      {
        label: 'weak store provenance',
        record: completeRecord('video', { reportedBy: 'rd' }),
        origin: 'remuxdb',
        trusted: false,
      },
      {
        label: 'inferred provenance even on local origin',
        record: completeRecord('video', { reportedBy: 'indexer' }),
        trusted: false,
      },
    ];

    for (const entry of cases) {
      const stream = makeUsenetStream(
        `https://trust.${serial + 1}.test/video.mkv`,
        `Show.${serial + 1}.mkv`,
        'video'
      );
      await seedStoredRecord(stream, entry.record, entry.origin);
      const found = await trustedProbeMediaInfoFor(stream);
      assert.equal(
        Boolean(found),
        entry.trusted,
        `${entry.label} should be ${entry.trusted ? 'trusted' : 'rejected'}`
      );
    }
  });

  it('falls back to ffprobe when the stored record is untrusted', async (t) => {
    const video = makeUsenetStream(
      'https://untrusted.video.test/video.mkv',
      'Show.S01E01.1080p.mkv',
      'video'
    );
    const audio = makeUsenetStream(
      'https://untrusted.audio.test/audio.mkv',
      'Show.S01E01.PT.mkv',
      'audio'
    );
    await seedStoredRecord(
      video,
      completeRecord('video', { reportedBy: 'rd' }),
      'remuxdb'
    );
    await seedStoredRecord(audio, completeRecord('audio'));
    mockOpen(t);
    const probed: string[] = [];
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      probed.push(url);
      return completeRecord(url === video.url ? 'video' : 'audio');
    });

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.ok(
      probed.includes(video.url!),
      'untrusted stored record must be re-probed'
    );
    assert.ok(
      !probed.includes(audio.url!),
      'trusted audio record still skips ffprobe'
    );
  });

  it('writes a fresh probe back to the database and reuses it next time', async (t) => {
    const video = makeUsenetStream(
      'https://fresh.video.test/video.mkv',
      'Show.S01E01.1080p.mkv',
      'video'
    );
    const audio = makeUsenetStream(
      'https://fresh.audio.test/audio.mkv',
      'Show.S01E01.PT.mkv',
      'audio'
    );
    const opened = mockOpen(t);
    const probed: string[] = [];
    const mediaInfo = t.mock.method(
      muxProbe,
      'mediaInfo',
      async (_path: string, url: string) => {
        probed.push(url);
        return completeRecord(
          url === video.url ? 'video' : 'audio',
          { reportedBy: undefined }
        );
      }
    );

    const first = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });
    assert.ok(first);
    assert.ok(probed.includes(video.url!));
    assert.ok(probed.includes(audio.url!));

    const videoRows = await MediaInfoRepository.getByKeys(
      mediaInfoIdentity(video)!.releaseKeys
    );
    assert.equal(videoRows.length, 1);
    assert.equal(videoRows[0]!.origin, LOCAL_ORIGIN);
    assert.equal(videoRows[0]!.file, video.filename);
    assert.equal(videoRows[0]!.info.reportedBy, 'ffprobe');
    assert.equal(videoRows[0]!.info.duration, 100);
    assert.deepEqual(videoRows[0]!.info.tracks, completeRecord('video').tracks);

    const audioRows = await MediaInfoRepository.getByKeys(
      mediaInfoIdentity(audio)!.releaseKeys
    );
    assert.equal(audioRows.length, 1);
    assert.equal(audioRows[0]!.origin, LOCAL_ORIGIN);
    assert.equal(audioRows[0]!.info.reportedBy, 'ffprobe');

    // A new selection forgets the in-memory probe cache; the DB row alone
    // must prevent another ffprobe while open still revalidates both links.
    resetMuxProbeState();
    const before = mediaInfo.mock.callCount();
    const opensBefore = opened.length;
    const second = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(second);
    assert.equal(
      mediaInfo.mock.callCount(),
      before,
      'second selection reused the written-back rows'
    );
    assert.ok(opened.length >= opensBefore + 2);
  });

  it('skips open() on cached torrents with infoHash, filename and trusted local MediaInfo', async (t) => {
    const prev = process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO;
    delete process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO;
    t.after(() => {
      if (prev === undefined)
        delete process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO;
      else process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO = prev;
    });
    const video: ParsedStream = {
      ...makeUsenetStream(
        'https://cached-skip.video.test/video.mkv',
        'Cached.Skip.S01E01.1080p.mkv',
        'video'
      ),
      service: { id: 'torbox', cached: true },
      torrent: { infoHash: '0123456789abcdef0123456789abcdef01234567' },
    };
    const audio: ParsedStream = {
      ...makeUsenetStream(
        'https://cached-skip.audio.test/audio.mkv',
        'Cached.Skip.S01E01.PT.mkv',
        'audio'
      ),
      service: { id: 'torbox', cached: true },
      torrent: { infoHash: 'fedcba9876543210fedcba9876543210fedcba98' },
    };
    await seedStoredRecord(video, completeRecord('video'));
    await seedStoredRecord(audio, completeRecord('audio'));
    const opened = mockOpen(t);
    const mediaInfo = t.mock.method(muxProbe, 'mediaInfo', async () => {
      throw new Error('ffprobe must not run on a trusted stored probe');
    });

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.equal(pair.video, video);
    assert.equal(pair.audio, audio);
    assert.equal(mediaInfo.mock.callCount(), 0);
    assert.deepEqual(
      opened,
      [],
      'expected zero opens for cached torrents with stored ffprobe'
    );
  });

  it('revalidates via open() when AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO=0', async (t) => {
    const prev = process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO;
    process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO = '0';
    t.after(() => {
      if (prev === undefined)
        delete process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO;
      else process.env.AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO = prev;
    });
    const video: ParsedStream = {
      ...makeUsenetStream(
        'https://cached-open.video.test/video.mkv',
        'Cached.Open.S01E01.1080p.mkv',
        'video'
      ),
      service: { id: 'torbox', cached: true },
      torrent: { infoHash: '1111111111111111111111111111111111111111' },
    };
    const audio: ParsedStream = {
      ...makeUsenetStream(
        'https://cached-open.audio.test/audio.mkv',
        'Cached.Open.S01E01.PT.mkv',
        'audio'
      ),
      service: { id: 'torbox', cached: true },
      torrent: { infoHash: '2222222222222222222222222222222222222222' },
    };
    await seedStoredRecord(video, completeRecord('video'));
    await seedStoredRecord(audio, completeRecord('audio'));
    const opened = mockOpen(t);
    const mediaInfo = t.mock.method(muxProbe, 'mediaInfo', async () => {
      throw new Error('ffprobe must not run on a trusted stored probe');
    });

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.equal(mediaInfo.mock.callCount(), 0);
    assert.ok(opened.includes(video.url!));
    assert.ok(opened.includes(audio.url!));
  });
});
