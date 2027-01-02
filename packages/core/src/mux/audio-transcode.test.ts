import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  isTranscodableAudioCodec,
  resolveAudioTranscode,
  resolvePalNtscTempoRatio,
  selectMuxPairAsync,
  resetMuxProbeState,
  muxProbe,
} from './index.js';
import { createHlsSession } from './hls-session.js';
import {
  CAPACITY_AUDIO_TRANSCODE_STARTUP_CPU_CORES,
  CAPACITY_AUDIO_TRANSCODE_STEADY_CPU_CORES,
  capacityForecastForPreset,
} from '../utils/capacity-model.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import type { ParsedStream } from '../db/schemas.js';

const execFileAsync = promisify(execFile);

function makeStream(id: string, filename: string, url: string): ParsedStream {
  return {
    id,
    type: 'http',
    filename,
    url,
    size: 2_000_000_000,
    parsedFile: {
      resolution: '1080p',
      title: 'Test Movie',
      year: '2024',
      languages: ['Portuguese'],
      visualTags: [],
      audioTags: [],
      audioChannels: ['5.1'],
    },
    addon: {
      instanceId: 'test',
      preset: { id: 'test', type: 'test', options: {} },
      name: 'Test',
      enabled: true,
      manifestUrl: 'https://test.example.test/manifest.json',
      timeout: 5000,
    },
  } as unknown as ParsedStream;
}

