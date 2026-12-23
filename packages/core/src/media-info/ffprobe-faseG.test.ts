import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeMediaInfo } from './ffprobe.js';

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAVE_FFMPEG = hasBinary('ffmpeg') && hasBinary('ffprobe');

describe('ffprobe fast mode (fase G)', () => {
  let dir: string | undefined;
  let file = '';

  before(() => {
    if (!HAVE_FFMPEG) return;
    dir = mkdtempSync(join(tmpdir(), 'ffprobe-faseG-'));
    file = join(dir, 'sample.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=160x90:rate=10:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '32',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        '-shortest',
        '-movflags',
        '+faststart',
        file,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
  });

  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('fast mode returns tracks without chapters', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const record = await probeMediaInfo(
      'ffprobe',
      file,
      undefined,
      undefined,
      true
    );
    assert.ok(record);
    assert.equal(record.chapters, false);
    assert.equal(record.reportedBy, 'ffprobe');
    const kinds = record.tracks.map((track) => track.type);
    assert.ok(kinds.includes('video'), 'fast probe saw the video track');
    assert.ok(kinds.includes('audio'), 'fast probe saw the audio track');
  });

  it('default mode still returns tracks', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const record = await probeMediaInfo('ffprobe', file);
    assert.ok(record);
    assert.equal(record.reportedBy, 'ffprobe');
    const kinds = record.tracks.map((track) => track.type);
    assert.ok(kinds.includes('video'), 'default probe saw the video track');
    assert.ok(kinds.includes('audio'), 'default probe saw the audio track');
  });
});
