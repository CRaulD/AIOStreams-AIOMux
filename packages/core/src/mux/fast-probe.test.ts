import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createReadStream, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { probeMediaInfo } from '../media-info/ffprobe.js';
import type { FileReader } from '../media-info/loopback.js';
import type { AudioTrack, VideoTrack } from '../media-info/record.js';
import { fastProbeMedia, fastProbeMkv, parseMkvMediaInfo } from './fast-probe.js';

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('fast-probe MKV', () => {
  it('returns null for non-MKV and truncated buffers', () => {
    assert.equal(parseMkvMediaInfo(Buffer.alloc(0)), null);
    assert.equal(parseMkvMediaInfo(Buffer.from('not a matroska file at all')), null);
    assert.equal(parseMkvMediaInfo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01])), null);
  });

  it(
    'matches ffprobe output on a multi-audio MKV',
    { skip: !hasFfmpeg() },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'aiomux-fast-probe-'));
      const mkvPath = path.join(dir, 'sample.mkv');
      try {
        execFileSync(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc=duration=2:size=320x240:rate=24',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=440:duration=2',
            '-f',
            'lavfi',
            '-i',
            'anullsrc=channel_layout=5.1:sample_rate=48000',
            '-t',
            '2',
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-map',
            '2:a:0',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-c:a:0',
            'aac',
            '-ac:a:0',
            '2',
            '-metadata:s:a:0',
            'language=eng',
            '-metadata:s:a:0',
            'title=English',
            '-c:a:1',
            'ac3',
            '-ac:a:1',
            '6',
            '-metadata:s:a:1',
            'language=por',
            '-metadata:s:a:1',
            'title=Portuguese BR',
            mkvPath,
          ],
          { stdio: 'pipe' }
        );

        const size = statSync(mkvPath).size;
        const head = readFileSync(mkvPath).subarray(0, 256 * 1024);
        const fast = parseMkvMediaInfo(head, size);
        const probed = await probeMediaInfo(
          'ffprobe',
          mkvPath,
          new AbortController().signal,
          undefined,
          true
        );

        assert.ok(fast, 'expected fast-probe to parse generated MKV');
        assert.ok(probed, 'expected ffprobe to parse generated MKV');
        assert.equal(fast.reportedBy, 'fast-mkv');
        assert.ok(
          Math.abs((fast.duration ?? 0) - (probed.duration ?? 0)) < 0.1,
          `duration mismatch: fast=${fast.duration} ffprobe=${probed.duration}`
        );

        const fastVideo = fast.tracks.find((t): t is VideoTrack => t.type === 'video');
        const probedVideo = probed.tracks.find((t): t is VideoTrack => t.type === 'video');
        assert.ok(fastVideo && probedVideo);
        assert.equal(fastVideo.codec, probedVideo.codec);
        assert.equal(fastVideo.width, probedVideo.width);
        assert.equal(fastVideo.height, probedVideo.height);
        assert.equal(fastVideo.fps, probedVideo.fps);

        const fastAudios = fast.tracks.filter((t): t is AudioTrack => t.type === 'audio');
        const probedAudios = probed.tracks.filter((t): t is AudioTrack => t.type === 'audio');
        assert.equal(fastAudios.length, probedAudios.length);
        for (let i = 0; i < fastAudios.length; i++) {
          assert.equal(fastAudios[i].index, probedAudios[i].index);
          assert.equal(fastAudios[i].codec, probedAudios[i].codec);
          assert.equal(fastAudios[i].channels, probedAudios[i].channels);
          assert.equal(fastAudios[i].language, probedAudios[i].language);
          assert.equal(fastAudios[i].title, probedAudios[i].title);
        }

        const reader: FileReader = {
          size,
          open: async (start, end) =>
            createReadStream(mkvPath, { start, end: end - 1 }),
        };
        const viaReader = await fastProbeMkv(reader, new AbortController().signal);
        assert.ok(viaReader);
        assert.equal(viaReader.reportedBy, 'fast-mkv');

        const prevEnv = process.env.AIOMUX_FAST_PROBE;
        process.env.AIOMUX_FAST_PROBE = '0';
        try {
          assert.equal(
            await fastProbeMkv(reader, new AbortController().signal),
            null
          );
        } finally {
          if (prevEnv === undefined) delete process.env.AIOMUX_FAST_PROBE;
          else process.env.AIOMUX_FAST_PROBE = prevEnv;
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('fast-probe MP4', () => {
  for (const mode of ['faststart', 'tail-moov'] as const) {
    it(
      `matches ffprobe output on a multi-audio MP4 (${mode})`,
      { skip: !hasFfmpeg() },
      async () => {
        const dir = mkdtempSync(path.join(tmpdir(), `aiomux-fast-mp4-${mode}-`));
        const mp4Path = path.join(dir, 'sample.mp4');
        try {
          execFileSync(
            'ffmpeg',
            [
              '-v',
              'error',
              '-y',
              '-f',
              'lavfi',
              '-i',
              'testsrc=duration=2:size=320x240:rate=24',
              '-f',
              'lavfi',
              '-i',
              'sine=frequency=440:duration=2',
              '-f',
              'lavfi',
              '-i',
              'anullsrc=channel_layout=5.1:sample_rate=48000',
              '-t',
              '2',
              '-map',
              '0:v:0',
              '-map',
              '1:a:0',
              '-map',
              '2:a:0',
              '-c:v',
              'libx264',
              '-pix_fmt',
              'yuv420p',
              '-c:a:0',
              'aac',
              '-ac:a:0',
              '2',
              '-metadata:s:a:0',
              'language=eng',
              '-c:a:1',
              'ac3',
              '-ac:a:1',
              '6',
              '-metadata:s:a:1',
              'language=por',
              ...(mode === 'faststart' ? ['-movflags', '+faststart'] : []),
              mp4Path,
            ],
            { stdio: 'pipe' }
          );

          const size = statSync(mp4Path).size;
          const reader: FileReader = {
            size,
            open: async (start, end) =>
              createReadStream(mp4Path, { start, end: end - 1 }),
          };
          const fast = await fastProbeMedia(reader, new AbortController().signal);
          const probed = await probeMediaInfo(
            'ffprobe',
            mp4Path,
            new AbortController().signal,
            undefined,
            true
          );

          assert.ok(fast, `expected fast-probe to parse MP4 (${mode})`);
          assert.ok(probed, `expected ffprobe to parse MP4 (${mode})`);
          assert.equal(fast.reportedBy, 'fast-mp4');
          assert.ok(
            Math.abs((fast.duration ?? 0) - (probed.duration ?? 0)) < 0.1,
            `duration mismatch: fast=${fast.duration} ffprobe=${probed.duration}`
          );

          const fastVideo = fast.tracks.find((t): t is VideoTrack => t.type === 'video');
          const probedVideo = probed.tracks.find((t): t is VideoTrack => t.type === 'video');
          assert.ok(fastVideo && probedVideo);
          assert.equal(fastVideo.codec, probedVideo.codec);
          assert.equal(fastVideo.width, probedVideo.width);
          assert.equal(fastVideo.height, probedVideo.height);
          assert.equal(fastVideo.fps, probedVideo.fps);

          const fastAudios = fast.tracks.filter((t): t is AudioTrack => t.type === 'audio');
          const probedAudios = probed.tracks.filter((t): t is AudioTrack => t.type === 'audio');
          assert.equal(fastAudios.length, probedAudios.length);
          for (let i = 0; i < fastAudios.length; i++) {
            assert.equal(fastAudios[i].index, probedAudios[i].index);
            assert.equal(fastAudios[i].codec, probedAudios[i].codec);
            assert.equal(fastAudios[i].channels, probedAudios[i].channels);
            assert.equal(fastAudios[i].language, probedAudios[i].language);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    );
  }
});
