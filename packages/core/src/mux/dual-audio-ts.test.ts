import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildAudioCodecArgs,
  buildDualAudioMappingArgs,
  cacheKey,
  createHlsSession,
} from './hls-session.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';

const execFileAsync = promisify(execFile);

describe('dual-audio ffmpeg mapping args', () => {
  it('supports fallback transcode on secondary original audio and separates cache keys', () => {
    const args = buildDualAudioMappingArgs(
      '1:a:0',
      undefined,
      {
        trackIndex: 1,
        language: 'eng',
        transcode: { codec: 'eac3', bitrate: '448k', channels: 6 },
      },
      'por'
    );
    assert.ok(args.includes('-c:a:0') && args.includes('copy'));
    assert.ok(args.includes('-c:a:1') && args.includes('eac3'));
    assert.ok(args.includes('-b:a:1') && args.includes('448k'));
    assert.ok(args.includes('-ac:a:1') && args.includes('6'));
    assert.ok(args.includes('-filter:a:1') && args.includes('aresample=async=1'));

    const baseOpts = {
      videoUrl: 'https://cdn.example/video.mkv',
      audioUrl: 'https://cdn.example/audio.mkv',
      audioTrackIndex: 0,
      cacheRoot: '/tmp',
      cacheMaxBytes: 1024,
    };
    const keyCopy = cacheKey(
      { ...baseOpts, secondaryAudio: { trackIndex: 1, language: 'eng' } },
      {},
      {}
    );
    const keyTx = cacheKey(
      {
        ...baseOpts,
        secondaryAudio: {
          trackIndex: 1,
          language: 'eng',
          transcode: { codec: 'eac3', bitrate: '448k', channels: 6 },
        },
      },
      {},
      {}
    );
    assert.notEqual(keyCopy, keyTx);
  });

  it('builds copy/transcode args and dual-audio mappings with language metadata', () => {
    assert.deepEqual(buildAudioCodecArgs(), ['-c:a', 'copy']);
    assert.deepEqual(buildAudioCodecArgs(undefined, 0), ['-c:a:0', 'copy']);
    assert.deepEqual(
      buildAudioCodecArgs(
        { codec: 'aac', bitrate: '192k', channels: 2 },
        0
      ),
      [
        '-c:a:0',
        'aac',
        '-b:a:0',
        '192k',
        '-ac:a:0',
        '2',
        '-filter:a:0',
        'aresample=async=1',
      ]
    );
    assert.deepEqual(
      buildAudioCodecArgs({ codec: 'eac3', bitrate: '448k' }),
      [
        '-c:a',
        'eac3',
        '-b:a',
        '448k',
        '-af',
        'aresample=async=1',
      ]
    );
    assert.deepEqual(
      buildAudioCodecArgs(
        { codec: 'aac', bitrate: '192k', channels: 2 },
        0,
        { resetFirstPts: true }
      ),
      [
        '-c:a:0',
        'aac',
        '-b:a:0',
        '192k',
        '-ac:a:0',
        '2',
        '-filter:a:0',
        'aresample=async=1:first_pts=0',
      ]
    );
    assert.deepEqual(
      buildAudioCodecArgs(
        { codec: 'eac3', bitrate: '448k' },
        undefined,
        { resetFirstPts: true }
      ),
      [
        '-c:a',
        'eac3',
        '-b:a',
        '448k',
        '-af',
        'aresample=async=1:first_pts=0',
      ]
    );
    assert.deepEqual(
      buildDualAudioMappingArgs(
        '1:a:0',
        { codec: 'aac', bitrate: '192k', channels: 2 },
        { trackIndex: 2, language: 'English' },
        'Portuguese'
      ),
      [
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-map',
        '0:a:2',
        '-map_chapters',
        '-1',
        '-map_metadata',
        '-1',
        '-c:v',
        'copy',
        '-c:a:0',
        'aac',
        '-b:a:0',
        '192k',
        '-ac:a:0',
        '2',
        '-filter:a:0',
        'aresample=async=1',
        '-c:a:1',
        'copy',
        '-disposition:a:0',
        'default',
        '-disposition:a:1',
        '0',
        '-metadata:s:a:0',
        'language=por',
        '-metadata:s:a:1',
        'language=eng',
      ]
    );
    assert.deepEqual(
      buildDualAudioMappingArgs(
        '1:a:0',
        { codec: 'aac', bitrate: '192k', channels: 2 },
        { trackIndex: 2, language: 'English' },
        'Portuguese',
        { resetFirstPts: true }
      ),
      [
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-map',
        '0:a:2',
        '-map_chapters',
        '-1',
        '-map_metadata',
        '-1',
        '-c:v',
        'copy',
        '-c:a:0',
        'aac',
        '-b:a:0',
        '192k',
        '-ac:a:0',
        '2',
        '-filter:a:0',
        'aresample=async=1:first_pts=0',
        '-c:a:1',
        'copy',
        '-disposition:a:0',
        'default',
        '-disposition:a:1',
        '0',
        '-metadata:s:a:0',
        'language=por',
        '-metadata:s:a:1',
        'language=eng',
      ]
    );
    assert.deepEqual(
      buildDualAudioMappingArgs('1:a:1', undefined, undefined, 'Portuguese'),
      [
        '-map',
        '0:v:0',
        '-map',
        '1:a:1',
        '-map_chapters',
        '-1',
        '-map_metadata',
        '-1',
        '-c:v',
        'copy',
        '-c:a:0',
        'copy',
      ]
    );
  });
});

