import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  spawnFfmpegMux,
  selectMuxPair,
  selectMuxPairAsync,
  inputHeaders,
  MuxRegistry,
} from './index.js';
import type { ParsedStream } from '../db/schemas.js';

function makeStream(overrides: Partial<ParsedStream>): ParsedStream {
  return {
    id: Math.random().toString(),
    type: 'http',
    url: 'https://example.com/file.mkv',
    addon: {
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
  it('falls back to filename resolution when parsedFile.resolution is empty and probe fails', async () => {
    // Unreachable hosts: the ffprobe probe fails, so ranking must come from
    // the filename (2160p vs 1080p) and then size.
    const video4k = makeStream({
      url: 'http://127.0.0.1:1/4k.mkv',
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
      url: 'http://127.0.0.1:1/1080.mkv',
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
      url: 'http://127.0.0.1:1/pt.mkv',
      filename: 'Movie.PT-BR.mkv',
      parsedFile: {
        audioChannels: ['5.1'],
        visualTags: [],
        audioTags: [],
        languages: ['Portuguese'],
        audioTracks: [{ lang: 'pt', channels: '5.1' }],
      },
    });

    const pair = await selectMuxPairAsync([video1080, audioPt, video4k]);
    assert.ok(pair);
    assert.equal(pair.video.url, 'http://127.0.0.1:1/4k.mkv');
    assert.equal(pair.audio.url, 'http://127.0.0.1:1/pt.mkv');
  });

  it('returns null when no Portuguese audio is available', async () => {
    const a = makeStream({ url: 'http://127.0.0.1:1/a.mkv' });
    const b = makeStream({ url: 'http://127.0.0.1:1/b.mkv' });
    assert.equal(await selectMuxPairAsync([a, b]), null);
  });
});

describe('MuxRegistry', () => {
  it('creates and retrieves sessions', () => {
    const registry = new MuxRegistry();
    const id = registry.create('https://example.com/v.mkv', 'https://example.com/a.mkv');
    const session = registry.get(id);
    assert.ok(session);
    assert.equal(session.videoUrl, 'https://example.com/v.mkv');
    assert.equal(session.audioUrl, 'https://example.com/a.mkv');
    assert.equal(registry.get('nonexistent'), null);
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
  it('muxes video from A with PT audio from B', async (t) => {
    if (!hasBinary('ffmpeg') || !hasBinary('ffprobe')) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), 'mux-test-'));
    const fileA = join(dir, 'a.mp4');
    const fileB = join(dir, 'b.mp4');
    const out = join(dir, 'out.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-c:a', 'aac', '-metadata:s:a:0', 'language=eng',
      fileA,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
      '-c:v', 'libx264', '-c:a', 'aac', '-metadata:s:a:0', 'language=por',
      fileB,
    ]);

    const ff = spawnFfmpegMux(fileA, fileB);
    const chunks: Buffer[] = [];
    for await (const chunk of ff.stdout!) chunks.push(chunk as Buffer);
    const exitCode = await new Promise<number | null>((resolve) =>
      ff.on('close', (code) => resolve(code))
    );
    assert.equal(exitCode, 0);
    writeFileSync(out, Buffer.concat(chunks));

    const probe = JSON.parse(
      execFileSync('ffprobe', [
        '-v', 'error', '-print_format', 'json', '-show_streams', out,
      ]).toString()
    ) as {
      streams: { codec_type: string; codec_name: string; tags?: { language?: string } }[];
    };
    const video = probe.streams.filter((s) => s.codec_type === 'video');
    const audio = probe.streams.filter((s) => s.codec_type === 'audio');
    assert.equal(video.length, 1);
    assert.equal(video[0].codec_name, 'h264');
    assert.equal(audio.length, 1);
    assert.equal(audio[0].tags?.language, 'por');
  });
});
