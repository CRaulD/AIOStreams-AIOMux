import { beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { muxProbe, resetMuxProbeState, selectMuxPairAsync } from './index.js';
import type { ParsedStream } from '../db/schemas.js';
import type { MediaInfoRecord } from '../media-info/record.js';

function stream(
  url: string,
  resolution: string,
  portuguese = false
): ParsedStream {
  return {
    id: url,
    type: 'http',
    url,
    filename: `Movie.${resolution}.mkv`,
    addon: {
      name: 'Test',
      preset: { id: 'test', type: 'test', options: {} },
    },
    parsedFile: {
      audioChannels: ['2.0'],
      visualTags: [],
      audioTags: [],
      languages: [portuguese ? 'Portuguese' : 'English'],
      resolution,
      audioTracks: portuguese ? [{ lang: 'por', channels: '2.0' }] : [],
    },
  } as unknown as ParsedStream;
}

function media(
  video: boolean,
  ...audio: (string | undefined)[]
): MediaInfoRecord {
  const tracks: MediaInfoRecord['tracks'] = [];
  if (video)
    tracks.push({ type: 'video', index: 0, width: 1920, height: 1080 });
  audio.forEach((language, index) => {
    tracks.push({
      type: 'audio',
      index: video ? index + 1 : index,
      language,
      codec: 'aac',
      channels: 2,
    });
  });
  return { chapters: false, tracks };
}

function mockProbes(
  t: TestContext,
  infoFor: (
    url: string,
    signal?: AbortSignal
  ) => MediaInfoRecord | undefined | Promise<MediaInfoRecord | undefined>,
  onOpen?: (url: string) => void | Promise<void>
) {
  const opened: string[] = [];
  t.mock.method(muxProbe, 'open', async (url: string) => {
    opened.push(url);
    await onOpen?.(url);
    return {
      file: {
        size: 32 * 1024 * 1024,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    };
  });
  const info = t.mock.method(
    muxProbe,
    'mediaInfo',
    async (_path: string, url: string, signal?: AbortSignal) => infoFor(url, signal)
  );
  return { opened, info };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => resetMuxProbeState());

describe('mux circuit persistence', () => {
  it('keeps a dead audio origin deferred across selections and prefers a healthy donor', async (t) => {
    const video1 = stream('https://video.persist.test/v1.mkv', '2160p');
    const video2 = stream('https://video.persist.test/v2.mkv', '2160p');
    const bad = [
      stream('https://dead.audio.test/a1.mkv', '720p', true),
      stream('https://dead.audio.test/a2.mkv', '480p', true),
      stream('https://dead.audio.test/a3.mkv', '360p', true),
    ];
    // Lower-ranked so the 3 bad candidates occupy the initial window and record 3 strikes.
    const good = stream('https://good.audio.test/pt.mkv', '240p', true);

    const { opened } = mockProbes(t, async (url) => {
      if (url.startsWith('https://dead.audio.test/')) {
        throw new Error('transport failed');
      }
      if (url.includes('/v1.mkv') || url.includes('/v2.mkv')) return media(true);
      if (url.includes('/pt.mkv')) {
        // Keep the healthy donor pending long enough for the 3rd bad candidate to fail and record the strike.
        await delay(50);
        return media(false, 'por');
      }
      return media(false);
    });

    // First selection: bad origin fails 3x, good donor confirms the pair.
    const first = await selectMuxPairAsync([video1, ...bad, good]);
    assert.ok(first);
    assert.equal(first.video.url, video1.url);
    assert.equal(first.audio.url, good.url);
    const firstDead = opened.filter((url) => url.startsWith('https://dead.audio.test/'));
    // All 3 dead candidates must have been probed (some may also be probed as video candidates).
    assert.deepEqual(
      [...new Set(firstDead)].sort(),
      [
        'https://dead.audio.test/a1.mkv',
        'https://dead.audio.test/a2.mkv',
        'https://dead.audio.test/a3.mkv',
      ].sort(),
      `expected 3 dead candidates probed in first selection; opened=${JSON.stringify(opened)}`
    );

    const openedBeforeSecond = opened.length;
    // Second selection (no reset): deferred bad origin must not be opened
    // while a healthy origin exists.
    const second = await selectMuxPairAsync([video2, ...bad, good]);
    assert.ok(second);
    assert.equal(second.video.url, video2.url);
    assert.equal(second.audio.url, good.url);

    const secondOpened = opened.slice(openedBeforeSecond);
    // Audio circuit role is isolated from video: the dead host may still be
    // opened by video-probe batches, but the deferred origin must not receive
    // another audio probe (a3 is only reachable through audio selection here).
    assert.ok(
      !secondOpened.includes(bad[2].url!),
      `deferred dead audio candidate was reopened: ${JSON.stringify(secondOpened)}`
    );
    const deadOpens = secondOpened.filter((url) =>
      url.startsWith('https://dead.audio.test/')
    );
    assert.ok(
      deadOpens.length <= 2,
      `deferred dead audio origin should only appear in the video batch: ${JSON.stringify(secondOpened)}`
    );
    assert.ok(
      secondOpened.includes(good.url),
      `healthy donor should be probed: ${JSON.stringify(secondOpened)}`
    );
  });

  it('accepts a slow priority audio candidate when total open+probe stays under the 8s cap', async (t) => {
    const video = stream('https://video.slow.test/v1.mkv', '2160p');
    const slowAudio = stream('https://slow.audio.test/pt.mkv', '480p', true);

    const { opened } = mockProbes(
      t,
      async (url) => {
        if (url === slowAudio.url) {
          await delay(6200);
          return media(false, 'por');
        }
        if (url === video.url) return media(true);
        return media(false);
      },
      async (url) => {
        if (url === slowAudio.url) {
          await delay(200);
        }
      }
    );

    const pair = await selectMuxPairAsync([video, slowAudio]);
    assert.ok(pair);
    assert.equal(pair.video.url, video.url);
    assert.equal(pair.audio.url, slowAudio.url);
    assert.equal(pair.audioLanguage, 'Portuguese');
    // Opened at least once as the audio probe (may also be probed as a video candidate).
    assert.ok(opened.filter((url) => url === slowAudio.url).length >= 1);
  });
});