describe('audio-only transcode fallback', () => {
  beforeEach((t) => {
    const prev = process.env.STREAM_MERGE_BEST_OF_BOTH;
    process.env.STREAM_MERGE_BEST_OF_BOTH = '1';
    t.after(() => {
      if (prev === undefined) delete process.env.STREAM_MERGE_BEST_OF_BOTH;
      else process.env.STREAM_MERGE_BEST_OF_BOTH = prev;
    });
    resetMuxProbeState();
  });

  it('classifies transcodable codecs and picks eac3 for multichannel, aac for stereo', () => {
    assert.equal(isTranscodableAudioCodec('dts'), true);
    assert.equal(isTranscodableAudioCodec('truehd'), true);
    assert.equal(isTranscodableAudioCodec('opus'), true);
    assert.equal(isTranscodableAudioCodec('flac'), true);
    assert.equal(isTranscodableAudioCodec('pcm_s16le'), true);
    assert.equal(isTranscodableAudioCodec('aac'), false);

    assert.equal(
      resolveAudioTranscode({ codec: 'aac', channels: 2, copyCompatible: true }),
      undefined
    );
    assert.deepEqual(
      resolveAudioTranscode({ codec: 'dts', channels: 6, copyCompatible: false }),
      { codec: 'eac3', bitrate: '448k', channels: 6 }
    );
    assert.deepEqual(
      resolveAudioTranscode({ codec: 'opus', channels: 2, copyCompatible: false }),
      { codec: 'aac', bitrate: '192k', channels: 2 }
    );
  });

  it('adds CPU weight in capacityForecastForPreset only when audioTranscode is true', () => {
    const preset = { minResolution: '1080p', hls: { profile: 'balanced' } };
    const base = capacityForecastForPreset(preset, '1080p');
    const tx = capacityForecastForPreset(preset, '1080p', { audioTranscode: true });
    assert.ok(
      Math.abs(tx.steady.cpu - base.steady.cpu - CAPACITY_AUDIO_TRANSCODE_STEADY_CPU_CORES) < 1e-9
    );
    assert.ok(
      Math.abs(tx.startupCpu - base.startupCpu - CAPACITY_AUDIO_TRANSCODE_STARTUP_CPU_CORES) < 1e-9
    );
  });

  it('prefers copy-compatible donors over transcodable donors in best-of-both selection', async (t) => {
    const videoUrl = 'https://cdn.example.test/video.mkv';
    const dtsUrl = 'https://cdn.example.test/audio-dts.mkv';
    const eac3Url = 'https://cdn.example.test/audio-eac3.mkv';
    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: 2_000_000_000,
        hlsUrl: url,
        resolvedUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_bin: string, url: string) => {
      if (url === videoUrl) {
        return {
          reportedBy: 'ffprobe',
          duration: 600,
          chapters: false,
          tracks: [{ type: 'video', index: 0, codec: 'h264', width: 1920, height: 1080 }],
        };
      }
      if (url === dtsUrl) {
        return {
          reportedBy: 'ffprobe',
          duration: 600,
          chapters: false,
          tracks: [{ type: 'audio', index: 0, codec: 'dts', channels: 6, language: 'por' }],
        };
      }
      return {
        reportedBy: 'ffprobe',
        duration: 600,
        chapters: false,
        tracks: [{ type: 'audio', index: 0, codec: 'eac3', channels: 6, language: 'por' }],
      };
    });

    const pair = await selectMuxPairAsync(
      [
        makeStream('v', 'Test.Movie.2024.1080p.mkv', videoUrl),
        makeStream('a1', 'Test.Movie.2024.1080p.DTS.mkv', dtsUrl),
        makeStream('a2', 'Test.Movie.2024.1080p.EAC3.mkv', eac3Url),
      ],
      {
        languages: ['pt-br', 'pt'],
        bestOfBoth: true,
      }
    );
    assert.ok(pair);
    assert.equal(pair.audio.url, eac3Url);
    assert.equal(pair.audioTranscode, undefined);
  });

  it('falls back to transcodable opus/dts donors when no copy-compatible donor exists', async (t) => {
    const videoUrl = 'https://cdn.example.test/video-fb.mkv';
    const dtsUrl = 'https://cdn.example.test/audio-dts-only.mkv';
    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: 2_000_000_000,
        hlsUrl: url,
        resolvedUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_bin: string, url: string) => {
      if (url === videoUrl) {
        return {
          reportedBy: 'ffprobe',
          duration: 600,
          chapters: false,
          tracks: [{ type: 'video', index: 0, codec: 'h264', width: 1920, height: 1080 }],
        };
      }
      return {
        reportedBy: 'ffprobe',
        duration: 600,
        chapters: false,
        tracks: [{ type: 'audio', index: 0, codec: 'dts', channels: 6, language: 'por' }],
      };
    });

    const pair = await selectMuxPairAsync(
      [
        makeStream('v', 'Test.Movie.2024.1080p.mkv', videoUrl),
        makeStream('a1', 'Test.Movie.2024.1080p.DTS.mkv', dtsUrl),
      ],
      {
        languages: ['pt-br', 'pt'],
        bestOfBoth: true,
      }
    );
    assert.ok(pair);
    assert.equal(pair.audio.url, dtsUrl);
    assert.deepEqual(pair.audioTranscode, {
      codec: 'eac3',
      bitrate: '448k',
      channels: 6,
    });
  });

  it('prefers 5.1 transcodable DTS over 2.0 copy AAC and probes explicit target-language ahead of unlabelled MULTi with unknown duration', async (t) => {
    const videoUrl = 'https://cdn.example.test/video-51.mkv';
    const dts51Url = 'https://cdn.example.test/audio-dts51.mkv';
    const aac20Url = 'https://cdn.example.test/audio-aac20.mkv';
    const multiUrl = 'https://cdn.example.test/audio-multi-unknown-dur.mkv';
    const probedOrder: string[] = [];
    t.mock.method(muxProbe, 'open', async (url: string) => {
      probedOrder.push(url);
      return {
        file: {
          size: 2_000_000_000,
          hlsUrl: url,
          resolvedUrl: url,
          open: async () => Readable.from([]),
        },
        sequential: false,
      };
    });
    t.mock.method(muxProbe, 'mediaInfo', async (_bin: string, url: string) => {
      if (url === videoUrl) {
        return {
          reportedBy: 'ffprobe',
          duration: 8095,
          chapters: false,
          tracks: [{ type: 'video', index: 0, codec: 'hevc', width: 3840, height: 2160 }],
        };
      }
      if (url === dts51Url) {
        return {
          reportedBy: 'ffprobe',
          duration: 8092,
          chapters: false,
          tracks: [{ type: 'audio', index: 0, codec: 'dts', channels: 6, language: 'por' }],
        };
      }
      if (url === aac20Url) {
        return {
          reportedBy: 'ffprobe',
          duration: 8095,
          chapters: false,
          tracks: [{ type: 'audio', index: 0, codec: 'aac', channels: 2, language: 'por' }],
        };
      }
      return {
        reportedBy: 'ffprobe',
        duration: 8095,
        chapters: false,
        tracks: [{ type: 'audio', index: 0, codec: 'ac3', channels: 6, language: 'fra' }],
      };
    });

    const dtsStream = makeStream('a-dts', 'Test.Movie.2024.1080p.DTS-HD.MA.5.1.Dublado.mkv', dts51Url);
    (dtsStream as { duration?: number }).duration = 8092_000;
    const aacStream = makeStream('a-aac', 'Test.Movie.2024.1080p.AAC.2.0.PT-BR.mkv', aac20Url);
    (aacStream.parsedFile as { audioChannels: string[] }).audioChannels = ['2.0'];
    const multiStream = makeStream('a-multi', 'Test.Movie.2024.1080p.MULTi.AC3.5.1.mkv', multiUrl);
    (multiStream.parsedFile as { languages: string[] }).languages = ['Multi'];

    const videoStream = makeStream('v', 'Test.Movie.2024.2160p.mkv', videoUrl);
    (videoStream.parsedFile as { resolution: string; languages: string[] }).resolution = '2160p';
    (videoStream.parsedFile as { languages: string[] }).languages = ['English'];

    const pair = await selectMuxPairAsync(
      [
        videoStream,
        multiStream,
        dtsStream,
        aacStream,
      ],
      {
        languages: ['pt-br', 'pt'],
        minResolution: '2160p',
        bestOfBoth: true,
        probeConcurrency: 2,
      }
    );
    assert.ok(pair);
    assert.equal(pair.audio.url, dts51Url);
    assert.deepEqual(pair.audioTranscode, {
      codec: 'eac3',
      bitrate: '448k',
      channels: 6,
    });
    const dtsIdx = probedOrder.indexOf(dts51Url);
    const aacIdx = probedOrder.indexOf(aac20Url);
    const multiIdx = probedOrder.indexOf(multiUrl);
    assert.ok(
      dtsIdx >= 0 && (multiIdx === -1 || dtsIdx < multiIdx),
      `explicit PT-BR donor must be probed before unlabelled MULTi: ${JSON.stringify(probedOrder)}`
    );
    assert.ok(
      dtsIdx >= 0 && (aacIdx === -1 || dtsIdx < aacIdx),
      `5.1 PT-BR donor with normal 3s gap must be probed before 2.0 donor with unknown duration: ${JSON.stringify(probedOrder)}`
    );
  });

  it('transcodes opus audio to aac while copying video in HlsSession seeks', async (t) => {
    t.mock.method(SettingsRepository, 'getAll', async () => []);
    t.mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    const dir = await mkdtemp(path.join(tmpdir(), 'aiomux-tx-'));
    const cacheRoot = path.join(dir, 'cache');
    const videoPath = path.join(dir, 'video.mkv');
    const audioPath = path.join(dir, 'audio-opus.mkv');
    let server: ReturnType<typeof createServer> | undefined;
    let session: Awaited<ReturnType<typeof createHlsSession>> | undefined;
    try {
      await execFileAsync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=12:size=640x360:rate=24',
        '-c:v', 'libx264', '-b:v', '1200k', '-minrate', '1200k', '-maxrate', '1200k', '-bufsize', '1200k',
        '-g', '24', '-keyint_min', '24', '-sc_threshold', '0',
        '-pix_fmt', 'yuv420p',
        videoPath,
      ]);
      await execFileAsync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12:sample_rate=48000',
        '-ac', '2', '-c:a', 'libopus', '-b:a', '256k',
        audioPath,
      ]);
      const files = new Map([['/video.mkv', videoPath], ['/audio.mkv', audioPath]]);
      const MIN_TEST_SIZE = 17 * 1024 * 1024;
      server = createServer((req, res) => {
        const target = files.get(req.url ?? '');
        if (!target) {
          res.writeHead(404).end();
          return;
        }
        const realSize = statSync(target).size;
        const size = Math.max(realSize, MIN_TEST_SIZE);
        const range = req.headers.range;
        const sendRange = (start: number, end: number) => {
          if (start < realSize) {
            const fileEnd = Math.min(end, realSize - 1);
            const stream = createReadStream(target, { start, end: fileEnd });
            if (fileEnd < end) {
              stream.on('end', () => res.end(Buffer.alloc(end - fileEnd)));
              stream.pipe(res, { end: false });
            } else {
              stream.pipe(res);
            }
          } else {
            res.end(Buffer.alloc(end - start + 1));
          }
        };
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          const start = m && m[1] ? Number(m[1]) : 0;
          const end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
          res.writeHead(206, {
            'Content-Type': 'video/x-matroska',
            'Accept-Ranges': 'bytes',
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${size}`,
          });
          sendRange(start, end);
        } else {
          res.writeHead(200, {
            'Content-Type': 'video/x-matroska',
            'Accept-Ranges': 'bytes',
            'Content-Length': String(size),
          });
          sendRange(0, size - 1);
        }
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      session = await createHlsSession({
        videoUrl: `http://127.0.0.1:${port}/video.mkv`,
        audioUrl: `http://127.0.0.1:${port}/audio.mkv`,
        audioTrackIndex: 0,
        audioTranscode: { codec: 'aac', bitrate: '192k', channels: 2 },
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
      });
      assert.equal(session.stats().audioTranscode, true);
      const lastIdx = Math.max(0, session.segments.length - 1);
      assert.ok(lastIdx > 0);
      assert.ok(session.segments[lastIdx]!.start > 0);
      const seg = await session.getSegment(lastIdx);
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_streams', seg.file,
      ]);
      const parsed = JSON.parse(stdout) as {
        streams: Array<{
          codec_type: string;
          codec_name: string;
          start_time?: string;
        }>;
      };
      const v = parsed.streams.find((s) => s.codec_type === 'video');
      const a = parsed.streams.find((s) => s.codec_type === 'audio');
      assert.equal(v?.codec_name, 'h264');
      assert.equal(a?.codec_name, 'aac');
      const videoStart = Number(v?.start_time);
      const audioStart = Number(a?.start_time);
      assert.ok(Number.isFinite(videoStart), `invalid video start_time: ${v?.start_time}`);
      assert.ok(Number.isFinite(audioStart), `invalid audio start_time: ${a?.start_time}`);
      // -copyts seeks retain the segment start PTS; first_pts=0 would pin
      // audio near 0 while video advances to the seek position.
      assert.ok(
        audioStart > session.segments[lastIdx]!.start,
        `audio start_time reset to ${audioStart} (segment start ${session.segments[lastIdx]!.start})`
      );
      assert.ok(
        Math.abs(audioStart - videoStart) < 0.25,
        `audio start_time ${audioStart} misaligned with video start_time ${videoStart}`
      );
    } finally {
      if (session) await session.close().catch(() => undefined);
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('computes PAL/NTSC tempo ratios only for true speed mismatches matching scaled duration', () => {
    assert.equal(resolvePalNtscTempoRatio(23.976, 25, 1800, 1726), 0.959041);
    assert.equal(resolvePalNtscTempoRatio(23.976, 50, 1800, 1726), 0.959041);
    assert.equal(resolvePalNtscTempoRatio(25, 23.976, 1726, 1800), 1.042708);
    assert.equal(resolvePalNtscTempoRatio(23.976, 23.976, 1800, 1800), undefined);
    // Same wall-clock duration means frame duplication, not PAL speedup.
    assert.equal(resolvePalNtscTempoRatio(23.976, 25, 1800, 1800.5), undefined);
    // Different episode duration even after scaling must not match.
    assert.equal(resolvePalNtscTempoRatio(23.976, 25, 1800, 1200), undefined);
    // Copy-compatible audio gets audioTranscode when tempoRatio is set.
    assert.deepEqual(
      resolveAudioTranscode({ codec: 'aac', channels: 2, copyCompatible: true }, 0.959041),
      { codec: 'aac', bitrate: '192k', channels: 2, tempoRatio: 0.959041 }
    );
    assert.equal(
      resolveAudioTranscode({ codec: 'aac', channels: 2, copyCompatible: true }),
      undefined
    );
  });

  it('falls back to PAL audio tempo transcode only when no same-FPS donor exists', async (t) => {
    const videoUrl = 'https://pal-fb.example/video-23976.mkv';
    const palUrl = 'https://pal-fb.example/audio-25.mkv';
    const ntscUrl = 'https://pal-fb.example/audio-23976.mkv';

    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: 20 * 1024 * 1024,
        hlsUrl: url,
        resolvedUrl: url,
        open: async () => Readable.from(Buffer.alloc(0)),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_p: string, url: string) => {
      if (url === videoUrl) {
        return {
          reportedBy: 'ffprobe',
          duration: 1800,
          chapters: false,
          tracks: [{ type: 'video', index: 0, width: 3840, height: 2160, fps: 23.976 }],
        };
      }
      if (url === palUrl) {
        return {
          reportedBy: 'ffprobe',
          duration: 1726,
          chapters: false,
          tracks: [
            { type: 'video', index: 0, width: 1920, height: 1080, fps: 25 },
            { type: 'audio', index: 1, language: 'spa', codec: 'eac3', channels: 6 },
          ],
        };
      }
      return {
        reportedBy: 'ffprobe',
        duration: 1798,
        chapters: false,
        tracks: [
          { type: 'video', index: 0, width: 1920, height: 1080, fps: 23.976 },
          { type: 'audio', index: 1, language: 'spa', codec: 'eac3', channels: 6 },
        ],
      };
    });

    const video = {
      ...makeStream('v1', 'Show.S01E01.2160p.WEB-DL.mkv', videoUrl),
      parsedFile: {
        ...makeStream('v1', 'Show.S01E01.2160p.WEB-DL.mkv', videoUrl).parsedFile,
        resolution: '2160p',
        languages: ['English'],
      },
    } as ParsedStream;
    const pal = {
      ...makeStream('a-pal', 'Show.S01E01.1080p.WEB-DL.mkv', palUrl),
      parsedFile: {
        ...makeStream('a-pal', 'Show.S01E01.1080p.WEB-DL.mkv', palUrl).parsedFile,
        languages: ['Spanish'],
      },
    } as ParsedStream;
    const ntsc = {
      ...makeStream('a-ntsc', 'Show.S01E01.1080p.WEB-DL.mkv', ntscUrl),
      parsedFile: {
        ...makeStream('a-ntsc', 'Show.S01E01.1080p.WEB-DL.mkv', ntscUrl).parsedFile,
        languages: ['Spanish'],
      },
    } as ParsedStream;

    const fallbackPair = await selectMuxPairAsync([video, pal], {
      language: 'Spanish',
      bestOfBoth: false,
    });
    assert.ok(fallbackPair);
    assert.equal(fallbackPair.video.url, videoUrl);
    assert.equal(fallbackPair.audio.url, palUrl);
    assert.equal(fallbackPair.requireSyncConfirm, true);
    assert.deepEqual(fallbackPair.audioTranscode, {
      codec: 'eac3',
      bitrate: '448k',
      channels: 6,
      tempoRatio: 0.959041,
    });

    resetMuxProbeState();
    const sameFpsPair = await selectMuxPairAsync([video, pal, ntsc], {
      language: 'Spanish',
      bestOfBoth: false,
    });
    assert.ok(sameFpsPair);
    assert.equal(sameFpsPair.audio.url, ntscUrl);
    assert.equal(sameFpsPair.audioTranscode, undefined);
  });

  it('ranks PAL fallback donors deterministically and preserves tempoRatio on backupAudios', async (t) => {
    const videoUrl = 'https://pal-bk.example/video-23976.mkv';
    const pal1Url = 'https://pal-bk.example/audio-25-high.mkv';
    const pal2Url = 'https://pal-bk.example/audio-25-low.mkv';

    t.mock.method(muxProbe, 'open', async (url: string) => ({
      file: {
        size: 20 * 1024 * 1024,
        hlsUrl: url,
        resolvedUrl: url,
        open: async () => Readable.from(Buffer.alloc(0)),
      },
      sequential: false,
    }));
    t.mock.method(muxProbe, 'mediaInfo', async (_p: string, url: string) => {
      if (url === videoUrl) {
        return {
          reportedBy: 'ffprobe',
          duration: 1800,
          chapters: false,
          tracks: [{ type: 'video', index: 0, width: 3840, height: 2160, fps: 23.976 }],
        };
      }
      if (url === pal1Url) {
        return {
          reportedBy: 'ffprobe',
          duration: 1726,
          chapters: false,
          tracks: [
            { type: 'video', index: 0, width: 1920, height: 1080, fps: 25 },
            { type: 'audio', index: 1, language: 'spa', codec: 'eac3', channels: 6 },
          ],
        };
      }
      return {
        reportedBy: 'ffprobe',
        duration: 1726,
        chapters: false,
        tracks: [
          { type: 'video', index: 0, width: 1280, height: 720, fps: 25 },
          { type: 'audio', index: 1, language: 'spa', codec: 'aac', channels: 2 },
        ],
      };
    });

    const video = {
      ...makeStream('v1', 'Show.S01E01.2160p.WEB-DL.mkv', videoUrl),
      parsedFile: {
        ...makeStream('v1', 'Show.S01E01.2160p.WEB-DL.mkv', videoUrl).parsedFile,
        resolution: '2160p',
        languages: ['English'],
      },
    } as ParsedStream;
    const palHigh = {
      ...makeStream('a-pal-1', 'Show.S01E01.1080p.WEB-DL.DDP5.1.mkv', pal1Url),
      parsedFile: {
        ...makeStream('a-pal-1', 'Show.S01E01.1080p.WEB-DL.DDP5.1.mkv', pal1Url).parsedFile,
        resolution: '1080p',
        languages: ['Spanish'],
        audioChannels: ['5.1'],
      },
    } as ParsedStream;
    const palLow = {
      ...makeStream('a-pal-2', 'Show.S01E01.720p.HDTV.AAC2.0.mkv', pal2Url),
      parsedFile: {
        ...makeStream('a-pal-2', 'Show.S01E01.720p.HDTV.AAC2.0.mkv', pal2Url).parsedFile,
        resolution: '720p',
        languages: ['Spanish'],
        audioChannels: ['2.0'],
      },
    } as ParsedStream;

    const pair = await selectMuxPairAsync([video, palLow, palHigh], {
      language: 'Spanish',
      bestOfBoth: false,
    });
    assert.ok(pair);
    assert.equal(pair.video.url, videoUrl);
    assert.equal(pair.audio.url, pal1Url);
    assert.equal(pair.audioTranscode?.tempoRatio, 0.959041);
    assert.ok(pair.backupAudios && pair.backupAudios.length === 1);
    assert.equal(pair.backupAudios[0]!.url, pal2Url);
    assert.equal(pair.backupAudios[0]!.tempoRatio, 0.959041);
  });

  it('applies atempo and aligns PTS across seeks in HlsSession for PAL/NTSC tempoRatio', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aiomux-pal-tempo-'));
    const cacheRoot = path.join(dir, 'cache');
    const videoPath = path.join(dir, 'video-23976.mkv');
    const audioPath = path.join(dir, 'audio-25.mkv');
    let server: ReturnType<typeof createServer> | undefined;
    let session: Awaited<ReturnType<typeof createHlsSession>> | undefined;
    try {
      try {
        await execFileAsync('ffmpeg', [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24000/1001:duration=12',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0',
          videoPath,
        ]);
        await execFileAsync('ffmpeg', [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
          '-ac', '2', '-c:a', 'aac', '-b:a', '128k',
          audioPath,
        ]);
      } catch {
        t.skip('ffmpeg not available');
        return;
      }

      const MIN_TEST_SIZE = 17 * 1024 * 1024;
      const files: Record<string, string> = { '/video.mkv': videoPath, '/audio.mkv': audioPath };
      server = createServer((req, res) => {
        const file = files[req.url ?? ''];
        if (!file) { res.writeHead(404).end(); return; }
        const realSize = statSync(file).size;
        const size = Math.max(realSize, MIN_TEST_SIZE);
        const sendRange = (start: number, end: number) => {
          if (start < realSize) {
            const fileEnd = Math.min(end, realSize - 1);
            const stream = createReadStream(file, { start, end: fileEnd });
            if (fileEnd < end) {
              stream.on('end', () => res.end(Buffer.alloc(end - fileEnd)));
              stream.pipe(res, { end: false });
            } else {
              stream.pipe(res);
            }
          } else {
            res.end(Buffer.alloc(end - start + 1));
          }
        };
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          const start = m && m[1] ? Number(m[1]) : 0;
          const end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
          res.writeHead(206, {
            'Content-Type': 'video/x-matroska',
            'Accept-Ranges': 'bytes',
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${size}`,
          });
          sendRange(start, end);
        } else {
          res.writeHead(200, {
            'Content-Type': 'video/x-matroska',
            'Accept-Ranges': 'bytes',
            'Content-Length': String(size),
          });
          sendRange(0, size - 1);
        }
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      session = await createHlsSession({
        videoUrl: `http://127.0.0.1:${port}/video.mkv`,
        audioUrl: `http://127.0.0.1:${port}/audio.mkv`,
        audioTrackIndex: 0,
        audioTranscode: { codec: 'aac', bitrate: '192k', channels: 2, tempoRatio: 0.959041 },
        cacheRoot,
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
      });
      const lastIdx = Math.max(0, session.segments.length - 1);
      assert.ok(lastIdx > 0);
      for (const idx of [0, lastIdx]) {
        const seg = await session.getSegment(idx);
        const { stdout } = await execFileAsync('ffprobe', [
          '-v', 'error', '-print_format', 'json', '-show_streams', seg.file,
        ]);
        const parsed = JSON.parse(stdout) as {
          streams: Array<{ codec_type: string; codec_name: string; start_time?: string }>;
        };
        const v = parsed.streams.find((s) => s.codec_type === 'video');
        const a = parsed.streams.find((s) => s.codec_type === 'audio');
        assert.equal(v?.codec_name, 'h264');
        assert.equal(a?.codec_name, 'aac');
        const vStart = Number(v?.start_time);
        const aStart = Number(a?.start_time);
        assert.ok(Math.abs(aStart - vStart) < 0.25, `seg${idx} audio start ${aStart} misaligned with video ${vStart}`);
      }
    } finally {
      if (session) await session.close().catch(() => undefined);
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
