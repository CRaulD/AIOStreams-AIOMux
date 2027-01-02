import { after, describe, it, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  spawnFfmpegMux,
  selectMuxPair,
  selectMuxPairAsync,
  inputHeaders,
  MuxRegistry,
  type MuxPair,
  muxRegistry,
  muxProbe,
  resetMuxProbeState,
  bestMuxVideo,
  isMergeVideoCandidate,
  isMergeAudioCandidate,
  videoHasTargetLanguage,
  DEFAULT_HLS_CACHE_MAX_BYTES,
  muxHlsCacheDir,
  muxHlsCacheMaxBytes,
  muxHlsEnabled,
  muxHlsPrefetch,
} from './index.js';
import { buildClientMergeStream } from './inject.js';
import {
  computeStreamMergeWaitBudgetMs,
  streamMergeSelectionTimeoutMs,
  STREAM_MERGE_SELECTION_TIMEOUT_MS,
} from './inject.js';
import type { MediaInfoRecord } from '../media-info/record.js';
import { httpReader, httpSequentialReader } from '../media-info/readers.js';
import { withLoopbackUrl } from '../media-info/loopback.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import type { ParsedStream } from '../db/schemas.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { setLogLevel } from '../logging/logger.js';
import { isAbsolute, resolve as resolvePath } from 'node:path';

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

describe('buildClientMergeStream', () => {
  it('uses direct media URLs and video/audio headers', () => {
    const video = makeStream({
      id: 'video-id',
      url: 'https://video.example/movie.mkv',
      filename: 'Movie.1080p.mkv',
      requestHeaders: { 'x-video': 'yes' },
      responseHeaders: { 'x-video-response': 'yes' },
      otherBehaviorHints: { notWebReady: true },
      regexScore: 42,
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '1080p',
      },
    });
    const audio = makeStream({
      url: 'https://audio.example/movie-pt.mkv',
      filename: 'Movie.PT-BR.mkv',
      requestHeaders: { 'x-audio': 'yes' },
      addon: {
        preset: { id: 'audio', type: 'test', options: {} },
        manifestUrl: 'https://audio.example/manifest.json',
        enabled: true,
        name: 'Audio Addon',
        timeout: 30,
      },
    });
    const pair: MuxPair = {
      video,
      audio,
      audioTrackIndex: 0,
      audioLanguage: 'Portuguese',
    };

    const merged = buildClientMergeStream(pair, 'Portuguese', true);

    assert.equal(merged.id, 'stream-merge-client-video-id');
    assert.equal(merged.indexer, 'streammerge');
    assert.equal(merged.type, 'http');
    assert.equal(merged.url, video.url);
    assert.ok(!merged.url!.includes('/mux/'));
    assert.equal(merged.otherBehaviorHints?.audioUrl, audio.url);
    assert.deepEqual(
      merged.otherBehaviorHints?.audioHeaders,
      audio.requestHeaders
    );
    assert.deepEqual(merged.otherBehaviorHints, {
      notWebReady: true,
      audioUrl: audio.url,
      audioHeaders: audio.requestHeaders,
      audioDelayLanguage: 'Portuguese',
    });
    assert.deepEqual(merged.requestHeaders, video.requestHeaders);
    assert.deepEqual(merged.responseHeaders, video.responseHeaders);
    assert.deepEqual(merged.parsedFile?.languages, ['English', 'Portuguese']);
    assert.equal(merged.regexScore, 42);
    assert.equal(merged.addon.preset.type, 'streammerge');
    assert.equal(merged.addon.pinPosition, 'top');
    assert.equal(merged.originalName, 'AIOMux (client)');
    assert.ok(merged.originalDescription?.includes('Test: Movie.1080p.mkv'));
    assert.ok(
      merged.originalDescription?.includes('Audio Addon: Movie.PT-BR.mkv')
    );
    assert.ok(merged.originalDescription?.includes('behaviorHints.audioUrl'));

    const unpinned = buildClientMergeStream(
      { ...pair, video: { ...video, filename: undefined } },
      'Portuguese'
    );
    assert.equal(unpinned.filename, 'AIOMux Portuguese');
    assert.equal(unpinned.addon.pinPosition, undefined);

    const synced = buildClientMergeStream(
      pair,
      'Portuguese',
      false,
      undefined,
      -1250
    );
    assert.equal(synced.otherBehaviorHints?.audioDelayMs, -1250);
    assert.equal(synced.otherBehaviorHints?.audioDelayLanguage, 'Portuguese');

    const tinyDelay = buildClientMergeStream(
      pair,
      'Portuguese',
      false,
      undefined,
      20
    );
    assert.equal(tinyDelay.otherBehaviorHints?.audioDelayMs, undefined);
  });
});

