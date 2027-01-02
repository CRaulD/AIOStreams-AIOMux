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

function vintSize(value: number): Buffer {
  for (let length = 1; length <= 8; length++) {
    if (value < 2 ** (7 * length) - 1) {
      const out = Buffer.alloc(length);
      out.writeUIntBE(value, 0, length);
      out[0] |= 0x80 >> (length - 1);
      return out;
    }
  }
  throw new Error('VINT too large');
}

function ebmlElement(idHex: string, payload: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(idHex, 'hex'),
    vintSize(payload.length),
    payload,
  ]);
}

function minimalMkvAudio(
  language?: string,
  languageBcp47?: string
): Buffer {
  const duration = Buffer.alloc(8);
  duration.writeDoubleBE(2000, 0);
  const info = ebmlElement(
    '1549a966',
    Buffer.concat([
      ebmlElement('2ad7b1', Buffer.from([0x0f, 0x42, 0x40])),
      ebmlElement('4489', duration),
    ])
  );
  const items = [
    ebmlElement('d7', Buffer.from([1])),
    ebmlElement('83', Buffer.from([2])),
    ebmlElement('86', Buffer.from('A_AAC')),
    ebmlElement('e1', ebmlElement('9f', Buffer.from([2]))),
  ];
  if (language !== undefined) {
    items.push(ebmlElement('22b59c', Buffer.from(language)));
  }
  if (languageBcp47 !== undefined) {
    items.push(ebmlElement('22b59d', Buffer.from(languageBcp47)));
  }
  const tracks = ebmlElement('1654ae6b', ebmlElement('ae', Buffer.concat(items)));
  const segment = ebmlElement('18538067', Buffer.concat([info, tracks]));
  return Buffer.concat([ebmlElement('1a45dfa3', Buffer.alloc(0)), segment]);
}

describe('fast-probe MKV', () => {
  it('matches ffprobe language defaults for absent, empty and und tags', () => {
    const audioLanguage = (buf: Buffer) => {
      const rec = parseMkvMediaInfo(buf, 1_000_000);
      const audio = rec?.tracks.find((track) => track.type === 'audio') as
        | { language?: string }
        | undefined;
      return audio?.language;
    };
    // Matroska's Language element defaults to "eng" when absent.
    assert.equal(audioLanguage(minimalMkvAudio()), 'eng');
    // Explicit "und" or empty/whitespace language elements yield no language tag.
    assert.equal(audioLanguage(minimalMkvAudio('und')), undefined);
    assert.equal(audioLanguage(minimalMkvAudio('')), undefined);
    assert.equal(audioLanguage(minimalMkvAudio('   ')), undefined);
    assert.equal(audioLanguage(minimalMkvAudio('spa')), 'spa');
    // Empty LanguageBCP47 falls back to non-empty legacy Language.
    assert.equal(audioLanguage(minimalMkvAudio('spa', '')), 'spa');
    // Explicit BCP47 "und" overrides legacy Language.
    assert.equal(audioLanguage(minimalMkvAudio('spa', 'und')), undefined);
    assert.equal(audioLanguage(minimalMkvAudio(undefined, 'pt-BR')), 'pt-BR');
  });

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
