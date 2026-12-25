import { after, before, beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  inputHeaders,
  isHttpMuxUrl,
  isMergeAudioSafeCandidate,
  isMergeVideoSafeCandidate,
  muxProbe,
  muxRegistry,
  muxSafeLogUrl,
  resetMuxProbeState,
  sanitizeHttpHeaders,
  selectMuxPairAsync,
} from './index.js';
import { writeFileSync } from 'node:fs';
import { deleteSyncOffsetEntry, listSyncOffsetEntries } from './hls-session.js';
import {
  clearStreamMergeSelectionCache,
  injectStreamMergePresetStreams,
} from './inject.js';
import { closeDb, initDb } from '../db/db.js';
import {
  LOCAL_ORIGIN,
  MediaInfoRepository,
} from '../db/repositories/media-info.js';
import {
  mediaInfoIdentity,
  storeProbeMediaInfo,
  trustedProbeMediaInfoFor,
} from '../media-info/lookup.js';
import {
  MEDIA_INFO_VERSION,
  type MediaInfoRecord,
} from '../media-info/record.js';
import type { ParsedStream, StreamMergePreset } from '../db/schemas.js';

let root = '';
let prevBestOfBoth: string | undefined;

before(async () => {
  prevBestOfBoth = process.env.STREAM_MERGE_BEST_OF_BOTH;
  root = mkdtempSync(join(tmpdir(), 'mux-wave1-'));
  await initDb(`sqlite://${join(root, 'db.sqlite')}`);
});

after(async () => {
  if (prevBestOfBoth === undefined) {
    delete process.env.STREAM_MERGE_BEST_OF_BOTH;
  } else {
    process.env.STREAM_MERGE_BEST_OF_BOTH = prevBestOfBoth;
  }
  await closeDb();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  resetMuxProbeState();
  clearStreamMergeSelectionCache();
  process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
});

function makeStream(overrides: Partial<ParsedStream>): ParsedStream {
  return {
    id: Math.random().toString(36).slice(2),
    type: 'http',
    url: 'https://cdn.example.test/video.mkv',
    filename: 'Show.S01E01.1080p.mkv',
    size: 2_000_000_000,
    addon: {
      instanceId: 'test',
      preset: { id: 'test', type: 'test', options: {} },
      name: 'Test',
      enabled: true,
      manifestUrl: 'https://test.example.test/manifest.json',
      timeout: 5000,
    },
    parsedFile: {
      title: 'Show',
      seasons: [1],
      episodes: [1],
      resolution: '1080p',
      languages: ['English'],
      visualTags: [],
      audioTags: [],
      audioChannels: ['5.1'],
    },
    ...overrides,
  } as ParsedStream;
}

function mockOpen(t: TestContext, sizes: Record<string, number> = {}) {
  t.mock.method(muxProbe, 'open', async (url: string) => ({
    file: {
      size: sizes[url] ?? 2_000_000_000,
      hlsUrl: url,
      resolvedUrl: url,
      open: async () => Readable.from([]),
    },
    sequential: false,
  }));
}

function makePreset(overrides: Partial<StreamMergePreset> = {}): StreamMergePreset {
  return {
    id: 'p1',
    name: 'Fast',
    enabled: true,
    language: 'Portuguese',
    minResolution: '720p',
    maxResolution: '2160p',
    ...overrides,
  } as StreamMergePreset;
}

