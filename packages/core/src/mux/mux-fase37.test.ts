import {
  afterEach,
  beforeEach,
  describe,
  it,
  type TestContext,
} from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  deferSlowVideoOrigin,
  hasIncompatibleFrameRate,
  muxProbe,
  resetMuxProbeState,
  selectMuxPairAsync,
} from './index.js';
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

function mockAudioOrder(
  t: TestContext,
  videoUrl: string,
  audioFor: (
    url: string,
    signal?: AbortSignal
  ) => MediaInfoRecord | Promise<MediaInfoRecord>
) {
  const attemptedAsVideo = new Set<string>();
  let videoFailures = 0;
  return mockProbes(t, (url, signal) => {
    if (url === videoUrl) return media(true);
    if (!attemptedAsVideo.has(url) && videoFailures < 2) {
      attemptedAsVideo.add(url);
      videoFailures++;
      throw new Error('video probe failed');
    }
    return audioFor(url, signal);
  });
}

function mockResolvedProbes(t: TestContext, redirected: boolean) {
  t.mock.method(muxProbe, 'open', async (url: string) => ({
    file: {
      size: 32 * 1024 * 1024,
      resolvedUrl: redirected
        ? url.replace('-origin.f43.test', '-final.f43.test')
        : url,
      open: async () => Readable.from([]),
    },
    sequential: false,
  }));
  t.mock.method(muxProbe, 'mediaInfo', async () => media(true, 'por'));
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

const previousProbeConcurrency = process.env.AIOMUX_PROBE_CONCURRENCY;
beforeEach(() => {
  resetMuxProbeState();
  // These suites exercise the legacy 3-wide parallel batches.
  process.env.AIOMUX_PROBE_CONCURRENCY = '3';
});
afterEach(() => {
  if (previousProbeConcurrency === undefined)
    delete process.env.AIOMUX_PROBE_CONCURRENCY;
  else process.env.AIOMUX_PROBE_CONCURRENCY = previousProbeConcurrency;
});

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

describe('audio language priority (Fase 38)', () => {
  it('probes PT-BR audio and skips higher-scored English/Hindi audio', async (t) => {
    const video = stream('https://target.test/video', '2160p');
    const english = stream('https://target.test/english', '1080p');
    english.parsedFile.languages = ['English', 'Hindi'];
    const portuguese = stream('https://target.test/portuguese', '720p', true);
    const { opened } = mockAudioOrder(t, video.url!, (url) =>
      media(false, url === english.url ? 'eng' : 'por')
    );

    const pair = await selectMuxPairAsync([video, english, portuguese]);

    assert.ok(pair);
    assert.equal(pair.audio, portuguese);
    assert.equal(pair.audioTrackIndex, 0);
    assert.deepEqual(opened.slice(-1), [portuguese.url]);
    assert.equal(opened.filter((u) => u === english.url).length, 1);
  });

  it('probes a trusted unlabelled addon and skips a higher-scored unknown', async (t) => {
    const video = stream('https://trusted-priority.test/video', '2160p');
    const unknown = stream('https://trusted-priority.test/unknown', '1080p');
    const trusted = stream('https://trusted-priority.test/trusted', '720p');
    trusted.addon.name = 'Trusted';
    trusted.parsedFile.languages = [];
    trusted.parsedFile.audioTracks = [];
    const events = diagnostics(t);
    const { opened } = mockAudioOrder(t, video.url!, (url) =>
      media(false, ...(url === trusted.url ? [undefined] : ['eng']))
    );

    const pair = await selectMuxPairAsync([video, unknown, trusted], {
      trustedAudioAddons: ['Trusted'],
    });

    assert.ok(pair);
    assert.equal(pair.audio, trusted);
    assert.equal(pair.audioTrackIndex, 0);
    assert.deepEqual(opened.slice(-1), [trusted.url]);
    assert.equal(opened.filter((u) => u === unknown.url).length, 1);
    const candidates = events.at(-1)?.candidates as
      { role: string; path: string; status: string }[] | undefined;
    assert.equal(
      candidates?.find(
        (candidate) =>
          candidate.role === 'audio' && candidate.path === '/trusted'
      )?.status,
      'assumed_unlabelled'
    );
  });

  it('preserves global order without explicit languages or trusted addons', async (t) => {
    const video = stream('https://stable-global.test/video', '2160p');
    const higher = stream('https://stable-global.test/higher', '1080p');
    const lower = stream('https://stable-global.test/lower', '720p');
    higher.parsedFile.languages = [];
    higher.parsedFile.audioTracks = [];
    lower.parsedFile.languages = [];
    lower.parsedFile.audioTracks = [];
    const { opened } = mockAudioOrder(t, video.url!, (url) =>
      media(false, url === higher.url ? 'eng' : 'por')
    );

    const pair = await selectMuxPairAsync([video, higher, lower]);

    assert.ok(pair);
    assert.equal(pair.audio, lower);
    assert.deepEqual(opened.slice(-2), [higher.url, lower.url]);
  });

  it('preserves global order between two PT-BR candidates', async (t) => {
    const video = stream('https://stable-target.test/video', '2160p');
    const higher = stream('https://stable-target.test/higher', '1080p', true);
    const lower = stream('https://stable-target.test/lower', '720p', true);
    const { opened } = mockAudioOrder(t, video.url!, (url) =>
      media(false, url === higher.url ? 'eng' : 'por')
    );

    const pair = await selectMuxPairAsync([video, higher, lower]);

    assert.ok(pair);
    assert.equal(pair.audio, lower);
    assert.deepEqual(opened.slice(-2), [higher.url, lower.url]);
  });

  it('keeps original ranking positions in reordered audio diagnostics', async (t) => {
    const video = stream('https://positions.test/video', '2160p');
    const english = stream('https://positions.test/english', '1080p');
    const portuguese = stream(
      'https://positions.test/portuguese',
      '720p',
      true
    );
    const events = diagnostics(t);
    mockAudioOrder(t, video.url!, (url) =>
      media(false, url === english.url ? 'eng' : 'por')
    );

    const pair = await selectMuxPairAsync([video, english, portuguese]);

    assert.ok(pair);
    const candidates = events.at(-1)?.candidates as
      { role: string; position: number }[] | undefined;
    assert.deepEqual(
      candidates
        ?.filter((candidate) => candidate.role === 'audio')
        .map((candidate) => candidate.position),
      [3]
    );
  });
});

describe('audio language and batch completion (Fase 39)', () => {
  function pendingAudio(
    url: string,
    signal: AbortSignal | undefined,
    aborted: string[],
    siblingAbortSignals?: boolean[]
  ): Promise<MediaInfoRecord> {
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        aborted.push(url);
        siblingAbortSignals?.push(signal?.aborted === true);
        reject(signal?.reason ?? new Error('aborted'));
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  for (const [index, trackLanguage] of [
    'por',
    'pt',
    'Portuguese',
    'pt-BR',
    'pt_BR',
    'por-BR',
    'por_BR',
  ].entries()) {
    it(`accepts ${trackLanguage} for a PT-BR preference`, async (t) => {
      const video = stream(`https://accepted-${index}.f39.test/video`, '2160p');
      const audio = stream(`https://accepted-${index}.f39.test/audio`, '720p');
      mockAudioOrder(t, video.url!, () => media(false, trackLanguage));

      const pair = await selectMuxPairAsync([video, audio], {
        language: 'Portuguese (Brazil)',
      });

      assert.ok(pair);
      assert.equal(pair.audio, audio);
      assert.equal(pair.audioTrackIndex, 0);
    });
  }

  for (const [id, trackLanguage] of [
    ['english', 'eng'],
    ['spanish', 'spa'],
    ['pt-pt', 'pt-PT'],
    ['pt_pt', 'pt_PT'],
    ['portugal', 'Portuguese (Portugal)'],
  ]) {
    it(`rejects ${trackLanguage} for a PT-BR preference`, async (t) => {
      const video = stream(`https://rejected-${id}.f39.test/video`, '2160p');
      const audio = stream(`https://rejected-${id}.f39.test/audio`, '720p');
      mockAudioOrder(t, video.url!, () => media(false, trackLanguage));

      assert.equal(
        await selectMuxPairAsync([video, audio], {
          language: 'Portuguese (Brazil)',
        }),
        null
      );
    });
  }

  it('keeps a Portuguese preference accepting a PT-BR track', async (t) => {
    const video = stream('https://preserve.f39.test/video', '2160p');
    const audio = stream('https://preserve.f39.test/audio', '720p');
    mockAudioOrder(t, video.url!, () => media(false, 'pt-BR'));

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.equal(pair.audio, audio);
  });

  it('keeps a generic Portuguese preference accepting a PT-PT track', async (t) => {
    const video = stream('https://preserve-pt.f39.test/video', '2160p');
    const audio = stream('https://preserve-pt.f39.test/audio', '720p');
    mockAudioOrder(t, video.url!, () => media(false, 'pt-PT'));

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.equal(pair.audio, audio);
  });

  it('returns the first confirmed audio before slow siblings reach the deadline', async (t) => {
    const video = stream('https://deadline.f39.test/video', '2160p');
    const slowHigher = stream(
      'https://deadline.f39.test/slow-higher',
      '1080p',
      true
    );
    const fast = stream('https://deadline.f39.test/fast', '720p', true);
    const slowLower = stream(
      'https://deadline.f39.test/slow-lower',
      '576p',
      true
    );
    const aborted: string[] = [];
    mockAudioOrder(t, video.url!, async (url, signal) => {
      if (url !== fast.url) return pendingAudio(url, signal, aborted);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return media(false, 'eng', 'pt-BR');
    });

    const pair = await selectMuxPairAsync(
      [video, slowHigher, fast, slowLower],
      { language: 'Portuguese (Brazil)', timeoutMs: 150 }
    );

    assert.ok(pair);
    assert.equal(pair.audio, fast);
    assert.equal(pair.audioTrackIndex, 1);
    assert.equal(pair.audioLanguage, 'Portuguese (Brazil)');
  });

  it('aborts only slow siblings and emits one winner diagnostic without failures', async (t) => {
    const video = stream('https://abort.f39.test/video', '2160p');
    const slowHigher = stream(
      'https://abort.f39.test/slow-higher',
      '1080p',
      true
    );
    const fast = stream('https://abort.f39.test/fast', '720p', true);
    const slowLower = stream('https://abort.f39.test/slow-lower', '576p', true);
    const aborted: string[] = [];
    const siblingAbortSignals: boolean[] = [];
    const parent = new AbortController();
    const events = diagnostics(t);
    const rejectionLogs = logLines(
      t,
      'selectMuxPairAsync: audio candidate rejected'
    );
    const circuits = circuitEvents(t);
    mockAudioOrder(t, video.url!, async (url, signal) => {
      if (url !== fast.url)
        return pendingAudio(url, signal, aborted, siblingAbortSignals);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return media(false, 'pt-BR');
    });

    const pair = await selectMuxPairAsync(
      [video, slowHigher, fast, slowLower],
      {
        language: 'Portuguese (Brazil)',
        signal: parent.signal,
        timeoutMs: 150,
      }
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.ok(pair);
    assert.equal(pair.audio, fast);
    // Sliding-window + MAX_AUDIO_INFLIGHT_PER_ORIGIN=2: same-origin pool starts
    // 2 candidates (slowHigher + fast). Fast wins; only slowHigher was in-flight to abort.
    assert.deepEqual(siblingAbortSignals, [true]);
    assert.deepEqual(new Set(aborted), new Set([slowHigher.url]));
    assert.equal(parent.signal.aborted, false);
    assert.equal(rejectionLogs.length, 0);
    assert.equal(circuits.filter((event) => event.role === 'audio').length, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].outcome, 'pair');
    const candidates = events[0].candidates as {
      role: string;
      path: string;
      status: string;
      selectedAudioTrack: {
        index: number;
        language: string;
        audioTrackCount: number;
      } | null;
    }[];
    assert.equal(
      candidates.find((row) => row.role === 'audio' && row.path === '/fast')
        ?.status,
      'confirmed'
    );
    assert.deepEqual(
      candidates.find((row) => row.role === 'video' && row.path === '/video')
        ?.selectedAudioTrack,
      {
        index: 0,
        language: 'Portuguese (Brazil)',
        audioTrackCount: 1,
      }
    );
  });

  it('preserves failures and the nine-candidate cap across audio batches', async (t) => {
    const video = stream('https://video.cap39.example/video', '2160p');
    const failed = Array.from({ length: 3 }, (_, index) =>
      stream(`https://a.cap39.example/${index}`, `${1080 - index * 72}p`, true)
    );
    const rest = Array.from({ length: 7 }, (_, index) =>
      stream(`https://b.cap39.example/${index}`, `${720 - index * 36}p`, true)
    );
    const summaries = logLines(t, 'selectMuxPairAsync: no mux pair');
    const circuits = circuitEvents(t);
    const { opened } = mockProbes(t, (url) => {
      if (url === video.url) return media(true);
      if (url.includes('a.cap39.example')) throw new Error('transport failed');
      if (url === rest.at(-1)?.url) return media(false, 'por');
      return media(false, 'eng');
    });

    assert.equal(
      await selectMuxPairAsync([video, ...failed, ...rest], {
        language: 'Portuguese (Brazil)',
      }),
      null
    );
    assert.equal(opened.includes(rest.at(-1)!.url!), false);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].audioCandidatesAttempted, 9);
    assert.equal((summaries[0].audioFailures as unknown[]).length, 9);
    assert.ok(
      circuits.some(
        (event) =>
          event.role === 'audio' && event.reason === 'probe_circuit_open'
      )
    );
  });

  it('does not let audio without a target beat an assumed unlabelled track', async (t) => {
    const video = stream('https://assumed.f39.test/video', '2160p');
    const noTarget = stream('https://assumed.f39.test/english', '1080p');
    const assumed = stream('https://assumed.f39.test/assumed', '720p');
    const events = diagnostics(t);
    mockAudioOrder(t, video.url!, async (url) => {
      if (url === noTarget.url) return media(false, 'eng');
      await new Promise((resolve) => setTimeout(resolve, 5));
      return media(false, undefined);
    });

    const pair = await selectMuxPairAsync([video, noTarget, assumed], {
      language: 'Portuguese (Brazil)',
      trustedAudioAddons: ['test'],
    });

    assert.ok(pair);
    assert.equal(pair.audio, assumed);
    assert.equal(pair.audioTrackIndex, 0);
    const candidates = events.at(-1)?.candidates as
      { role: string; path: string; status: string }[] | undefined;
    assert.equal(
      candidates?.find((row) => row.role === 'audio' && row.path === '/assumed')
        ?.status,
      'assumed_unlabelled'
    );
  });

  it('prioritises generic por metadata for PT-BR and returns its relative index', async (t) => {
    const video = stream('https://generic.f39.test/video', '2160p');
    const english = stream('https://generic.f39.test/english', '1080p');
    const generic = stream('https://generic.f39.test/generic', '720p', true);
    generic.parsedFile.languages = [];
    generic.parsedFile.audioTracks = [{ lang: 'por', channels: '2.0' }];
    mockAudioOrder(t, video.url!, (url) =>
      url === generic.url ? media(false, 'eng', 'por') : media(false, 'pt-BR')
    );

    const pair = await selectMuxPairAsync([video, english, generic], {
      language: 'Portuguese (Brazil)',
    });

    assert.ok(pair);
    assert.equal(pair.audio, generic);
    assert.equal(pair.audioTrackIndex, 1);
  });
});

