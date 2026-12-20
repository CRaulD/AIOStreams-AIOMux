import { it } from 'node:test';
import assert from 'node:assert/strict';
import '../utils/index.js';
import { warmHlsSessionUrl } from './inject.js';

it('builds the warm URL on the mux index route, not /mux/hls', () => {
  assert.equal(
    warmHlsSessionUrl('https://ai.example/', 'abc-123'),
    'https://ai.example/mux/abc-123/index.m3u8?warm=1'
  );
  assert.equal(
    warmHlsSessionUrl('http://localhost:3000', 'session/id'),
    'http://localhost:3000/mux/session%2Fid/index.m3u8?warm=1'
  );
});
