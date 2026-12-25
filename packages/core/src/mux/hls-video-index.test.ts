import { after, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildHlsVideoWindowPlaylist,
  extractHlsVideoIndex,
  withHlsVideoProxy,
} from './hls-video-index.js';
import { createHlsSession } from './hls-session.js';
import { probeMediaInfo } from '../media-info/ffprobe.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';

function hasBinary(name: string): boolean {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAVE_FFMPEG = hasBinary('ffmpeg') && hasBinary('ffprobe');

describe('HLS video playlist indexer and follow-seek integration', () => {
  let rootDir: string;
  let server: Server;
  let baseUrl: string;
  const requestedPaths: string[] = [];

  before(async () => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();

    rootDir = mkdtempSync(join(tmpdir(), 'aiostreams-hls-video-'));
    const hlsDir = join(rootDir, 'hls');
    mkdirSync(hlsDir, { recursive: true });
    let audioPadded = Buffer.alloc(0);

    if (HAVE_FFMPEG) {
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=20',
          '-c:v', 'libx264', '-preset', 'ultrafast',
          '-g', '24', '-keyint_min', '24', '-sc_threshold', '0',
          '-f', 'hls', '-hls_time', '5', '-hls_playlist_type', 'vod',
          '-hls_segment_filename', join(hlsDir, 'v%d.ts'),
          join(hlsDir, 'media.m3u8'),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      const audioFile = join(rootDir, 'audio.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
          '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=20',
          '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', audioFile,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      audioPadded = Buffer.concat([
        readFileSync(audioFile),
        Buffer.alloc(17 * 1024 * 1024),
      ]);
    }

    const masterPlaylist = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360',
      'low/media.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1920x1080',
      'video/media.m3u8',
    ].join('\n');

    const drmPlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:5',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay",KEYFORMAT="com.apple.streamingkeydelivery"',
      '#EXTINF:5.0,',
      'seg0.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const livePlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXTINF:5.0,',
      'seg0.ts',
    ].join('\n');

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      requestedPaths.push(pathname);
      if (pathname === '/master.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(masterPlaylist);
        return;
      }
      if (pathname === '/drm.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(drmPlaylist);
        return;
      }
      if (pathname === '/live.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(livePlaylist);
        return;
      }
      if (pathname === '/file-seg.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(
          ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:5', '#EXTINF:5,', 'file:///etc/passwd', '#EXT-X-ENDLIST'].join('\n')
        );
        return;
      }
      if (pathname === '/file-key.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(
          ['#EXTM3U', '#EXT-X-VERSION:5', '#EXT-X-TARGETDURATION:5', '#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"', '#EXTINF:5,', 'seg0.ts', '#EXT-X-ENDLIST'].join('\n')
        );
        return;
      }
      if (pathname === '/file-map.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(
          ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:5', '#EXT-X-MAP:URI="file:///etc/passwd"', '#EXTINF:5,', 'seg0.m4s', '#EXT-X-ENDLIST'].join('\n')
        );
        return;
      }
      if (pathname === '/huge.m3u8') {
        const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:1'];
        for (let i = 0; i < 20_005; i++) {
          lines.push('#EXTINF:1,', `s${i}.ts`);
        }
        lines.push('#EXT-X-ENDLIST');
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(lines.join('\n'));
        return;
      }
      if (pathname === '/video/media.m3u8' && HAVE_FFMPEG) {
        const body = readFileSync(join(hlsDir, 'media.m3u8'));
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(body);
        return;
      }
      if (pathname === '/strict/media.m3u8' && HAVE_FFMPEG) {
        // Extensionless segment URLs that reject Lavf UA, Range, or Icy-MetaData (like og.bakayaro.live).
        const raw = readFileSync(join(hlsDir, 'media.m3u8'), 'utf8').replace(
          /^v(\d+)\.ts$/gm,
          '/strict/stream/opaque_$1'
        );
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(raw);
        return;
      }
      if (/^\/strict\/stream\/opaque_\d+$/.test(pathname) && HAVE_FFMPEG) {
        const ua = String(req.headers['user-agent'] ?? '');
        if (/lavf/i.test(ua) || req.headers.range || req.headers['icy-metadata']) {
          res.writeHead(403).end('Forbidden');
          return;
        }
        const idx = pathname.slice('/strict/stream/opaque_'.length);
        res
          .writeHead(200, { 'content-type': 'text/vnd.trolltech.linguist;charset=utf-8' })
          .end(readFileSync(join(hlsDir, `v${idx}.ts`)));
        return;
      }
      const segMatch = /^\/video\/(v\d+\.ts)$/.exec(pathname);
      if (segMatch && HAVE_FFMPEG) {
        const body = readFileSync(join(hlsDir, segMatch[1]));
        res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(body.length) }).end(body);
        return;
      }
      if (pathname === '/audio.mp4' && HAVE_FFMPEG) {
        const range = String(req.headers.range ?? '');
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (!m) {
          res.writeHead(200, { 'accept-ranges': 'bytes', 'content-length': String(audioPadded.length) }).end(audioPadded);
          return;
        }
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), audioPadded.length - 1) : audioPadded.length - 1;
        res.writeHead(206, {
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${audioPadded.length}`,
          'content-length': String(end - start + 1),
        }).end(audioPadded.subarray(start, end + 1));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  it('rejects DRM-encrypted and live HLS playlists', async () => {
    await assert.rejects(
      extractHlsVideoIndex(`${baseUrl}/drm.m3u8`),
      /DRM/i
    );
    await assert.rejects(
      extractHlsVideoIndex(`${baseUrl}/live.m3u8`),
      /#EXT-X-ENDLIST/
    );
  });

  it('preserves active MAP and KEY headers when building a seek window playlist', () => {
    const playlist = buildHlsVideoWindowPlaylist(
      [
        {
          index: 0,
          start: 0,
          end: 5,
          duration: 5,
          url: 'https://cdn.example/s0.m4s',
          mapLine: '#EXT-X-MAP:URI="https://cdn.example/init.mp4"',
          keyLine: '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/k.key"',
        },
        {
          index: 1,
          start: 5,
          end: 10,
          duration: 5,
          url: 'https://cdn.example/s1.m4s',
          mapLine: '#EXT-X-MAP:URI="https://cdn.example/init.mp4"',
          keyLine: '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/k.key"',
        },
      ],
      1,
      1
    );
    assert.match(playlist, /#EXT-X-VERSION:7/);
    assert.match(playlist, /#EXT-X-MEDIA-SEQUENCE:1/);
    assert.match(playlist, /#EXT-X-MAP:URI="https:\/\/cdn\.example\/init\.mp4"/);
    assert.match(playlist, /#EXT-X-KEY:METHOD=AES-128,URI="https:\/\/cdn\.example\/k\.key"/);
    assert.match(playlist, /https:\/\/cdn\.example\/s1\.m4s/);
    assert.doesNotMatch(playlist, /s0\.m4s/);
  });

  it('indexes a master HLS video playlist and seeks directly to segment 2 without fetching earlier segments', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    requestedPaths.length = 0;
    const cacheRoot = join(rootDir, 'cache');
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/master.m3u8`,
      audioUrl: `${baseUrl}/audio.mp4`,
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: true,
      backgroundSeconds: 15,
      deferBackground: true,
    });
    try {
      assert.equal(session.segments.length, 4);
      assert.match(session.playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
      assert.match(session.playlist, /#EXT-X-ENDLIST/);

      // Seek directly to segment 2 (10s..15s) without ever touching segment 0 or 1.
      const seg2 = await session.getSegment(2);
      assert.equal(seg2.index, 2);
      assert.ok(seg2.size > 0);
      assert.equal(
        requestedPaths.includes('/video/v0.ts'),
        false,
        'seek to seg 2 must not fetch v0.ts'
      );
      assert.equal(
        requestedPaths.includes('/video/v1.ts'),
        false,
        'seek to seg 2 must not fetch v1.ts'
      );
      assert.equal(requestedPaths.includes('/video/v2.ts'), true);

      // Verify muxed output has both video (keyframe start) and audio tracks.
      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-print_format', 'json', '-show_streams', seg2.file],
          { encoding: 'utf8' }
        )
      ) as { streams: { codec_type: string }[] };
      assert.equal(probe.streams.filter((s) => s.codec_type === 'video').length, 1);
      assert.equal(probe.streams.filter((s) => s.codec_type === 'audio').length, 1);

      // Also verify segment 3 from the same background worker.
      const seg3 = await session.getSegment(3);
      assert.equal(seg3.index, 3);
      assert.ok(seg3.size > 0);
    } finally {
      await session.close();
    }
  });

  it('proxies extensionless HLS segments that reject Lavf/Range/Icy-MetaData during probe and playback', async (t) => {
    if (!HAVE_FFMPEG) {
      t.skip('ffmpeg/ffprobe not available');
      return;
    }
    const index = await extractHlsVideoIndex(`${baseUrl}/strict/media.m3u8`);
    assert.equal(index.segments.length, 4);

    // 1) Probe via 1-segment loopback proxy succeeds without hitting 403 or allowed_extensions errors.
    const probed = await withHlsVideoProxy(index.segments, {}, (proxy) =>
      probeMediaInfo('ffprobe', proxy.windowUrl(0, 0), undefined, undefined, true)
    );
    assert.ok(probed);
    assert.equal(
      probed.tracks.find((tr) => tr.type === 'video')?.height,
      180
    );

    // 2) Full follow-seek HLS session muxes cleanly through the loopback proxy.
    const cacheRoot = join(rootDir, 'cache-strict');
    const session = await createHlsSession({
      videoUrl: `${baseUrl}/strict/media.m3u8`,
      audioUrl: `${baseUrl}/audio.mp4`,
      cacheRoot,
      cacheMaxBytes: 64 * 1024 * 1024,
      background: true,
      backgroundSeconds: 15,
      deferBackground: true,
    });
    try {
      const seg0 = await session.getSegment(0);
      assert.ok(seg0.size > 0);
      const seg2 = await session.getSegment(2);
      assert.ok(seg2.size > 0);
    } finally {
      await session.close();
    }
  });

  it('rejects non-HTTP URIs and playlists exceeding the segment limit', async () => {
    await assert.rejects(
      extractHlsVideoIndex(`${baseUrl}/file-seg.m3u8`),
      /http\(s\)/i
    );
    await assert.rejects(
      extractHlsVideoIndex(`${baseUrl}/file-key.m3u8`),
      /http\(s\)/i
    );
    await assert.rejects(
      extractHlsVideoIndex(`${baseUrl}/file-map.m3u8`),
      /http\(s\)/i
    );
    await assert.rejects(
      extractHlsVideoIndex(`${baseUrl}/huge.m3u8`),
      /exceeds 20000 segments/i
    );
  });

  it('strips sensitive headers on cross-origin proxy fetches while keeping same-origin headers', async () => {
    const seen = new Map<string, Record<string, string | string[] | undefined>>();
    const makeOrigin = async (label: string) => {
      const srv = createServer((req, res) => {
        seen.set(label, req.headers);
        res.writeHead(200, { 'content-type': 'video/mp2t' }).end('ok');
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const { port } = srv.address() as AddressInfo;
      return { srv, url: `http://127.0.0.1:${port}/seg.ts`, origin: `http://127.0.0.1:${port}` };
    };
    const same = await makeOrigin('same');
    const other = await makeOrigin('other');
    try {
      await withHlsVideoProxy(
        [
          { index: 0, start: 0, end: 5, duration: 5, url: same.url },
          { index: 1, start: 5, end: 10, duration: 5, url: other.url },
        ],
        {
          Authorization: 'Bearer secret-token',
          Cookie: 'sid=secret-cookie',
          'Proxy-Authorization': 'Basic c2VjcmV0',
          'X-Keep': 'yes',
        },
        async (proxy) => {
          const playlist = proxy.buildWindowPlaylist(0, 1);
          const uris = playlist.split('\n').filter((line) => line.startsWith('http://'));
          assert.equal(uris.length, 2);
          const [r0, r1] = await Promise.all([fetch(uris[0]!), fetch(uris[1]!)]);
          assert.equal(r0.status, 200);
          assert.equal(r1.status, 200);
        },
        { playlistOrigin: same.origin }
      );
      assert.equal(seen.get('same')?.authorization, 'Bearer secret-token');
      assert.equal(seen.get('same')?.cookie, 'sid=secret-cookie');
      assert.equal(seen.get('same')?.['proxy-authorization'], 'Basic c2VjcmV0');
      assert.equal(seen.get('same')?.['x-keep'], 'yes');

      assert.equal(seen.get('other')?.authorization, undefined);
      assert.equal(seen.get('other')?.cookie, undefined);
      assert.equal(seen.get('other')?.['proxy-authorization'], undefined);
      assert.equal(seen.get('other')?.['x-keep'], 'yes');
    } finally {
      same.srv.closeAllConnections();
      other.srv.closeAllConnections();
      await Promise.all([
        new Promise<void>((r) => same.srv.close(() => r())),
        new Promise<void>((r) => other.srv.close(() => r())),
      ]);
    }
  });
});