describe('video reprioritisation (Fase 40)', () => {
  function first4k(prefix: string, sharedOrigin = false): ParsedStream[] {
    return [0, 1, 2].map((index) =>
      stream(
        `https://${sharedOrigin ? prefix : `${prefix}-${index}`}.f40.test/${index}`,
        '2160p'
      )
    );
  }

  it('keeps the global first batch unchanged before reprioritising', async (t) => {
    const first = first4k('first');
    const next4k = stream('https://next-first.f40.test/video', '2160p');
    const hd = stream('https://hd-first.f40.test/video', '720p');
    const audio = stream('https://audio-first.f40.test/audio', '360p', true);
    const completed = new Set<string>();
    const { opened } = mockProbes(t, async (url) => {
      if (first.some((candidate) => candidate.url === url)) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        completed.add(url);
        throw new Error('4K failed');
      }
      if (url === hd.url) {
        assert.equal(completed.size, 3);
        return media(true);
      }
      if (url === next4k.url) return media(true);
      if (url === audio.url) return media(false, 'por');
      throw new Error('unexpected URL');
    });

    const pair = await selectMuxPairAsync([...first, next4k, hd, audio]);

    assert.ok(pair);
    assert.equal(pair.video, hd);
    assert.deepEqual(
      opened.slice(0, 3),
      first.map((candidate) => candidate.url)
    );
  });

  it('chooses 720p over the next 2160p after three 4K failures', async (t) => {
    const first = first4k('prefer');
    const next4k = stream('https://next-prefer.f40.test/video', '2160p');
    const hd = stream('https://hd-prefer.f40.test/video', '720p');
    const audio = stream('https://audio-prefer.f40.test/audio', '360p', true);
    const { opened } = mockProbes(t, (url) => {
      if (first.some((candidate) => candidate.url === url)) {
        throw new Error('4K failed');
      }
      if (url === next4k.url || url === hd.url) return media(true);
      if (url === audio.url) return media(false, 'por');
      throw new Error('unexpected URL');
    });

    const pair = await selectMuxPairAsync([...first, next4k, hd, audio]);

    assert.ok(pair);
    assert.equal(pair.video, hd);
    assert.equal(pair.audio, audio);
    assert.deepEqual(opened.slice(3, 6), [hd.url, audio.url, next4k.url]);
  });

  it('keeps 1080p before 720p in global order and diagnostic positions', async (t) => {
    const first = first4k('global');
    const next4k = stream('https://next-global.f40.test/video', '2160p');
    const fullHd = stream('https://full-global.f40.test/video', '1080p');
    const hd = stream('https://hd-global.f40.test/video', '720p');
    const audio = stream('https://audio-global.f40.test/audio', '360p', true);
    const events = diagnostics(t);
    const { opened } = mockProbes(t, (url) => {
      if (first.some((candidate) => candidate.url === url)) {
        throw new Error('4K failed');
      }
      if (url === audio.url) return media(false, 'por');
      return media(true);
    });

    const pair = await selectMuxPairAsync([
      ...first,
      next4k,
      fullHd,
      hd,
      audio,
    ]);

    assert.ok(pair);
    assert.equal(pair.video, fullHd);
    assert.deepEqual(opened.slice(3, 6), [fullHd.url, hd.url, audio.url]);
    const candidates = events.at(-1)?.candidates as
      { role: string; position: number }[] | undefined;
    assert.deepEqual(
      candidates
        ?.filter((candidate) => candidate.role === 'video')
        .map((candidate) => candidate.position),
      [1, 2, 3, 5, 6, 7]
    );
  });

  it('does not reprioritise when a 4K is confirmed in the first batch', async (t) => {
    const video = stream('https://video-confirmed.f40.test/video', '2160p');
    const audio = stream(
      'https://audio-confirmed.f40.test/audio',
      '2160p',
      true
    );
    const failure = stream('https://failure-confirmed.f40.test/video', '2160p');
    const hd = stream('https://hd-confirmed.f40.test/video', '720p');
    const events = diagnostics(t);
    mockProbes(t, (url) => {
      if (url === failure.url) throw new Error('4K failed');
      if (url === audio.url) return media(true, 'por');
      return media(true);
    });

    const pair = await selectMuxPairAsync([video, audio, failure, hd]);

    assert.ok(pair);
    assert.equal(pair.video, video);
    const candidates = events.at(-1)?.candidates as
      { role: string; position: number }[] | undefined;
    assert.deepEqual(
      candidates
        ?.filter((candidate) => candidate.role === 'video')
        .map((candidate) => candidate.position),
      [1, 2, 3]
    );
  });

  it('leaves the order unchanged without a remaining named low resolution', async (t) => {
    const first = first4k('unchanged');
    const next4k = stream('https://next-unchanged.f40.test/video', '2160p');
    const mid = stream('https://mid-unchanged.f40.test/video', '1440p');
    const audio = stream(
      'https://audio-unchanged.f40.test/audio',
      '1440p',
      true
    );
    const { opened } = mockProbes(t, (url) => {
      if (first.some((candidate) => candidate.url === url)) {
        throw new Error('4K failed');
      }
      if (url === audio.url) return media(true, 'por');
      return media(true);
    });

    const pair = await selectMuxPairAsync([...first, next4k, mid, audio]);

    assert.ok(pair);
    assert.equal(pair.video, next4k);
    assert.deepEqual(opened.slice(3, 6), [next4k.url, mid.url, audio.url]);
  });

  it('reprioritises at most once per selection', async (t) => {
    const first = first4k('once');
    const second4k = stream('https://second-once.f40.test/video', '2160p');
    const fullHd = stream('https://full-once.f40.test/video', '1080p');
    const hd = stream('https://hd-once.f40.test/video', '720p');
    const expected = stream('https://expected-once.f40.test/video', '2160p');
    const promoted = stream('https://promoted-once.f40.test/video', '2160p');
    const audio = stream('https://audio-once.f40.test/audio', '2160p', true);
    mockProbes(t, (url) => {
      if (
        [...first, second4k, fullHd, hd].some(
          (candidate) => candidate.url === url
        )
      ) {
        if (url === second4k.url) promoted.parsedFile.resolution = '720p';
        throw new Error('video failed');
      }
      if (url === audio.url) return media(false, 'por');
      return media(true);
    });

    const pair = await selectMuxPairAsync([
      ...first,
      second4k,
      fullHd,
      hd,
      expected,
      promoted,
      audio,
    ]);

    assert.ok(pair);
    assert.equal(pair.video, expected);
  });

  it('does not reintroduce a deferred origin while an alternative remains', async (t) => {
    const first = first4k('deferred', true);
    const deferredHd = stream('https://deferred.f40.test/720', '720p');
    const alternative = stream('https://alternative.f40.test/video', '1080p');
    const audio = stream('https://alternative.f40.test/audio', '1080p', true);
    const events = circuitEvents(t);
    const { opened } = mockProbes(t, (url) => {
      if (first.some((candidate) => candidate.url === url)) {
        throw new Error('origin failed');
      }
      if (url === audio.url) return media(false, 'por');
      return media(true);
    });

    const pair = await selectMuxPairAsync([
      ...first,
      deferredHd,
      alternative,
      audio,
    ]);

    assert.ok(pair);
    assert.equal(pair.video, alternative);
    assert.ok(!opened.includes(deferredHd.url));
    assert.ok(events.some((event) => event.reason === 'probe_circuit_open'));
    assert.ok(
      !events.some((event) => event.reason === 'probe_circuit_fallback')
    );
  });

  it('keeps the mandatory fallback when only the deferred origin remains', async (t) => {
    const first = first4k('only', true);
    const hd = stream('https://only.f40.test/720', '720p');
    const audio = stream('https://only.f40.test/audio', '360p', true);
    const events = circuitEvents(t);
    mockProbes(t, (url) => {
      if (first.some((candidate) => candidate.url === url)) {
        throw new Error('origin failed');
      }
      if (url === audio.url) return media(false, 'por');
      return media(true);
    });

    const pair = await selectMuxPairAsync([...first, hd, audio]);

    assert.ok(pair);
    assert.equal(pair.video, hd);
    assert.equal(pair.audio, audio);
    assert.ok(
      events.some((event) => event.reason === 'probe_circuit_fallback')
    );
  });
});

