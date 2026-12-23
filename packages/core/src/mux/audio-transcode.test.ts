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
});