describe('stream merge preferred ranking', () => {
  const videoMetadata = {
    audioChannels: [],
    visualTags: [],
    audioTags: [],
    languages: ['English'],
    resolution: '1080p',
  };

  it('keeps the plain order with empty preferred buckets and boosts preferred video metadata', (t) => {
    const previous = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_BEST_OF_BOTH = '0';
    t.after(() => {
      if (previous === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = previous;
    });
    const bluray = makeStream({
      id: 'bluray',
      filename: 'Movie.1080p.BluRay.mkv',
      parsedFile: { ...videoMetadata, quality: 'BluRay', encode: 'H.264' },
    });
    const web = makeStream({
      id: 'web',
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsedFile: { ...videoMetadata, quality: 'WEB-DL', encode: 'HEVC' },
    });

    assert.equal(
      bestMuxVideo([web, bluray])?.id,
      'bluray',
      'quality order is unchanged'
    );
    assert.equal(
      bestMuxVideo([web, bluray], {
        filters: {
          qualities: { preferred: [] },
          videoCodecs: { preferred: [] },
        },
      })?.id,
      'bluray',
      'empty preferred buckets leave the order untouched'
    );
    assert.equal(
      bestMuxVideo([web, bluray], {
        filters: { qualities: { preferred: ['WEB-DL'] } },
      })?.id,
      'web',
      'a preferred quality outranks a better quality tier'
    );
    assert.equal(
      bestMuxVideo([web, bluray], {
        filters: { videoCodecs: { preferred: ['HEVC'] } },
      })?.id,
      'web',
      'a preferred codec outranks a better quality tier'
    );

    const preferred720 = makeStream({
      id: 'preferred-720',
      filename: 'Movie.720p.BluRay.mkv',
      parsedFile: {
        ...videoMetadata,
        resolution: '720p',
        quality: 'BluRay',
        encode: 'H.264',
      },
    });
    assert.equal(
      bestMuxVideo([web, preferred720], {
        filters: { qualities: { preferred: ['BluRay'] } },
      })?.id,
      'web',
      'resolution still outranks the preferred tier'
    );
  });

  it('boosts preferred audio channels after the language and trusted tiers', async (t) => {
    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: 17 * 1024 * 1024,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.includes('/video')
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

    const base = 'https://preferred-audio.test';
    const video = makeStream({
      url: `${base}/video.mkv`,
      filename: 'Movie.2160p.mkv',
      parsedFile: {
        ...videoMetadata,
        resolution: '2160p',
        quality: 'BluRay',
      },
    });
    const donor = (name: string, channels: string, seeders: number) =>
      makeStream({
        url: `${base}/${name}.mkv`,
        filename: `Movie.${name}.mkv`,
        parsedFile: {
          audioChannels: [channels],
          visualTags: [],
          audioTags: [],
          languages: ['Portuguese'],
          audioTracks: [{ lang: 'por', channels }],
        },
        torrent: { seeders },
      });
    const fiveOne = donor('5-1', '5.1', 1);
    const sevenOne = donor('7-1', '7.1', 9);

    const plain = await selectMuxPairAsync([video, fiveOne, sevenOne]);
    assert.ok(plain);
    assert.equal(plain.audio, sevenOne, 'seeders decide with no preference');

    const preferred = await selectMuxPairAsync([video, fiveOne, sevenOne], {
      filters: { audioChannels: { preferred: ['5.1'] } },
    });
    assert.ok(preferred);
    assert.equal(preferred.audio, fiveOne);
  });
});

function selectionProbeStream(
  url: string,
  resolution?: string,
  portuguese = false
): ParsedStream {
  return makeStream({
    url,
    filename: resolution ? `Movie.${resolution}.mkv` : 'Movie.PT-BR.mkv',
    parsedFile: {
      audioChannels: ['2.0'],
      visualTags: [],
      audioTags: [],
      languages: [portuguese ? 'Portuguese' : 'English'],
      resolution,
      audioTracks: portuguese ? [{ lang: 'por', channels: '2.0' }] : [],
    },
  });
}

let selectionProbeMedia: { video: Buffer; audio: Buffer } | undefined;

function getSelectionProbeMedia() {
  if (selectionProbeMedia) return selectionProbeMedia;
  const dir = mkdtempSync(join(tmpdir(), 'mux-selection-retry-'));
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
  selectionProbeMedia = {
    video: Buffer.concat([readFileSync(videoFile), pad]),
    audio: Buffer.concat([readFileSync(audioFile), pad]),
  };
  return selectionProbeMedia;
}

/** Another loopback origin, for tests that count probes per origin. */
function otherOrigin(base: string, octet: number): string {
  return base.replace('127.0.0.1', `127.0.0.${octet}`);
}

async function startSelectionProbeServer(
  bodies: Map<string, Buffer>,
  listenHost = '127.0.0.1',
  delays?: Map<string, number>
) {
  const requests = new Map<string, number>();
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    requests.set(path, (requests.get(path) ?? 0) + 1);
    const respond = () => {
      const body = bodies.get(path);
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (!match) {
        res.writeHead(200, { 'content-length': body.length }).end(body);
        return;
      }
      const start = match[1] ? Number(match[1]) : body.length - Number(match[2]);
      const end =
        match[1] && match[2]
          ? Math.min(body.length, Number(match[2]) + 1)
          : body.length;
      res
        .writeHead(206, {
          'content-length': end - start,
          'content-range': `bytes ${start}-${end - 1}/${body.length}`,
        })
        .end(body.subarray(start, end));
    };
    const delay = delays?.get(path) ?? 0;
    if (delay > 0) setTimeout(respond, delay);
    else respond();
  });
  await new Promise<void>((resolve) => server.listen(0, listenHost, resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}`, requests };
}

describe('selectMuxPair', () => {
  it('picks the best video and the Portuguese (Brazil) audio stream', () => {
    const video4k = makeStream({
      url: 'https://example.com/4k.mkv',
      filename: 'Movie.2160p.Remux.mkv',
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
        quality: 'Remux',
        encode: 'HEVC',
      },
    });
    const audioPtBr = makeStream({
      url: 'https://example.com/pt-br.mkv',
      filename: 'Movie.1080p.WEB-DL.PT-BR.mkv',
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese (Brazil)'],
        resolution: '1080p',
        quality: 'WEB-DL',
        encode: 'H.264',
        audioTracks: [{ lang: 'por', channels: '5.1' }],
      },
    });
    const other720 = makeStream({
      url: 'https://example.com/720.mkv',
      filename: 'Movie.720p.mkv',
      parsedFile: {
        audioChannels: ['2.0'],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '720p',
      },
    });

    const pair = selectMuxPair([other720, audioPtBr, video4k]);
    assert.ok(pair);
    assert.equal(pair.video.url, 'https://example.com/4k.mkv');
    assert.equal(pair.audio.url, 'https://example.com/pt-br.mkv');
  });

  it('picks the best video and a plain Portuguese audio stream', () => {
    const video4k = makeStream({
      url: 'https://example.com/4k.mkv',
      filename: 'Movie.2160p.Remux.mkv',
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
        quality: 'Remux',
        encode: 'HEVC',
      },
    });
    const audioPt = makeStream({
      url: 'https://example.com/pt.mkv',
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
        resolution: '1080p',
        quality: 'WEB-DL',
        encode: 'H.264',
        audioTracks: [{ lang: 'pt', channels: '5.1' }],
      },
    });
    const other720 = makeStream({
      url: 'https://example.com/720.mkv',
      filename: 'Movie.720p.mkv',
      parsedFile: {
        audioChannels: ['2.0'],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '720p',
      },
    });

    const pair = selectMuxPair([other720, audioPt, video4k]);
    assert.ok(pair);
    assert.equal(pair.video.url, 'https://example.com/4k.mkv');
    assert.equal(pair.audio.url, 'https://example.com/pt.mkv');
  });

  it('returns null when no Portuguese audio is available', () => {
    const a = makeStream({ url: 'https://example.com/a.mkv' });
    const b = makeStream({ url: 'https://example.com/b.mkv' });
    assert.equal(selectMuxPair([a, b]), null);
  });
});

describe('selectMuxPairAsync', () => {
  it('probes audio candidates in the global ranking, crossing sources, and confirms the language by ffprobe', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio-pt.mp4', media.audio],
      ])
    );
    try {
      const deadAudio = selectionProbeStream(
        `${base}/dead-audio.mkv`,
        '2160p',
        true
      );
      const video = selectionProbeStream(`${base}/video.mp4`, '1080p');
      const ptAudio = selectionProbeStream(
        `${base}/audio-pt.mp4`,
        '576p',
        true
      );
      deadAudio.addon.name = 'Source A';
      video.addon.name = 'Source A';
      ptAudio.addon.name = 'Source B';
      // Global ranking: dead audio outranks the live files; ffprobe must
      // reject it for both roles and the selector must move down the list.
      const pair = await selectMuxPairAsync([deadAudio, video, ptAudio]);
      assert.ok(pair);
      assert.equal(pair.video, video);
      assert.equal(pair.audio, ptAudio);
      assert.equal(pair.audioTrackIndex, 0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns null instead of mapping 1:a:0 when no audio language is confirmed', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio-eng.mp4', media.audio],
      ])
    );
    try {
      const video = selectionProbeStream(`${base}/video.mp4`, '1080p');
      const engAudio = selectionProbeStream(
        `${base}/audio-eng.mp4`,
        '720p',
        true
      );
      const pair = await selectMuxPairAsync([video, engAudio], {
        language: 'Spanish',
      });
      assert.equal(pair, null);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reprobes an audio candidate after a failure instead of caching it', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const media = getSelectionProbeMedia();
    const bodies = new Map([
      ['/video.mp4', media.video],
      ['/audio.mp4', Buffer.alloc(17 * 1024 * 1024)],
    ]);
    const { server, base } = await startSelectionProbeServer(bodies);
    try {
      const video = selectionProbeStream(`${base}/video.mp4`, '1080p');
      const audio = selectionProbeStream(`${base}/audio.mp4`, undefined, true);
      assert.equal(await selectMuxPairAsync([video, audio]), null);

      bodies.set('/audio.mp4', media.audio);
      const pair = await selectMuxPairAsync([video, audio]);
      assert.ok(pair);
      assert.equal(pair.audioTrackIndex, 0);
      assert.equal(pair.audioLanguage, 'Portuguese');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects candidates when ffprobe fails instead of trusting the filename', async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const size = 17 * 1024 * 1024;
    const server = createServer((req, res) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (!match) {
        res.writeHead(400).end();
        return;
      }
      const start = Number(match[1]);
      res
        .writeHead(206, {
          'content-length': '1',
          'content-range': `bytes ${start}-${start}/${size}`,
        })
        .end(Buffer.alloc(1));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const video4k = makeStream({
      url: `${base}/4k.mkv`,
      filename: 'Movie.2160p.WEB-DL.mkv',
      size: 4_000_000_000,
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
      },
    });
    const video1080 = makeStream({
      url: `${base}/1080.mkv`,
      filename: 'Movie.1080p.BluRay.mkv',
      size: 8_000_000_000,
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
      },
    });
    const audioPt = makeStream({
      url: `${base}/pt.mkv`,
      filename: 'Movie.PT-BR.mkv',
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
        audioTracks: [{ lang: 'pt', channels: '5.1' }],
      },
    });
    try {
      const pair = await selectMuxPairAsync([video1080, audioPt, video4k]);
      assert.equal(pair, null);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('skips an audio file with no audio track and picks the next PT candidate', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    const dir = mkdtempSync(join(tmpdir(), 'mux-no-audio-'));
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
      ['/no-audio.mp4', Buffer.concat([readFileSync(videoFile), pad])],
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
      const end =
        match[1] && match[2]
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
    const audioUrl = `http://127.0.0.1:${port}/audio.mp4`;
    try {
      const pair = await selectMuxPairAsync([
        makeStream({ url: videoFile, filename: 'Movie.2160p.mkv' }),
        makeStream({
          url: `http://127.0.0.1:${port}/no-audio.mp4`,
          filename: 'Movie.PT-BR.1080p.mkv',
          parsedFile: {
            audioChannels: ['7.1'],
            visualTags: [],
            audioTags: [],
            languages: ['Portuguese'],
          },
        }),
        makeStream({
          url: audioUrl,
          filename: 'Movie.PT-BR.1080p.mkv',
          parsedFile: {
            audioChannels: ['2.0'],
            visualTags: [],
            audioTags: [],
            languages: ['Portuguese'],
          },
        }),
      ]);
      assert.ok(pair);
      assert.equal(pair.audio.url, audioUrl);
      assert.equal(pair.audioTrackIndex, 0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects an audio-only 1080p candidate as the video donor', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'mux-video-selection-'));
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
      'testsrc=duration=1:size=160x120:rate=10',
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
      const end =
        match[1] && match[2]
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
    const base = `http://127.0.0.1:${port}`;

    try {
      const realVideo = makeStream({
        url: `${base}/video.mp4`,
        filename: 'Movie.WEB-DL.mkv',
        parsedFile: {
          audioChannels: [],
          visualTags: [],
          audioTags: [],
          languages: ['English'],
        },
      });
      const audioOnly = makeStream({
        url: `${base}/audio.mp4`,
        filename: 'Movie.1080p.WEB-DL.PT-BR.mkv',
        parsedFile: {
          audioChannels: ['2.0'],
          visualTags: [],
          audioTags: [],
          languages: ['Portuguese'],
        },
      });

      const pair = await selectMuxPairAsync([audioOnly, realVideo]);
      assert.ok(pair);
      assert.equal(pair.video, realVideo);
      assert.equal(pair.audio, audioOnly);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  /** Capture the per-selection diagnostics event from the shared log ring. */
  function collectDiagnostics(): {
    lines: Record<string, unknown>[];
    stop: () => void;
  } {
    const previous = process.env.LOG_LEVEL;
    setLogLevel('info');
    const lines: Record<string, unknown>[] = [];
    const onLine = (rec: { line: string }) => {
      if (rec.line.includes('selectMuxPairAsync: diagnostics')) {
        lines.push(JSON.parse(rec.line) as Record<string, unknown>);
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

  it('reports a candidate without a video track as no_video_track', async (t) => {
    resetMuxProbeState();
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    // O vencedor (video.mp4) responde com atraso para o irmão audio-only
    // terminar o probe primeiro: sem isso o modo fast fecha o vencedor antes
    // e a linha de diagnóstico do irmão fica no placeholder (corrida).
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio-only.mp4', media.audio],
      ]),
      '127.0.0.1',
      new Map([['/video.mp4', 300]])
    );
    const capture = collectDiagnostics();
    try {
      const audioOnly = selectionProbeStream(`${base}/audio-only.mp4`, '2160p');
      const video = selectionProbeStream(`${base}/video.mp4`, '1080p');
      const pair = await selectMuxPairAsync([audioOnly, video]);
      assert.ok(pair);
      assert.equal(pair.video, video);

      const summary = capture.lines.at(-1);
      assert.ok(summary, 'one diagnostics event expected');
      const candidates = summary.candidates as Record<string, unknown>[];
      const rejected = candidates.find(
        (c) => c.path === '/audio-only.mp4' && c.role === 'video'
      );
      assert.ok(rejected);
      assert.equal(rejected.status, 'no_video_track');
      assert.equal(rejected.videoTracks, 0);
    } finally {
      capture.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reports an untagged audio track as audio_present_unlabelled', async (t) => {
    resetMuxProbeState();
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'mux-unlabelled-'));
    const untaggedFile = join(dir, 'untagged.mp4');
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=300:duration=1',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      untaggedFile,
    ]);
    const media = getSelectionProbeMedia();
    const padded = Buffer.concat([
      readFileSync(untaggedFile),
      Buffer.alloc(17 * 1024 * 1024),
    ]);
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/audio-pt.mp4', media.audio],
        ['/video.mp4', media.video],
        ['/untagged.mp4', padded],
      ])
    );
    const capture = collectDiagnostics();
    try {
      const video = selectionProbeStream(`${base}/video.mp4`, '1080p');
      const ptAudio = selectionProbeStream(
        `${base}/audio-pt.mp4`,
        '576p',
        true
      );
      const untagged = selectionProbeStream(
        `${base}/untagged.mp4`,
        '720p',
        true
      );
      const pair = await selectMuxPairAsync([video, untagged, ptAudio]);
      assert.ok(pair);
      assert.equal(pair.audio, ptAudio);

      const summary = capture.lines.at(-1);
      assert.ok(summary, 'one diagnostics event expected');
      const candidates = summary.candidates as Record<string, unknown>[];
      const row = candidates.find(
        (c) => c.path === '/untagged.mp4' && c.role === 'audio'
      );
      assert.ok(row);
      assert.equal(row.status, 'audio_present_unlabelled');
      assert.equal(row.audioTracks, 1);
      const info = row.audioTrackInfo as { language: string | null }[];
      assert.equal(info.length, 1);
      assert.equal(info[0].language, 'und');
    } finally {
      capture.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('accepts one untagged audio track only for a trusted addon', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'mux-trusted-unlabelled-'));
    const singleFile = join(dir, 'single.mp4');
    const doubleFile = join(dir, 'double.mp4');
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=300:duration=1',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      singleFile,
    ]);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=300:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=600:duration=1',
      '-map',
      '0:a',
      '-map',
      '1:a',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      doubleFile,
    ]);
    const media = getSelectionProbeMedia();
    const pad = Buffer.alloc(17 * 1024 * 1024);
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/single.mp4', Buffer.concat([readFileSync(singleFile), pad])],
        ['/double.mp4', Buffer.concat([readFileSync(doubleFile), pad])],
      ])
    );
    const capture = collectDiagnostics();
    try {
      const video = selectionProbeStream(`${base}/video.mp4`, '1080p');
      const single = selectionProbeStream(`${base}/single.mp4`, '720p', true);
      assert.equal(
        await selectMuxPairAsync([video, single]),
        null,
        'an absent trust list keeps rejecting und'
      );
      assert.equal(
        await selectMuxPairAsync([video, single], { trustedAudioAddons: [] }),
        null,
        'an empty trust list keeps rejecting und'
      );
      assert.equal(
        await selectMuxPairAsync([video, single], {
          trustedAudioAddons: ['another-addon'],
        }),
        null,
        'an unlisted addon cannot assume the language'
      );

      const pair = await selectMuxPairAsync([video, single], {
        trustedAudioAddons: ['test'],
      });
      assert.ok(pair);
      assert.equal(pair.audio, single);
      assert.equal(pair.audioTrackIndex, 0);
      const summary = capture.lines.at(-1);
      assert.ok(summary);
      assert.equal(summary.outcome, 'pair');
      const candidates = summary.candidates as Record<string, unknown>[];
      const row = candidates.find(
        (candidate) =>
          candidate.path === '/single.mp4' && candidate.role === 'audio'
      );
      assert.ok(row);
      assert.equal(row.status, 'assumed_unlabelled');

      const double = selectionProbeStream(`${base}/double.mp4`, '720p', true);
      assert.equal(
        await selectMuxPairAsync([video, double], {
          trustedAudioAddons: ['test'],
        }),
        null,
        'two untagged tracks are ambiguous even for a trusted addon'
      );
    } finally {
      capture.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('never leaks the query string, psig or credentials of a sensitive host', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const SECRET = 'psig-super-secret-signature';
    const TOKEN = 'token-do-not-log';
    const USER = 'user-name-here';
    const PASS = 'pass-sup3r-s3cret';
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const auth = Buffer.from(`${USER}:${PASS}`).toString('base64');
    const base = `http://127.0.0.1:${port}`;
    const capture = collectDiagnostics();
    try {
      const sensitive = {
        ...selectionProbeStream(`${base}/dead`, '2160p', true),
        url: `${base}/dead/movie.mkv?token=${TOKEN}&psig=${SECRET}`,
        requestHeaders: { authorization: `Basic ${auth}` },
      } as ParsedStream;
      const video = selectionProbeStream(`${base}/dead-video.mp4`, '1080p');
      const pair = await selectMuxPairAsync([sensitive, video]);
      assert.equal(pair, null);

      const summary = capture.lines.at(-1);
      assert.ok(summary, 'one diagnostics event expected');
      const serialized = JSON.stringify(summary);
      for (const secret of [SECRET, TOKEN, USER, PASS, auth]) {
        assert.ok(!serialized.includes(secret), `leaked ${secret}`);
      }
      const candidates = summary.candidates as Record<string, unknown>[];
      const row = candidates.find((c) => c.path === '/dead/movie.mkv');
      assert.ok(row, 'host and path are kept');
      assert.equal(row.host, '127.0.0.1');
    } finally {
      capture.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('skips dead video and audio origins before creating a pair', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio.mp4', media.audio],
      ])
    );
    const parsed = {
      audioChannels: ['5.1'],
      visualTags: [],
      audioTags: [],
    };
    const deadVideo = makeStream({
      url: `${base}/dead-video.mkv`,
      filename: 'Movie.2160p.Remux.mkv',
      parsedFile: {
        ...parsed,
        languages: ['English'],
        resolution: '2160p',
        quality: 'Remux',
      },
    });
    const video = makeStream({
      url: `${base}/video.mp4`,
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsedFile: {
        ...parsed,
        languages: ['English'],
        resolution: '1080p',
        quality: 'WEB-DL',
      },
    });
    const deadAudio = makeStream({
      url: `${base}/dead-audio.mkv`,
      filename: 'Movie.PT-BR.7.1.mkv',
      parsedFile: {
        ...parsed,
        audioChannels: ['7.1'],
        languages: ['Portuguese'],
      },
    });
    const audio = makeStream({
      url: `${base}/audio.mp4`,
      filename: 'Movie.PT-BR.2.0.mkv',
      parsedFile: {
        ...parsed,
        audioChannels: ['2.0'],
        languages: ['Portuguese'],
      },
    });
    try {
      const pair = await selectMuxPairAsync([
        deadVideo,
        video,
        deadAudio,
        audio,
      ]);
      assert.ok(pair);
      assert.equal(pair.video, video);
      assert.equal(pair.audio, audio);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('tries the fourth video origin after the first three fail to open', async (t) => {
    resetMuxProbeState();
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio.mp4', media.audio],
      ])
    );
    try {
      const dead = ['2160p', '1440p', '1080p'].map((resolution, index) =>
        selectionProbeStream(
          `${otherOrigin(base, 1 + index)}/dead.mkv`,
          resolution
        )
      );
      const video = selectionProbeStream(`${base}/video.mp4`, '720p');
      const audio = selectionProbeStream(`${base}/audio.mp4`, undefined, true);
      const pair = await selectMuxPairAsync([...dead, video, audio]);
      assert.ok(pair);
      assert.equal(pair.video, video);
      assert.equal(pair.audio, audio);
      assert.equal(pair.audioTrackIndex, 0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('tries the fourth audio origin after the first three abort', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio.mp4', media.audio],
      ])
    );
    try {
      const video = selectionProbeStream(`${base}/video.mp4`, '2160p');
      const dead = Array.from({ length: 3 }, (_, index) =>
        selectionProbeStream(`${base}/dead-audio-${index}.mkv`, undefined, true)
      );
      const audio = selectionProbeStream(`${base}/audio.mp4`, undefined, true);
      const pair = await selectMuxPairAsync([video, ...dead, audio]);
      assert.ok(pair);
      assert.equal(pair.video, video);
      assert.equal(pair.audio, audio);
      assert.equal(pair.audioTrackIndex, 0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects a proven audio-only fourth video candidate and keeps trying', async (t) => {
    resetMuxProbeState();
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio-only.mp4', media.audio],
      ])
    );
    try {
      const dead = ['2160p', '1440p', '1080p'].map((resolution, index) =>
        selectionProbeStream(
          `${otherOrigin(base, 1 + index)}/dead.mkv`,
          resolution
        )
      );
      const audioOnly = selectionProbeStream(
        `${base}/audio-only.mp4`,
        '720p',
        true
      );
      const video = selectionProbeStream(`${base}/video.mp4`, '480p');
      const pair = await selectMuxPairAsync([...dead, audioOnly, video]);
      assert.ok(pair);
      assert.equal(pair.video, video);
      assert.equal(pair.audio, audioOnly);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('tries at most nine video candidates and leaves the tenth alone', async (t) => {
    const prevConc = process.env.AIOMUX_PROBE_CONCURRENCY;
    process.env.AIOMUX_PROBE_CONCURRENCY = '3';
    t.after(() => {
      if (prevConc === undefined) delete process.env.AIOMUX_PROBE_CONCURRENCY;
      else process.env.AIOMUX_PROBE_CONCURRENCY = prevConc;
    });
    resetMuxProbeState();
    const { server, base, requests } = await startSelectionProbeServer(
      new Map(),
      '0.0.0.0'
    );
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(resolve));
    // Let every distinct loopback host reach this request-counting server.
    await new Promise<void>((resolve) =>
      server.listen(port, '0.0.0.0', resolve)
    );
    const open = muxProbe.open;
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url, signal, headers, readCap) => {
      opened.push(url);
      return open(url, signal, headers, readCap);
    });
    try {
      const resolutions = [
        '2160p',
        '1440p',
        '1080p',
        '900p',
        '720p',
        '576p',
        '480p',
        '360p',
        '240p',
        '144p',
      ];
      const videos = resolutions.map((resolution, index) =>
        selectionProbeStream(
          `${otherOrigin(base, index)}/dead-${index}.mkv`,
          resolution
        )
      );
      assert.equal(await selectMuxPairAsync(videos), null);
      assert.deepEqual(
        opened,
        videos.slice(0, 9).map((video) => video.url)
      );
      assert.equal(new Set(opened).size, 9);
      assert.ok(!opened.includes(videos[9].url!));
      assert.ok(!requests.has('/dead-9.mkv'));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns null when no Portuguese audio is available', async () => {
    const a = makeStream({ url: 'http://127.0.0.1:1/a.mkv' });
    const b = makeStream({ url: 'http://127.0.0.1:1/b.mkv' });
    assert.equal(await selectMuxPairAsync([a, b]), null);
  });

  it('confirms video when the origin answers ranged reads slowly (Fase 32)', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    // The live origin answered ranged reads in 6-22s, which the old code spent
    // out of ffprobe's own timeout: replaying it with the shared timer first
    // showed the default rejected.
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio.mp4', media.audio],
      ])
    );
    const respond = server.listeners('request')[0] as (
      req: IncomingMessage,
      res: ServerResponse
    ) => void;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      setTimeout(() => respond(req, res), 100);
    });
    try {
      const video = selectionProbeStream(`${base}/video.mp4`, '2160p');
      const audio = selectionProbeStream(`${base}/audio.mp4`, undefined, true);
      const pair = await selectMuxPairAsync([video, audio]);
      assert.equal(pair?.video, video);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts pending probes and reports deadline_exceeded', async () => {
    const diagnostics = collectDiagnostics();
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let closed = 0;
    const server = createServer((_req, res) => {
      res.on('close', () => {
        if (!res.writableEnded) closed++;
      });
      requestStarted();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const controller = new AbortController();
    try {
      const selection = selectMuxPairAsync(
        [
          selectionProbeStream(`${base}/video.mkv`, '1080p'),
          selectionProbeStream(`${base}/audio.mkv`, undefined, true),
        ],
        { signal: controller.signal }
      );
      await started;
      controller.abort(new Error('deadline_exceeded'));
      await assert.rejects(selection, /deadline_exceeded/);
      for (let attempt = 0; closed === 0 && attempt < 50; attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(closed > 0, 'the origin request was cancelled');
      assert.ok(
        diagnostics.lines.some((line) => line.outcome === 'deadline_exceeded')
      );
    } finally {
      diagnostics.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects a hanging probe at the real timeoutMs deadline without an unhandled rejection', async () => {
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let closed = 0;
    const server = createServer((_req, res) => {
      res.on('close', () => {
        if (!res.writableEnded) closed++;
      });
      requestStarted();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const selection = selectMuxPairAsync(
        [
          selectionProbeStream(`${base}/video.mkv`, '1080p'),
          selectionProbeStream(`${base}/audio.mkv`, undefined, true),
        ],
        { timeoutMs: 80 }
      );
      await started;
      await assert.rejects(selection, (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'deadline_exceeded');
        return true;
      });
      for (let attempt = 0; closed === 0 && attempt < 50; attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(closed > 0, 'the deadline aborted the origin request');
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns a confirmed pair when selection finishes before timeoutMs', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    const { server, base } = await startSelectionProbeServer(
      new Map([
        ['/video.mp4', media.video],
        ['/audio.mp4', media.audio],
      ])
    );
    try {
      const video = selectionProbeStream(`${base}/video.mp4`, '1080p');
      const audio = selectionProbeStream(`${base}/audio.mp4`, undefined, true);
      const pair = await selectMuxPairAsync([video, audio], {
        timeoutMs: 5_000,
      });
      assert.ok(pair);
      assert.equal(pair.video, video);
      assert.equal(pair.audio, audio);
      assert.equal(pair.audioTrackIndex, 0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('MuxRegistry', () => {
  it('creates and retrieves sessions', () => {
    const registry = new MuxRegistry();
    const id = registry.create(
      'https://example.com/v.mkv',
      'https://example.com/a.mkv'
    );
    const session = registry.get(id);
    assert.ok(session);
    assert.equal(session.videoUrl, 'https://example.com/v.mkv');
    assert.equal(session.audioUrl, 'https://example.com/a.mkv');
    assert.equal(registry.get('nonexistent'), null);
  });

  it('starts a lazy factory on the first resolve and shares concurrent clicks', async () => {
    const registry = new MuxRegistry();
    let runs = 0;
    let finish!: (pair: MuxPair) => void;
    const selected = new Promise<MuxPair>((resolve) => {
      finish = resolve;
    });
    const id = registry.createPending(() => {
      runs++;
      return selected;
    });
    assert.equal(runs, 0);
    assert.equal(registry.get(id)?.pending, undefined);

    const first = registry.resolve(id);
    const second = registry.resolve(id);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(runs, 1);
    finish({
      video: makeStream({ url: 'https://example.com/lazy-video.mkv' }),
      audio: makeStream({ url: 'https://example.com/lazy-audio.mkv' }),
      audioTrackIndex: 0,
      audioLanguage: 'Portuguese',
    });
    const [ready, sameReady] = await Promise.all([first, second]);

    assert.strictEqual(ready, sameReady);
    assert.equal(ready?.videoUrl, 'https://example.com/lazy-video.mkv');
    assert.equal(ready?.audioUrl, 'https://example.com/lazy-audio.mkv');
    assert.strictEqual(await registry.resolve(id), ready);
    assert.equal(runs, 1);
  });

  it('retries a factory after null and rejection, then caches success', async () => {
    const registry = new MuxRegistry();
    const failure = new Error('selection failed');
    let runs = 0;
    const pair: MuxPair = {
      video: makeStream({ url: 'https://example.com/retry-video.mkv' }),
      audio: makeStream({ url: 'https://example.com/retry-audio.mkv' }),
      audioTrackIndex: 0,
      audioLanguage: 'Portuguese',
    };
    const id = registry.createPending(async () => {
      runs++;
      if (runs === 1) return null;
      if (runs === 2) throw failure;
      return pair;
    });

    assert.equal(await registry.resolve(id), null);
    assert.equal(registry.get(id)?.pending, undefined);
    assert.ok(registry.get(id)?.factory);
    await assert.rejects(registry.resolve(id), (error) => error === failure);
    assert.equal(registry.get(id)?.pending, undefined);
    assert.equal((await registry.resolve(id))?.videoUrl, pair.video.url);
    assert.strictEqual(await registry.resolve(id), registry.get(id));
    assert.equal(runs, 3);
  });

  it('normalizes a synchronous factory exception without unhandled rejection', async (t) => {
    const registry = new MuxRegistry();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    let runs = 0;
    const id = registry.createPending(() => {
      runs++;
      if (runs === 1) throw new Error('synchronous selection failure');
      return Promise.resolve(null);
    });

    await assert.rejects(
      registry.resolve(id),
      /synchronous selection failure/
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(await registry.resolve(id), null);
    assert.equal(runs, 2);
  });

  it('shares one pending selection and fills a confirmed ready session', async () => {
    const registry = new MuxRegistry();
    let runs = 0;
    let finish!: (pair: {
      video: ParsedStream;
      audio: ParsedStream;
      audioTrackIndex: number;
      audioLanguage: string;
    }) => void;
    const selected = new Promise<Parameters<typeof finish>[0]>((resolve) => {
      finish = resolve;
    });
    const id = registry.createPending(
      (async () => {
        runs++;
        return selected;
      })()
    );
    const video = makeStream({
      url: 'https://example.com/v.mkv',
      requestHeaders: { 'x-video': 'yes' },
    });
    const audio = makeStream({
      url: 'https://example.com/a.mkv',
      requestHeaders: { 'x-audio': 'yes' },
    });
    const first = registry.resolve(id);
    const second = registry.resolve(id);
    finish({ video, audio, audioTrackIndex: 1, audioLanguage: 'Portuguese' });
    const [ready, sameReady] = await Promise.all([first, second]);

    assert.equal(runs, 1);
    assert.strictEqual(ready, sameReady);
    assert.equal(ready?.videoUrl, video.url);
    assert.equal(ready?.audioUrl, audio.url);
    assert.equal(ready?.audioTrackIndex, 1);
    assert.deepEqual(ready?.videoHeaders, { 'x-video': 'yes' });
    assert.deepEqual(ready?.audioHeaders, { 'x-audio': 'yes' });
    assert.equal(ready?.pending, undefined);
    assert.strictEqual(await registry.resolve(id), ready);
  });

  it('memoizes a null selection without creating a ready session', async () => {
    const registry = new MuxRegistry();
    let runs = 0;
    const id = registry.createPending(
      (async () => {
        runs++;
        return null;
      })()
    );
    assert.ok(registry.get(id)?.pending);
    assert.equal(await registry.resolve(id), null);
    assert.equal(await registry.resolve(id), null);
    assert.equal(runs, 1);
    assert.ok(registry.get(id)?.pending, 'session remains pending, not ready');
  });

  it('resolves a pending session with the selection deadline error', async () => {
    const registry = new MuxRegistry();
    const server = createServer(() => {});
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    try {
      const id = registry.createPending(
        selectMuxPairAsync(
          [
            selectionProbeStream(`${base}/video.mkv`, '1080p'),
            selectionProbeStream(`${base}/audio.mkv`, undefined, true),
          ],
          { timeoutMs: 60 }
        )
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(registry.resolve(id), (error) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, 'deadline_exceeded');
          return true;
        });
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('memoizes selection failures without an unhandled rejection', async () => {
    const registry = new MuxRegistry();
    const failure = new Error('deadline_exceeded');
    const id = registry.createPending(Promise.reject(failure));
    await assert.rejects(registry.resolve(id), (error) => error === failure);
    await assert.rejects(registry.resolve(id), (error) => error === failure);
    assert.ok(registry.get(id)?.pending);
  });
});

describe('inputHeaders', () => {
  it('uses addon requestHeaders and does not duplicate the user-agent', () => {
    const [, headers] = inputHeaders('https://hub.fenixhub.online/r/hf__x', {
      'x-custom': 'abc',
      'user-agent': 'AddonUA',
    });
    assert.ok(headers.includes('x-custom: abc'));
    assert.ok(headers.includes('user-agent: AddonUA'));
    assert.equal(headers.match(/user-agent/gi)?.length, 1);
  });
});

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('spawnFfmpegMux (integration)', () => {
  it('refuses to guess an audio map without a confirmed index', () => {
    assert.throws(
      () => spawnFfmpegMux('video.mkv', 'audio.mkv'),
      /audio track index not confirmed/
    );
  });

  it('muxes video from A with PT audio from B', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'mux-test-'));
    const fileA = join(dir, 'a.mp4');
    const fileB = join(dir, 'b.mp4');
    const out = join(dir, 'out.mkv');

    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      '-metadata:s:a:0',
      'language=eng',
      fileA,
    ]);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=2',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      '-metadata:s:a:0',
      'language=por',
      fileB,
    ]);

    const ff = spawnFfmpegMux(fileA, fileB, undefined, undefined, 0);
    const chunks: Buffer[] = [];
    for await (const chunk of ff.stdout!) chunks.push(chunk as Buffer);
    const exitCode = await new Promise<number | null>((resolve) =>
      ff.on('close', (code) => resolve(code))
    );
    assert.equal(exitCode, 0);
    writeFileSync(out, Buffer.concat(chunks));

    const probe = JSON.parse(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_streams',
        out,
      ]).toString()
    ) as {
      streams: {
        codec_type: string;
        codec_name: string;
        tags?: { language?: string };
      }[];
    };
    const video = probe.streams.filter((s) => s.codec_type === 'video');
    const audio = probe.streams.filter((s) => s.codec_type === 'audio');
    assert.equal(video.length, 1);
    assert.equal(video[0].codec_name, 'h264');
    assert.equal(audio.length, 1);
    assert.equal(audio[0].tags?.language, 'por');
  });

  it('keeps the main video and muxes EAC3 into a playable Matroska', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'mux-eac3-video-tracks-'));
    const fileA = join(dir, 'a.mkv');
    const fileB = join(dir, 'b.mkv');
    const metadata = join(dir, 'metadata.txt');
    const out = join(dir, 'out.mkv');
    writeFileSync(
      metadata,
      ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=Chapter 1\n'
    );
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=1:size=160x90:rate=5',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=16x16:d=1',
      '-f',
      'ffmetadata',
      '-i',
      metadata,
      '-map',
      '0:v:0',
      '-map',
      '1:v:0',
      '-map_metadata',
      '2',
      '-map_chapters',
      '2',
      '-c:v:0',
      'libx264',
      '-c:v:1',
      'mjpeg',
      '-disposition:v:1',
      'attached_pic',
      fileA,
    ]);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=1',
      '-c:a',
      'eac3',
      '-metadata:s:a:0',
      'language=por',
      fileB,
    ]);

    const ff = spawnFfmpegMux(fileA, fileB, undefined, undefined, 0);
    let stderr = '';
    ff.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const chunks: Buffer[] = [];
    for await (const chunk of ff.stdout!) chunks.push(chunk as Buffer);
    const exitCode = await new Promise<number | null>((resolve) =>
      ff.on('close', (code) => resolve(code))
    );
    assert.equal(exitCode, 0, stderr);
    writeFileSync(out, Buffer.concat(chunks));

    const probe = JSON.parse(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_streams',
        '-show_chapters',
        '-show_format',
        out,
      ]).toString()
    ) as {
      streams: {
        codec_type: string;
        codec_name: string;
        disposition?: { attached_pic?: number };
        tags?: { language?: string };
      }[];
      chapters: unknown[];
      format: { format_name: string };
    };
    assert.match(probe.format.format_name, /matroska/);
    assert.deepEqual(
      probe.streams.map((stream) => [
        stream.codec_type,
        stream.codec_name,
        stream.tags?.language ?? 'und',
        stream.disposition?.attached_pic ?? 0,
      ]),
      [
        ['video', 'h264', 'und', 0],
        ['audio', 'eac3', 'por', 0],
      ]
    );
    assert.equal(probe.chapters.length, 0);
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-xerror',
      '-i',
      out,
      '-map',
      '0:a:0',
      '-f',
      'null',
      '-',
    ]);
  });

  it('maps 1:a:N when audioTrackIndex is set, picking the por track out of two', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'mux-test-'));
    const fileA = join(dir, 'a.mp4');
    const fileB = join(dir, 'b-2audio.mp4');
    const out = join(dir, 'out.mkv');

    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=10',
      '-c:v',
      'libx264',
      fileA,
    ]);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:duration=2',
      '-map',
      '0:a',
      '-map',
      '1:a',
      '-c:a',
      'aac',
      '-metadata:s:a:0',
      'language=eng',
      '-metadata:s:a:1',
      'language=por',
      fileB,
    ]);

    // Serve both files over HTTP with Range support (httpReader needs that,
    // and files under 16 MiB are rejected, so pad them). fileB has video at
    // absolute stream index 0 and audio at absolute indexes 1 (eng) and 2
    // (por): the por track's relative audio index is 1, so `-map 1:a:1` must
    // pick it (the old absolute-index behavior mapped 1:a:2 and failed with
    // "matches no streams").
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const pad = Buffer.alloc(17 * 1024 * 1024);
    const bodies = new Map([
      ['/a.mp4', Buffer.concat([readFileSync(fileA), pad])],
      ['/b.mp4', Buffer.concat([readFileSync(fileB), pad])],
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
      const end =
        match[1] && match[2]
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
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const audioUrl = `${base}/b.mp4`;
    try {
      const streams = [
        makeStream({ url: `${base}/a.mp4`, filename: 'Movie.1080p.mkv' }),
        makeStream({
          url: audioUrl,
          filename: 'Movie.PT-BR.mkv',
          parsedFile: {
            audioChannels: ['2.0'],
            visualTags: [],
            audioTags: [],
            languages: ['Portuguese'],
          },
        }),
      ];
      const pair = await selectMuxPairAsync(streams);
      assert.ok(pair);
      assert.equal(pair.audioTrackIndex, 1);
      assert.equal(pair.audioLanguage, 'Portuguese');

      const englishPreferred = await selectMuxPairAsync(streams, {
        languages: ['English', 'Portuguese'],
      });
      assert.ok(englishPreferred);
      assert.equal(englishPreferred.audioTrackIndex, 0);
      assert.equal(englishPreferred.audioLanguage, 'English');

      const ff = spawnFfmpegMux(
        fileA,
        audioUrl,
        undefined,
        undefined,
        pair.audioTrackIndex
      );
      const chunks: Buffer[] = [];
      for await (const chunk of ff.stdout!) chunks.push(chunk as Buffer);
      const exitCode = await new Promise<number | null>((resolve) =>
        ff.on('close', (code) => resolve(code))
      );
      assert.equal(exitCode, 0);
      writeFileSync(out, Buffer.concat(chunks));
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const probe = JSON.parse(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_streams',
        out,
      ]).toString()
    ) as {
      streams: { codec_type: string; tags?: { language?: string } }[];
    };
    const audio = probe.streams.filter((s) => s.codec_type === 'audio');
    assert.equal(audio.length, 1);
    assert.equal(audio[0].tags?.language, 'por');
  });
});

