import { afterEach, beforeEach, describe, it, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../index.js';
import { getMergeDonorStreams, processStreams } from './resources.js';
import type { AIOStreamsContext } from './types.js';
import {
  StreamMergeSchema,
  type ParsedStream,
  type UserData,
} from '../db/schemas.js';
import { StreamContext } from '../streams/index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import {
  injectMuxStreams,
  injectStreamMergeStreams,
  shouldInjectLegacyMux,
  streamMergeListWaitBudgetMs,
} from '../mux/inject.js';
import {
  muxListingProbeConcurrency,
  muxProbe,
  muxRegistry,
} from '../mux/index.js';
import { evaluateProxyStream } from '../streams/proxifier.js';
import { shouldCollectIndependentMergePool } from '../streams/utils.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { setLogLevel } from '../logging/logger.js';

function makeStream(overrides: Partial<ParsedStream> = {}): ParsedStream {
  return {
    id: Math.random().toString(),
    type: 'http',
    url: 'http://127.0.0.1:1/video.mkv',
    filename: 'Movie.1080p.WEB-DL.mkv',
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
      resolution: '1080p',
      quality: 'WEB-DL',
      audioChannels: [],
      visualTags: [],
      audioTags: [],
      languages: ['English'],
    },
    ...overrides,
  };
}

function resolveMerge(stream: ParsedStream) {
  return muxRegistry.resolve(stream.id.replace('stream-merge-', ''));
}

function findMerge(streams: ParsedStream[]): ParsedStream | undefined {
  return streams.find((stream) => stream.indexer === 'streammerge');
}

function parsedFile(
  overrides: Partial<NonNullable<ParsedStream['parsedFile']>> = {}
): NonNullable<ParsedStream['parsedFile']> {
  return {
    audioChannels: [],
    visualTags: [],
    audioTags: [],
    languages: ['English'],
    ...overrides,
  };
}

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function captureLogs(predicate: (line: string) => boolean): {
  lines: Record<string, unknown>[];
  stop: () => void;
} {
  const previous = process.env.LOG_LEVEL;
  setLogLevel('info');
  const lines: Record<string, unknown>[] = [];
  const onLine = (record: { line: string }) => {
    if (!predicate(record.line)) return;
    try {
      lines.push(JSON.parse(record.line) as Record<string, unknown>);
    } catch {
      // keep only structured events
    }
  };
  logRingBuffer.bus.on('line', onLine);
  return {
    lines,
    stop: () => {
      logRingBuffer.bus.removeListener('line', onLine);
      setLogLevel(previous ?? 'error');
    },
  };
}

function setServerGate(t: TestContext, enabled: boolean): void {
  const previous = process.env.STREAM_MERGE_ENABLED;
  if (enabled) process.env.STREAM_MERGE_ENABLED = '1';
  else delete process.env.STREAM_MERGE_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.STREAM_MERGE_ENABLED;
    else process.env.STREAM_MERGE_ENABLED = previous;
  });
}