describe('single-TS dual-audio (opt-in)', () => {
  it('emits 2 audio PIDs with dispositions/languages when secondaryAudio is set, and 1 by default', async (t) => {
    t.mock.method(SettingsRepository, 'getAll', async () => []);
    t.mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    const dir = await mkdtemp(path.join(tmpdir(), 'aiomux-dualaudio-'));
    const videoPath = path.join(dir, 'video-eng.mkv');
    const audioPath = path.join(dir, 'audio-por.mkv');
    const flacPath = path.join(dir, 'audio-por-flac.mkv');
    let server: ReturnType<typeof createServer> | undefined;
    let sessionDual: Awaited<ReturnType<typeof createHlsSession>> | undefined;
    let sessionSingle: Awaited<ReturnType<typeof createHlsSession>> | undefined;
    let sessionBackground: Awaited<ReturnType<typeof createHlsSession>> | undefined;
    try {
      await execFileAsync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=12:size=640x360:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12:sample_rate=48000',
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'libx264', '-b:v', '1200k', '-minrate', '1200k', '-maxrate', '1200k', '-bufsize', '1200k',
        '-g', '24', '-keyint_min', '24', '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-metadata:s:a:0', 'language=eng',
        videoPath,
      ]);
      await execFileAsync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=660:duration=12:sample_rate=48000',
        '-c:a', 'aac', '-b:a', '128k', '-metadata:s:a:0', 'language=por',
        audioPath,
      ]);
      await execFileAsync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=520:duration=12:sample_rate=48000',
        '-c:a', 'flac', '-metadata:s:a:0', 'language=por',
        flacPath,
      ]);
      const files = new Map([
        ['/video.mkv', videoPath],
        ['/audio.mkv', audioPath],
        ['/audio-flac.mkv', flacPath],
      ]);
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

      sessionDual = await createHlsSession({
        videoUrl: `http://127.0.0.1:${port}/video.mkv`,
        audioUrl: `http://127.0.0.1:${port}/audio.mkv`,
        audioTrackIndex: 0,
        primaryAudioLanguage: 'por',
        secondaryAudio: { trackIndex: 0, language: 'eng' },
        cacheRoot: path.join(dir, 'cache-dual'),
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
      });
      assert.equal(sessionDual.stats().hasSecondaryAudio, true);
      const segDual = await sessionDual.getSegment(0);
      const { stdout: dualProbe } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_streams', segDual.file,
      ]);
      const dualStreams = (
        JSON.parse(dualProbe) as {
          streams: Array<{
            codec_type: string;
            tags?: { language?: string };
            disposition?: { default?: number };
          }>;
        }
      ).streams.filter((s) => s.codec_type === 'audio');
      assert.equal(dualStreams.length, 2);
      assert.equal(dualStreams[0]?.tags?.language, 'por');
      assert.equal(dualStreams[1]?.tags?.language, 'eng');

      sessionSingle = await createHlsSession({
        videoUrl: `http://127.0.0.1:${port}/video.mkv`,
        audioUrl: `http://127.0.0.1:${port}/audio.mkv`,
        audioTrackIndex: 0,
        cacheRoot: path.join(dir, 'cache-single'),
        cacheMaxBytes: 64 * 1024 * 1024,
        background: false,
      });
      assert.equal(sessionSingle.stats().hasSecondaryAudio, undefined);
      const segSingle = await sessionSingle.getSegment(0);
      const { stdout: singleProbe } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_streams', segSingle.file,
      ]);
      const singleStreams = (
        JSON.parse(singleProbe) as {
          streams: Array<{ codec_type: string }>;
        }
      ).streams.filter((s) => s.codec_type === 'audio');
      assert.equal(singleStreams.length, 1);

      sessionBackground = await createHlsSession({
        videoUrl: `http://127.0.0.1:${port}/video.mkv`,
        audioUrl: `http://127.0.0.1:${port}/audio-flac.mkv`,
        audioTrackIndex: 0,
        primaryAudioLanguage: 'por',
        secondaryAudio: { trackIndex: 0, language: 'eng' },
        audioTranscode: { codec: 'aac', bitrate: '192k', channels: 2 },
        cacheRoot: path.join(dir, 'cache-background'),
        cacheMaxBytes: 64 * 1024 * 1024,
        background: true,
      });
      const backgroundStats = sessionBackground.stats();
      assert.equal(backgroundStats.audioTranscode, true);
      assert.equal(backgroundStats.hasSecondaryAudio, true);
      assert.ok((backgroundStats.backgroundStarts ?? 0) >= 1);
      const segBackground = await sessionBackground.getSegment(0);
      assert.ok(statSync(segBackground.file).size > 0);
      const { stdout: backgroundProbe } = await execFileAsync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_streams', segBackground.file,
      ]);
      const backgroundStreams = (
        JSON.parse(backgroundProbe) as {
          streams: Array<{
            codec_type: string;
            codec_name?: string;
            tags?: { language?: string };
          }>;
        }
      ).streams.filter((s) => s.codec_type === 'audio');
      assert.equal(backgroundStreams.length, 2);
      assert.equal(backgroundStreams[0]?.codec_name, 'aac');
      assert.equal(backgroundStreams[0]?.tags?.language, 'por');
      assert.equal(backgroundStreams[1]?.codec_name, 'aac');
      assert.equal(backgroundStreams[1]?.tags?.language, 'eng');
    } finally {
      if (sessionDual) await sessionDual.close().catch(() => undefined);
      if (sessionSingle) await sessionSingle.close().catch(() => undefined);
      if (sessionBackground) await sessionBackground.close().catch(() => undefined);
      if (server) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