describe('resolved redirect URLs (Fase 43)', () => {
  it('uses final URLs only in the returned pair without mutating inputs or diagnostics', async (t) => {
    const videoUrl = 'https://video-origin.f43.test/disposable';
    const audioUrl = 'https://audio-origin.f43.test/disposable';
    const video = stream(videoUrl, '1080p');
    const audio = stream(audioUrl, '1080p', true);
    mockResolvedProbes(t, true);
    const events = diagnostics(t);

    const pair = await selectMuxPairAsync([video, audio]);

    assert.ok(pair);
    assert.equal(pair.video.url, 'https://video-final.f43.test/disposable');
    assert.equal(pair.audio.url, 'https://audio-final.f43.test/disposable');
    assert.equal(pair.audioTrackIndex, 0);
    assert.equal(pair.audioLanguage, 'Portuguese');
    assert.notStrictEqual(pair.video, video);
    assert.notStrictEqual(pair.audio, audio);
    assert.equal(video.url, videoUrl);
    assert.equal(audio.url, audioUrl);
    const diagnostic = JSON.stringify(events);
    assert.match(diagnostic, /video-origin\.f43\.test/);
    assert.doesNotMatch(diagnostic, /-final\.f43\.test/);
  });

  it('keeps the original stream objects when there is no redirect', async (t) => {
    const video = stream('https://video-origin.f43.test/video', '1080p');
    const audio = stream('https://audio-origin.f43.test/audio', '1080p', true);
    mockResolvedProbes(t, false);

    const pair = await selectMuxPairAsync([video, audio]);

    assert.ok(pair);
    assert.strictEqual(pair.video, video);
    assert.strictEqual(pair.audio, audio);
    assert.equal(pair.audioTrackIndex, 0);
    assert.equal(pair.audioLanguage, 'Portuguese');
  });
});

