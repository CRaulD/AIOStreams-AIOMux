import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ParsedStream } from '../db/schemas.js';
import { cacheKey } from './hls-session.js';
import { buildSelectionReuseKey } from './inject.js';

describe('audio layout cache keys', () => {
  it('cacheKey distinguishes secondaryAudio and audioTranscode variants', () => {
    const base = {
      videoUrl: 'https://cdn.example/video.mkv',
      audioUrl: 'https://cdn.example/audio.mkv',
      audioTrackIndex: 0,
    };
    const key = cacheKey(base, {}, {});
    const variants = [
      { ...base, secondaryAudio: { trackIndex: 1, language: 'eng' } },
      { ...base, secondaryAudio: { trackIndex: 2, language: 'eng' } },
      { ...base, secondaryAudio: { trackIndex: 1, language: 'spa' } },
      {
        ...base,
        audioTranscode: { codec: 'aac', bitrate: '192k', channels: 2 },
      },
      {
        ...base,
        audioTranscode: { codec: 'eac3', bitrate: '448k', channels: 2 },
      },
      {
        ...base,
        audioTranscode: { codec: 'aac', bitrate: '256k', channels: 2 },
      },
      {
        ...base,
        audioTranscode: { codec: 'aac', bitrate: '192k', channels: 6 },
      },
      {
        ...base,
        secondaryAudio: { trackIndex: 1, language: 'eng' },
        audioTranscode: { codec: 'aac', bitrate: '192k', channels: 2 },
      },
    ].map((options) => cacheKey(options, {}, {}));
    const keys = [key, ...variants];
    assert.equal(new Set(keys).size, keys.length);
  });

  it('buildSelectionReuseKey distinguishes includeOriginalAudio', () => {
    const video = {
      id: 'video-1',
      type: 'http',
      url: 'https://cdn.example/video.mkv',
      filename: 'Movie.2024.1080p.mkv',
      size: 1_000_000_000,
      parsedFile: {
        resolution: '1080p',
        title: 'Movie',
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
        manifestUrl: 'https://test.example/manifest.json',
        timeout: 5000,
      },
    } as unknown as ParsedStream;
    const build = (includeOriginalAudio?: boolean) =>
      buildSelectionReuseKey(
        'hls',
        'https://aiomux.example',
        'Portuguese',
        ['Portuguese'],
        video,
        undefined,
        {},
        undefined,
        {
          userScope: 'user-1',
          presetId: 'preset-1',
          includeOriginalAudio,
        }
      );
    const off = build(false);
    const omitted = build();
    const on = build(true);
    assert.equal(off, omitted);
    assert.notEqual(on, off);
    assert.notEqual(on, omitted);
  });
});