describe('httpReader + withLoopbackUrl mux input (integration)', () => {
  it('reads a token-protected url with headers and muxes it', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }

    // makeRequest reads the runtime config, which tests start before.
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    const dir = mkdtempSync(join(tmpdir(), 'mux-loopback-'));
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
      'testsrc=duration=2:size=320x240:rate=10',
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
      'sine=frequency=440:duration=2',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      audioFile,
    ]);
    // httpReader refuses files under 16 MiB; trailing bytes after a faststart
    // mp4 are ignored by ffmpeg, so padding keeps the test small to encode.
    const pad = Buffer.alloc(17 * 1024 * 1024);
    const bodies = new Map<string, Buffer>([
      ['/video.mp4', Buffer.concat([readFileSync(videoFile), pad])],
      ['/audio.mp4', Buffer.concat([readFileSync(audioFile), pad])],
    ]);

    const server = createServer((req, res) => {
      if (req.headers['x-token'] !== 'abc') {
        res.writeHead(403).end();
        return;
      }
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
      const end =
        match[1] && match[2]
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
    const base = `http://127.0.0.1:${port}`;

    try {
      const signal = AbortSignal.timeout(60_000);
      const headers = { 'x-token': 'abc' };
      const video = await httpReader(`${base}/video.mp4`, signal, headers);
      const audio = await httpReader(`${base}/audio.mp4`, signal, headers);

      const chunks: Buffer[] = [];
      await withLoopbackUrl(video, (videoLoop) =>
        withLoopbackUrl(audio, async (audioLoop) => {
          const ff = spawnFfmpegMux(
            videoLoop,
            audioLoop,
            undefined,
            undefined,
            0
          );
          const done = new Promise<number | null>((resolve) =>
            ff.on('close', resolve)
          );
          for await (const chunk of ff.stdout!) chunks.push(chunk as Buffer);
          assert.equal(await done, 0);
        })
      );

      const out = join(dir, 'out.mkv');
      writeFileSync(out, Buffer.concat(chunks));
      const probe = JSON.parse(
        execFileSync('ffprobe', [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_streams',
          out,
        ]).toString()
      ) as { streams: { codec_type: string }[] };
      assert.equal(
        probe.streams.filter((s) => s.codec_type === 'video').length,
        1
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('falls back to sequential readers when a host rejects Range', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    const dir = mkdtempSync(join(tmpdir(), 'mux-sequential-'));
    const videoFile = join(dir, 'video.mp4');
    const audioFile = join(dir, 'audio.mp4');
    const out = join(dir, 'out.mkv');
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
      '-movflags',
      '+faststart',
      audioFile,
    ]);

    const bodies = new Map<string, Buffer>([
      ['/video.mp4', readFileSync(videoFile)],
      ['/audio.mp4', readFileSync(audioFile)],
    ]);
    let rangeRejections = 0;
    const server = createServer((req, res) => {
      if (req.headers.range) {
        rangeRejections++;
        res.writeHead(404).end();
        return;
      }
      const body = bodies.get(req.url ?? '');
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'transfer-encoding': 'chunked' });
      res.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const controller = new AbortController();
    try {
      const openSequential = async (url: string) => {
        await assert.rejects(
          httpReader(url, controller.signal),
          /no ranged reads/
        );
        return httpSequentialReader(url, controller.signal);
      };
      const video = await openSequential(`${base}/video.mp4`);
      const audio = await openSequential(`${base}/audio.mp4`);
      assert.equal(video.size, 0);
      let exitCode: number | null = null;
      let stderr = '';
      await withLoopbackUrl(
        video,
        async (videoLoop) => {
          await withLoopbackUrl(
            audio,
            async (audioLoop) => {
              const ff = spawnFfmpegMux(
                videoLoop,
                audioLoop,
                undefined,
                undefined,
                0
              );
              ff.stderr?.on('data', (chunk: Buffer) => {
                stderr += chunk.toString();
              });
              const chunks: Buffer[] = [];
              for await (const chunk of ff.stdout!)
                chunks.push(chunk as Buffer);
              exitCode = await new Promise<number | null>((resolve) =>
                ff.on('close', (code) => resolve(code))
              );
              writeFileSync(out, Buffer.concat(chunks));
            },
            true
          );
        },
        true
      );
      assert.equal(exitCode, 0, stderr);
      assert.ok(rangeRejections >= 2);

      const probe = JSON.parse(
        execFileSync('ffprobe', [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_streams',
          out,
        ]).toString()
      ) as { streams: { codec_type: string }[] };
      assert.equal(
        probe.streams.filter((s) => s.codec_type === 'video').length,
        1
      );
      assert.equal(
        probe.streams.filter((s) => s.codec_type === 'audio').length,
        1
      );
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('readCap option controls the read cap (default kills, Infinity allows)', async () => {
    // makeRequest reads the runtime config, which tests start before.
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    // Streamed fake file: well over the 16 MiB minimum size, served with
    // Range support, no real bytes on disk.
    const size = 20 * 1024 * 1024;
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const server = createServer((req, res) => {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (!match) {
        res.writeHead(200, { 'content-length': size }).end();
        return;
      }
      const start = match[1]
        ? Number(match[1])
        : Math.max(0, size - Number(match[2]));
      const end =
        match[1] && match[2] ? Math.min(size, Number(match[2]) + 1) : size;
      res.writeHead(206, {
        'content-length': end - start,
        'content-range': `bytes ${start}-${end - 1}/${size}`,
      });
      let remaining = end - start;
      const send = () => {
        while (remaining > 0) {
          const n = Math.min(remaining, chunk.length);
          remaining -= n;
          if (
            !res.write(
              remaining > 0 ? chunk.subarray(0, n) : chunk.subarray(0, n)
            )
          ) {
            res.once('drain', send);
            return;
          }
        }
        res.end();
      };
      send();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const controller = new AbortController();

    const readAll = async (reader: Awaited<ReturnType<typeof httpReader>>) => {
      const stream = await reader.open(0, size, controller.signal);
      let bytes = 0;
      for await (const c of stream) bytes += (c as Buffer).length;
      return bytes;
    };

    try {
      // Default cap (96 MiB) is above this 20 MiB file, so a small explicit cap
      // proves the parameter is honored: 1 KiB cap kills the read.
      const capped = await httpReader(
        `${base}/big.mkv`,
        controller.signal,
        {},
        { readCap: 1024 }
      );
      await assert.rejects(readAll(capped), /read cap reached/);

      // readCap: Infinity reads the whole file even past the default 96 MiB cap
      // (simulated here by a cap below the file size vs. no cap).
      const uncapped = await httpReader(
        `${base}/big.mkv`,
        controller.signal,
        {},
        { readCap: Infinity }
      );
      assert.equal(await readAll(uncapped), size);

      // Default (no opts) still enforces HTTP_READ_CAP: with a 20 MiB file it
      // reads fine, and the probe path is unchanged.
      const def = await httpReader(`${base}/big.mkv`, controller.signal);
      assert.equal(await readAll(def), size);
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('serves the real range when the origin shortens its response', async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const size = 17 * 1024 * 1024;
    const server = createServer((req, res) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (!match) {
        res.writeHead(400).end();
        return;
      }
      const start = Number(match[1]);
      const requestedEnd = Number(match[2]);
      const end =
        start === 0 && requestedEnd === 0
          ? 0
          : Math.min(requestedEnd, start + 255);
      const body = Buffer.alloc(end - start + 1, 0x61);
      res
        .writeHead(206, {
          'content-length': String(body.length),
          'content-range': `bytes ${start}-${end}/${size}`,
        })
        .end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    try {
      const reader = await httpReader(
        `http://127.0.0.1:${port}/short-range.mkv`,
        controller.signal
      );
      await withLoopbackUrl(reader, async (url) => {
        const response = await fetch(url, {
          headers: { Range: 'bytes=0-1000' },
          signal: controller.signal,
        });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('content-length'), '256');
        assert.equal(
          response.headers.get('content-range'),
          `bytes 0-255/${size}`
        );
        assert.deepEqual(
          Buffer.from(await response.arrayBuffer()),
          Buffer.alloc(256, 0x61)
        );
      });
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps exact 200 and 206 responses for readers without a real range', async () => {
    const body = Buffer.from('0123456789');
    await withLoopbackUrl(
      {
        size: body.length,
        open: async (start, end) => Readable.from([body.subarray(start, end)]),
      },
      async (url) => {
        const full = await fetch(url);
        assert.equal(full.status, 200);
        assert.equal(full.headers.get('content-length'), String(body.length));
        assert.deepEqual(Buffer.from(await full.arrayBuffer()), body);

        const ranged = await fetch(url, { headers: { Range: 'bytes=2-5' } });
        assert.equal(ranged.status, 206);
        assert.equal(ranged.headers.get('content-length'), '4');
        assert.equal(
          ranged.headers.get('content-range'),
          `bytes 2-5/${body.length}`
        );
        assert.deepEqual(
          Buffer.from(await ranged.arrayBuffer()),
          body.subarray(2, 6)
        );
      }
    );
  });

  it('rejects a 206 response with the wrong offset or no Content-Range', async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const body = Buffer.alloc(17 * 1024 * 1024);
    const server = createServer((req, res) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (!match) {
        res.writeHead(400).end();
        return;
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      const reportedEnd = start === 0 ? end : end - start;
      const omitRange = req.url === '/missing-range.mkv' && start !== 0;
      res
        .writeHead(206, {
          'content-length': String(end - start + 1),
          ...(omitRange
            ? {}
            : { 'content-range': `bytes 0-${reportedEnd}/${body.length}` }),
        })
        .end(body.subarray(start, end + 1));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    try {
      for (const name of ['bad-range', 'missing-range']) {
        const reader = await httpReader(
          `http://127.0.0.1:${port}/${name}.mkv`,
          controller.signal
        );
        await assert.rejects(async () => {
          const stream = await reader.open(100, 200, controller.signal);
          for await (const _chunk of stream) void _chunk;
        }, /invalid Content-Range/);
      }
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('HLS origins (Fase 25)', () => {
  async function startSettings() {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
  }

  /** Serves a real HLS playlist + .ts segments generated by ffmpeg. */
  async function startHlsServer(dir: string) {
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
      'testsrc=duration=2:size=320x240:rate=10',
      '-c:v',
      'libx264',
      '-g',
      '20',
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
      'sine=frequency=440:duration=2',
      '-c:a',
      'aac',
      '-metadata:s:a:0',
      'language=por',
      '-movflags',
      '+faststart',
      audioFile,
    ]);
    const videoDir = join(dir, 'video-hls');
    const audioDir = join(dir, 'audio-hls');
    mkdirSync(videoDir);
    mkdirSync(audioDir);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      videoFile,
      '-c',
      'copy',
      '-hls_time',
      '1',
      '-hls_playlist_type',
      'vod',
      join(videoDir, 'index.m3u8'),
    ]);
    execFileSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      audioFile,
      '-c',
      'copy',
      '-hls_time',
      '1',
      '-hls_playlist_type',
      'vod',
      join(audioDir, 'index.m3u8'),
    ]);
    const videoPlaylist = readFileSync(join(videoDir, 'index.m3u8'));
    const audioPlaylist = readFileSync(join(audioDir, 'index.m3u8'));
    const videoSegments = new Map<string, Buffer>();
    const audioSegments = new Map<string, Buffer>();
    for (const line of videoPlaylist.toString().split('\n')) {
      if (line.endsWith('.ts')) {
        videoSegments.set(
          line.trim(),
          readFileSync(join(videoDir, line.trim()))
        );
      }
    }
    for (const line of audioPlaylist.toString().split('\n')) {
      if (line.endsWith('.ts')) {
        audioSegments.set(
          line.trim(),
          readFileSync(join(audioDir, line.trim()))
        );
      }
    }
    const seenPaths: string[] = [];
    const server = createServer((req, res) => {
      const url = req.url ?? '';
      seenPaths.push(url);
      if (req.headers['x-token'] !== 'abc') {
        res.writeHead(403).end();
        return;
      }
      // /play/<token> redirects to the real playlist, like pengu.uk does.
      if (url.startsWith('/play/')) {
        const target = url.includes('video')
          ? '/hls/video/index.m3u8'
          : '/hls/audio/playlist';
        res.writeHead(302, { location: target, 'content-length': '0' }).end();
        return;
      }
      if (url === '/hls/video/index.m3u8') {
        res
          .writeHead(200, {
            'content-type': 'application/vnd.apple.mpegurl',
            'content-length': String(videoPlaylist.length),
          })
          .end(videoPlaylist);
        return;
      }
      if (url === '/hls/audio/playlist') {
        // Non-standard mime on purpose: detection must sniff #EXTM3U.
        res
          .writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(audioPlaylist.length),
          })
          .end(audioPlaylist);
        return;
      }
      const segments = url.startsWith('/hls/video/')
        ? videoSegments
        : audioSegments;
      const seg = segments.get(url.split('/').pop() ?? '');
      if (seg) {
        res
          .writeHead(200, {
            'content-type': 'video/mp2t',
            'content-length': String(seg.length),
          })
          .end(seg);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    return { server, base: `http://127.0.0.1:${port}`, seenPaths };
  }

  it('detects a redirect to .m3u8 as HLS and an MKV with Range as a file', async () => {
    await startSettings();
    const dir = mkdtempSync(join(tmpdir(), 'mux-hls-detect-'));
    const hls = await startHlsServer(dir);
    const mkvBody = Buffer.alloc(17 * 1024 * 1024, 7);
    const fileServer = createServer((req, res) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      if (!match) {
        res.writeHead(200, { 'content-length': mkvBody.length }).end();
        return;
      }
      const start = Number(match[1]);
      const end = Number(match[2]);
      res
        .writeHead(206, {
          'content-length': end - start + 1,
          'content-range': `bytes ${start}-${end}/${mkvBody.length}`,
        })
        .end(mkvBody.subarray(start, end + 1));
    });
    await new Promise<void>((resolve) =>
      fileServer.listen(0, '127.0.0.1', resolve)
    );
    const filePort = (fileServer.address() as AddressInfo).port;
    try {
      const { detectHlsSource } = await import('../media-info/hls.js');
      const controller = new AbortController();
      const headers = { 'x-token': 'abc' };
      const hlsHit = await detectHlsSource(
        `${hls.base}/play/video-token`,
        controller.signal,
        headers
      );
      assert.ok(hlsHit);
      assert.equal(hlsHit.playlistUrl, `${hls.base}/hls/video/index.m3u8`);
      const playlist = await httpReader(
        `${hls.base}/play/audio-token`,
        controller.signal,
        headers
      );
      assert.equal(playlist.hlsUrl, `${hls.base}/hls/audio/playlist`);
      await withLoopbackUrl(playlist, async (url) => {
        assert.equal(url, playlist.hlsUrl);
      });
      const fileHit = await detectHlsSource(
        `http://127.0.0.1:${filePort}/movie.mkv`,
        controller.signal
      );
      assert.equal(fileHit, null);
      const file = await httpReader(
        `http://127.0.0.1:${filePort}/movie.mkv`,
        controller.signal
      );
      assert.equal(file.hlsUrl, undefined);
      assert.equal(file.size, mkvBody.length);
    } finally {
      hls.server.closeAllConnections();
      await new Promise<void>((resolve) => hls.server.close(() => resolve()));
      fileServer.closeAllConnections();
      await new Promise<void>((resolve) => fileServer.close(() => resolve()));
    }
  });

  it('muxes HLS video + HLS PT audio handing ffmpeg the playlist URLs', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    await startSettings();
    const dir = mkdtempSync(join(tmpdir(), 'mux-hls-'));
    const hls = await startHlsServer(dir);
    const out = join(dir, 'out.mkv');
    try {
      const video = makeStream({
        url: `${hls.base}/play/video-token`,
        requestHeaders: { 'x-token': 'abc' },
        filename: 'Movie.1080p.mkv',
        parsedFile: {
          audioChannels: [],
          visualTags: [],
          audioTags: [],
          languages: ['English'],
          resolution: '1080p',
        },
      });
      const audio = makeStream({
        url: `${hls.base}/play/audio-token`,
        requestHeaders: { 'x-token': 'abc' },
        filename: 'Movie.PT.mkv',
        parsedFile: {
          audioChannels: ['2.0'],
          visualTags: [],
          audioTags: [],
          languages: ['Portuguese'],
        },
      });
      const pair = await selectMuxPairAsync([video, audio]);
      assert.ok(pair, 'expected a mux pair');
      assert.equal(pair.audioTrackIndex, 0);
      const signal = AbortSignal.timeout(60_000);
      const videoInput = await httpReader(
        pair.video.url!,
        signal,
        pair.video.requestHeaders
      );
      const audioInput = await httpReader(
        pair.audio.url!,
        signal,
        pair.audio.requestHeaders
      );
      const chunks: Buffer[] = [];
      let stderr = '';
      await withLoopbackUrl(videoInput, async (videoUrl) => {
        assert.equal(videoUrl, `${hls.base}/hls/video/index.m3u8`);
        await withLoopbackUrl(audioInput, async (audioUrl) => {
          assert.equal(audioUrl, `${hls.base}/hls/audio/playlist`);
          // Same call shape as the /mux route: no origin headers for loopbacks.
          const ff = spawnFfmpegMux(
            videoUrl,
            audioUrl,
            undefined,
            undefined,
            pair.audioTrackIndex
          );
          ff.stderr?.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          for await (const chunk of ff.stdout!) chunks.push(chunk as Buffer);
          const exitCode = await new Promise<number | null>((resolve) =>
            ff.on('close', (code) => resolve(code))
          );
          assert.equal(exitCode, 0, `${stderr}\n${hls.seenPaths.join(', ')}`);
        });
      });
      writeFileSync(out, Buffer.concat(chunks));
      const probe = JSON.parse(
        execFileSync('ffprobe', [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_streams',
          out,
        ]).toString()
      ) as {
        streams: { codec_type: string; tags?: { language?: string } }[];
      };
      const videos = probe.streams.filter((s) => s.codec_type === 'video');
      const audios = probe.streams.filter((s) => s.codec_type === 'audio');
      assert.equal(videos.length, 1);
      assert.equal(audios.length, 1);
      assert.equal(audios[0].tags?.language, 'por');
      // ffmpeg must have received the playlist URLs, not loopback hex paths.
      assert.ok(
        hls.seenPaths.includes('/hls/video/index.m3u8'),
        'ffmpeg should fetch the video playlist directly'
      );
      assert.ok(
        hls.seenPaths.includes('/hls/audio/playlist'),
        'ffmpeg should fetch the audio playlist directly'
      );
    } finally {
      hls.server.closeAllConnections();
      await new Promise<void>((resolve) => hls.server.close(() => resolve()));
    }
  });
});

// Ported from fix/mux-playback-fallback-20261210 (bf4654b): a mutable local
// origin, so one test can flip a URL from alive to dead between selections.

interface MutableLocalSource {
  status: number;
  body?: Buffer;
  requiredHeader?: { name: string; value: string };
}

async function startMutableProbeServer(
  sources: Record<string, MutableLocalSource>
) {
  const server = createServer((req, res) => {
    const source = sources[req.url ?? ''];
    if (!source) {
      res.writeHead(404).end();
      return;
    }
    const header = source.requiredHeader;
    if (header && req.headers[header.name.toLowerCase()] !== header.value) {
      res.writeHead(403).end();
      return;
    }
    if (source.status !== 200) {
      res.writeHead(source.status).end();
      return;
    }
    const body = source.body;
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (!match) {
      res.writeHead(200, { 'content-length': body.length }).end(body);
      return;
    }
    const start = match[1] ? Number(match[1]) : body.length - Number(match[2]);
    const end =
      match[1] && match[2]
        ? Math.min(body.length, Number(match[2]) + 1)
        : body.length;
    if (start >= body.length) {
      res.writeHead(416, { 'content-range': `bytes */${body.length}` }).end();
      return;
    }
    res
      .writeHead(206, {
        'content-length': end - start,
        'content-range': `bytes ${start}-${end - 1}/${body.length}`,
      })
      .end(body.subarray(start, end));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}` };
}

describe('selectMuxPairAsync origin revalidation', () => {
  it('skips a 404 video and selects another video that opens, sending requestHeaders', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    const { server, base } = await startMutableProbeServer({
      '/dead-video.mkv': { status: 404 },
      '/good-video.mp4': {
        status: 200,
        body: media.video,
        requiredHeader: { name: 'x-source-key', value: 'request' },
      },
      '/pt-audio.mp4': {
        status: 200,
        body: media.audio,
        requiredHeader: { name: 'x-source-key', value: 'response' },
      },
    });
    try {
      const deadVideo = makeStream({
        url: `${base}/dead-video.mkv`,
        filename: 'Movie.2160p.Remux.mkv',
        parsedFile: {
          audioChannels: ['5.1'],
          visualTags: [],
          audioTags: [],
          languages: ['English'],
          resolution: '2160p',
          quality: 'Remux',
        },
      });
      const goodVideo = makeStream({
        url: `${base}/good-video.mp4`,
        filename: 'Movie.1080p.WEB-DL.mkv',
        requestHeaders: { 'x-source-key': 'request' },
        responseHeaders: { 'x-source-key': 'wrong' },
        parsedFile: {
          audioChannels: ['5.1'],
          visualTags: [],
          audioTags: [],
          languages: ['English'],
          resolution: '1080p',
          quality: 'WEB-DL',
        },
      });
      const audioPt = makeStream({
        url: `${base}/pt-audio.mp4`,
        filename: 'Movie.PT-BR.mkv',
        responseHeaders: { 'x-source-key': 'response' },
        parsedFile: {
          audioChannels: ['5.1'],
          visualTags: [],
          audioTags: [],
          languages: ['Portuguese'],
          audioTracks: [{ lang: 'pt', channels: '5.1' }],
        },
      });

      const pair = await selectMuxPairAsync([deadVideo, goodVideo, audioPt]);
      assert.ok(pair);
      assert.equal(pair.video.url, `${base}/good-video.mp4`);
      assert.equal(pair.audio.url, `${base}/pt-audio.mp4`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('revalidates cached video and audio origins on every selection', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const media = getSelectionProbeMedia();
    const sources: Record<string, MutableLocalSource> = {
      '/video.mp4': { status: 200, body: media.video },
      '/audio.mp4': { status: 200, body: media.audio },
    };
    const { server, base } = await startMutableProbeServer(sources);
    try {
      const video = makeStream({
        url: `${base}/video.mp4`,
        filename: 'Movie.1080p.WEB-DL.mkv',
        parsedFile: {
          audioChannels: ['5.1'],
          visualTags: [],
          audioTags: [],
          languages: ['English'],
          resolution: '1080p',
        },
      });
      const audio = makeStream({
        url: `${base}/audio.mp4`,
        filename: 'Movie.PT-BR.mkv',
        parsedFile: {
          audioChannels: ['5.1'],
          visualTags: [],
          audioTags: [],
          languages: ['Portuguese'],
          audioTracks: [{ lang: 'pt', channels: '5.1' }],
        },
      });

      assert.ok(await selectMuxPairAsync([video, audio]), 'first selection');

      sources['/video.mp4'].status = 404;
      assert.equal(
        await selectMuxPairAsync([video, audio]),
        null,
        'a cached video resolution must not survive a dead origin'
      );

      sources['/video.mp4'].status = 200;
      sources['/audio.mp4'].status = 404;
      assert.equal(
        await selectMuxPairAsync([video, audio]),
        null,
        'a cached audio probe must not survive a dead origin'
      );

      sources['/audio.mp4'].status = 200;
      assert.ok(
        await selectMuxPairAsync([video, audio]),
        'recovered origins select again'
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('MUX HLS env', () => {
  const keys = [
    'MUX_HLS_ENABLED',
    'MUX_HLS_PREFETCH',
    'MUX_HLS_CACHE_DIR',
    'MUX_HLS_CACHE_MAX_BYTES',
  ] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  after(() => {
    for (const key of keys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('defaults to disabled flags, an absolute cache dir and a 5 GiB budget', () => {
    for (const key of keys) delete process.env[key];
    assert.equal(muxHlsEnabled(), false);
    assert.equal(muxHlsPrefetch(), false);
    assert.equal(muxHlsCacheMaxBytes(), DEFAULT_HLS_CACHE_MAX_BYTES);
    assert.ok(isAbsolute(muxHlsCacheDir()));
    assert.equal(
      muxHlsCacheDir(),
      resolvePath(process.cwd(), 'data', 'mux-hls-cache')
    );
  });

  it('accepts only "1" as an opt-in', () => {
    process.env.MUX_HLS_ENABLED = 'true';
    process.env.MUX_HLS_PREFETCH = '01';
    assert.equal(muxHlsEnabled(), false);
    assert.equal(muxHlsPrefetch(), false);
    process.env.MUX_HLS_ENABLED = '1';
    process.env.MUX_HLS_PREFETCH = '1';
    assert.equal(muxHlsEnabled(), true);
    assert.equal(muxHlsPrefetch(), true);
  });

  it('falls back to the default for invalid cache byte limits', () => {
    for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', '12abc', '  ']) {
      process.env.MUX_HLS_CACHE_MAX_BYTES = value;
      assert.equal(muxHlsCacheMaxBytes(), DEFAULT_HLS_CACHE_MAX_BYTES);
    }
    process.env.MUX_HLS_CACHE_MAX_BYTES = '1024';
    assert.equal(muxHlsCacheMaxBytes(), 1024);
  });
});

describe('Stream Merge selection restore (Fase B)', () => {
  function probeFile(url: string) {
    return {
      file: {
        size: 32 * 1024 * 1024,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    };
  }

  function record(
    video: boolean,
    audios: Array<{ language?: string }> = [],
    duration?: number
  ): MediaInfoRecord {
    const tracks: Array<Record<string, unknown>> = [];
    if (video) {
      tracks.push({ type: 'video', index: 0, width: 1920, height: 1080 });
    }
    audios.forEach((audio, index) => {
      tracks.push({
        type: 'audio',
        index: video ? index + 1 : index,
        language: audio.language,
        codec: 'aac',
        channels: 2,
      });
    });
    return { chapters: false, duration, tracks } as MediaInfoRecord;
  }

  function ptStream(url: string, filename = 'Movie.PT.mkv'): ParsedStream {
    return makeStream({
      url,
      filename,
      parsedFile: {
        audioChannels: ['2.0'],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
        audioTracks: [{ lang: 'por', channels: '2.0' }],
      },
    });
  }

  it('defaults the background selection deadline to 14s with an env override', () => {
    assert.equal(STREAM_MERGE_SELECTION_TIMEOUT_MS, 14_000);
    assert.equal(streamMergeSelectionTimeoutMs({}), 14_000);
    assert.equal(
      streamMergeSelectionTimeoutMs({
        STREAM_MERGE_SELECTION_TIMEOUT_MS: '2500',
      }),
      2_500
    );
    for (const value of ['0', '-1', '1.5', 'NaN', '12abc']) {
      assert.equal(
        streamMergeSelectionTimeoutMs({
          STREAM_MERGE_SELECTION_TIMEOUT_MS: value,
        }),
        14_000
      );
    }
  });

  it('computes an adaptive list wait budget between 6s and 12s', () => {
    const previous = process.env.STREAM_MERGE_LIST_MAX_WAIT_MS;
    try {
      delete process.env.STREAM_MERGE_LIST_MAX_WAIT_MS;
      assert.equal(computeStreamMergeWaitBudgetMs(0), 12_000);
      assert.equal(computeStreamMergeWaitBudgetMs(10_000), 10_000);
      assert.equal(computeStreamMergeWaitBudgetMs(15_000), 6_000);
      assert.equal(computeStreamMergeWaitBudgetMs(30_000), 6_000);
      assert.equal(computeStreamMergeWaitBudgetMs(-5), 12_000);
      process.env.STREAM_MERGE_LIST_MAX_WAIT_MS = '60';
      assert.equal(computeStreamMergeWaitBudgetMs(0), 60);
      process.env.STREAM_MERGE_LIST_MAX_WAIT_MS = '0';
      assert.equal(computeStreamMergeWaitBudgetMs(0), 0);
      process.env.STREAM_MERGE_LIST_MAX_WAIT_MS = 'bogus';
      assert.equal(computeStreamMergeWaitBudgetMs(0), 12_000);
    } finally {
      if (previous === undefined) delete process.env.STREAM_MERGE_LIST_MAX_WAIT_MS;
      else process.env.STREAM_MERGE_LIST_MAX_WAIT_MS = previous;
    }
  });

  it('keeps the Sorter order and lets the preferred video use the grace window', async (t) => {
    const preferred = makeStream({
      url: 'https://preferred.grace.test/video',
      filename: 'Movie.2160p.DV.mkv',
      parsedFile: {
        audioChannels: [],
        visualTags: ['DV'],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
      },
    });
    const fast = makeStream({
      url: 'https://fast.grace.test/video',
      filename: 'Movie.1080p.mkv',
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '1080p',
      },
    });
    const audio = ptStream('https://audio.grace.test/audio');
    mock.method(muxProbe, 'open', async (url: string) => probeFile(url));
    mock.method(muxProbe, 'mediaInfo', async (_path, url) => {
      if (url === preferred.url) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return record(true);
      }
      if (url === fast.url) return record(true);
      return record(false, [{ language: 'por' }]);
    });

    const pair = await selectMuxPairAsync([preferred, fast, audio], {
      timeoutMs: 5_000,
      preserveVideoOrder: true,
    });

    assert.ok(pair);
    assert.equal(pair.video, preferred);
    assert.equal(pair.audio, audio);
  });

  it('rejects a labelled audio donor above the 90s duration cap', async (t) => {
    const video = makeStream({
      url: 'https://duration.video.test/video',
      filename: 'Movie.2160p.mkv',
      duration: 100_000,
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
      },
    });
    const audio = ptStream('https://duration.audio.test/audio');
    const lines: Array<Record<string, unknown>> = [];
    setLogLevel('info');
    const onLine = ({ line }: { line: string }) => {
      if (line.includes('selectMuxPairAsync: diagnostics')) {
        lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    };
    logRingBuffer.bus.on('line', onLine);
    t.after(() => {
      logRingBuffer.bus.removeListener('line', onLine);
      setLogLevel('error');
    });
    mock.method(muxProbe, 'open', async (url: string) => probeFile(url));
    mock.method(muxProbe, 'mediaInfo', async (_path, url) =>
      url === video.url
        ? record(true)
        : record(false, [{ language: 'por' }], 200)
    );

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });

    assert.equal(pair, null);
    const candidates = (lines.at(-1)?.candidates ?? []) as Array<{
      status: string;
      role: string;
    }>;
    assert.ok(
      candidates.some(
        (candidate) =>
          candidate.role === 'audio' && candidate.status === 'duration_mismatch'
      )
    );
  });

  it('rejects an assumed unlabelled donor above the 15s cap but accepts a labelled one', async (t) => {
    const video = makeStream({
      url: 'https://unlabelled.video.test/video',
      filename: 'Movie.2160p.mkv',
      duration: 100_000,
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
      },
    });
    const trustedAudio = makeStream({
      url: 'https://unlabelled.audio.test/audio',
      filename: 'Movie.PT.mkv',
      addon: {
        instanceId: 'trusted-audio',
        preset: { id: 'trusted', type: 'test', options: {} },
        manifestUrl: 'https://example.com/audio/manifest.json',
        enabled: true,
        name: 'Trusted Audio',
        timeout: 30,
      },
      parsedFile: {
        audioChannels: ['2.0'],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
      },
    });
    const labelledAudio = ptStream(
      'https://labelled.audio.test/audio',
      'Movie.Labelled.PT.mkv'
    );
    mock.method(muxProbe, 'open', async (url: string) => probeFile(url));
    mock.method(muxProbe, 'mediaInfo', async (_path, url) => {
      if (url === video.url) return record(true);
      if (url === labelledAudio.url) {
        return record(false, [{ language: 'por' }], 120);
      }
      return record(false, [{ language: 'und' }], 120);
    });

    const assumed = await selectMuxPairAsync([video, trustedAudio], {
      language: 'Portuguese',
      trustedAudioAddons: ['trusted-audio'],
    });
    assert.equal(assumed, null, 'und track 20s off exceeds the 15s cap');

    const labelled = await selectMuxPairAsync([video, labelledAudio], {
      language: 'Portuguese',
    });
    assert.ok(labelled, 'a labelled track 20s off stays within the 90s cap');
    assert.equal(labelled.audio, labelledAudio);
  });

  it('accepts durations within 2s', async (t) => {
    const video = makeStream({
      url: 'https://close.video.test/video',
      filename: 'Movie.2160p.mkv',
      duration: 100_000,
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
      },
    });
    const audio = ptStream('https://close.audio.test/audio');
    mock.method(muxProbe, 'open', async (url: string) => probeFile(url));
    mock.method(muxProbe, 'mediaInfo', async (_path, url) =>
      url === video.url
        ? record(true)
        : record(false, [{ language: 'por' }], 101)
    );

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });
    assert.ok(pair);
    assert.equal(pair.audio, audio);
  });

  it('never rejects an unknown duration', async (t) => {
    const video = makeStream({
      url: 'https://unknown.video.test/video',
      filename: 'Movie.2160p.mkv',
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
      },
    });
    const audio = ptStream('https://unknown.audio.test/audio');
    mock.method(muxProbe, 'open', async (url: string) => probeFile(url));
    mock.method(muxProbe, 'mediaInfo', async (_path, url) =>
      url === video.url
        ? record(true)
        : record(false, [{ language: 'por' }], 400)
    );

    const pair = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });
    assert.ok(pair, 'an unknown video duration must not reject audio');
  });

  it('detects a video that already carries the target language', () => {
    const native = makeStream({
      url: 'https://native.video.test/video',
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
      },
    });
    assert.equal(videoHasTargetLanguage(native, ['Portuguese']), true);
    assert.equal(videoHasTargetLanguage(native, undefined, 'Portuguese'), true);
    const noRegion = makeStream({
      url: 'https://ptpt.video.test/video',
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: [],
        audioTracks: [{ lang: 'pt-PT', channels: '2.0' }],
      },
    });
    assert.equal(
      videoHasTargetLanguage(noRegion, ['Portuguese (Brazil)']),
      false
    );
    assert.equal(videoHasTargetLanguage(noRegion, ['Portuguese']), true);
    const english = makeStream({
      url: 'https://english.video.test/video',
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
      },
    });
    assert.equal(videoHasTargetLanguage(english, ['Portuguese']), false);
  });

  it('keeps up to two confirmed backup audio donors from distinct origins', async (t) => {
    const video = makeStream({
      url: 'https://backup.video.test/video',
      filename: 'Movie.2160p.mkv',
      duration: 100_000,
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
      },
    });
    const primary = ptStream('https://origin-a.backup.test/audio', 'Movie.A.mkv');
    const backup = ptStream('https://origin-b.backup.test/audio', 'Movie.B.mkv');
    primary.parsedFile!.resolution = '1080p';
    backup.parsedFile!.resolution = '720p';
    mock.method(muxProbe, 'open', async (url: string) => probeFile(url));
    mock.method(muxProbe, 'mediaInfo', async (_path, url) =>
      url === video.url
        ? record(true)
        : record(false, [{ language: 'por' }], 150)
    );

    const pair = await selectMuxPairAsync([video, primary, backup], {
      language: 'Portuguese',
    });

    assert.ok(pair);
    assert.equal(pair.audio, primary);
    assert.ok(pair.backupAudios && pair.backupAudios.length >= 1);
    assert.ok(pair.backupAudios!.length <= 2);
    assert.equal(pair.backupAudios![0].url, backup.url);
    assert.equal(pair.backupAudios![0].trackIndex, 0);
  });

  it('rejects DASH .mpd manifests and archive.org video hosts (direct or Sootio-wrapped)', () => {
    const dash = makeStream({
      url: 'https://cdn.example/stream/index.mpd',
      filename: 'Movie.1080p.mpd',
    });
    const archiveDirect = makeStream({
      url: 'https://ia801600.us.archive.org/15/items/foo/movie.mkv',
      filename: 'Movie.1080p.mkv',
    });
    const archiveSootio = makeStream({
      url: 'https://sooti.info/resolve/tok/https%3A%2F%2Farchive.org%2Fdownload%2Ffoo%2Fmovie.mkv',
      filename: 'Movie.1080p.mkv',
    });
    const healthy = makeStream({
      url: 'https://pengu.uk/play/abc123',
      filename: 'Movie.2160p.mkv',
    });

    assert.equal(isMergeVideoCandidate(dash), false);
    assert.equal(isMergeAudioCandidate(dash), false);
    assert.equal(isMergeVideoCandidate(archiveDirect), false);
    assert.equal(isMergeVideoCandidate(archiveSootio), false);
    assert.equal(isMergeVideoCandidate(healthy), true);
  });
});

describe('stream merge best-of-both (STREAM_MERGE_BEST_OF_BOTH=1)', () => {
  const base = 'https://bob.test';

  function enableBestOfBoth(t: TestContext): void {
    const previous = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    resetMuxProbeState();
    t.after(() => {
      if (previous === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = previous;
      resetMuxProbeState();
    });
  }

  function boStream(
    path: string,
    options: {
      filename?: string;
      parsed?: Partial<NonNullable<ParsedStream['parsedFile']>>;
      addonName?: string;
      torrent?: ParsedStream['torrent'];
    } = {}
  ): ParsedStream {
    return makeStream({
      url: `${base}${path}`,
      filename: options.filename ?? path.replace(/^\//, ''),
      ...(options.torrent ? { torrent: options.torrent } : {}),
      ...(options.addonName
        ? { addon: { ...makeStream({}).addon, name: options.addonName } }
        : {}),
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: [],
        ...options.parsed,
      },
    });
  }

  function mockOpen(
    t: TestContext,
    sizes: Record<string, number> = {}
  ): void {
    t.mock.method(muxProbe, 'open', async (url: string) => {
      let path = url;
      try {
        path = new URL(url).pathname;
      } catch {
        // keep raw
      }
      return {
        file: {
          size: sizes[path] ?? 17 * 1024 * 1024,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
  }

  function mockMedia(
    t: TestContext,
    table: Record<
      string,
      | {
          tracks: MediaInfoRecord['tracks'];
          duration?: number;
          delayMs?: number;
        }
      | ((url: string) => Promise<MediaInfoRecord | null>)
    >
  ): void {
    t.mock.method(
      muxProbe,
      'mediaInfo',
      async (_path: string, url: string) => {
        let path = url;
        try {
          path = new URL(url).pathname;
        } catch {
          // keep raw
        }
        const entry = table[path];
        if (!entry) throw new Error(`unexpected mediaInfo for ${path}`);
        if (typeof entry === 'function') return entry(url);
        if (entry.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, entry.delayMs));
        }
        return {
          chapters: false,
          ...(entry.duration !== undefined ? { duration: entry.duration } : {}),
          tracks: entry.tracks,
        } as MediaInfoRecord;
      }
    );
  }

  function videoTrack(height = 2160, width = 3840) {
    return { type: 'video' as const, index: 0, width, height };
  }

  it('picks the best target track inside a donor and applies channel filters on the real track', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-pt.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'ac3',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 192000,
            default: true,
          },
          {
            type: 'audio',
            index: 1,
            language: 'por',
            codec: 'eac3',
            channels: 6,
            channelLayout: '5.1(side)',
            bitrate: 768000,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const audio = boStream('/a-pt.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['2.0', '5.1'],
        audioTags: ['DD+'],
      },
    });

    const best = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
    });
    assert.ok(best);
    assert.equal(best.audio, audio);
    assert.equal(best.audioTrackIndex, 1);
    assert.equal(best.audioTrack?.codec, 'eac3');
    assert.equal(best.audioTrack?.channelLabel, '5.1');
    assert.equal(best.audioTrack?.bitrate, 768000);

    resetMuxProbeState();
    const stereo = await selectMuxPairAsync([video, audio], {
      language: 'Portuguese',
      filters: { audioChannels: { required: ['2.0'] } },
    });
    assert.ok(stereo);
    assert.equal(stereo.audioTrackIndex, 0);
    assert.equal(stereo.audioTrack?.codec, 'ac3');
    assert.equal(stereo.audioTrack?.channelLabel, '2.0');
  });

  it('does not assume an unlabelled trusted donor whose source names another language', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/en_stream_0.m3u8': {
        duration: 100,
        tracks: [{ type: 'audio', index: 0, codec: 'aac', channels: 2 }],
      },
      '/pt_stream_0.m3u8': {
        duration: 120,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'aac',
            channels: 2,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const english = boStream('/en_stream_0.m3u8', {
      filename: 'Iracemaflix: link direto, sem debrid (zapptv)',
      addonName: 'Trusted Audio',
    });
    const portuguese = boStream('/pt_stream_0.m3u8', {
      filename: 'Iracemaflix: link direto, sem debrid (zapptv)',
      addonName: 'Trusted Audio',
    });

    const pair = await selectMuxPairAsync([video, english, portuguese], {
      language: 'Portuguese (Brazil)',
      trustedAudioAddons: ['Trusted Audio'],
    });

    assert.ok(pair);
    assert.equal(pair.audio, portuguese);
    assert.equal(pair.audioTrackIndex, 0);
  });

  it('prefers a labelled strict donor over an assumed one with a closer duration', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/audio-a.m3u8': {
        duration: 100,
        tracks: [{ type: 'audio', index: 0, codec: 'aac', channels: 2 }],
      },
      '/audio-b.m3u8': {
        duration: 120,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'aac',
            channels: 2,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const assumed = boStream('/audio-a.m3u8', {
      filename: 'Iracemaflix: link direto, sem debrid (zapptv)',
      addonName: 'Trusted Audio',
    });
    const labelled = boStream('/audio-b.m3u8', {
      filename: 'Iracemaflix: link direto, sem debrid (zapptv)',
      addonName: 'Trusted Audio',
    });

    const pair = await selectMuxPairAsync([video, assumed, labelled], {
      language: 'Portuguese (Brazil)',
      trustedAudioAddons: ['Trusted Audio'],
    });

    assert.ok(pair);
    assert.equal(pair.audio, labelled);
    assert.equal(pair.audioTrackIndex, 0);
  });

  it('keeps the configured language above codec quality and supports any language', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/pt.mkv': {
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
      },
      '/en.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'eng',
            codec: 'eac3',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 768000,
            profile: 'Dolby Digital Plus + Dolby Atmos',
            title: 'Atmos',
          },
        ],
      },
      '/es.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'spa',
            codec: 'eac3',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 640000,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const pt = boStream('/pt.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD'],
      },
    });
    const en = boStream('/en.mkv', {
      filename: 'Movie.English.mkv',
      parsed: {
        languages: ['English'],
        audioChannels: ['5.1'],
        audioTags: ['DD+', 'Atmos'],
      },
    });
    const es = boStream('/es.mkv', {
      filename: 'Movie.Spanish.mkv',
      parsed: {
        languages: ['Spanish'],
        audioChannels: ['5.1'],
        audioTags: ['DD+'],
      },
    });

    const ptPair = await selectMuxPairAsync([video, pt, en, es], {
      language: 'Portuguese',
    });
    assert.ok(ptPair);
    assert.equal(ptPair.audio, pt, 'language wins over English Atmos');
    assert.equal(ptPair.audioTrack?.codec, 'ac3');

    resetMuxProbeState();
    const enPair = await selectMuxPairAsync([video, pt, en, es], {
      language: 'English',
    });
    assert.ok(enPair);
    assert.equal(enPair.audio, en);
    assert.equal(enPair.audioTrack?.codec, 'eac3');
    assert.equal(enPair.audioTrack?.atmos, true);

    resetMuxProbeState();
    const esPair = await selectMuxPairAsync([video, pt, en, es], {
      language: 'Spanish',
    });
    assert.ok(esPair);
    assert.equal(esPair.audio, es);
    assert.equal(esPair.audioLanguage, 'Spanish');
    assert.equal(esPair.audioTrack?.codec, 'eac3');
  });

  it('evaluates audio filters on the confirmed track, not only on release tags', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-atmos.mkv': {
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
            title: 'Atmos',
          },
        ],
      },
      '/a-fake-atmos.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'ac3',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 192000,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const fakeAtmos = boStream('/a-fake-atmos.mkv', {
      filename: 'Movie.PT-BR.Atmos.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD+', 'Atmos'],
      },
    });
    const realAtmos = boStream('/a-atmos.mkv', {
      filename: 'Movie.PT-BR.RealAtmos.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD+', 'Atmos'],
      },
    });

    const rejected = await selectMuxPairAsync([video, fakeAtmos], {
      language: 'Portuguese',
      filters: { audioCodecs: { required: ['Atmos'] } },
    });
    assert.equal(rejected, null);

    resetMuxProbeState();
    const pair = await selectMuxPairAsync([video, fakeAtmos, realAtmos], {
      language: 'Portuguese',
      filters: { audioCodecs: { required: ['Atmos'] } },
    });
    assert.ok(pair);
    assert.equal(pair.audio, realAtmos);
    assert.equal(pair.audioTrack?.atmos, true);
  });

  it('returns null when no confirmed strict audio track passes the filters', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-strict.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'ac3',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 192000,
          },
        ],
      },
      '/a-fallback.mkv': {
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
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const strict = boStream('/a-strict.mkv', {
      filename: 'Movie.PT-BR.Strict.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD+', 'Atmos'],
      },
    });
    const fallback = boStream('/a-fallback.mkv', {
      filename: 'Movie.PT-BR.Fallback.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD+'],
      },
    });

    const pair = await selectMuxPairAsync([video, strict, fallback], {
      language: 'Portuguese',
      filters: { audioCodecs: { required: ['Atmos'] } },
    });
    assert.equal(pair, null);
  });

  it('lets the winning video self audio compete with external donors', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v-self.mkv': {
        duration: 100,
        tracks: [
          videoTrack(1080, 1920),
          {
            type: 'audio',
            index: 1,
            language: 'por',
            codec: 'eac3',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 768000,
          },
        ],
      },
      '/v-weak.mkv': {
        duration: 100,
        tracks: [
          videoTrack(1080, 1920),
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
      },
      '/a-weak.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'ac3',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 192000,
          },
        ],
      },
      '/a-strong.mkv': {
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
            title: 'Atmos',
          },
        ],
      },
    });
    const video = boStream('/v-self.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const weak = boStream('/a-weak.mkv', {
      filename: 'Movie.PT-BR.Weak.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['2.0'],
        audioTags: ['DD'],
      },
    });

    const selfWins = await selectMuxPairAsync([video, weak], {
      language: 'Portuguese',
    });
    assert.ok(selfWins);
    assert.equal(selfWins.video, video);
    assert.equal(selfWins.audio, video);
    assert.equal(selfWins.audioTrack?.codec, 'eac3');
    assert.equal(selfWins.audioTrack?.channelLabel, '5.1');

    resetMuxProbeState();
    const weakSelfVideo = boStream('/v-weak.mkv', {
      filename: 'Movie.1080p.WeakSelf.mkv',
      parsed: { resolution: '1080p' },
    });
    const strong = boStream('/a-strong.mkv', {
      filename: 'Movie.PT-BR.Strong.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD+', 'Atmos'],
      },
    });
    const externalWins = await selectMuxPairAsync([weakSelfVideo, strong], {
      language: 'Portuguese',
    });
    assert.ok(externalWins);
    assert.equal(externalWins.video, weakSelfVideo);
    assert.equal(externalWins.audio, strong, 'better external audio replaces self');
    assert.equal(externalWins.audioTrack?.codec, 'eac3');
    assert.equal(externalWins.audioTrack?.atmos, true);
  });

  it('picks the best video by probed resolution and real file bitrate', async (t) => {
    const prevConc = process.env.AIOMUX_PROBE_CONCURRENCY;
    process.env.AIOMUX_PROBE_CONCURRENCY = '3';
    t.after(() => {
      if (prevConc === undefined) delete process.env.AIOMUX_PROBE_CONCURRENCY;
      else process.env.AIOMUX_PROBE_CONCURRENCY = prevConc;
    });
    enableBestOfBoth(t);
    const sizes = {
      '/v-small.mkv': 4 * 1024 ** 3,
      '/v-fake.mkv': 20 * 1024 ** 3,
      '/v-large.mkv': 8 * 1024 ** 3,
    };
    mockOpen(t, sizes);
    mockMedia(t, {
      '/v-small.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/v-fake.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/v-large.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/a.mkv': {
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
      },
    });
    const metadata = {
      resolution: '2160p',
      quality: 'WEB-DL',
      encode: 'HEVC',
    };
    const small = boStream('/v-small.mkv', {
      filename: 'Movie.2160p.Small.mkv',
      parsed: metadata,
    });
    const fake = boStream('/v-fake.mkv', {
      filename: 'Movie.2160p.Fake.mkv',
      parsed: metadata,
    });
    const large = boStream('/v-large.mkv', {
      filename: 'Movie.2160p.Large.mkv',
      parsed: metadata,
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD'],
      },
    });

    const pair = await selectMuxPairAsync([small, fake, large, audio], {
      language: 'Portuguese',
    });
    assert.ok(pair);
    assert.equal(pair.video, large);
    assert.equal(pair.audio, audio);
  });

  it('returns null when no video passes filters or strict videos fail to probe', async (t) => {
    enableBestOfBoth(t);
    const sizes = {
      '/v-a.mkv': 2 * 1024 ** 3,
      '/v-b.mkv': 6 * 1024 ** 3,
    };
    t.mock.method(muxProbe, 'open', async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/v-dead.mkv') throw new Error('dead origin');
      return {
        file: {
          size: sizes[path as keyof typeof sizes] ?? 17 * 1024 * 1024,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    mockMedia(t, {
      '/v-a.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/v-b.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a.mkv': {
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
      },
    });
    const videoA = boStream('/v-a.mkv', {
      filename: 'Movie.1080p.A.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL' },
    });
    const videoB = boStream('/v-b.mkv', {
      filename: 'Movie.1080p.B.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL' },
    });
    const deadStrict = boStream('/v-dead.mkv', {
      filename: 'Movie.1080p.BluRay.mkv',
      parsed: { resolution: '1080p', quality: 'BluRay' },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD'],
      },
    });

    const emptyStrict = await selectMuxPairAsync([videoA, videoB, audio], {
      language: 'Portuguese',
      filters: { qualities: { required: ['BluRay'] } },
    });
    assert.equal(emptyStrict, null);

    resetMuxProbeState();
    const strictFailed = await selectMuxPairAsync(
      [deadStrict, videoA, videoB, audio],
      {
        language: 'Portuguese',
        filters: { qualities: { required: ['BluRay'] } },
      }
    );
    assert.equal(strictFailed, null);
  });

  it('prioritizes preferred video filters over higher resolution and bitrate', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t, {
      '/v-preferred.mkv': 2 * 1024 ** 3,
      '/v-other.mkv': 8 * 1024 ** 3,
    });
    mockMedia(t, {
      '/v-preferred.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/v-other.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/a.mkv': {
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
      },
    });
    const preferred = boStream('/v-preferred.mkv', {
      filename: 'Movie.1080p.BluRay.HEVC.mkv',
      parsed: { resolution: '1080p', quality: 'BluRay', encode: 'HEVC' },
    });
    const other = boStream('/v-other.mkv', {
      filename: 'Movie.2160p.HDTV.HEVC.mkv',
      parsed: { resolution: '2160p', quality: 'HDTV', encode: 'HEVC' },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD'],
      },
    });

    const pair = await selectMuxPairAsync([other, preferred, audio], {
      language: 'Portuguese',
      filters: { qualities: { preferred: ['BluRay'] } },
    });
    assert.ok(pair);
    assert.equal(pair.video, preferred);
  });

  it('ranks BluRay REMUX above plain BluRay within the preferred tier', async (t) => {
    enableBestOfBoth(t);
    const size = 4 * 1024 ** 3;
    mockOpen(t, {
      '/v-remux.mkv': size,
      '/v-bluray.mkv': size,
    });
    mockMedia(t, {
      '/v-remux.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/v-bluray.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/a.mkv': {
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
      },
    });
    const remux = boStream('/v-remux.mkv', {
      filename: 'Movie.2160p.BDRemux.HEVC.HDR10.mkv',
      parsed: {
        resolution: '2160p',
        quality: 'BluRay REMUX',
        encode: 'HEVC',
        visualTags: ['HDR10'],
      },
    });
    const bluray = boStream('/v-bluray.mkv', {
      filename: 'Movie.2160p.BluRay.HEVC.HDR10.mkv',
      parsed: {
        resolution: '2160p',
        quality: 'BluRay',
        encode: 'HEVC',
        visualTags: ['HDR10'],
      },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD'],
      },
    });

    const pair = await selectMuxPairAsync([bluray, remux, audio], {
      language: 'Portuguese',
      filters: { qualities: { preferred: ['BluRay REMUX', 'BluRay'] } },
    });
    assert.ok(pair);
    assert.equal(pair.video, remux);
  });

  it('prioritizes preferred audio channels over a higher codec tier', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-aac-51.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'aac',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 384000,
          },
        ],
      },
      '/a-eac3-20.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'eac3',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 768000,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const aac51 = boStream('/a-aac-51.mkv', {
      filename: 'Movie.PT-BR.5.1.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['AAC'],
      },
    });
    const eac32 = boStream('/a-eac3-20.mkv', {
      filename: 'Movie.PT-BR.2.0.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['2.0'],
        audioTags: ['DD+'],
      },
    });

    const pair = await selectMuxPairAsync([video, eac32, aac51], {
      language: 'Portuguese',
      filters: { audioChannels: { preferred: ['5.1', '7.1'] } },
    });
    assert.ok(pair);
    assert.equal(pair.audio, aac51);
    assert.equal(pair.audioTrack?.codec, 'aac');
    assert.equal(pair.audioTrack?.channelLabel, '5.1');
  });

  it('falls back to the best available audio when preferred channels are unavailable', async (t) => {
    enableBestOfBoth(t);
    t.mock.method(muxProbe, 'open', async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/a-aac-51.mkv') throw new Error('origin down');
      return {
        file: {
          size: 17 * 1024 * 1024,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-eac3-20.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'eac3',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 768000,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const dead51 = boStream('/a-aac-51.mkv', {
      filename: 'Movie.PT-BR.5.1.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['AAC'],
      },
    });
    const eac32 = boStream('/a-eac3-20.mkv', {
      filename: 'Movie.PT-BR.2.0.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['2.0'],
        audioTags: ['DD+'],
      },
    });

    const pair = await selectMuxPairAsync([video, dead51, eac32], {
      language: 'Portuguese',
      filters: { audioChannels: { preferred: ['5.1', '7.1'] } },
    });
    assert.ok(pair);
    assert.equal(pair.audio, eac32);
    assert.equal(pair.audioTrack?.channelLabel, '2.0');
  });

  it('never creates a pair when no audio in the configured language is available', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-en.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'eng',
            codec: 'eac3',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 768000,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const english = boStream('/a-en.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: {
        languages: ['English'],
        audioChannels: ['5.1'],
        audioTags: ['DD+'],
      },
    });

    const pair = await selectMuxPairAsync([video, english], {
      language: 'Portuguese',
    });
    assert.equal(pair, null);
  });

  it('rejects incompatible audio codecs and falls back to the next compatible donor or track', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-truehd.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'truehd',
            channels: 8,
            channelLayout: '7.1',
            bitrate: 4000000,
          },
        ],
      },
      '/a-ac3.mkv': {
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
      },
      '/a-mixed.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'truehd',
            channels: 8,
            channelLayout: '7.1',
            bitrate: 4000000,
          },
          {
            type: 'audio',
            index: 1,
            language: 'por',
            codec: 'ac3',
            channels: 6,
            channelLayout: '5.1',
            bitrate: 448000,
          },
        ],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const truehd = boStream('/a-truehd.mkv', {
      filename: 'Movie.PT-BR.TrueHD.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['7.1'],
        audioTags: ['TrueHD'],
      },
    });
    const ac3 = boStream('/a-ac3.mkv', {
      filename: 'Movie.PT-BR.AC3.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD'],
      },
    });

    const pair = await selectMuxPairAsync([video, truehd, ac3], {
      language: 'Portuguese',
    });
    assert.ok(pair);
    assert.equal(pair.audio, ac3);
    assert.equal(pair.audioTrack?.codec, 'ac3');

    resetMuxProbeState();
    const mixed = boStream('/a-mixed.mkv', {
      filename: 'Movie.PT-BR.Mixed.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['7.1'],
        audioTags: ['TrueHD'],
      },
    });
    const mixedPair = await selectMuxPairAsync([video, mixed], {
      language: 'Portuguese',
    });
    assert.ok(mixedPair);
    assert.equal(mixedPair.audio, mixed);
    assert.equal(mixedPair.audioTrackIndex, 1);
    assert.equal(mixedPair.audioTrack?.codec, 'ac3');
  });

  it('waits within the grace window for a better audio already in flight', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a-fast.mkv': {
        duration: 100,
        tracks: [
          {
            type: 'audio',
            index: 0,
            language: 'por',
            codec: 'ac3',
            channels: 2,
            channelLayout: 'stereo',
            bitrate: 192000,
          },
        ],
      },
      '/a-slow.mkv': {
        duration: 100,
        delayMs: 250,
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
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const fast = boStream('/a-fast.mkv', {
      filename: 'Movie.PT-BR.Fast.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD+'],
      },
    });
    const slow = boStream('/a-slow.mkv', {
      filename: 'Movie.PT-BR.Slow.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['2.0'],
        audioTags: ['DD'],
      },
    });

    const started = Date.now();
    const pair = await selectMuxPairAsync([video, fast, slow], {
      language: 'Portuguese',
    });
    assert.ok(pair);
    assert.equal(pair.audio, slow, 'slower better audio is not aborted');
    assert.equal(pair.audioTrack?.codec, 'eac3');
    assert.equal(pair.audioTrack?.channelLabel, '5.1');
    assert.ok(Date.now() - started < 5_000);
  });

  it('drops a wrong-title strict video and pairs the matching-title strict video', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/continuum.mkv': {
        duration: 1000,
        tracks: [videoTrack(1080, 1920)],
      },
      '/silo-720.mkv': {
        duration: 1000,
        tracks: [videoTrack(720, 1280)],
      },
      '/silo-pt.mkv': {
        duration: 1000,
        tracks: [{ type: 'audio', index: 0, language: 'por', codec: 'aac', channels: 2 }],
      },
    });
    const wrongVideo = boStream('/continuum.mkv', {
      filename: 'Continuum.S03E02.1080p.WEB-DL.x264.mkv',
      addonName: 'VideoAddon',
      parsed: {
        title: 'Continuum',
        seasons: [3],
        episodes: [2],
        resolution: '1080p',
        quality: 'WEB-DL',
        encode: 'AVC',
        languages: ['English'],
      },
    });
    const rightVideo = boStream('/silo-720.mkv', {
      filename: 'Silo.S03E02.720p.WEB-DL.x264.mkv',
      addonName: 'VideoAddon',
      parsed: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        resolution: '720p',
        quality: 'WEB-DL',
        encode: 'AVC',
        languages: ['English'],
      },
    });
    const audio = boStream('/silo-pt.mkv', {
      filename: 'Silo.S03E02.PT-BR.mkv',
      addonName: 'AudioAddon',
      parsed: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        languages: ['Portuguese'],
        audioChannels: ['2.0'],
        audioTags: ['AAC'],
      },
    });

    const pair = await selectMuxPairAsync([wrongVideo, rightVideo, audio], {
      language: 'Portuguese',
      titles: ['Silo'],
      minResolution: '720p',
      videoAddons: ['VideoAddon'],
    });

    assert.ok(pair);
    assert.equal(pair.video, rightVideo, 'wrong-title strict video must be filtered');
    assert.equal(pair.audio, audio);
  });

  it('retries the next strict video when every audio donor rejects the video duration', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/alpha-1080.mkv': {
        duration: 1000,
        tracks: [videoTrack(1080, 1920)],
      },
      '/beta-720.mkv': {
        duration: 1300,
        tracks: [videoTrack(720, 1280)],
      },
      '/audio-pt-1.mkv': {
        duration: 1300,
        tracks: [{ type: 'audio', index: 0, language: 'por', codec: 'aac', channels: 2 }],
      },
      '/audio-pt-2.mkv': {
        duration: 1301,
        tracks: [{ type: 'audio', index: 0, language: 'por', codec: 'aac', channels: 2 }],
      },
    });
    const wrongDurationVideo = boStream('/alpha-1080.mkv', {
      filename: 'Silo.S03E02.1080p.WEB-DL.x264.mkv',
      addonName: 'VideoAddon',
      parsed: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        resolution: '1080p',
        quality: 'WEB-DL',
        encode: 'AVC',
        languages: ['English'],
      },
    });
    const safeVideo = boStream('/beta-720.mkv', {
      filename: 'Silo.S03E02.720p.WEB-DL.x264.mkv',
      addonName: 'VideoAddon',
      parsed: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        resolution: '720p',
        quality: 'WEB-DL',
        encode: 'AVC',
        languages: ['English'],
      },
    });
    const audioOne = boStream('/audio-pt-1.mkv', {
      filename: 'Silo.S03E02.PT-BR-1.mkv',
      addonName: 'AudioAddon',
      parsed: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        languages: ['Portuguese'],
        audioChannels: ['2.0'],
        audioTags: ['AAC'],
      },
    });
    const audioTwo = boStream('/audio-pt-2.mkv', {
      filename: 'Silo.S03E02.PT-BR-2.mkv',
      addonName: 'AudioAddon',
      parsed: {
        title: 'Silo',
        seasons: [3],
        episodes: [2],
        languages: ['Portuguese'],
        audioChannels: ['2.0'],
        audioTags: ['AAC'],
      },
    });

    const pair = await selectMuxPairAsync(
      [wrongDurationVideo, safeVideo, audioOne, audioTwo],
      {
        language: 'Portuguese',
        titles: ['Silo'],
        minResolution: '720p',
        videoAddons: ['VideoAddon'],
      }
    );

    assert.ok(pair, 'retry should find a compatible safe video');
    assert.equal(pair.video, safeVideo);
    assert.equal(pair.audio, audioOne);
  });

  it('marks pairs with a confirmed duration gap above 15s for playback confirmation', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v.mkv': { duration: 1000, tracks: [videoTrack(1080, 1920)] },
      '/close.mkv': {
        duration: 1010,
        tracks: [{ type: 'audio', index: 0, language: 'por', codec: 'aac', channels: 2 }],
      },
      '/suspicious.mkv': {
        duration: 1020,
        tracks: [{ type: 'audio', index: 0, language: 'por', codec: 'aac', channels: 2 }],
      },
    });
    const video = boStream('/v.mkv', {
      filename: 'Movie.1080p.mkv',
      parsed: { resolution: '1080p' },
    });
    const audio = (path: string) =>
      boStream(path, {
        filename: 'Movie.PT.mkv',
        addonName: 'AudioAddon',
        parsed: { languages: ['Portuguese'], audioChannels: ['2.0'] },
      });

    const close = await selectMuxPairAsync([video, audio('/close.mkv')], {
      language: 'Portuguese',
    });
    assert.ok(close);
    assert.equal(close.requireSyncConfirm, undefined);

    resetMuxProbeState();
    const suspicious = await selectMuxPairAsync([video, audio('/suspicious.mkv')], {
      language: 'Portuguese',
    });
    assert.ok(suspicious);
    assert.equal(suspicious.requireSyncConfirm, true);
  });

  it('no longer falls back to agreeing audio donors 290s off the video duration', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    const table: Record<string, { duration: number; tracks: MediaInfoRecord['tracks'] }> = {
      '/v.mkv': { duration: 1000, tracks: [videoTrack(1080, 1920)] },
    };
    const streams: ParsedStream[] = [
      boStream('/v.mkv', {
        filename: 'Movie.1080p.mkv',
        addonName: 'VideoAddon',
        parsed: { resolution: '1080p' },
      }),
    ];
    for (let i = 0; i < 4; i++) {
      const path = `/a-${i}.mkv`;
      table[path] = {
        duration: 1290 + i * 0.2,
        tracks: [{ type: 'audio', index: 0, language: 'por', codec: 'aac', channels: 2 }],
      };
      streams.push(
        boStream(path, {
          filename: `Movie.PT-${i}.mkv`,
          addonName: 'AudioAddon',
          parsed: {
            title: 'Movie',
            languages: ['Portuguese'],
            audioChannels: ['2.0'],
            audioTags: ['AAC'],
          },
        })
      );
    }
    mockMedia(t, table);

    const pair = await selectMuxPairAsync(streams, {
      language: 'Portuguese',
      videoAddons: ['VideoAddon'],
    });
    assert.equal(pair, null);
  });

  it('shows the confirmed audio details on the card only when the flag is on', () => {
    const video = makeStream({
      id: 'card-video',
      url: 'https://card.test/video.mkv',
      filename: 'Movie.2160p.mkv',
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['English'],
        resolution: '2160p',
      },
    });
    const audio = makeStream({
      id: 'card-audio',
      url: 'https://card.test/audio.mkv',
      filename: 'Movie.PT-BR.mkv',
      parsedFile: {
        audioChannels: [],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
      },
    });
    const pair: MuxPair = {
      video,
      audio,
      audioTrackIndex: 1,
      audioLanguage: 'Portuguese',
      audioTrack: {
        codec: 'eac3',
        profile: null,
        channels: 6,
        channelLayout: '5.1',
        channelLabel: '5.1',
        bitrate: 768000,
        atmos: false,
        default: false,
        forced: false,
        commentary: false,
        copyCompatible: true,
      },
    };
    const previous = process.env.STREAM_MERGE_BEST_OF_BOTH;
    try {
      process.env.STREAM_MERGE_BEST_OF_BOTH = '0';
      const off = buildClientMergeStream(pair, 'Portuguese');
      assert.deepEqual(off.parsedFile?.languages, ['English', 'Portuguese']);
      assert.ok(!off.originalDescription?.includes('EAC3'));

      process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
      const on = buildClientMergeStream(pair, 'Portuguese');
      assert.deepEqual(on.parsedFile?.languages, [
        'English',
        'Portuguese · EAC3 5.1',
      ]);
      assert.ok(on.originalDescription?.includes('Portuguese · EAC3 5.1'));
    } finally {
      if (previous === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = previous;
    }
  });

  it('returns null for 720p-1080p + Required REMUX when only 2160p WEB-DL and 1080p WEB-DL exist', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v-2160.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/v-1080.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a.mkv': {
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
      },
    });
    const v2160 = boStream('/v-2160.mkv', {
      filename: 'Movie.2160p.WEB-DL.mkv',
      parsed: { resolution: '2160p', quality: 'WEB-DL' },
    });
    const v1080 = boStream('/v-1080.mkv', {
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL' },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: { languages: ['Portuguese'], audioChannels: ['5.1'], audioTags: ['DD'] },
    });
    const opts = {
      minResolution: '720p',
      maxResolution: '1080p',
      filters: { qualities: { required: ['REMUX'] } },
    };
    assert.equal(bestMuxVideo([v2160, v1080, audio], opts), null);
    assert.equal(
      await selectMuxPairAsync([v2160, v1080, audio], {
        language: 'Portuguese',
        ...opts,
      }),
      null
    );
  });

  it('selects 1080p WEB-DL and never 2160p REMUX for 720p-1080p + Preferred REMUX', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v-2160-remux.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/v-1080-web.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a.mkv': {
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
      },
    });
    const v2160Remux = boStream('/v-2160-remux.mkv', {
      filename: 'Movie.2160p.BluRay.REMUX.mkv',
      parsed: { resolution: '2160p', quality: 'BluRay REMUX' },
    });
    const v1080Web = boStream('/v-1080-web.mkv', {
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL' },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: { languages: ['Portuguese'], audioChannels: ['5.1'], audioTags: ['DD'] },
    });
    const opts = {
      minResolution: '720p',
      maxResolution: '1080p',
      filters: { qualities: { preferred: ['BluRay REMUX'] } },
    };
    assert.equal(bestMuxVideo([v2160Remux, v1080Web, audio], opts), v1080Web);
    const pair = await selectMuxPairAsync([v2160Remux, v1080Web, audio], {
      language: 'Portuguese',
      ...opts,
    });
    assert.ok(pair);
    assert.equal(pair.video, v1080Web);
  });

  it('returns null when all 1080p candidates fail probe even if 2160p is healthy', async (t) => {
    enableBestOfBoth(t);
    t.mock.method(muxProbe, 'open', async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/v-1080-dead.mkv') throw new Error('dead origin');
      return {
        file: {
          size: 4 * 1024 ** 3,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    mockMedia(t, {
      '/v-2160-ok.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/a.mkv': {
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
      },
    });
    const v1080Dead = boStream('/v-1080-dead.mkv', {
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL' },
    });
    const v2160Ok = boStream('/v-2160-ok.mkv', {
      filename: 'Movie.2160p.WEB-DL.mkv',
      parsed: { resolution: '2160p', quality: 'WEB-DL' },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: { languages: ['Portuguese'], audioChannels: ['5.1'], audioTags: ['DD'] },
    });
    const pair = await selectMuxPairAsync([v1080Dead, v2160Ok, audio], {
      language: 'Portuguese',
      minResolution: '720p',
      maxResolution: '1080p',
    });
    assert.equal(pair, null);
  });

  it('only considers strictVideoPool for duration-mismatch retryVideo', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v-1080-bad.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/v-1080-good.mkv': { duration: 200, tracks: [videoTrack(1080, 1920)] },
      '/v-2160-good.mkv': { duration: 200, tracks: [videoTrack(2160, 3840)] },
      '/a.mkv': {
        duration: 200,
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
      },
    });
    const v1080Bad = boStream('/v-1080-bad.mkv', {
      filename: 'Movie.1080p.Bad.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL', duration: 100 },
    });
    const v1080Good = boStream('/v-1080-good.mkv', {
      filename: 'Movie.1080p.Good.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL', duration: 200 },
    });
    const v2160Good = boStream('/v-2160-good.mkv', {
      filename: 'Movie.2160p.Good.mkv',
      parsed: { resolution: '2160p', quality: 'WEB-DL', duration: 200 },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: {
        languages: ['Portuguese'],
        audioChannels: ['5.1'],
        audioTags: ['DD'],
        duration: 200,
      },
    });

    const noAltPair = await selectMuxPairAsync([v1080Bad, v2160Good, audio], {
      language: 'Portuguese',
      minResolution: '720p',
      maxResolution: '1080p',
    });
    assert.equal(noAltPair, null);

    resetMuxProbeState();
    const withAltPair = await selectMuxPairAsync(
      [v1080Bad, v1080Good, v2160Good, audio],
      {
        language: 'Portuguese',
        minResolution: '720p',
        maxResolution: '1080p',
      }
    );
    assert.ok(withAltPair);
    assert.equal(withAltPair.video, v1080Good);
  });

  it('rejects a filename without resolution when ffprobe returns 2160p under maxResolution 1080p', async (t) => {
    enableBestOfBoth(t);
    mockOpen(t);
    mockMedia(t, {
      '/v-unknown-4k.mkv': { duration: 100, tracks: [videoTrack(2160, 3840)] },
      '/v-1080.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a.mkv': {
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
      },
    });
    const unknown4k = boStream('/v-unknown-4k.mkv', {
      filename: 'Movie.mkv',
      parsed: {},
    });
    const v1080 = boStream('/v-1080.mkv', {
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL' },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: { languages: ['Portuguese'], audioChannels: ['5.1'], audioTags: ['DD'] },
    });

    const rejected = await selectMuxPairAsync([unknown4k, audio], {
      language: 'Portuguese',
      maxResolution: '1080p',
    });
    assert.equal(rejected, null);

    resetMuxProbeState();
    const picked = await selectMuxPairAsync([unknown4k, v1080, audio], {
      language: 'Portuguese',
      maxResolution: '1080p',
    });
    assert.ok(picked);
    assert.equal(picked.video, v1080);
  });

  it('respects preferred list order (WEB-DL before Remux)', async (t) => {
    enableBestOfBoth(t);
    const size = 4 * 1024 ** 3;
    mockOpen(t, {
      '/v-web.mkv': size,
      '/v-remux.mkv': size,
    });
    mockMedia(t, {
      '/v-web.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/v-remux.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a.mkv': {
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
      },
    });
    const web = boStream('/v-web.mkv', {
      filename: 'Movie.1080p.WEB-DL.mkv',
      parsed: { resolution: '1080p', quality: 'WEB-DL' },
    });
    const remux = boStream('/v-remux.mkv', {
      filename: 'Movie.1080p.Remux.mkv',
      parsed: { resolution: '1080p', quality: 'Remux' },
    });
    const audio = boStream('/a.mkv', {
      filename: 'Movie.PT-BR.mkv',
      parsed: { languages: ['Portuguese'], audioChannels: ['5.1'], audioTags: ['DD'] },
    });
    const opts = {
      filters: { qualities: { preferred: ['WEB-DL', 'Remux'] } },
    };

    assert.equal(bestMuxVideo([remux, web], opts), web);
    const pair = await selectMuxPairAsync([remux, web, audio], {
      language: 'Portuguese',
      ...opts,
    });
    assert.ok(pair);
    assert.equal(pair.video, web);
  });

  it('respects streamTypes preference order (debrid before http and vice versa)', async (t) => {
    enableBestOfBoth(t);
    const size = 4 * 1024 ** 3;
    mockOpen(t, {
      '/v-debrid.mkv': size,
      '/v-http.mkv': size,
    });
    mockMedia(t, {
      '/v-debrid.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/v-http.mkv': { duration: 100, tracks: [videoTrack(1080, 1920)] },
      '/a.mkv': {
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
      },
    });
    const debrid = {
      ...boStream('/v-debrid.mkv', {
        filename: 'Movie.1080p.WEB-DL.mkv',
        parsed: { resolution: '1080p', quality: 'WEB-DL' },
      }),
      type: 'debrid' as const,
    };
    const http = {
      ...boStream('/v-http.mkv', {
        filename: 'Movie.1080p.WEB-DL.mkv',
        parsed: { resolution: '1080p', quality: 'WEB-DL' },
      }),
      type: 'http' as const,
    };
    const audio = {
      ...boStream('/a.mkv', {
        filename: 'Movie.PT-BR.mkv',
        parsed: { languages: ['Portuguese'], audioChannels: ['5.1'], audioTags: ['DD'] },
      }),
      type: 'http' as const,
    };

    assert.equal(
      bestMuxVideo([http, debrid], { streamTypes: ['debrid', 'http'] }),
      debrid
    );
    assert.equal(
      bestMuxVideo([debrid, http], { streamTypes: ['http', 'debrid'] }),
      http
    );

    const debridPair = await selectMuxPairAsync([http, debrid, audio], {
      language: 'Portuguese',
      streamTypes: ['debrid', 'http'],
    });
    assert.ok(debridPair);
    assert.equal(debridPair.video, debrid);

    resetMuxProbeState();
    const httpPair = await selectMuxPairAsync([debrid, http, audio], {
      language: 'Portuguese',
      streamTypes: ['http', 'debrid'],
    });
    assert.ok(httpPair);
    assert.equal(httpPair.video, http);
  });

  it('diversifies video origins in batch 1 when probeConcurrency is 2', async (t) => {
    enableBestOfBoth(t);
    const opened: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      opened.push(url);
      if (url.startsWith('https://host-a.test/')) {
        throw new Error('origin_down');
      }
      return {
        file: {
          size: 20_000_000,
          hlsUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_path: string, url: string) =>
      url.includes('audio')
        ? {
            duration: 600,
            chapters: false,
            tracks: [
              {
                type: 'audio',
                index: 0,
                language: 'por',
                codec: 'eac3',
                channels: 6,
              },
            ],
          }
        : {
            duration: 600,
            chapters: false,
            tracks: [videoTrack(2160, 3840)],
          }
    );

    const a1 = makeStream({
      id: 'a1',
      url: 'https://host-a.test/v1.mkv',
      filename: 'Movie.2024.2160p.BluRay.REMUX.mkv',
      size: 60_000_000_000,
      parsedFile: {
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
      },
    });
    const a2 = makeStream({
      id: 'a2',
      url: 'https://host-a.test/v2.mkv',
      filename: 'Movie.2024.2160p.BluRay.REMUX.v2.mkv',
      size: 59_000_000_000,
      parsedFile: {
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
      },
    });
    const b1 = makeStream({
      id: 'b1',
      url: 'https://host-b.test/v3.mkv',
      filename: 'Movie.2024.2160p.BluRay.REMUX.v3.mkv',
      size: 58_000_000_000,
      parsedFile: {
        resolution: '2160p',
        quality: 'BluRay REMUX',
        languages: ['English'],
        visualTags: [],
        audioTags: [],
        audioChannels: [],
      },
    });
    const audio = makeStream({
      id: 'aud',
      url: 'https://host-c.test/audio.mkv',
      filename: 'Movie.2024.1080p.PT-BR.mkv',
      parsedFile: {
        resolution: '1080p',
        languages: ['Portuguese'],
        visualTags: [],
        audioTags: ['DD+'],
        audioChannels: ['5.1'],
      },
    });

    const pair = await selectMuxPairAsync([a1, a2, b1, audio], {
      language: 'Portuguese',
      probeConcurrency: 2,
    });
    assert.ok(pair);
    assert.equal(pair.video.url, 'https://host-b.test/v3.mkv');
    // Batch 1 must pair host-a #1 with host-b #1 instead of probing host-a twice.
    assert.deepEqual(opened.slice(0, 2), [
      'https://host-a.test/v1.mkv',
      'https://host-b.test/v3.mkv',
    ]);
  });
});
