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
  ) => MediaInfoRecord | undefined | Promise<MediaInfoRecord | undefined>
) {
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
  const info = t.mock.method(
    muxProbe,
    'mediaInfo',
    async (_path: string, url: string, signal?: AbortSignal) => infoFor(url, signal)
  );
  return { opened, info };
}

beforeEach(() => resetMuxProbeState());

describe('mux prewarm', () => {
  it('prewarms priority audio before video confirms and reuses the opened audio without reopening', async (t) => {
    const v1 = stream('https://v.prewarm.test/v1.mkv', '2160p');
    const v2 = stream('https://v.prewarm.test/v2.mkv', '1440p');
    const v3 = stream('https://v.prewarm.test/v3.mkv', '1080p');
    const v4 = stream('https://v.prewarm.test/v4.mkv', '720p');
    const a1 = stream('https://a.prewarm.test/a1.mkv', '480p', true);

    let releaseVideo!: () => void;
    const videoGate = new Promise<void>((resolve) => {
      releaseVideo = resolve;
    });
    let audioProbeStarted = false;

    const { opened, info } = mockProbes(t, async (url) => {
      if (url === a1.url) {
        audioProbeStarted = true;
        releaseVideo();
        return media(false, 'por');
      }
      if (url === v1.url) {
        await videoGate;
        return media(true);
      }
      // other video candidates: no video track, fail fast
      return media(false);
    });

    const pair = await selectMuxPairAsync([v1, v2, v3, v4, a1], {
      parallelAudioPrewarm: true,
    });

    assert.ok(pair);
    assert.equal(pair.video.url, v1.url);
    assert.equal(pair.audio.url, a1.url);
    assert.equal(pair.audioLanguage, 'Portuguese');
    assert.equal(audioProbeStarted, true);

    // audio probe must have happened before the video probe resolved (gate pattern proves this)
    // and the audio URL must have been opened only once (prewarm) and reused by the audio pool.
    const a1Opens = opened.filter((u) => u === a1.url).length;
    assert.equal(a1Opens, 1, `expected a1 opened once, got ${a1Opens}; opened=${JSON.stringify(opened)}`);

    // The gate pattern above proves the audio probe started before video confirmed.
    const a1MediaInfoCalls = info.mock.calls.filter((c: any) => c.arguments[1] === a1.url).length;
    assert.equal(a1MediaInfoCalls, 1, `expected 1 mediaInfo for a1, got ${a1MediaInfoCalls}`);
  });

  it('does not prewarm when parallelAudioPrewarm is not enabled', async (t) => {
    const v1 = stream('https://v.noprewarm.test/v1.mkv', '2160p');
    const v2 = stream('https://v.noprewarm.test/v2.mkv', '1440p');
    const v3 = stream('https://v.noprewarm.test/v3.mkv', '1080p');
    const v4 = stream('https://v.noprewarm.test/v4.mkv', '720p');
    const a1 = stream('https://a.noprewarm.test/a1.mkv', '480p', true);

    const events: string[] = [];
    let releaseVideo!: () => void;
    const videoGate = new Promise<void>((resolve) => {
      releaseVideo = resolve;
    });

    mockProbes(t, async (url) => {
      if (url === a1.url) {
        events.push('audio');
        return media(false, 'por');
      }
      if (url === v1.url) {
        events.push('video-start');
        await videoGate;
        events.push('video-end');
        return media(true);
      }
      return media(false);
    });

    // Without prewarm, audio must not be probed while video is pending.
    // Release video immediately after a tick so selection can proceed.
    setTimeout(() => releaseVideo(), 20);
    const pair = await selectMuxPairAsync([v1, v2, v3, v4, a1]);

    assert.ok(pair);
    assert.equal(pair.audio.url, a1.url);
    // audio probe should not have started before video ended
    const audioIdx = events.indexOf('audio');
    const videoEndIdx = events.indexOf('video-end');
    assert.ok(audioIdx === -1 || videoEndIdx === -1 || audioIdx > videoEndIdx,
      `audio started before video ended: ${JSON.stringify(events)}`);
  });

  it('reuses PT-BR track from the winning video without opening an external audio', async (t) => {
    const v1 = stream('https://v.self.test/v1.mkv', '2160p', true); // video carries PT-BR
    const v2 = stream('https://v.self.test/v2.mkv', '1080p');
    const v3 = stream('https://v.self.test/v3.mkv', '720p');
    const v4 = stream('https://v.self.test/v4.mkv', '480p');
    // External audio candidate exists but must NOT be opened.
    const aExt = stream('https://a.self.test/external.mkv', '480p', true);

    const { opened, info } = mockProbes(t, (url) => {
      if (url === v1.url) return media(true, 'por');
      if (url === aExt.url) return media(false, 'por');
      return media(false);
    });

    const pair = await selectMuxPairAsync([v1, v2, v3, v4, aExt]);

    assert.ok(pair);
    assert.equal(pair.video.url, v1.url);
    assert.equal(pair.audio.url, v1.url);
    assert.equal(pair.audioTrackIndex, 0);
    assert.equal(pair.audioLanguage, 'Portuguese');

    // No external audio URL should have been opened at all.
    const aExtOpens = opened.filter((u) => u === aExt.url).length;
    assert.equal(aExtOpens, 0, `external audio should not be opened; opened=${JSON.stringify(opened)}`);
    const aExtMedia = info.mock.calls.filter((c: any) => c.arguments[1] === aExt.url).length;
    assert.equal(aExtMedia, 0, `external audio mediaInfo should not be called; calls=${aExtMedia}`);
  });

  it('does not stall pool when reused prewarm hangs and candidate timeout aborts the wait', async (t) => {
    const v1 = stream('https://v.timeout.test/v1.mkv', '2160p');
    const v2 = stream('https://v.timeout.test/v2.mkv', '1440p');
    const v3 = stream('https://v.timeout.test/v3.mkv', '1080p');
    const v4 = stream('https://v.timeout.test/v4.mkv', '720p');
    const a1 = stream('https://a.timeout.test/a1.mkv', '480p', true); // prewarmed but hangs
    const a2 = stream('https://b.timeout.test/a2.mkv', '360p', true); // fallback donor

    const { opened } = mockProbes(t, async (url) => {
      if (url === a1.url) {
        // hang forever; prewarm wrapper should be interrupted by candidate timeout
        await new Promise(() => {});
        return media(false, 'por');
      }
      if (url === a2.url) return media(false, 'por');
      if (url === v1.url) return media(true);
      return media(false);
    });

    const pair = await selectMuxPairAsync([v1, v2, v3, v4, a1, a2], {
      parallelAudioPrewarm: true,
    });

    assert.ok(pair);
    assert.equal(pair.video.url, v1.url);
    assert.equal(pair.audio.url, a2.url);
    assert.equal(pair.audioLanguage, 'Portuguese');
    // a1 was opened by prewarm once; a2 opened by sliding window.
    assert.equal(opened.filter((u) => u === a1.url).length, 1);
    assert.equal(opened.filter((u) => u === a2.url).length, 1);
  });

  it('does not reuse assumed und track from trusted video and uses confirmed external donor', async (t) => {
    const v1 = {
      ...stream('https://v.assumed.test/v1.mkv', '2160p'),
      addon: { name: 'TrustedAddon', preset: { id: 'trusted', type: 'test', options: {} } },
      parsedFile: {
        audioChannels: ['2.0'],
        visualTags: [],
        audioTags: [],
        languages: [],
        resolution: '2160p',
        audioTracks: [{ lang: 'und', channels: '2.0' }],
      },
    } as unknown as ParsedStream;
    const v2 = stream('https://v.assumed.test/v2.mkv', '1080p');
    const v3 = stream('https://v.assumed.test/v3.mkv', '720p');
    const v4 = stream('https://v.assumed.test/v4.mkv', '480p');
    const aExt = stream('https://a.assumed.test/external.mkv', '480p', true);

    const { opened } = mockProbes(t, (url) => {
      if (url === v1.url) return media(true, 'und'); // single unlabelled track
      if (url === aExt.url) return media(false, 'por');
      return media(false);
    });

    const pair = await selectMuxPairAsync([v1, v2, v3, v4, aExt], {
      trustedAudioAddons: ['TrustedAddon'],
    });

    assert.ok(pair);
    assert.equal(pair.video.url, v1.url);
    assert.equal(pair.audio.url, aExt.url);
    assert.equal(pair.audioLanguage, 'Portuguese');
    assert.equal(pair.audioTrackIndex, 0);
    // external donor must have been opened (self-audio assumed must not short-circuit)
    assert.equal(opened.filter((u) => u === aExt.url).length, 1);
  });

  it('does not demote a prewarm-confirmed donor with >2s duration diff below unprobed candidates', async (t) => {
    const v1 = stream('https://v.softdiff.test/v1.mkv', '2160p');
    const aConfirmed = stream('https://a.softdiff-good.test/pt.mp4', '480p', true);
    const foreignFail = Array.from({ length: 10 }, (_, i) =>
      stream(`https://a.softdiff-bad${i}.test/dual-${i}.mkv`, '1080p', false)
    );

    mockProbes(t, async (url) => {
      if (url === v1.url) {
        await new Promise((r) => setTimeout(r, 40));
        return { ...media(true), duration: 7200 };
      }
      if (url === aConfirmed.url) {
        return { ...media(false, 'por'), duration: 7210 };
      }
      return media(false, 'rus');
    });

    const pair = await selectMuxPairAsync([v1, ...foreignFail, aConfirmed], {
      parallelAudioPrewarm: true,
    });

    assert.ok(pair);
    assert.equal(pair.video.url, v1.url);
    assert.equal(pair.audio.url, aConfirmed.url);
    assert.equal(pair.audioLanguage, 'Portuguese');
  });

  it('accepts >90s (<=1.5%, capped at 150s) labelled audio diff on long movies and settles inside waitBudgetMs', async (t) => {
    const v1 = stream('https://v.longfilm.test/v1.mkv', '2160p');
    const a1 = stream('https://a.longfilm.test/pt1.mp4', '1080p', true);
    const aSlow = stream('https://a.longfilm.test/pt2.mp4', '1080p', true);

    mockProbes(t, async (url) => {
      if (url === v1.url) return { ...media(true), duration: 12033 };
      if (url === a1.url) return { ...media(false, 'por'), duration: 12126 }; // 93s diff (<1.5%)
      await new Promise((r) => setTimeout(r, 4000));
      return { ...media(false, 'por'), duration: 12033 };
    });

    const started = Date.now();
    const pair = await selectMuxPairAsync([v1, a1, aSlow], {
      waitBudgetMs: 1800,
    });
    const elapsed = Date.now() - started;

    assert.ok(pair);
    assert.equal(pair.audio.url, a1.url);
    assert.ok(elapsed < 1200, `expected early settle inside waitBudgetMs, got ${elapsed}ms`);
  });
});