function setBestOfBothGate(t: TestContext, enabled: boolean): void {
  const previous = process.env.STREAM_MERGE_BEST_OF_BOTH;
  process.env.STREAM_MERGE_BEST_OF_BOTH = enabled ? '1' : '0';
  t.after(() => {
    if (previous === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = previous;
  });
}

async function runPipeline(
  streams: ParsedStream[],
  streamMerge?: UserData['streamMerge'],
  options: {
    userData?: Partial<UserData>;
    sort?: (streams: ParsedStream[]) => ParsedStream[];
    refreshStreams?: () => Promise<ParsedStream[]>;
    hiddenDonors?: ParsedStream[];
    probeConcurrency?: number;
    proxify?: (
      streams: ParsedStream[]
    ) => Promise<{ streams: ParsedStream[]; error?: string }>;
    filterBlocklisted?: (
      streams: ParsedStream[],
      options?: { recordStatistics?: boolean }
    ) => Promise<ParsedStream[]>;
  } = {}
) {
  let sortedStreams: ParsedStream[] | undefined;
  const ctx = {
    userData: {
      preferredLanguages: ['Portuguese'],
      streamMerge,
      ...options.userData,
    } as UserData,
    addons: [],
    deduplicator: { deduplicate: async (value: ParsedStream[]) => value },
    filterer: {
      applyStreamExpressionFilters: async (value: ParsedStream[]) => value,
      generateFilterSummary: () => undefined,
      filterBlocklisted:
        options.filterBlocklisted ??
        (async (value: ParsedStream[]) => value),
    },
    precomputer: {
      precomputePreferred: async () => undefined,
    },
    sorter: {
      sort: async (value: ParsedStream[]) => {
        sortedStreams = options.sort?.(value) ?? value;
        return sortedStreams;
      },
    },
    limiter: { limit: async (value: ParsedStream[]) => value },
    proxifier: {
      proxify:
        options.proxify ??
        (async (value: ParsedStream[]) => ({ streams: value })),
    },
  } as unknown as AIOStreamsContext;
  const context = { type: 'movie', id: 'tt1234567' } as StreamContext;
  const result = await processStreams(
    ctx,
    streams,
    context,
    false,
    undefined,
    options.refreshStreams,
    streamMergeListWaitBudgetMs(streamMerge, 0),
    options.hiddenDonors,
    options.probeConcurrency
  );
  assert.ok(sortedStreams);
  return { result, sortedStreams };
}

function port1Audio(language: string, code: string): ParsedStream {
  return makeStream({
    url: 'http://127.0.0.1:1/audio.mkv',
    filename: `Movie.${code}.mkv`,
    addon: {
      instanceId: 'audio',
      preset: { id: 'audio', type: 'test', options: {} },
      manifestUrl: 'https://example.com/audio/manifest.json',
      enabled: true,
      name: 'Audio Addon',
      timeout: 60,
      formatPassthrough: true,
    },
    parsedFile: {
      audioChannels: ['2.0'],
      visualTags: [],
      audioTags: [],
      languages: [language],
      audioTracks: [{ lang: code, channels: '2.0' }],
    },
  });
}

describe('shouldInjectLegacyMux', () => {
  it('suppresses the legacy scan only when both features and the user option are enabled', () => {
    const enabled = { streamMerge: { enabled: true } } as UserData;
    assert.equal(shouldInjectLegacyMux(enabled, { MUX_ENABLED: '1' }), true);
    assert.equal(
      shouldInjectLegacyMux(enabled, { STREAM_MERGE_ENABLED: '1' }),
      true
    );
    assert.equal(
      shouldInjectLegacyMux(enabled, {
        MUX_ENABLED: '1',
        STREAM_MERGE_ENABLED: '1',
      }),
      false
    );
    assert.equal(
      shouldInjectLegacyMux({ streamMerge: { enabled: false } } as UserData, {
        MUX_ENABLED: '1',
        STREAM_MERGE_ENABLED: '1',
      }),
      true
    );
    assert.equal(
      shouldInjectLegacyMux({} as UserData, {
        MUX_ENABLED: '1',
        STREAM_MERGE_ENABLED: '1',
      }),
      true
    );
  });
});

describe('Stream Merge pipeline', () => {
  let prevBestOfBoth: string | undefined;

  beforeEach(() => {
    prevBestOfBoth = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_BEST_OF_BOTH = '0';
  });

  afterEach(() => {
    if (prevBestOfBoth === undefined)
      delete process.env.STREAM_MERGE_BEST_OF_BOTH;
    else process.env.STREAM_MERGE_BEST_OF_BOTH = prevBestOfBoth;
  });

  it('leaves the baseline unchanged with both gates at their defaults', async (t) => {
    setServerGate(t, false);
    const streams = [makeStream(), port1Audio('Portuguese', 'por')];
    const { result, sortedStreams } = await runPipeline(streams);
    assert.deepEqual(sortedStreams, streams);
    assert.deepEqual(result.streams, streams);
  });

  it('leaves the pipeline unchanged when the user gate is off', async (t) => {
    setServerGate(t, true);
    const streams = [makeStream(), port1Audio('Portuguese', 'por')];
    const { result, sortedStreams } = await runPipeline(streams, {
      enabled: false,
    });
    assert.deepEqual(sortedStreams, streams);
    assert.deepEqual(result.streams, streams);
  });

  it('leaves the pipeline unchanged when the server gate is off', async (t) => {
    setServerGate(t, false);
    const streams = [makeStream(), port1Audio('Portuguese', 'por')];
    const { result, sortedStreams } = await runPipeline(streams, {
      enabled: true,
    });
    assert.deepEqual(sortedStreams, streams);
    assert.deepEqual(result.streams, streams);
  });

  it('keeps the merge pending when no valid pair exists', async (t) => {
    setServerGate(t, true);
    const streams = [makeStream(), port1Audio('English', 'eng')];
    const { sortedStreams } = await runPipeline(streams, { enabled: true });
    assert.equal(sortedStreams.length, 3);
    const merged = sortedStreams.find(
      (stream) => stream.addon.name === 'AIOMux'
    );
    assert.ok(merged);
    assert.equal(await resolveMerge(merged), null);
  });

  it('does not fall back when the override language has no track', async (t) => {
    setServerGate(t, true);
    const streams = [makeStream(), port1Audio('Portuguese', 'por')];
    const { sortedStreams } = await runPipeline(streams, {
      enabled: true,
      language: 'Spanish',
    });
    assert.equal(sortedStreams.length, 3);
    const merged = sortedStreams.find(
      (stream) => stream.addon.name === 'AIOMux'
    );
    assert.ok(merged);
    assert.equal(await resolveMerge(merged), null);
  });

  it('returns a pinned pending merge without waiting for slow probes', async (t) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      await gate;
      return {
        file: {
          size: 1_048_576,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
          }
        : {
            chapters: false,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
              },
            ],
          }
    );
    const base = 'https://lazy-stream-merge.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;
    const synthetic = makeStream({
      url: `${base}/synthetic.mkv`,
      filename: 'Synthetic.2160p.mkv',
      indexer: 'streammux',
      parsedFile: {
        resolution: '2160p',
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
      },
    });
    synthetic.addon.preset.type = 'streammux';
    let timeout: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        injectStreamMergeStreams(
          [video, audio, synthetic],
          'http://localhost:3000',
          'Portuguese',
          undefined,
          true
        ),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error('injection waited for selection')),
            250
          );
        }),
      ]);
      clearTimeout(timeout);
      assert.equal(result.length, 4);
      const merged = result.at(-1)!;
      assert.equal(merged.indexer, 'streammerge');
      assert.equal(merged.filename, video.filename);
      assert.equal(merged.addon.pinPosition, 'top');
      assert.match(merged.originalDescription!, /AIOMux pending/);
      assert.match(
        merged.originalDescription!,
        /validated when playback starts; no pair is confirmed yet/
      );
      assert.deepEqual(opened, [], 'listing must not start probes');

      release();
      const ready = await resolveMerge(merged);
      assert.equal(ready?.videoUrl, video.url);
      assert.equal(ready?.audioUrl, audio.url);
      assert.ok(opened.includes(video.url!));
      assert.ok(opened.includes(audio.url!));
      assert.equal(opened.includes(synthetic.url!), false);
    } finally {
      clearTimeout(timeout);
      release();
    }
  });

  it('prewarms candidates during listing and joins the same selection on click', async (t) => {
    setServerGate(t, true);
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return {
        file: {
          size: 1_048_576,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(
      muxProbe,
      'mediaInfo',
      async (_path: string, url: string) => ({
        chapters: false,
        tracks: url.endsWith('/fresh.mkv')
          ? [{ type: 'video', index: 0, width: 1920, height: 1080 }]
          : [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
              },
            ],
      })
    );
    const base = 'https://refresh-stream-merge.test';
    const stale = makeStream({ url: `${base}/stale.mkv` });
    const staleAudio = port1Audio('Portuguese', 'por');
    staleAudio.url = `${base}/stale-audio.mkv`;
    const fresh = makeStream({ url: `${base}/fresh.mkv` });
    const freshAudio = port1Audio('Portuguese', 'por');
    freshAudio.url = `${base}/fresh-audio.mkv`;
    const synthetic = makeStream({
      url: `${base}/synthetic.mkv`,
      indexer: 'streammerge',
      parsedFile: {
        resolution: '2160p',
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
      },
    });
    synthetic.addon.preset.type = 'streammerge';
    let refreshes = 0;

    const { sortedStreams } = await runPipeline(
      [stale, staleAudio],
      { enabled: true },
      {
        refreshStreams: async () => {
          refreshes++;
          return [fresh, freshAudio, synthetic];
        },
      }
    );
    const merged = sortedStreams.find(
      (stream) => stream.addon.name === 'AIOMux'
    );
    assert.ok(merged);
    // Prewarm starts the single-flight selection as soon as the pending card
    // exists instead of waiting for the first click.
    const deadline = Date.now() + 2_000;
    while (opened.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(refreshes, 1);
    assert.deepEqual(opened, [
      `${base}/fresh.mkv`,
      `${base}/fresh-audio.mkv`,
    ]);

    // Clicking joins the already finished/in-flight prewarm: no second refresh
    // or probe batch, and synthetic Stream Merge donors stay filtered out.
    const resolved = await resolveMerge(merged);
    assert.ok(resolved);
    assert.equal(refreshes, 1);
    assert.deepEqual(opened, [
      `${base}/fresh.mkv`,
      `${base}/fresh-audio.mkv`,
    ]);
  });

  it('keeps Stream Merge out of legacy MUX donor selection', async () => {
    const streams = [makeStream(), port1Audio('Portuguese', 'por')];
    for (const stream of streams) {
      stream.addon.preset.type = 'streammerge';
    }
    const result = await injectMuxStreams(streams, 'http://localhost:3000');
    assert.equal(result, streams);
    assert.equal(result.length, 2);
  });

  it('rejects probe mismatches and inserts a valid merge before sort', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    setServerGate(t, true);
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    const dir = mkdtempSync(join(tmpdir(), 'stream-merge-pipeline-'));
    const videoFile = join(dir, 'video.mp4');
    const audioFile = join(dir, 'audio.mp4');
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=160x120:rate=5',
      '-c:v',
      'libx264',
      '-movflags',
      '+faststart',
      videoFile,
    ]);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:a',
      'aac',
      '-metadata:s:a:0',
      'language=por',
      '-movflags',
      '+faststart',
      audioFile,
    ]);

    const pad = Buffer.alloc(17 * 1024 * 1024);
    const bodies = new Map<string, Buffer>([
      ['/video.mp4', Buffer.concat([readFileSync(videoFile), pad])],
      ['/audio.mp4', Buffer.concat([readFileSync(audioFile), pad])],
    ]);
    const server = createServer((req, res) => {
      const body = bodies.get(req.url ?? '');
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (!match) {
        res.writeHead(200, { 'content-length': body.length }).end(body);
        return;
      }
      const start = match[1]
        ? Number(match[1])
        : body.length - Number(match[2]);
      const end = match[2]
        ? Math.min(body.length, Number(match[2]) + 1)
        : body.length;
      res
        .writeHead(206, {
          'content-length': end - start,
          'content-range': `bytes ${start}-${end - 1}/${body.length}`,
        })
        .end(body.subarray(start, end));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;

    try {
      const video = makeStream({
        url: `http://127.0.0.1:${port}/video.mp4`,
        languages: ['English'],
        regexMatched: { name: 'Trusted', index: 0 },
        regexScore: 90,
        keywordMatched: true,
        streamExpressionMatched: { name: 'Preferred', index: 0 },
        streamExpressionScore: 80,
        age: 24,
        torrent: { infoHash: 'a'.repeat(40), seeders: 42, private: true },
        library: true,
        seadex: { isBest: true, isSeadex: true, method: 'group' },
      });
      const audio = port1Audio('Portuguese', 'por');
      audio.url = `http://127.0.0.1:${port}/audio.mp4`;
      audio.size = 9_000;
      audio.regexScore = 10;
      audio.service = { id: 'realdebrid', cached: true };

      audio.parsedFile!.languages = ['Spanish'];
      audio.parsedFile!.audioTracks = [{ lang: 'spa', channels: '2.0' }];
      const mismatched = await runPipeline([video, audio], {
        enabled: true,
        language: 'Spanish',
      });
      assert.equal(mismatched.sortedStreams.length, 3);
      const mismatchMerged = mismatched.sortedStreams.find(
        (stream) => stream.addon.name === 'AIOMux'
      );
      assert.ok(mismatchMerged);
      assert.equal(await resolveMerge(mismatchMerged), null);

      const fallback = await runPipeline(
        [video, audio],
        { enabled: true },
        { userData: { preferredLanguages: ['Spanish'] } }
      );
      const fallbackMerged = fallback.sortedStreams.find(
        (stream) => stream.addon.name === 'AIOMux'
      );
      assert.ok(fallbackMerged);
      assert.match(fallbackMerged.originalDescription!, /Audio Spanish/);
      assert.match(fallbackMerged.originalDescription!, /pending/);
      const fallbackReady = await resolveMerge(fallbackMerged);
      assert.equal(fallbackReady, null);

      audio.parsedFile!.languages = ['Portuguese'];
      audio.parsedFile!.audioTracks = [{ lang: 'por', channels: '2.0' }];
      const { result, sortedStreams } = await runPipeline(
        [video, audio],
        { enabled: true, language: 'Portuguese' },
        {
          userData: { externalDownloads: true },
          sort: (streams) =>
            [...streams].sort(
              (a, b) => (b.regexScore ?? 0) - (a.regexScore ?? 0)
            ),
        }
      );
      const merged = sortedStreams.find(
        (stream) => stream.addon.name === 'AIOMux'
      );
      assert.ok(merged);
      assert.equal(sortedStreams.length, 3);
      assert.equal(merged.size, video.size);
      assert.equal(merged.parsedFile?.quality, 'WEB-DL');
      assert.equal(merged.parsedFile?.resolution, '1080p');
      assert.deepEqual(merged.languages, ['English']);
      assert.deepEqual(merged.parsedFile?.languages, ['English', 'Portuguese']);
      assert.equal(merged.regexScore, 90);
      assert.equal(merged.streamExpressionScore, 80);
      assert.deepEqual(merged.streamExpressionMatched, {
        name: 'Preferred',
        index: 0,
      });
      assert.equal(merged.age, 24);
      assert.equal(merged.torrent?.seeders, 42);
      assert.equal(merged.torrent?.private, true);
      assert.equal(merged.library, true);
      assert.deepEqual(merged.seadex, {
        isBest: true,
        isSeadex: true,
        method: 'group',
      });
      assert.ok(sortedStreams.indexOf(merged) < sortedStreams.indexOf(audio));
      assert.deepEqual(
        sortedStreams.map((stream) => stream.regexScore),
        [90, 90, 10]
      );
      assert.equal(merged.service, undefined);
      assert.match(merged.url!, /\/mux\/[0-9a-f-]+\/index\.m3u8$/);
      assert.match(merged.originalDescription!, /Video Addon/);
      assert.match(merged.originalDescription!, /no pair is confirmed yet/);
      assert.doesNotMatch(merged.originalDescription!, /Audio Addon/);
      const ready = await resolveMerge(merged);
      assert.ok(ready);
      assert.equal(ready.audioTrackIndex, 0);
      assert.equal(ready.audioUrl, audio.url);
      assert.ok(result.streams.includes(merged));
      assert.equal(
        result.streams.some(
          (stream) => stream.id === `${merged.id}-external-download`
        ),
        false
      );
      assert.equal(
        evaluateProxyStream(merged, {
          enabled: true,
          url: 'http://proxy.example.com',
          addons: ['*'],
          services: ['*'],
        }),
        'skip'
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins the merge to the top only when streamMerge.pinToTop is set (Fase 32)', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    setServerGate(t, true);
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    const dir = mkdtempSync(join(tmpdir(), 'stream-merge-pin-'));
    const videoFile = join(dir, 'video.mp4');
    const audioFile = join(dir, 'audio.mp4');
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=15:size=320x240:rate=10',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      videoFile,
    ]);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=duration=15',
      '-c:a',
      'mp3',
      '-metadata:s:a:0',
      'language=por',
      audioFile,
    ]);

    const pad = Buffer.alloc(17 * 1024 * 1024);
    const bodies = new Map([
      ['/video.mp4', Buffer.concat([readFileSync(videoFile), pad])],
      ['/audio.mp4', Buffer.concat([readFileSync(audioFile), pad])],
    ]);
    const server = createServer((req, res) => {
      const body = bodies.get(req.url ?? '');
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (!match) {
        res.writeHead(200, { 'content-length': body.length }).end(body);
        return;
      }
      const start = match[1]
        ? Number(match[1])
        : body.length - Number(match[2]);
      const end = match[2]
        ? Math.min(body.length, Number(match[2]) + 1)
        : body.length;
      res
        .writeHead(206, {
          'content-length': end - start,
          'content-range': `bytes ${start}-${end - 1}/${body.length}`,
        })
        .end(body.subarray(start, end));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;

    try {
      const video = makeStream({ url: `http://127.0.0.1:${port}/video.mp4` });
      const audio = port1Audio('Portuguese', 'por');
      audio.url = `http://127.0.0.1:${port}/audio.mp4`;
      audio.size = 18_000;

      const off = await runPipeline([video, audio], { enabled: true });
      const offMerged = off.sortedStreams.find(
        (stream) => stream.addon.name === 'AIOMux'
      );
      assert.ok(offMerged, 'a merge was inserted');
      assert.equal(offMerged.addon.pinPosition, undefined);

      const on = await runPipeline(
        [video, audio],
        { enabled: true, pinToTop: true },
        {}
      );
      const onMerged = on.sortedStreams.find(
        (stream) => stream.addon.name === 'AIOMux'
      );
      assert.ok(onMerged, 'a merge was inserted');
      assert.equal(onMerged.addon.pinPosition, 'top');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the pending list and pair identical with neutral merge defaults', async (t) => {
    setServerGate(t, true);
    const base = 'https://neutral-defaults.test';
    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: 1_048_576,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
          }
        : {
            chapters: false,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
              },
            ],
          }
    );
    const video = makeStream({ url: `${base}/video.mkv` });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;

    const bare = await runPipeline([video, audio], { enabled: true });
    const explicit = await runPipeline([video, audio], {
      enabled: true,
      onlyMerged: false,
      minResolution: undefined,
      maxResolution: undefined,
      videoAddons: [],
      audioAddons: [],
      streamTypes: [],
      filters: {
        qualities: { required: [], excluded: [], preferred: [] },
        videoCodecs: { required: [], excluded: [], preferred: [] },
        visualTags: { required: [], excluded: [], preferred: [] },
        audioCodecs: { required: [], excluded: [], preferred: [] },
        audioChannels: { required: [], excluded: [], preferred: [] },
      },
    });

    const bareMerge = findMerge(bare.sortedStreams);
    const explicitMerge = findMerge(explicit.sortedStreams);
    assert.ok(bareMerge);
    assert.ok(explicitMerge);
    const shape = (list: ParsedStream[], merge: ParsedStream) =>
      list.map((stream) => (stream === merge ? 'merge' : stream.id));
    assert.deepEqual(
      shape(explicit.sortedStreams, explicitMerge),
      shape(bare.sortedStreams, bareMerge)
    );
    assert.equal(explicitMerge.filename, bareMerge.filename);

    const [barePair, explicitPair] = await Promise.all([
      resolveMerge(bareMerge),
      resolveMerge(explicitMerge),
    ]);
    assert.ok(barePair);
    assert.ok(explicitPair);
    assert.equal(explicitPair.videoUrl, barePair.videoUrl);
    assert.equal(explicitPair.audioUrl, barePair.audioUrl);
  });

  it('exposes only the injected merge when onlyMerged is on', async (t) => {
    setServerGate(t, true);
    const streams = [makeStream(), port1Audio('Portuguese', 'por')];
    const { sortedStreams } = await runPipeline(streams, {
      enabled: true,
      onlyMerged: true,
    });
    assert.equal(sortedStreams.length, 1);
    assert.equal(sortedStreams[0].indexer, 'streammerge');
    assert.match(sortedStreams[0].id, /^stream-merge-/);
  });

  it('filters candidates by streamTypes', async (t) => {
    setServerGate(t, true);
    const httpVideo = makeStream({
      url: 'https://stream-types.test/http.mkv',
      filename: 'HTTP.2160p.mkv',
      type: 'http',
      parsedFile: parsedFile({ resolution: '2160p' }),
    });
    const usenet = makeStream({
      url: 'https://stream-types.test/usenet.mkv',
      filename: 'Usenet.1080p.mkv',
      type: 'usenet',
      parsedFile: parsedFile({ resolution: '1080p' }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://stream-types.test/audio.mkv';

    const usenetOnly = await runPipeline([httpVideo, usenet, audio], {
      enabled: true,
      streamTypes: ['usenet'],
    });
    assert.equal(
      findMerge(usenetOnly.sortedStreams)?.filename,
      usenet.filename
    );

    const httpOnly = await runPipeline([httpVideo, usenet, audio], {
      enabled: true,
      streamTypes: ['http'],
    });
    assert.equal(findMerge(httpOnly.sortedStreams)?.filename, httpVideo.filename);
  });

  it('applies resolution bounds and fails open on unknown resolution', async (t) => {
    setServerGate(t, true);
    const uhd = makeStream({
      url: 'https://bounds.test/uhd.mkv',
      filename: 'Movie.2160p.mkv',
      parsedFile: parsedFile({ resolution: '2160p' }),
    });
    const hd = makeStream({
      url: 'https://bounds.test/hd.mkv',
      filename: 'Movie.1080p.mkv',
      parsedFile: parsedFile({ resolution: '1080p' }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://bounds.test/audio.mkv';

    const min = await runPipeline([uhd, hd, audio], {
      enabled: true,
      minResolution: '2160p',
    });
    assert.equal(findMerge(min.sortedStreams)?.filename, uhd.filename);

    const max = await runPipeline([uhd, hd, audio], {
      enabled: true,
      maxResolution: '1080p',
    });
    assert.equal(findMerge(max.sortedStreams)?.filename, hd.filename);

    const unknown = makeStream({
      url: 'https://bounds.test/unknown.mkv',
      filename: 'Movie.mkv',
      parsedFile: parsedFile(),
    });
    const failOpen = await runPipeline([unknown, audio], {
      enabled: true,
      minResolution: '2160p',
      maxResolution: '2160p',
    });
    assert.equal(findMerge(failOpen.sortedStreams)?.filename, unknown.filename);
  });

  it('filters the video pool by addon allow-list and keeps unidentified candidates', async (t) => {
    setServerGate(t, true);
    const video = makeStream({ url: 'https://addons.test/video.mkv' });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://addons.test/audio.mkv';

    const blocked = await runPipeline([video, audio], {
      enabled: true,
      videoAddons: ['other'],
    });
    assert.equal(findMerge(blocked.sortedStreams), undefined);

    const allowed = await runPipeline([video, audio], {
      enabled: true,
      videoAddons: ['video'],
    });
    assert.ok(findMerge(allowed.sortedStreams));

    const hashed = makeStream({
      url: 'https://addons.test/hashed.mkv',
      addon: {
        ...video.addon,
        instanceId: 'hashed',
        name: 'Hashed',
        preset: { id: 'video', type: 'test', options: {} },
      },
    });
    const byPreset = await runPipeline([hashed, audio], {
      enabled: true,
      videoAddons: ['video'],
    });
    assert.ok(findMerge(byPreset.sortedStreams));

    const anonymous = makeStream({
      url: 'https://addons.test/anonymous.mkv',
      addon: {
        manifestUrl: 'https://example.com/anonymous/manifest.json',
        enabled: true,
        name: '',
        timeout: 60,
        preset: { id: '', type: '', options: {} },
      },
    });
    const failOpen = await runPipeline([anonymous, audio], {
      enabled: true,
      videoAddons: ['video'],
    });
    assert.equal(findMerge(failOpen.sortedStreams)?.filename, anonymous.filename);
  });

  it('filters the audio pool by audioAddons and audio buckets', async (t) => {
    setServerGate(t, true);
    const base = 'https://audio-addons.test';
    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: 1_048_576,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
          }
        : {
            chapters: false,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
              },
            ],
          }
    );
    const video = makeStream({ url: `${base}/video.mkv` });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;

    const blocked = await runPipeline([video, audio], {
      enabled: true,
      audioAddons: ['other'],
    });
    const blockedMerge = findMerge(blocked.sortedStreams);
    assert.ok(blockedMerge);
    assert.equal(await resolveMerge(blockedMerge), null);

    const allowed = await runPipeline([video, audio], {
      enabled: true,
      audioAddons: ['audio'],
    });
    const allowedMerge = findMerge(allowed.sortedStreams);
    assert.ok(allowedMerge);
    const pair = await resolveMerge(allowedMerge);
    assert.ok(pair);
    assert.equal(pair.audioUrl, audio.url);

    const channels = await runPipeline([video, audio], {
      enabled: true,
      filters: { audioChannels: { required: ['6.1'] } },
    });
    const channelsMerge = findMerge(channels.sortedStreams);
    assert.ok(channelsMerge);
    assert.equal(await resolveMerge(channelsMerge), null);
  });

  it('applies required and excluded filter buckets and fails open without parsedFile', async (t) => {
    setServerGate(t, true);
    const bluray = makeStream({
      url: 'https://buckets.test/bluray.mkv',
      filename: 'BluRay.1080p.mkv',
      parsedFile: parsedFile({ resolution: '1080p', quality: 'BluRay' }),
    });
    const web = makeStream({
      url: 'https://buckets.test/web.mkv',
      filename: 'WEB.1080p.mkv',
      parsedFile: parsedFile({ resolution: '1080p', quality: 'WEB-DL' }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://buckets.test/audio.mkv';

    const required = await runPipeline([bluray, web, audio], {
      enabled: true,
      filters: { qualities: { required: ['BluRay'] } },
    });
    assert.equal(findMerge(required.sortedStreams)?.filename, bluray.filename);

    const excluded = await runPipeline([bluray, web, audio], {
      enabled: true,
      filters: { qualities: { excluded: ['BluRay'] } },
    });
    assert.equal(findMerge(excluded.sortedStreams)?.filename, web.filename);

    const none = await runPipeline([web, audio], {
      enabled: true,
      filters: { qualities: { required: ['BluRay'] } },
    });
    assert.equal(findMerge(none.sortedStreams), undefined);

    const noMetadata = makeStream({
      url: 'https://buckets.test/no-metadata.mkv',
      filename: 'NoMetadata.mkv',
      parsedFile: undefined,
    });
    const failOpen = await runPipeline([noMetadata, audio], {
      enabled: true,
      filters: { qualities: { required: ['BluRay'], excluded: ['BluRay'] } },
    });
    assert.equal(
      findMerge(failOpen.sortedStreams)?.filename,
      noMetadata.filename
    );
  });

  it('keeps candidates when only a preferred bucket is set', async (t) => {
    setServerGate(t, true);
    const web = makeStream({
      url: 'https://preferred-keep.test/web.mkv',
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsedFile: parsedFile({ resolution: '1080p', quality: 'WEB-DL' }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://preferred-keep.test/audio.mkv';

    const { sortedStreams } = await runPipeline([web, audio], {
      enabled: true,
      filters: { qualities: { preferred: ['BluRay'] } },
    });
    assert.equal(findMerge(sortedStreams)?.filename, web.filename);
  });

  it('uses bounded listing probe concurrency from AIOMUX_LISTING_PROBE_CONCURRENCY while the env default stays sequential', async (t) => {
    setServerGate(t, true);
    const prevConc = process.env.AIOMUX_PROBE_CONCURRENCY;
    const prevListingConc = process.env.AIOMUX_LISTING_PROBE_CONCURRENCY;
    delete process.env.AIOMUX_PROBE_CONCURRENCY;
    delete process.env.AIOMUX_LISTING_PROBE_CONCURRENCY;
    t.after(() => {
      if (prevConc === undefined) delete process.env.AIOMUX_PROBE_CONCURRENCY;
      else process.env.AIOMUX_PROBE_CONCURRENCY = prevConc;
      if (prevListingConc === undefined)
        delete process.env.AIOMUX_LISTING_PROBE_CONCURRENCY;
      else process.env.AIOMUX_LISTING_PROBE_CONCURRENCY = prevListingConc;
    });
    const listingConcurrency = muxListingProbeConcurrency();
    assert.equal(listingConcurrency, 2);
    const base = 'https://listing-concurrency.test';
    const videos = ['2160p', '1440p', '1080p', '720p'].map((resolution) =>
      makeStream({
        url: `${base}/${resolution}.mkv`,
        filename: `Movie.${resolution}.mkv`,
        parsedFile: parsedFile({ resolution }),
      })
    );
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio-pt.mkv`;
    const videoUrls = new Set(videos.map((video) => video.url));
    let releaseVideoProbe!: () => void;
    const videoGate = new Promise<void>((resolve) => {
      releaseVideoProbe = resolve;
    });
    let listingVideosOpenedBeforeRelease = false;
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      if (opened.filter((openedUrl) => videoUrls.has(openedUrl)).length >= listingConcurrency) {
        listingVideosOpenedBeforeRelease = true;
        releaseVideoProbe();
      }
      return {
        file: {
          size: 1_048_576,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      if (url === videos[0]!.url) {
        await Promise.race([
          videoGate,
          new Promise<void>((resolve) => setTimeout(resolve, 900)),
        ]);
        return {
          chapters: false,
          tracks: [{ type: 'video', index: 0, width: 3840, height: 2160 }],
        };
      }
      if (videoUrls.has(url)) {
        return {
          chapters: false,
          tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
        };
      }
      return {
        chapters: false,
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

    const started = Date.now();
    const { result } = await runPipeline([...videos, audio], { enabled: true }, {
      probeConcurrency: listingConcurrency,
    });
    const elapsed = Date.now() - started;
    assert.equal(listingVideosOpenedBeforeRelease, true);
    assert.ok(
      elapsed < 900,
      `listing selection should overlap the first ${listingConcurrency} probes (${elapsed}ms)`
    );
    assert.equal(
      opened.filter((url) => videoUrls.has(url)).length,
      listingConcurrency,
      'only the first bounded video batch should open before settling'
    );
    assert.ok(findMerge(result.streams));
  });
});

describe('Stream Merge HLS list wait (Fase B)', () => {
  function hlsFile(url: string) {
    return {
      file: {
        size: 1_048_576,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    };
  }

  it('skips injecting a pending card after the wait budget and continues the same probes', async (t) => {
    const prevConc = process.env.AIOMUX_PROBE_CONCURRENCY;
    process.env.AIOMUX_PROBE_CONCURRENCY = '3';
    t.after(() => {
      if (prevConc === undefined) delete process.env.AIOMUX_PROBE_CONCURRENCY;
      else process.env.AIOMUX_PROBE_CONCURRENCY = prevConc;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      await gate;
      return hlsFile(url);
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url: string) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
          }
        : {
            chapters: false,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
              },
            ],
          }
    );
    const base = 'https://wait-budget.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;
    const started = Date.now();
    const sessionsBefore = new Set(
      [...((muxRegistry as unknown as { sessions: Map<string, unknown> }).sessions.keys())]
    );
    let result: ParsedStream[] = [];
    try {
      result = await injectStreamMergeStreams(
        [video, audio],
        'http://localhost:3000',
        'Portuguese',
        undefined,
        false,
        undefined,
        undefined,
        'hls',
        { waitBudgetMs: 80, preserveVideoOrder: true, selectionTimeoutMs: 5_000 }
      );
    } finally {
      release();
    }
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `listing returned within the budget (${elapsed}ms)`);
    // Option A: never inject an unconfirmed pending card on HLS timeout;
    // keep the selection running in background so a later refresh can reuse it.
    assert.equal(findMerge(result), undefined);
    // The singleshot probes started on the resolve, before the timeout.
    assert.equal(opened.filter((url) => url === video.url).length, 1);
    assert.equal(opened.filter((url) => url === audio.url).length, 1);

    // Selection continued in background (no restart) and confirmed the pair.
    const newSessionIds = [
      ...((muxRegistry as unknown as { sessions: Map<string, unknown> }).sessions.keys()),
    ].filter((id) => !sessionsBefore.has(id));
    assert.equal(newSessionIds.length, 1);
    const ready = await muxRegistry.resolve(newSessionIds[0]!);
    assert.ok(ready);
    assert.equal(ready.videoUrl, video.url);
    assert.equal(ready.audioUrl, audio.url);
    // Continuation, not restart: each origin was opened exactly once.
    assert.equal(opened.filter((url) => url === video.url).length, 1);
    assert.equal(opened.filter((url) => url === audio.url).length, 1);
  });

  it('adds a second-chance HLS card when the pair confirms during response assembly', async (t) => {
    setServerGate(t, true);
    const prevWait = process.env.STREAM_MERGE_LIST_MAX_WAIT_MS;
    const prevLazy = process.env.AIOMUX_LAZY_PROBE;
    const prevGuard = process.env.AIOMUX_GUARD_ENABLED;
    const prevBest = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_LIST_MAX_WAIT_MS = '30';
    delete process.env.AIOMUX_LAZY_PROBE;
    process.env.AIOMUX_GUARD_ENABLED = '0';
    process.env.STREAM_MERGE_BEST_OF_BOTH = '0';
    t.after(() => {
      if (prevWait === undefined) delete process.env.STREAM_MERGE_LIST_MAX_WAIT_MS;
      else process.env.STREAM_MERGE_LIST_MAX_WAIT_MS = prevWait;
      if (prevLazy === undefined) delete process.env.AIOMUX_LAZY_PROBE;
      else process.env.AIOMUX_LAZY_PROBE = prevLazy;
      if (prevGuard === undefined) delete process.env.AIOMUX_GUARD_ENABLED;
      else process.env.AIOMUX_GUARD_ENABLED = prevGuard;
      if (prevBest === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = prevBest;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.mock.method(muxProbe, 'open', async (url: string) => {
      await gate;
      return {
        file: {
          size: 1_048_576,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
          }
        : {
            chapters: false,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
              },
            ],
          }
    );
    const base = 'https://second-chance-assembly.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;
    const sessions = (
      muxRegistry as unknown as { sessions: Map<string, unknown> }
    ).sessions;
    const before = new Set(sessions.keys());
    let lateSessionId: string | undefined;
    const started = Date.now();
    const { result } = await runPipeline(
      [video, audio],
      { enabled: true, mode: 'hls' },
      {
        proxify: async (streams) => {
          const created = [...sessions.keys()].find((id) => !before.has(id));
          assert.ok(created, 'the list timeout keeps one pending session');
          lateSessionId = created;
          assert.equal(
            streams.some((stream) => stream.indexer === 'streammerge'),
            false,
            'no card existed at the wait timeout'
          );
          release();
          const resolved = await muxRegistry.resolve(created);
          assert.ok(resolved);
          return { streams };
        },
      }
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `expected a fast second-chance upgrade (${elapsed}ms)`);
    assert.ok(lateSessionId);
    const cards = result.streams.filter(
      (stream) => stream.indexer === 'streammerge'
    );
    assert.equal(cards.length, 1, 'the second-chance card is added exactly once');
    const card = cards[0]!;
    assert.equal(card.id, `stream-merge-${lateSessionId}`);
    assert.equal(
      card.url,
      `http://localhost:3000/mux/${lateSessionId}/index.m3u8`
    );
    assert.equal(card.streamMergeOrigin?.mode, 'confirmed');
    assert.equal(card.streamMergeOrigin?.video?.filename, video.filename);
    assert.equal(card.streamMergeOrigin?.audio?.filename, audio.filename);
  });

  it('skips injection when the winning video already carries the target language', async (t) => {
    setServerGate(t, true);
    setBestOfBothGate(t, false);
    const native = makeStream({
      url: 'https://native-pt.test/video.mkv',
      filename: 'Movie.2160p.PT-BR.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        languages: ['Portuguese'],
      }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://native-pt.test/audio.mkv';
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    const capture = captureLogs((line) =>
      line.includes('Stream Merge skipped: winning video already has target language')
    );

    let sortedStreams: ParsedStream[];
    try {
      ({ sortedStreams } = await runPipeline([native, audio], {
        enabled: true,
        pinToTop: true,
      }));
    } finally {
      capture.stop();
    }

    assert.equal(sortedStreams.length, 2);
    assert.equal(findMerge(sortedStreams), undefined);
    assert.deepEqual(opened, [], 'a native PT video needs no probe');
    const pinned = sortedStreams.find((stream) => stream.id === native.id);
    assert.equal(
      pinned?.addon.pinPosition,
      'top',
      'the native winner carries a top-pinned addon view'
    );
    assert.equal(
      native.addon.pinPosition,
      undefined,
      'the shared addon object is never mutated'
    );
    const skip = capture.lines.at(-1);
    assert.ok(skip, 'skip reason should be logged at info');
    assert.equal(skip.reason, 'winner_already_target_language');
    assert.equal(skip.videoFilename, native.filename);
    assert.deepEqual(skip.videoLanguages, ['Portuguese']);
  });

  it('does not pin the native winner when pinToTop is off', async (t) => {
    setServerGate(t, true);
    const native = makeStream({
      url: 'https://native-pt.test/video.mkv',
      filename: 'Movie.2160p.PT-BR.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        languages: ['Portuguese'],
      }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://native-pt.test/audio.mkv';
    t.mock.method(muxProbe, 'open', async (url: string) => hlsFile(url));

    const { sortedStreams } = await runPipeline([native, audio], {
      enabled: true,
    });

    assert.equal(findMerge(sortedStreams), undefined);
    const kept = sortedStreams.find((stream) => stream.id === native.id);
    assert.equal(kept?.addon.pinPosition, undefined);
  });

  it('logs the skip reason when no eligible video donor exists', async () => {
    const audio = makeStream({
      url: 'https://audio-only.test/audio.mpd',
      filename: 'Movie.Portuguese.mpd',
      parsedFile: parsedFile({ languages: ['Portuguese'] }),
    });
    const capture = captureLogs((line) =>
      line.includes('Stream Merge skipped: no eligible video donor')
    );

    let result: ParsedStream[];
    try {
      result = await injectStreamMergeStreams(
        [audio],
        'http://localhost:3000',
        'Portuguese',
        undefined,
        false,
        undefined,
        undefined,
        'hls'
      );
    } finally {
      capture.stop();
    }

    assert.deepEqual(result, [audio]);
    const skip = capture.lines.at(-1);
    assert.ok(skip, 'skip reason should be logged at info');
    assert.equal(skip.reason, 'no_eligible_video');
    assert.equal(skip.candidates, 1);
    assert.equal(skip.eligibleVideos, 0);
    assert.equal(skip.onlyMerged, false);
  });

  it('pre-sorts with the Sorter before injecting and sorts the final list after', async (t) => {
    setServerGate(t, true);
    setBestOfBothGate(t, false);
    const video = makeStream({ url: 'https://pre-sort.test/video.mkv' });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://pre-sort.test/audio.mkv';
    const calls: ParsedStream[][] = [];

    const { sortedStreams } = await runPipeline([video, audio], {
      enabled: true,
    }, {
      sort: (streams) => {
        calls.push(streams);
        return streams;
      },
    });

    assert.equal(calls.length, 2, 'sorter runs before inject and after');
    assert.ok(findMerge(sortedStreams));
  });

  it('does not skip a native target-language video under best-of-both and labels the confirmed card', async (t) => {
    setServerGate(t, true);
    const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    t.after(() => {
      if (previousFlag === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    });
    const base = 'https://best-of-both-inject.test';
    const video = makeStream({
      url: `${base}/video.mkv`,
      filename: 'Movie.2160p.PT-BR.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        languages: ['Portuguese'],
      }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;
    audio.parsedFile = parsedFile({
      languages: ['Portuguese'],
      audioTags: ['DD+', 'Atmos'],
      audioChannels: ['5.1'],
    });
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url: string) => {
      if (url.endsWith('/video.mkv')) {
        return {
          chapters: false,
          duration: 100,
          tracks: [
            { type: 'video', index: 0, width: 3840, height: 2160 },
            {
              type: 'audio',
              index: 1,
              language: 'por',
              codec: 'ac3',
              channels: 2,
              channelLayout: 'stereo',
              bitrate: 192000,
            },
          ],
        };
      }
      return {
        chapters: false,
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'eac3',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 768000,
            profile: 'Dolby Digital Plus + Dolby Atmos',
          },
        ],
      };
    });

    const result = await injectStreamMergeStreams(
      [video, audio],
      'http://localhost:3000',
      'Portuguese',
      undefined,
      false,
      undefined,
      undefined,
      'hls',
      { waitBudgetMs: 3_000, preserveVideoOrder: true, selectionTimeoutMs: 5_000 }
    );
    const merged = findMerge(result);
    assert.ok(merged, 'external better audio must produce a confirmed card');
    assert.ok(opened.includes(video.url!), 'native video must be probed, not skipped');
    assert.ok(opened.includes(audio.url!), 'external audio must be probed');
    const label = 'Portuguese · EAC3 Atmos 5.1';
    assert.ok(merged!.parsedFile?.languages.includes(label));
    assert.ok(merged!.originalDescription?.includes(`Audio ${label}`));
    const ready = await resolveMerge(merged!);
    assert.ok(ready);
    assert.equal(ready.videoUrl, video.url);
    assert.equal(ready.audioUrl, audio.url);
  });

  it('skips an unconfirmed pending HLS card under best-of-both while selection continues', async (t) => {
    setServerGate(t, true);
    const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    t.after(() => {
      if (previousFlag === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = 'https://best-of-both-pending.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;
    t.mock.method(muxProbe, 'open', async (url: string) => {
      await gate;
      return hlsFile(url);
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url: string) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            duration: 100,
            tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
          }
        : {
            chapters: false,
            duration: 100,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'ac3',
                channels: 6,
                channelLayout: '5.1',
                bitrate: 448000,
              },
            ],
          }
    );
    const sessionsBefore = new Set(
      [...((muxRegistry as unknown as { sessions: Map<string, unknown> }).sessions.keys())]
    );
    try {
      const result = await injectStreamMergeStreams(
        [video, audio],
        'http://localhost:3000',
        'Portuguese',
        undefined,
        false,
        undefined,
        undefined,
        'hls'
      );
      assert.equal(findMerge(result), undefined);
      assert.deepEqual(result, [video, audio]);
    } finally {
      release();
    }
    const newSessionIds = [
      ...((muxRegistry as unknown as { sessions: Map<string, unknown> }).sessions.keys()),
    ].filter((id) => !sessionsBefore.has(id));
    assert.equal(newSessionIds.length, 1);
    const ready = await muxRegistry.resolve(newSessionIds[0]!);
    assert.ok(ready);
    assert.equal(ready.videoUrl, video.url);
    assert.equal(ready.audioUrl, audio.url);
  });

  it('waits for a confirmed best-of-both card with the legacy server mode', async (t) => {
    const env = { STREAM_MERGE_ENABLED: '1', STREAM_MERGE_BEST_OF_BOTH: '1' };
    assert.equal(
      streamMergeListWaitBudgetMs(
        { enabled: true, mode: 'server' } as UserData['streamMerge'],
        15_000,
        { STREAM_MERGE_ENABLED: '1', STREAM_MERGE_BEST_OF_BOTH: '0' }
      ),
      undefined,
      'flag off keeps the legacy immediate pending card'
    );
    assert.equal(
      streamMergeListWaitBudgetMs(
        { enabled: true, mode: 'server' } as UserData['streamMerge'],
        15_000,
        { STREAM_MERGE_ENABLED: '1' }
      ),
      6_000,
      'unset flag defaults to best-of-both wait budget'
    );
    assert.equal(
      streamMergeListWaitBudgetMs(
        { enabled: true, mode: 'client' } as UserData['streamMerge'],
        0,
        env
      ),
      undefined,
      'client mode refreshes streams directly'
    );
    assert.equal(
      streamMergeListWaitBudgetMs(
        { enabled: true, mode: 'server' } as UserData['streamMerge'],
        15_000,
        env
      ),
      6_000,
      'legacy server mode waits for the confirmed card under the flag'
    );
    assert.equal(
      streamMergeListWaitBudgetMs(
        { enabled: true, mode: 'hls' } as UserData['streamMerge'],
        15_000,
        { STREAM_MERGE_ENABLED: '1' }
      ),
      6_000,
      'hls mode keeps its wait budget with the flag off'
    );

    setServerGate(t, true);
    const previousFlag = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    t.after(() => {
      if (previousFlag === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = previousFlag;
    });
    const base = 'https://best-of-both-server-mode.test';
    const video = makeStream({
      url: `${base}/video.mkv`,
      filename: 'Movie.2160p.PT-BR.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        languages: ['Portuguese'],
      }),
    });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = `${base}/audio.mkv`;
    audio.parsedFile = parsedFile({
      languages: ['Portuguese'],
      audioTags: ['DD+', 'Atmos'],
      audioChannels: ['5.1'],
    });
    t.mock.method(muxProbe, 'open', async (url: string) => hlsFile(url));
    t.mock.method(muxProbe, 'mediaInfo', async (_path, url: string) =>
      url.endsWith('/video.mkv')
        ? {
            chapters: false,
            duration: 100,
            tracks: [
              { type: 'video', index: 0, width: 3840, height: 2160 },
              {
                type: 'audio',
                index: 1,
                language: 'por',
                codec: 'ac3',
                channels: 2,
                channelLayout: 'stereo',
                bitrate: 192000,
              },
            ],
          }
        : {
            chapters: false,
            duration: 100,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'eac3',
                channels: 6,
                channelLayout: '5.1',
                bitrate: 768000,
                profile: 'Dolby Digital Plus + Dolby Atmos',
              },
            ],
          }
    );

    // `server` is the schema default and maps to HLS playback; the card must
    // still wait for the confirmed pair instead of disappearing from the list.
    const { sortedStreams } = await runPipeline([video, audio], {
      enabled: true,
      mode: 'server',
      language: 'Portuguese',
      pinToTop: true,
    });
    const merged = findMerge(sortedStreams);
    assert.ok(merged, 'confirmed AIOMux card must be injected');
    const label = 'Portuguese · EAC3 Atmos 5.1';
    assert.ok(merged.parsedFile?.languages.includes(label));
    assert.ok(merged.originalDescription?.includes(`Audio ${label}`));
    assert.doesNotMatch(merged.originalDescription!, /pending/);
    const ready = await resolveMerge(merged);
    assert.ok(ready);
    assert.equal(ready.videoUrl, video.url);
    assert.equal(ready.audioUrl, audio.url);
  });

  it('collects hidden structural donors into the independent pool without exposing them', async (t) => {
    setServerGate(t, true);
    setBestOfBothGate(t, true);
    const base = 'https://independent-pool.test';
    const allowedVideo = makeStream({
      url: `${base}/allowed-video.mkv`,
      filename: 'Movie.1080p.BluRay.REMUX.mkv',
      parsedFile: parsedFile({
        resolution: '1080p',
        quality: 'BluRay REMUX',
        languages: ['English'],
      }),
    });
    const excludedVideo = makeStream({
      url: `${base}/excluded-video.mkv`,
      filename: 'Movie.2160p.WEB-DL.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        quality: 'WEB-DL',
        languages: ['English'],
      }),
    });
    const hiddenAudio = port1Audio('Portuguese', 'por');
    hiddenAudio.url = `${base}/audio.mkv`;
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      if (url.endsWith('-video.mkv')) {
        const excluded = url.endsWith('/excluded-video.mkv');
        return {
          chapters: false,
          duration: 100,
          tracks: [
            {
              type: 'video',
              index: 0,
              width: excluded ? 3840 : 1920,
              height: excluded ? 2160 : 1080,
            },
            {
              type: 'audio',
              index: 1,
              language: 'eng',
              codec: 'ac3',
              channels: 2,
              channelLayout: 'stereo',
              bitrate: 192000,
            },
          ],
        };
      }
      return {
        chapters: false,
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'eac3',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 768000,
          },
        ],
      };
    });

    const { result, sortedStreams } = await runPipeline(
      [],
      {
        enabled: true,
        mode: 'hls',
        language: 'Portuguese',
        minResolution: '1080p',
        maxResolution: '2160p',
        filters: { qualities: { required: ['BluRay REMUX'] } },
      },
      { hiddenDonors: [excludedVideo, allowedVideo, hiddenAudio] }
    );

    const merged = findMerge(sortedStreams);
    assert.ok(merged);
    assert.equal(sortedStreams.length, 1);
    assert.equal(
      result.streams.some((stream) =>
        [excludedVideo.id, allowedVideo.id, hiddenAudio.id].includes(stream.id)
      ),
      false,
      'hidden donors must not leak into the visible streams array'
    );
    assert.deepEqual(
      result.hiddenDonors.map((stream) => stream.id).sort(),
      [excludedVideo.id, allowedVideo.id, hiddenAudio.id].sort()
    );
    assert.equal(
      opened.includes(excludedVideo.url!),
      false,
      'AIOMux own quality filter must skip the excluded hidden video'
    );
    const ready = await resolveMerge(merged);
    assert.ok(ready);
    assert.equal(ready.videoUrl, allowedVideo.url);
    assert.equal(ready.audioUrl, hiddenAudio.url);
  });

  it('does not use hidden donors when best-of-both is off', async (t) => {
    setServerGate(t, true);
    setBestOfBothGate(t, false);
    const base = 'https://independent-pool-legacy.test';
    const visibleVideo = makeStream({
      url: `${base}/visible-video.mkv`,
      filename: 'Movie.1080p.BluRay.mkv',
      parsedFile: parsedFile({
        resolution: '1080p',
        quality: 'BluRay',
        languages: ['English'],
      }),
    });
    const visibleAudio = port1Audio('Portuguese', 'por');
    visibleAudio.url = `${base}/visible-audio.mkv`;
    const hiddenVideo = makeStream({
      url: `${base}/hidden-video.mkv`,
      filename: 'Movie.2160p.BluRay.REMUX.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
      }),
    });
    const hiddenAudio = port1Audio('Portuguese', 'por');
    hiddenAudio.url = `${base}/hidden-audio.mkv`;
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.endsWith('-video.mkv')
        ? {
            chapters: false,
            duration: 100,
            tracks: [
              { type: 'video', index: 0, width: 1920, height: 1080 },
              {
                type: 'audio',
                index: 1,
                language: 'eng',
                codec: 'ac3',
                channels: 2,
                channelLayout: 'stereo',
                bitrate: 192000,
              },
            ],
          }
        : {
            chapters: false,
            duration: 100,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
                channelLayout: 'stereo',
                bitrate: 128000,
              },
            ],
          }
    );

    const { result, sortedStreams } = await runPipeline(
      [visibleVideo, visibleAudio],
      {
        enabled: true,
        language: 'Portuguese',
        maxResolution: '1080p',
      },
      { hiddenDonors: [hiddenVideo, hiddenAudio] }
    );

    assert.deepEqual(result.hiddenDonors, []);
    const merged = findMerge(sortedStreams);
    assert.ok(merged);
    assert.equal(merged.filename, visibleVideo.filename);
    assert.equal(opened.includes(hiddenVideo.url!), false);
    assert.equal(opened.includes(hiddenAudio.url!), false);
    const ready = await resolveMerge(merged);
    assert.ok(ready);
    assert.equal(ready.videoUrl, visibleVideo.url);
    assert.equal(ready.audioUrl, visibleAudio.url);
  });

  it('applies the blocklist to hidden donors without exposing them', async (t) => {
    setServerGate(t, true);
    setBestOfBothGate(t, true);
    const base = 'https://independent-pool-blocklist.test';
    const visibleVideo = makeStream({
      url: `${base}/visible-video.mkv`,
      filename: 'Movie.1080p.BluRay.REMUX.mkv',
      parsedFile: parsedFile({
        resolution: '1080p',
        quality: 'BluRay REMUX',
        languages: ['English'],
      }),
    });
    const visibleAudio = port1Audio('Portuguese', 'por');
    visibleAudio.url = `${base}/visible-audio.mkv`;
    const blockedVideo = makeStream({
      url: `${base}/blocked-video.mkv`,
      filename: 'Movie.2160p.BluRay.REMUX.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
      }),
    });
    const hiddenAudio = port1Audio('Portuguese', 'por');
    hiddenAudio.url = `${base}/audio.mkv`;
    const blockedAudio = port1Audio('Portuguese', 'por');
    blockedAudio.url = `${base}/blocked-audio.mkv`;
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return {
        file: {
          size: 1_048_576,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.endsWith('-video.mkv')
        ? {
            chapters: false,
            duration: 100,
            tracks: [
              { type: 'video', index: 0, width: 1920, height: 1080 },
              {
                type: 'audio',
                index: 1,
                language: 'eng',
                codec: 'ac3',
                channels: 2,
                channelLayout: 'stereo',
                bitrate: 192000,
              },
            ],
          }
        : {
            chapters: false,
            duration: 100,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'aac',
                channels: 2,
                channelLayout: 'stereo',
                bitrate: 128000,
              },
            ],
          }
    );
    const blocklistCalls: unknown[] = [];

    const { result, sortedStreams } = await runPipeline(
      [visibleVideo, visibleAudio],
      { enabled: true, mode: 'hls', language: 'Portuguese' },
      {
        hiddenDonors: [blockedVideo, blockedAudio, hiddenAudio],
        filterBlocklisted: async (streams, options) => {
          blocklistCalls.push(options);
          return streams.filter(
            (stream) =>
              stream.id !== blockedVideo.id && stream.id !== blockedAudio.id
          );
        },
      }
    );

    assert.deepEqual(blocklistCalls, [{ recordStatistics: false }]);
    assert.deepEqual(
      result.hiddenDonors.map((stream) => stream.id),
      [hiddenAudio.id]
    );
    const merged = findMerge(sortedStreams);
    assert.ok(merged);
    assert.equal(opened.includes(blockedVideo.url!), false);
    assert.equal(opened.includes(blockedAudio.url!), false);
    assert.equal(
      result.streams.some((stream) =>
        [blockedVideo.id, blockedAudio.id, hiddenAudio.id].includes(stream.id)
      ),
      false
    );
    const ready = await resolveMerge(merged);
    assert.ok(ready);
    assert.equal(ready.videoUrl, visibleVideo.url);
  });

  it('uses refreshed hidden donors for selection without returning them', async (t) => {
    setServerGate(t, true);
    setBestOfBothGate(t, true);
    const base = 'https://independent-pool-refresh.test';
    const visibleVideo = makeStream({
      url: `${base}/visible-video.mkv`,
      filename: 'Movie.720p.WEB-DL.mkv',
      parsedFile: parsedFile({
        resolution: '720p',
        quality: 'WEB-DL',
        languages: ['English'],
      }),
    });
    const visibleAudio = port1Audio('Portuguese', 'por');
    visibleAudio.url = `${base}/visible-audio.mkv`;
    const staleHiddenVideo = makeStream({
      url: `${base}/stale-hidden-video.mkv`,
      filename: 'Movie.720p.BluRay.mkv',
      parsedFile: parsedFile({
        resolution: '720p',
        quality: 'BluRay',
        languages: ['English'],
      }),
    });
    const staleHiddenAudio = port1Audio('Portuguese', 'por');
    staleHiddenAudio.url = `${base}/stale-hidden-audio.mkv`;
    const freshHiddenVideo = makeStream({
      url: `${base}/fresh-hidden-video.mkv`,
      filename: 'Movie.2160p.BluRay.REMUX.mkv',
      parsedFile: parsedFile({
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
      }),
    });
    const freshHiddenAudio = port1Audio('Portuguese', 'por');
    freshHiddenAudio.url = `${base}/fresh-hidden-audio.mkv`;
    freshHiddenAudio.parsedFile = parsedFile({
      languages: ['Portuguese'],
      audioTags: ['DD+', 'Atmos'],
      audioChannels: ['5.1'],
      audioTracks: [{ lang: 'por', channels: '5.1' }],
    });
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      return hlsFile(url);
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      if (url.endsWith('-video.mkv')) {
        const fresh = url.endsWith('/fresh-hidden-video.mkv');
        return {
          chapters: false,
          duration: 100,
          tracks: [
            {
              type: 'video',
              index: 0,
              width: fresh ? 3840 : 1280,
              height: fresh ? 2160 : 720,
            },
            {
              type: 'audio',
              index: 1,
              language: 'eng',
              codec: 'ac3',
              channels: 2,
              channelLayout: 'stereo',
              bitrate: 192000,
            },
          ],
        };
      }
      if (url.endsWith('/fresh-hidden-audio.mkv')) {
        return {
          chapters: false,
          duration: 100,
          tracks: [
            {
              type: 'audio',
              index: 0,
              language: 'por',
              codec: 'eac3',
              channels: 6,
              channelLayout: '5.1',
              bitrate: 768000,
              profile: 'Dolby Digital Plus + Dolby Atmos',
            },
          ],
        };
      }
      return {
        chapters: false,
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'aac',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 128000,
          },
        ],
      };
    });
    let refreshes = 0;

    const result = await injectStreamMergeStreams(
      [visibleVideo, visibleAudio],
      'http://localhost:3000',
      'Portuguese',
      undefined,
      false,
      undefined,
      async () => {
        refreshes++;
        return [freshHiddenVideo, freshHiddenAudio];
      },
      'server',
      {
        hiddenDonors: [staleHiddenVideo, staleHiddenAudio],
        preserveVideoOrder: true,
        selectionTimeoutMs: 2_000,
      }
    );

    const merged = findMerge(result);
    assert.ok(merged);
    const hiddenIds = new Set([
      staleHiddenVideo.id,
      staleHiddenAudio.id,
      freshHiddenVideo.id,
      freshHiddenAudio.id,
    ]);
    assert.equal(
      result.some((stream) => hiddenIds.has(stream.id)),
      false,
      'neither stale nor fresh hidden donors may be returned as streams'
    );
    const ready = await resolveMerge(merged);
    assert.ok(ready);
    assert.equal(refreshes, 1);
    assert.equal(ready.videoUrl, freshHiddenVideo.url);
    assert.equal(ready.audioUrl, freshHiddenAudio.url);
    assert.ok(opened.includes(freshHiddenVideo.url!));
    assert.ok(opened.includes(freshHiddenAudio.url!));
  });
});