describe('Wave 1 security & bug regressions', () => {
  it('#1 isolates selectionReuseCache across users, auth tokens, and selfAudioDelivery modes', async (t) => {
    const dualA = makeStream({
      id: 'dual-a',
      url: 'https://debrid.test/dl/user-a-secret/Show.S01E01.DUAL.mkv?token=aaa',
      filename: 'Show.S01E01.DUAL.mkv',
      requestHeaders: { authorization: 'Bearer user-a' },
      parsedFile: {
        title: 'Show',
        seasons: [1],
        episodes: [1],
        resolution: '1080p',
        languages: ['Portuguese', 'English'],
        visualTags: [],
        audioTags: [],
        audioChannels: ['5.1'],
      },
    });
    const dualB = makeStream({
      id: 'dual-b',
      url: 'https://debrid.test/dl/user-b-secret/Show.S01E01.DUAL.mkv?token=bbb',
      filename: 'Show.S01E01.DUAL.mkv',
      requestHeaders: { authorization: 'Bearer user-b' },
      parsedFile: {
        title: 'Show',
        seasons: [1],
        episodes: [1],
        resolution: '1080p',
        languages: ['Portuguese', 'English'],
        visualTags: [],
        audioTags: [],
        audioChannels: ['5.1'],
      },
    });
    mockOpen(t);
    t.mock.method(muxProbe, 'mediaInfo', async () => ({
      reportedBy: 'ffprobe',
      duration: 3000,
      chapters: false,
      tracks: [
        { type: 'video', index: 0, codec: 'h264', width: 1920, height: 1080 },
        { type: 'audio', index: 1, codec: 'eac3', language: 'por', channels: 6 },
      ],
    }));

    const resA = await injectStreamMergePresetStreams([dualA], 'https://app.test', {
      presets: [{ preset: makePreset(), index: 0 }],
      selfAudioDelivery: 'hls',
      waitBudgetMs: 5_000,
      userScope: 'user-a',
    });
    const cardA = resA.find((s) => s.id?.startsWith('stream-merge-'));
    assert.ok(cardA?.url, 'user A gets an HLS card');
    const sessionIdA = cardA.url!.match(/\/mux\/([^/]+)\/index\.m3u8/)?.[1];
    assert.ok(sessionIdA, 'user A card points to an HLS session');

    const resB = await injectStreamMergePresetStreams([dualB], 'https://app.test', {
      presets: [{ preset: makePreset(), index: 0 }],
      selfAudioDelivery: 'direct',
      waitBudgetMs: 5_000,
      userScope: 'user-b',
    });
    const cardB = resB.find((s) => s.id?.startsWith('stream-merge-direct-'));
    assert.ok(cardB, 'user B gets a direct card');
    assert.equal(cardB.url, dualB.url, 'user B receives its own URL, never user A');
    assert.equal(
      cardB.requestHeaders?.authorization,
      'Bearer user-b',
      'user B receives its own headers'
    );
    assert.ok(
      muxRegistry.peek(sessionIdA),
      'user B direct card must not discard user A live HLS session'
    );

    // Anonymous callers without userScope must still isolate by URL/headers.
    const anonA = await injectStreamMergePresetStreams([dualA], 'https://app.test', {
      presets: [{ preset: makePreset(), index: 0 }],
      selfAudioDelivery: 'direct',
      waitBudgetMs: 5_000,
    });
    const anonB = await injectStreamMergePresetStreams([dualB], 'https://app.test', {
      presets: [{ preset: makePreset(), index: 0 }],
      selfAudioDelivery: 'direct',
      waitBudgetMs: 5_000,
    });
    assert.equal(
      anonA.find((s) => s.id?.startsWith('stream-merge-direct-'))?.url,
      dualA.url
    );
    assert.equal(
      anonB.find((s) => s.id?.startsWith('stream-merge-direct-'))?.url,
      dualB.url
    );
  });

  it('#2 blocks non-HTTP URLs from merge pools and strips CRLF/Host header injection', () => {
    assert.equal(isHttpMuxUrl('https://cdn.example.test/a.mkv'), true);
    assert.equal(isHttpMuxUrl('http://cdn.example.test/a.mkv'), true);
    assert.equal(isHttpMuxUrl('file:///etc/passwd'), false);
    assert.equal(isHttpMuxUrl('/etc/passwd'), false);
    assert.equal(isHttpMuxUrl('ftp://host.test/a.mkv'), false);

    assert.equal(
      isMergeVideoSafeCandidate(makeStream({ url: 'file:///etc/passwd' })),
      false
    );
    assert.equal(
      isMergeAudioSafeCandidate(makeStream({ url: '/etc/passwd' })),
      false
    );

    const clean = sanitizeHttpHeaders({
      Authorization: 'Bearer ok',
      Host: 'evil.internal',
      'X-Injected': 'val\r\nX-Smuggled: 1',
      'Bad Header': 'nope',
      'X-Null': 'a\0b',
    });
    assert.deepEqual(clean, [['Authorization', 'Bearer ok']]);

    const args = inputHeaders('https://cdn.example.test/a.mkv', {
      Authorization: 'Bearer ok',
      Host: 'evil.internal',
      'X-Evil': 'foo\r\nX-Injected: bar',
    });
    const headerArg = args[args.indexOf('-headers') + 1] ?? '';
    assert.match(headerArg, /Authorization: Bearer ok\r\n/);
    assert.doesNotMatch(headerArg, /X-Injected|evil\.internal/i);
  });

  it('#3 prevents fast-probe writeback from clobbering full media_info rows or blocking hasCurrent', async () => {
    const key =
      'wd1:' +
      createHash('sha1').update('wave1-full-vs-fast').digest('hex').slice(0, 32);
    const stream = makeStream({
      type: 'usenet',
      releaseKey: key,
      url: 'https://usenet.test/movie.mkv',
      filename: 'Movie.2024.2160p.mkv',
    });
    const identity = mediaInfoIdentity(stream)!;
    const fullRecord: MediaInfoRecord = {
      reportedBy: 'ffprobe',
      container: 'matroska',
      duration: 7200,
      size: 40_000_000_000,
      bitrate: 45_000_000,
      chapters: true,
      tracks: [
        {
          type: 'video',
          index: 0,
          codec: 'hevc',
          width: 3840,
          height: 2160,
          hdr10Plus: true,
        },
        { type: 'audio', index: 1, codec: 'eac3', language: 'por', channels: 6 },
      ],
    };
    await MediaInfoRepository.upsert([
      {
        releaseKey: identity.releaseKeys[0]!,
        file: stream.filename!,
        origin: LOCAL_ORIGIN,
        releaseFiles: 1,
        size: 40_000_000_000,
        info: fullRecord,
        version: MEDIA_INFO_VERSION,
        title: 'Movie',
      },
    ]);

    const fastRecord: MediaInfoRecord = {
      reportedBy: 'ffprobe',
      chapters: false,
      duration: 7200,
      tracks: [
        { type: 'video', index: 0, codec: 'hevc', width: 3840, height: 2160 },
        { type: 'audio', index: 1, codec: 'eac3', language: 'por', channels: 6 },
      ],
    };
    await storeProbeMediaInfo(stream, fastRecord);

    const rows = await MediaInfoRepository.getByKeys(identity.releaseKeys);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.version, MEDIA_INFO_VERSION, 'full version preserved');
    assert.equal(rows[0]!.releaseFiles, 1, 'releaseFiles preserved');
    assert.equal(rows[0]!.info.chapters, true, 'chapters preserved');
    assert.equal(rows[0]!.info.container, 'matroska', 'container preserved');

    // New file stored by fast probe uses version 0: reusable by AIOMux, does not block full prober.
    const freshKey =
      'wd1:' +
      createHash('sha1').update('wave1-fresh-fast').digest('hex').slice(0, 32);
    const fresh = makeStream({
      type: 'usenet',
      releaseKey: freshKey,
      url: 'https://usenet.test/fresh.mkv',
      filename: 'Fresh.2024.1080p.mkv',
    });
    const freshIdentity = mediaInfoIdentity(fresh)!;
    await storeProbeMediaInfo(fresh, fastRecord);

    assert.equal(
      await MediaInfoRepository.hasCurrent(
        freshIdentity.releaseKeys[0]!,
        fresh.filename!
      ),
      false,
      'fast probe row must not block background full prober'
    );
    const reused = await trustedProbeMediaInfoFor(fresh);
    assert.ok(reused, 'AIOMux still reuses fast probe row');

    // Unlabelled stream still hits stored row when opened file name is provided.
    const unlabelled = makeStream({
      type: 'usenet',
      releaseKey: freshKey,
      url: 'https://usenet.test/fresh.mkv',
      filename: undefined,
    });
    assert.ok(
      await trustedProbeMediaInfoFor(unlabelled, undefined, fresh.filename),
      'opened filename matches stored row for unlabelled streams'
    );
  });

  it('#4 retries Dual-Audio videos in strict pool instead of treating audioPool entries as audio-only', async (t) => {
    const wrongStrict = makeStream({
      id: 'wrong-strict',
      url: 'https://strict.test/Silo.S03E02.2160p.REMUX.mkv',
      filename: 'Silo.S03E02.2160p.REMUX.mkv',
      parsedFile: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: ['5.1'],
      },
    });
    const dualSafe = makeStream({
      id: 'dual-safe',
      url: 'https://safe.test/Silo.S03E02.1080p.WEB-DL.DUAL.mkv',
      filename: 'Silo.S03E02.1080p.WEB-DL.DUAL.mkv',
      parsedFile: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        resolution: '1080p',
        quality: 'WEB-DL',
        languages: ['Portuguese', 'English'],
        visualTags: [],
        audioTags: [],
        audioChannels: ['5.1'],
      },
    });

    mockOpen(t);
    t.mock.method(muxProbe, 'mediaInfo', async (_p: string, url: string) => {
      if (url === wrongStrict.url) {
        return {
          reportedBy: 'ffprobe',
          duration: 2538, // 42min (mismatched edition)
          chapters: false,
          tracks: [
            { type: 'video', index: 0, codec: 'hevc', width: 3840, height: 2160 },
            { type: 'audio', index: 1, codec: 'eac3', language: 'eng', channels: 6 },
          ],
        };
      }
      return {
        reportedBy: 'ffprobe',
        duration: 3228, // 53m48s (real episode, both video + Portuguese audio)
        chapters: false,
        tracks: [
          { type: 'video', index: 0, codec: 'h264', width: 1920, height: 1080 },
          { type: 'audio', index: 1, codec: 'eac3', language: 'por', channels: 6 },
        ],
      };
    });

    const pair = await selectMuxPairAsync([wrongStrict, dualSafe], {
      language: 'Portuguese',
      minResolution: '1080p',
      titles: ['Silo'],
    });

    assert.ok(pair, 'retries Dual-Audio video in strict pool instead of returning null');
    assert.equal(pair.video.url, dualSafe.url);
    assert.equal(pair.audio.url, dualSafe.url);
  });

  it('redacts dotted path tokens and query credentials in muxSafeLogUrl', () => {
    const raw =
      'https://user:pass@addon.pjbr.duckdns.org/resolve/torbox/rsl.hfg1234567890abcdef1234567890/s3e3/0/file.mkv?token=secret#frag';
    const safe = muxSafeLogUrl(raw);
    assert.ok(!safe.includes('rsl.hfg'), `expected dotted token redacted: ${safe}`);
    assert.ok(!safe.includes('secret'), `expected query token redacted: ${safe}`);
    assert.ok(!safe.includes('user:pass'), `expected userinfo stripped: ${safe}`);
    assert.ok(!safe.includes('#frag'), `expected hash stripped: ${safe}`);
    assert.equal(
      safe,
      'https://addon.pjbr.duckdns.org/resolve/torbox/[redacted]/s3e3/0/file.mkv'
    );
  });

  it('serializes concurrent deleteSyncOffsetEntry calls without losing updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiomux-sync-lock-'));
    try {
      const now = Date.now();
      const entries = [
        ['k1', { offsetSec: 0, updatedAt: now, state: 'timeout' }],
        ['k2', { offsetSec: 1, updatedAt: now, state: 'timeout' }],
        ['k3', { offsetSec: 2, updatedAt: now, state: 'timeout' }],
      ];
      writeFileSync(join(dir, 'sync-offsets.json'), JSON.stringify(entries));
      const [d1, d2] = await Promise.all([
        deleteSyncOffsetEntry('k1', dir),
        deleteSyncOffsetEntry('k2', dir),
      ]);
      assert.equal(d1, true);
      assert.equal(d2, true);
      const remaining = await listSyncOffsetEntries(dir);
      assert.deepEqual(
        remaining.map((e) => e.key),
        ['k3']
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