describe('first confirmed video in a batch (Fase 44)', () => {
  function pendingVideo(
    url: string,
    signal: AbortSignal | undefined,
    aborted: string[]
  ): Promise<MediaInfoRecord> {
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        aborted.push(url);
        reject(signal?.reason ?? new Error('aborted'));
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  it('returns the first confirmed video before two slow siblings reach the deadline', async (t) => {
    const slowHigher = stream('https://slow-4k.f44.test/video', '2160p');
    const fast = stream('https://fast-hd.f44.test/video', '1080p');
    const slowLower = stream('https://slow-720.f44.test/video', '720p');
    const audio = stream('https://audio.f44.test/audio', '360p', true);
    const slow = [slowHigher, slowLower];
    const aborted: string[] = [];
    let abortedBeforeAudio: string[] = [];
    const parent = new AbortController();
    const { opened } = mockProbes(t, (url, signal) => {
      if (slow.some((candidate) => candidate.url === url)) {
        return pendingVideo(url, signal, aborted);
      }
      if (url === fast.url) return media(true);
      if (url === audio.url) {
        abortedBeforeAudio = [...aborted];
        return media(false, 'por');
      }
      throw new Error(`unexpected probe: ${url}`);
    });

    const pair = await selectMuxPairAsync(
      [slowHigher, fast, slowLower, audio],
      { timeoutMs: 100, signal: parent.signal }
    );

    assert.ok(pair);
    assert.equal(pair.video, fast);
    assert.equal(pair.audio, audio);
    assert.deepEqual(opened.slice(0, 3), [
      slowHigher.url,
      fast.url,
      slowLower.url,
    ]);
    assert.equal(parent.signal.aborted, false);
    assert.deepEqual(
      abortedBeforeAudio.sort(),
      slow.map((candidate) => candidate.url!).sort()
    );
  });

  it('does not turn local sibling aborts into failures or duplicate diagnostics', async (t) => {
    const video = stream('https://fast.f44-diag.test/video', '2160p');
    const slowHigher = stream('https://slow-hd.f44-diag.test/video', '1080p');
    const slowLower = stream('https://slow-720.f44-diag.test/video', '720p');
    const audio = stream('https://audio.f44-diag.test/audio', '360p');
    const slow = [slowHigher, slowLower];
    const attemptedAsVideo = new Set<string>();
    const aborted: string[] = [];
    mockProbes(t, (url, signal) => {
      if (url === video.url) return media(true);
      if (
        slow.some((candidate) => candidate.url === url) &&
        !attemptedAsVideo.has(url)
      ) {
        attemptedAsVideo.add(url);
        return pendingVideo(url, signal, aborted);
      }
      return media(false, 'eng');
    });
    const noPair = logLines(t, 'selectMuxPairAsync: no mux pair');
    const events = diagnostics(t);
    const circuits = circuitEvents(t);

    const pair = await selectMuxPairAsync([video, ...slow, audio], {
      timeoutMs: 100,
    });

    assert.equal(pair, null);
    assert.equal(new Set(aborted).size, 2);
    assert.equal(noPair.length, 1);
    assert.deepEqual(noPair[0]?.videoFailures, []);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.outcome, 'no_audio');
    assert.equal(circuits.length, 0);
  });

  for (const status of ['probe_failed', 'no_video_track'] as const) {
    it(`preserves ${status} and the 1080p fallback when the first batch has no winner`, async (t) => {
      const sharedOrigin = status === 'probe_failed';
      const first = [0, 1, 2].map((index) =>
        stream(
          `https://${sharedOrigin ? 'shared' : `first-${index}`}.f44-${status}.test/${index}`,
          '2160p'
        )
      );
      const deferred = stream(
        `https://${sharedOrigin ? 'shared' : 'deferred'}.f44-${status}.test/deferred`,
        '2160p'
      );
      const hd = stream(`https://hd.f44-${status}.test/video`, '1080p');
      const slow = stream(`https://slow.f44-${status}.test/video`, '720p');
      const audio = stream(
        `https://audio.f44-${status}.test/audio`,
        '360p',
        true
      );
      const events = diagnostics(t);
      const circuits = circuitEvents(t);
      const { opened } = mockProbes(t, async (url) => {
        if (first.some((candidate) => candidate.url === url)) {
          if (status === 'probe_failed') throw new Error('origin failed');
          return media(false);
        }
        if (url === slow.url) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return media(true);
        }
        if (url === audio.url) return media(false, 'por');
        return media(true);
      });

      const pair = await selectMuxPairAsync([
        ...first,
        deferred,
        hd,
        slow,
        audio,
      ]);

      assert.ok(pair);
      assert.equal(pair.video, hd);
      assert.equal(pair.audio, audio);
      assert.equal(opened.includes(deferred.url), false);
      assert.equal(events.length, 1);
      const candidates = events[0]?.candidates as Record<string, unknown>[];
      assert.deepEqual(
        candidates
          .filter(
            (candidate) =>
              candidate.role === 'video' && Number(candidate.position) <= 3
          )
          .map((candidate) => candidate.status),
        [status, status, status]
      );
      assert.equal(
        circuits.filter(
          (event) =>
            event.role === 'video' && event.reason === 'probe_circuit_open'
        ).length,
        sharedOrigin ? 1 : 0
      );
    });
  }

  it('isolates audio circuit failures from video on the same origin and defers slow video origins', async (t) => {
    const v1 = stream('https://shared-role.test/4k-movie.mkv', '2160p');
    const v2 = stream('https://alt-video.test/4k-alt.mkv', '2160p');
    const badAudios = Array.from({ length: 3 }, (_, i) =>
      stream(`https://shared-role.test/audio-${i}.mp4`, '1080p', true)
    );
    const goodAudio = stream('https://good-audio.test/pt.mp4', '1080p', true);

    mockProbes(t, (url) => {
      if (url.includes('shared-role.test/audio-')) {
        throw new Error('audio link dead');
      }
      if (url.includes('good-audio.test')) return media(false, 'por');
      return media(true);
    });

    // Selection 1: 3 audio failures on shared-role.test open audio:shared-role.test.
    const first = await selectMuxPairAsync([v1, v2, ...badAudios, goodAudio]);
    assert.ok(first);
    assert.equal(first.video, v1);
    assert.equal(first.audio, goodAudio);

    // Selection 2: video on shared-role.test must NOT be deferred by the audio failures.
    const second = await selectMuxPairAsync([v1, v2, goodAudio]);
    assert.ok(second);
    assert.equal(second.video, v1);

    // Deferring shared-role.test as a slow video host switches the next selection to v2.
    deferSlowVideoOrigin(v1.url!);
    const third = await selectMuxPairAsync([v1, v2, goodAudio]);
    assert.ok(third);
    assert.equal(third.video, v2);
  });

  it('diversifies Batch 1 across same-resolution origins instead of stalling all 3 slots on one host', async (t) => {
    const stalled = Array.from({ length: 3 }, (_, i) =>
      stream(`https://stalled-4k.test/${i}.mkv`, '2160p')
    );
    const healthyAlt = stream('https://fast-4k.test/good.mkv', '2160p');
    const audio = stream('https://fast-4k.test/audio.mp4', '1080p', true);

    const { opened } = mockProbes(t, (url) => {
      if (url.includes('stalled-4k.test')) throw new Error('origin slow');
      return media(url.includes('/good.mkv'), ...(url.includes('/audio.mp4') ? ['por'] : []));
    });

    const pair = await selectMuxPairAsync([...stalled, healthyAlt, audio]);
    assert.ok(pair);
    assert.equal(pair.video, healthyAlt);
    // Slot 3 of Batch 1 picked healthyAlt instead of stalled[2].
    assert.equal(opened.includes(stalled[2].url!), false);
    assert.equal(opened.includes(healthyAlt.url!), true);
  });

  it('rejects PAL 25fps speedup audio against 23.976fps video while allowing frame-duplicated same-duration re-encodes', async (t) => {
    assert.equal(hasIncompatibleFrameRate(23.976, 25, 1800, 1726), true);
    assert.equal(hasIncompatibleFrameRate(23.976, 50, 1800, 1726), true);
    assert.equal(hasIncompatibleFrameRate(23.976, 23.976, 1800, 1795), false);
    assert.equal(hasIncompatibleFrameRate(23.976, 29.97, 1800, 1795), false);
    // Same wall-clock duration (<=2s) means -r 25 frame duplication, not PAL speedup.
    assert.equal(hasIncompatibleFrameRate(23.976, 25, 1800, 1800.5), false);

    const video = { ...stream('https://fps-test.example/4k.mkv', '2160p'), duration: 1800_000 } as ParsedStream;
    const palAudio = stream('https://fps-pal.example/pt-pal.mp4', '1080p', true);
    const ntscAudio = stream('https://fps-ntsc.example/pt-ntsc.mp4', '1080p', true);

    mockProbes(t, (url) => {
      if (url.includes('/4k.mkv')) {
        return {
          duration: 1800,
          chapters: false,
          tracks: [{ type: 'video', index: 0, width: 3840, height: 2160, fps: 23.976 }],
        };
      }
      if (url.includes('/pt-pal.mp4')) {
        // 74s diff is under the 90s duration cap, so only the PAL/NTSC fps gate catches it.
        return {
          duration: 1726,
          chapters: false,
          tracks: [
            { type: 'video', index: 0, width: 1920, height: 1080, fps: 25 },
            { type: 'audio', index: 1, language: 'por', codec: 'aac', channels: 2 },
          ],
        };
      }
      return {
        duration: 1796,
        chapters: false,
        tracks: [
          { type: 'video', index: 0, width: 1920, height: 1080, fps: 23.976 },
          { type: 'audio', index: 1, language: 'por', codec: 'aac', channels: 2 },
        ],
      };
    });

    const pair = await selectMuxPairAsync([video, palAudio, ntscAudio]);
    assert.ok(pair);
    assert.equal(pair.video, video);
    assert.equal(pair.audio, ntscAudio);
  });

  it('does not strike an audio origin for siblings aborted when a winner settles', async (t) => {
    const video = stream('https://video.winner-abort.test/v.mkv', '2160p');
    const slow = [0, 1, 2].map((i) =>
      stream(`https://slow-abort.f44.test/${i}.mkv`, `${720 - i * 10}p`, true)
    );
    const fast = stream(
      'https://fast-abort.f44.test/pt.mkv',
      '240p',
      true
    );
    const aborted: string[] = [];
    mockProbes(t, (url, signal) => {
      if (url === video.url) return media(true);
      if (url === fast.url) return media(false, 'por');
      if (url.includes('slow-abort.f44.test')) {
        return pendingVideo(url, signal, aborted);
      }
      throw new Error(`unexpected probe: ${url}`);
    });
    const circuits = circuitEvents(t);

    for (let i = 0; i < 3; i++) {
      const pair = await selectMuxPairAsync([video, ...slow, fast], {
        timeoutMs: 500,
      });
      assert.ok(pair);
      assert.equal(pair.audio.url, fast.url);
    }
    assert.ok(aborted.length > 0, 'slow siblings should be aborted by winner');
    assert.deepEqual(
      circuits.filter((event) => event.role === 'audio'),
      [],
      'aborted audio siblings must not strike the origin'
    );
  });

  it('does not strike an audio origin when the global deadline aborts selection', async (t) => {
    const video = stream('https://video.dead-abort.test/v.mkv', '2160p');
    const slow = [0, 1, 2].map((i) =>
      stream(`https://slow-dead.f44.test/${i}.mkv`, `${720 - i * 10}p`, true)
    );
    const aborted: string[] = [];
    mockProbes(t, (url, signal) => {
      if (url === video.url) return media(true);
      if (url.includes('slow-dead.f44.test')) {
        return pendingVideo(url, signal, aborted);
      }
      throw new Error(`unexpected probe: ${url}`);
    });
    const circuits = circuitEvents(t);

    await assert.rejects(
      selectMuxPairAsync([video, ...slow], { timeoutMs: 150 }),
      /deadline_exceeded/
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(aborted.length > 0, 'deadline should abort in-flight audio probes');
    assert.deepEqual(
      circuits,
      [],
      'deadline aborts must not open or strike the audio circuit'
    );
  });
});