describe('AIOMux presets pipeline', () => {
  function hlsFile(url: string) {
    return {
      file: {
        size: 1_048_576,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    };
  }

  it('injects every visible preset and pins the cards in preset order', async (t) => {
    setServerGate(t, true);
    setBestOfBothGate(t, true);
    const base = 'https://preset-pipeline.test';
    const video = makeStream({ url: `${base}/video.mkv` });
    const ptAudio = port1Audio('Portuguese', 'por');
    ptAudio.url = `${base}/audio-pt.mkv`;
    const enAudio = port1Audio('English', 'eng');
    enAudio.url = `${base}/audio-en.mkv`;
    t.mock.method(muxProbe, 'open', async (url: string) => hlsFile(url));
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) => {
      if (url.endsWith('/video.mkv')) {
        return {
          chapters: false,
          tracks: [{ type: 'video', index: 0, width: 1920, height: 1080 }],
        };
      }
      return {
        chapters: false,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: url.endsWith('/audio-pt.mkv') ? 'por' : 'eng',
            codec: 'aac',
            channels: 2,
          },
        ],
      };
    });
    const streamMerge = StreamMergeSchema.parse({
      enabled: true,
      pinToTop: true,
      mode: 'hls',
      presets: [
        {
          id: 'pt',
          name: 'Full HD',
          enabled: true,
          mode: 'hls',
          language: 'Portuguese',
          filters: {},
          hls: { profile: 'balanced' },
        },
        {
          id: 'en',
          name: 'English',
          enabled: true,
          mode: 'hls',
          language: 'English',
          filters: {},
          hls: { profile: 'eco' },
        },
      ],
    });
    assert.ok(streamMerge);
    const { result } = await runPipeline(
      [video, ptAudio, enAudio],
      streamMerge
    );
    const cards = result.streams.filter(
      (stream) => stream.indexer === 'streammerge'
    );
    assert.equal(cards.length, 2);
    assert.deepEqual(
      cards.map((card) => card.streamMergeOrigin?.presetId),
      ['pt', 'en']
    );
    assert.deepEqual(
      cards.map((card) => card.originalName),
      ['AIOMux · Full HD', 'AIOMux · English']
    );
    assert.deepEqual(
      result.streams.slice(0, 2),
      cards,
      'pinToTop puts the cards above every original stream'
    );
    assert.equal(result.streams.length, 5);

    const sessions = cards.map((card) =>
      muxRegistry.peek(card.id.slice('stream-merge-'.length))
    );
    assert.equal(sessions[0]?.streamMerge?.hls.profile, 'balanced');
    assert.equal(sessions[0]?.streamMerge?.hls.syncWaitMs, 12_000);
    assert.equal(sessions[1]?.streamMerge?.hls.profile, 'eco');
    assert.equal(sessions[1]?.streamMerge?.hls.syncWaitMs, 6_000);
  });
});

