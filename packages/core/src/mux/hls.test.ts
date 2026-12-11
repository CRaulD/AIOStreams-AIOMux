import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParsedStream } from '../db/schemas.js';
import {
  buildHlsPlaylist,
  createHlsIndex,
  generateHlsSegment,
  HlsSegmentCache,
} from './hls.js';
import { buildClientMergeStream, injectStreamMergeStreams } from './inject.js';

let root: string;
let source: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'aiostreams-hls-core-test-'));
  source = join(root, 'synthetic.mkv');
  execFileSync('ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x120:rate=24:duration=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=1000:sample_rate=48000:duration=12',
    '-f',
    'lavfi',
    '-i',
    'aevalsrc=0|0:sample_rate=48000:duration=12',
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-map',
    '2:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '48',
    '-keyint_min',
    '48',
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-shortest',
    source,
  ]);
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('HLS mux', () => {
  it(
    'builds a VOD playlist from real keyframes and copies independent segments',
    { timeout: 60_000 },
    async () => {
      const index = await createHlsIndex({
        video: { url: source },
        audio: { url: source },
        audioTrackIndex: 0,
      });
      assert.ok(index.segments.length >= 2);
      assert.equal(index.segments[0].startMs, 0);
      for (const segment of index.segments) {
        assert.equal(segment.startMs % 2_000, 0);
        assert.ok(segment.durationMs > 0);
      }

      const playlist = buildHlsPlaylist(index);
      assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD\n/);
      assert.match(playlist, /#EXT-X-MEDIA-SEQUENCE:0\n/);
      assert.match(playlist, /#EXT-X-ENDLIST\n$/);
      const durations = [...playlist.matchAll(/#EXTINF:([0-9.]+),/g)].map(
        (match) => Number(match[1])
      );
      const target = Number(playlist.match(/#EXT-X-TARGETDURATION:(\d+)/)?.[1]);
      assert.equal(durations.length, index.segments.length);
      assert.equal(
        (playlist.match(/^segment\/\d+\.ts$/gm) ?? []).length,
        index.segments.length
      );
      assert.ok(target >= Math.max(...durations));

      for (const n of [0, Math.floor(index.segments.length / 2)]) {
        const outputPath = join(root, `segment-${n}.ts`);
        await generateHlsSegment({
          video: { url: source },
          audio: { url: source },
          audioTrackIndex: 0,
          segment: index.segments[n],
          outputPath,
        });
        const response = await import('node:fs/promises').then(({ readFile }) =>
          readFile(outputPath)
        );
        assert.ok(response.length > 0);
        assert.equal(response[0], 0x47);
      }
    }
  );

  it('copies the selected audioTrackIndex into the HLS segment', async () => {
    const index = await createHlsIndex({
      video: { url: source },
      audio: { url: source },
      audioTrackIndex: 1,
    });
    const outputPath = join(root, 'selected-audio.ts');
    await generateHlsSegment({
      video: { url: source },
      audio: { url: source },
      audioTrackIndex: 1,
      segment: index.segments[Math.floor(index.segments.length / 2)],
      outputPath,
    });
    const probe = JSON.parse(
      execFileSync('ffprobe', [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=channels',
        '-of',
        'json',
        outputPath,
      ]).toString()
    ) as { streams: { channels?: number }[] };
    assert.equal(probe.streams[0]?.channels, 2);
  });

  it('evicts least-recently-used disk segments at the byte limit', async () => {
    const directory = join(root, 'small-cache');
    const cache = new HlsSegmentCache(directory, 10);
    const retainedBytes = () =>
      readdirSync(join(directory, 'cache-session')).reduce(
        (bytes, file) =>
          bytes + statSync(join(directory, 'cache-session', file)).size,
        0
      );
    const put = async (n: number, size: number) =>
      cache.get('cache-session', n, async (outputPath) => {
        await writeFile(outputPath, Buffer.alloc(size, n + 1));
      });

    await put(0, 6);
    await put(1, 6);
    assert.equal(cache.maxBytes, 10);
    assert.ok(retainedBytes() <= cache.maxBytes);
    await assert.rejects(
      cache.get('cache-session', 0, async () => {
        throw new Error('segment 0 should not be regenerated');
      }),
      /segment 0 should not be regenerated/
    );
    assert.equal((await put(1, 6)).length, 6);
    await put(2, 6);
    assert.ok(retainedBytes() <= cache.maxBytes);
    await assert.rejects(
      cache.get('cache-session', 1, async () => {
        throw new Error('segment 1 should have been evicted');
      }),
      /segment 1 should have been evicted/
    );
  });
});

function mergeStream(id: string, url: string): ParsedStream {
  return {
    id,
    type: 'http',
    url,
    filename: `${id}.1080p.mkv`,
    parsedFile: {
      resolution: '1080p',
      languages: ['English'],
      audioChannels: [],
      visualTags: [],
      audioTags: [],
    },
    addon: {
      instanceId: 'test',
      preset: { id: 'test', type: 'http', options: {} },
      manifestUrl: 'https://example.test/manifest.json',
      enabled: true,
      name: 'Test',
      timeout: 30,
      formatPassthrough: true,
    },
  } as ParsedStream;
}

describe('Stream Merge HLS injection', () => {
  it('uses an HLS URL and notWebReady without changing server or client delivery', async () => {
    const video = mergeStream('video', 'https://example.test/video.mkv');
    const audio = mergeStream('audio', 'https://example.test/audio.mkv');
    const args = [
      [video, audio],
      'https://aiostreams.test',
      'Portuguese',
      [],
      false,
      undefined,
      undefined,
    ] as const;

    const server = await injectStreamMergeStreams(...args, 'server');
    const hls = await injectStreamMergeStreams(...args, 'hls');
    const serverMerged = server.at(-1)!;
    const hlsMerged = hls.at(-1)!;
    assert.match(serverMerged.url!, /^https:\/\/aiostreams\.test\/mux\/[^/]+$/);
    assert.equal(serverMerged.otherBehaviorHints, undefined);
    assert.match(
      hlsMerged.url!,
      /^https:\/\/aiostreams\.test\/mux\/[^/]+\/index\.m3u8$/
    );
    assert.equal(hlsMerged.otherBehaviorHints?.notWebReady, true);

    const client = buildClientMergeStream(
      { video, audio, audioTrackIndex: 0, audioLanguage: 'English' },
      'English'
    );
    assert.equal(client.url, video.url);
    assert.equal(client.otherBehaviorHints?.audioUrl, audio.url);
    assert.equal(client.otherBehaviorHints?.notWebReady, undefined);
  });
});
