import { before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { detectAvOffsetSec } from './av-sync.js';
import {
  buildHlsVideoWindowPlaylist,
  extractHlsVideoIndex,
} from './hls-video-index.js';
import { StreamMergePresetSchema } from '../db/schemas.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
});

describe('Wave 3 sync, indexers & schema regressions', () => {
  it('#9 returns null cleanly when HLS video has empty segments instead of throwing', async () => {
    const result = await detectAvOffsetSec({
      video: {
        type: 'hls',
        segments: [],
        proxy: {
          buildWindowPlaylist: () => '',
          windowUrl: () => 'http://127.0.0.1:1/window.m3u8',
        },
        durationSec: 1200,
      },
      audioUrl: 'http://127.0.0.1:1/audio.mkv',
      audioDurationSec: 1205,
      reportMismatch: true,
    });
    assert.equal(result, null);
  });

  it('#11 resolves offset-less #EXT-X-BYTERANGE and preserves #EXT-X-MEDIA-SEQUENCE on window slices', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:4',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:42',
      '#EXTINF:5.0,',
      '#EXT-X-BYTERANGE:1000@0',
      'file.ts',
      '#EXTINF:5.0,',
      '#EXT-X-BYTERANGE:1500',
      'file.ts',
      '#EXTINF:5.0,',
      '#EXT-X-BYTERANGE:2000',
      'file.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(playlist);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const idx = await extractHlsVideoIndex(
        `http://127.0.0.1:${port}/index.m3u8`
      );
      assert.equal(idx.segments.length, 3);
      assert.equal(idx.segments[0]!.byteRange, '#EXT-X-BYTERANGE:1000@0');
      assert.equal(idx.segments[1]!.byteRange, '#EXT-X-BYTERANGE:1500@1000');
      assert.equal(idx.segments[2]!.byteRange, '#EXT-X-BYTERANGE:2000@2500');
      assert.equal(idx.segments[1]!.mediaSequence, 43);

      const slice = buildHlsVideoWindowPlaylist(idx.segments, 1, 2);
      assert.match(slice, /#EXT-X-MEDIA-SEQUENCE:43/);
      assert.match(slice, /#EXT-X-BYTERANGE:1500@1000/);
      assert.match(slice, /#EXT-X-BYTERANGE:2000@2500/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('#12 rejects inverted minResolution > maxResolution in StreamMergePresetSchema', () => {
    const inverted = StreamMergePresetSchema.safeParse({
      id: 'p1',
      name: 'Fast',
      enabled: true,
      minResolution: '2160p',
      maxResolution: '720p',
    });
    assert.equal(inverted.success, false);

    const valid = StreamMergePresetSchema.safeParse({
      id: 'p1',
      name: 'Fast',
      enabled: true,
      minResolution: '1080p',
      maxResolution: '2160p',
    });
    assert.equal(valid.success, true);

    const unknownBound = StreamMergePresetSchema.safeParse({
      id: 'p1',
      name: 'Fast',
      enabled: true,
      minResolution: 'Unknown',
      maxResolution: '1080p',
    });
    assert.equal(unknownBound.success, true);
  });
});