describe('AIOMux lightweight donor refresh', () => {
  it('fetches and sorts donors without Stream Merge injection, sessions or probes', async (t) => {
    setServerGate(t, true);
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      throw new Error('donor refresh must not probe');
    });
    const video = makeStream({ url: 'https://refresh-donor.test/video.mkv' });
    const audio = port1Audio('Portuguese', 'por');
    audio.url = 'https://refresh-donor.test/audio.mkv';
    const sessions = (
      muxRegistry as unknown as { sessions: Map<string, unknown> }
    ).sessions;
    const sessionsBefore = new Set(sessions.keys());
    let fetched = 0;
    t.mock.method(
      StreamContext,
      'create',
      async () =>
        ({
          type: 'movie',
          id: 'tt7654321',
          userData: {},
        }) as unknown as StreamContext
    );
    const ctx = {
      userData: {
        preferredLanguages: ['Portuguese'],
        streamMerge: { enabled: true },
      } as UserData,
      addons: [video.addon],
      supportedResources: {
        [video.addon.instanceId]: [
          { name: 'stream', types: ['movie'], idPrefixes: ['tt'] },
        ],
      },
      fetcher: {
        fetch: async () => {
          fetched += 1;
          return {
            streams: [video, audio],
            hiddenStreams: [],
            errors: [],
            statistics: [],
            dispositions: new Map(),
            mediaInfoMs: 0,
          };
        },
      },
      filterer: {
        filter: async (value: ParsedStream[]) => value,
        filterBlocklisted: async (value: ParsedStream[]) => value,
      },
      deduplicator: { deduplicate: async (value: ParsedStream[]) => value },
      precomputer: { precomputePreferred: async () => undefined },
      sorter: {
        sort: async (value: ParsedStream[]) => value.slice().reverse(),
      },
    } as unknown as AIOStreamsContext;

    const donors = await getMergeDonorStreams(ctx, 'tt7654321', 'movie');
    assert.equal(fetched, 1);
    assert.deepEqual(
      donors.map((stream) => stream.id),
      [audio.id, video.id],
      'returns the sorter-ordered donor pool'
    );
    assert.deepEqual(opened, [], 'no probe starts during a donor refresh');
    assert.deepEqual(
      [...sessions.keys()],
      [...sessionsBefore],
      'no HLS/mux session is created by a donor refresh'
    );
  });
});

