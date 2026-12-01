import { beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { muxProbe, resetMuxProbeState, selectMuxPairAsync } from './index.js';
import type { ParsedStream } from '../db/schemas.js';
import type { MediaInfoRecord } from '../media-info/record.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { setLogLevel } from '../logging/logger.js';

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
    async (_path, url, signal) => infoFor(url, signal)
  );
  return { opened, info };
}

function logLines(t: TestContext, marker: string) {
  const previous = process.env.LOG_LEVEL;
  setLogLevel('info');
  const lines: Record<string, unknown>[] = [];
  const onLine = ({ line }: { line: string }) => {
    if (line.includes(marker)) {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    }
  };
  logRingBuffer.bus.on('line', onLine);
  t.after(() => {
    logRingBuffer.bus.removeListener('line', onLine);
    setLogLevel(previous ?? 'error');
  });
  return lines;
}

function diagnostics(t: TestContext) {
  return logLines(t, 'selectMuxPairAsync: diagnostics');
}

function circuitEvents(t: TestContext) {
  return logLines(t, 'probe_circuit_');
}

beforeEach(() => resetMuxProbeState());

describe('Stream Merge Fase 37', () => {
  it('defers an origin after three video failures and tests the next origin', async (t) => {
    const a = Array.from({ length: 4 }, (_, i) =>
      stream(`https://a.f37.example/${i}.mkv`, `${2160 - i * 108}p`)
    );
    const b = stream('https://b.f37.example/good.mkv', '1728p');
    const audio = stream('https://b.f37.example/audio.mkv', '360p', true);
    const { opened } = mockProbes(t, (url) => {
      if (url.includes('a.f37.example')) throw new Error('transport failed');
      return media(true, ...(url.includes('/audio.mkv') ? ['por'] : []));
    });
    const events = circuitEvents(t);
    const pair = await selectMuxPairAsync([...a, b, audio]);
    assert.ok(pair);
    assert.equal(pair.video, b);
    assert.equal(pair.audio, audio);
    assert.deepEqual(
      opened.slice(0, 5),
      [...a.slice(0, 3), b, audio].map((s) => s.url)
    );
    assert.ok(!opened.includes(a[3].url));
    assert.ok(events.some((event) => event.reason === 'probe_circuit_open'));
    assert.ok(
      !events.some((event) => event.reason === 'probe_circuit_fallback')
    );
  });

  it('falls back to the only deferred origin and never opens the tenth', async (t) => {
    const candidates = Array.from({ length: 4 }, (_, i) =>
      stream(`https://only.f37.example/${i}.mkv`, `${2160 - i * 108}p`)
    );
    const exhausted = Array.from({ length: 10 }, (_, i) =>
      stream(`https://nine.f37.example/${i}.mkv`, `${2160 - i * 108}p`)
    );
    const audio = stream(
      'https://only.f37.example/audio.mkv?token=secret',
      '360p',
      true
    );
    const { opened } = mockProbes(t, (url) => {
      if (url.includes('nine.f37.example') || /\/[0-2]\.mkv$/.test(url)) {
        throw new Error('transport failed');
      }
      return media(true, ...(url.includes('/audio.mkv') ? ['por'] : []));
    });
    const events = circuitEvents(t);
    const pair = await selectMuxPairAsync([...candidates, audio]);
    assert.ok(pair);
    assert.equal(pair.video, candidates[3]);
    assert.equal(pair.audio, audio);
    assert.ok(opened.includes(candidates[3].url));
    const exhaustedStart = opened.length;
    assert.equal(await selectMuxPairAsync(exhausted), null);
    assert.deepEqual(
      opened.slice(exhaustedStart),
      exhausted.slice(0, 9).map((candidate) => candidate.url)
    );
    assert.ok(!opened.includes(exhausted[9].url));
    assert.ok(events.some((event) => event.reason === 'probe_circuit_open'));
    assert.ok(
      events.some((event) => event.reason === 'probe_circuit_fallback')
    );
    assert.ok(!JSON.stringify(events).includes('secret'));
  });

  it('does not defer an origin for repeated no_video_track results', async (t) => {
    const a = Array.from({ length: 4 }, (_, i) =>
      stream(`https://content.f37.example/${i}.mkv`, `${2160 - i * 108}p`)
    );
    const b = stream('https://video.f37.example/good.mkv', '720p');
    const { opened } = mockProbes(t, (url) =>
      url.includes('content.f37.example') ? media(false, 'por') : media(true)
    );
    await selectMuxPairAsync([...a, b]);
    assert.equal(opened.length, 5);
    assert.ok(opened.includes(a[3].url));
  });

  it('does not leak deferral into the next selection', async (t) => {
    const pools = Array.from({ length: 2 }, () =>
      Array.from({ length: 3 }, (_, i) =>
        stream(`https://reset.f37.example/${i}.mkv`, `${2160 - i * 108}p`)
      )
    );
    let fail = true;
    const { opened, info } = mockProbes(t, (url) => {
      if (fail) throw new Error('transport failed');
      return media(true, ...(url.includes('/audio.mkv') ? ['por'] : []));
    });
    assert.equal(await selectMuxPairAsync(pools[0]), null);
    fail = false;
    const audio = stream('https://reset.f37.example/audio.mkv', '360p', true);
    const pair = await selectMuxPairAsync([...pools[1], audio]);
    assert.ok(pair);
    assert.equal(pair.video, pools[1][0]);
    assert.equal(opened.length, 7);
    assert.equal(info.mock.callCount(), 7);
  });

  it('opens the audio circuit after three failures and accepts PT from the next origin', async (t) => {
    const video = stream('https://video.audio37.example/video.mkv', '2160p');
    const a = Array.from({ length: 4 }, (_, i) =>
      stream(`https://a.audio37.example/${i}.mkv`, `${720 - i * 72}p`, true)
    );
    const b = stream('https://b.audio37.example/pt.mkv', '360p', true);
    const { opened } = mockProbes(t, (url) => {
      if (url.includes('a.audio37.example')) {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
      return media(true, ...(url === b.url ? ['por' as const] : []));
    });
    const pair = await selectMuxPairAsync([video, ...a, b]);
    assert.ok(pair);
    assert.equal(pair.audio, b);
    assert.equal(pair.audioTrackIndex, 0);
    assert.ok(!opened.includes(a[3].url));
  });

  it('uses one MediaInfo call for the same URL and selects the relative PT index', async (t) => {
    const url = 'https://same.f37.example/movie.mkv?token=not-logged';
    const video = stream(url, '2160p');
    const audio = stream(url, '1080p', true);
    const { opened, info } = mockProbes(t, () => media(true, 'eng', 'por'));
    const pair = await selectMuxPairAsync([video, audio]);
    assert.ok(pair);
    assert.equal(pair.audio, audio);
    assert.equal(pair.audioTrackIndex, 1);
    assert.equal(pair.audioLanguage, 'Portuguese');
    assert.equal(opened.length, 1);
    assert.equal(info.mock.callCount(), 1);
  });

  it('keeps trusted single und accepted and double und rejected on reuse', async (t) => {
    const singleUrl = 'https://single.trust37.example/movie.mkv';
    const doubleUrl = 'https://double.trust37.example/movie.mkv';
    const { info } = mockProbes(t, (url) =>
      media(true, undefined, ...(url === doubleUrl ? [undefined] : []))
    );
    const single = await selectMuxPairAsync(
      [stream(singleUrl, '2160p'), stream(singleUrl, '1080p', true)],
      { trustedAudioAddons: ['test'] }
    );
    assert.ok(single);
    assert.equal(single.audioTrackIndex, 0);
    assert.equal(
      await selectMuxPairAsync(
        [stream(doubleUrl, '2160p'), stream(doubleUrl, '1080p', true)],
        { trustedAudioAddons: ['test'] }
      ),
      null
    );
    assert.equal(info.mock.callCount(), 2);
  });

  it('reports aborted ffprobe as probe_timeout without leaking its error', async (t) => {
    const bad = stream(
      'https://timeout.f37.example/video.mkv?token=secret',
      '2160p'
    );
    mockProbes(t, () => {
      const error = new Error('sensitive stderr');
      error.name = 'AbortError';
      throw error;
    });
    const lines = diagnostics(t);
    assert.equal(await selectMuxPairAsync([bad]), null);
    const candidates = lines.at(-1)?.candidates as Record<string, unknown>[];
    assert.equal(candidates[0].status, 'probe_timeout');
    assert.ok(!JSON.stringify(lines).includes('sensitive stderr'));
    assert.ok(!JSON.stringify(lines).includes('token=secret'));
  });
});