describe('AIOMux independent donor pool gate', () => {
  it('requires the server, best-of-both and user switches', () => {
    const user = (streamMerge: UserData['streamMerge']) =>
      ({ streamMerge }) as UserData;
    const env = {
      STREAM_MERGE_ENABLED: '1',
      STREAM_MERGE_BEST_OF_BOTH: '1',
    };
    assert.equal(
      shouldCollectIndependentMergePool(user({ enabled: true }), env),
      true
    );
    assert.equal(
      shouldCollectIndependentMergePool(user({ enabled: true }), {
        STREAM_MERGE_ENABLED: '1',
      }),
      true
    );
    assert.equal(
      shouldCollectIndependentMergePool(user({ enabled: false }), env),
      false
    );
    assert.equal(
      shouldCollectIndependentMergePool(user({ enabled: true }), {
        STREAM_MERGE_ENABLED: '1',
        STREAM_MERGE_BEST_OF_BOTH: '0',
      }),
      false
    );
    assert.equal(
      shouldCollectIndependentMergePool(user({ enabled: true }), {
        STREAM_MERGE_ENABLED: '1',
        STREAM_MERGE_BEST_OF_BOTH: 'false',
      }),
      false
    );
    assert.equal(
      shouldCollectIndependentMergePool(user({ enabled: true }), {
        STREAM_MERGE_BEST_OF_BOTH: '1',
      }),
      false
    );
  });
});
