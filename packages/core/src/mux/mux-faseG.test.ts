import { beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { muxProbe, resetMuxProbeState, selectMuxPairAsync } from './index.js';
import type { ParsedStream } from '../db/schemas.js';
import type { MediaInfoRecord } from '../media-info/record.js';
import { logRingBuffer } from '../logging/ring-buffer.js';
import { setLogLevel } from '../logging/logger.js';

function stream(
  url: string,
  resolution: string,
  durationSec: number,
  portuguese = false
): ParsedStream {
  return {
    id: url,
    type: 'http',
    url,
    filename: `Movie.${resolution}.mkv`,
    duration: durationSec * 1000,
    addon: {
      name: 'Test',
      preset: { id: 'test', type: 'test', options: {} },
    },
    parsedFile: {
      audioChannels: ['2.0'],
      visualTags: [],
      audioTags: [],
      languages: [portuguese ? 'Portuguese' : 'English'],
      resolution,
      audioTracks: portuguese ? [{ lang: 'por', channels: '2.0' }] : [],
    },
  } as unknown as ParsedStream;
}

function record(
  video: boolean,
  duration: number,
  audios: (string | undefined)[] = []
): MediaInfoRecord {
  const tracks: MediaInfoRecord['tracks'] = [];
  if (video) tracks.push({ type: 'video', index: 0, width: 3840, height: 2160 });
  audios.forEach((language, index) => {
    tracks.push({
      type: 'audio',
      index: video ? index + 1 : index,
      language,
      codec: 'aac',
      channels: 2,
    });
  });
  return { chapters: false, duration, tracks } as MediaInfoRecord;
}

function mockProbes(
  t: TestContext,
  mediaFor: (url: string, signal: AbortSignal) => MediaInfoRecord | undefined,
  hangOpenUrl?: string
) {
  t.mock.method(muxProbe, 'open', async (url: string, signal: AbortSignal) => {
    if (hangOpenUrl && url === hangOpenUrl) {
      await new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('open was not aborted by the 5s clock')),
          12_000
        );
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason ?? new Error('aborted'));
          },
          { once: true }
        );
      });
    }
    return {
      file: {
        size: 32 * 1024 * 1024,
        hlsUrl: url,
        open: async () => Readable.from([]),
      },
      sequential: false,
    };
  });
  t.mock.method(
    muxProbe,
    'mediaInfo',
    async (_path: string, url: string, signal: AbortSignal) =>
      mediaFor(url, signal)
  );
}

function diagnostics(t: TestContext) {
  setLogLevel('info');
  const lines: Record<string, unknown>[] = [];
  const onLine = ({ line }: { line: string }) => {
    if (line.includes('selectMuxPairAsync: diagnostics')) {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    }
  };
  logRingBuffer.bus.on('line', onLine);
  t.after(() => {
    logRingBuffer.bus.removeListener('line', onLine);
    setLogLevel('error');
  });
  return lines;
}

beforeEach(() => resetMuxProbeState());

describe('Stream Merge Fase G — timeouts e fallback same-res', () => {
  it('aborta um open pendurado em ~5s em vez de esperar 60s', async (t) => {
    const slow = stream('https://slow.faseg.test/movie.2160p.mkv', '2160p', 100);
    const audio = stream(
      'https://pt.faseg.test/audio.mkv',
      '360p',
      100,
      true
    );
    mockProbes(t, (url) => {
      if (url === slow.url) return record(true, 100);
      return record(false, 100, ['por']);
    }, slow.url);
    const lines = diagnostics(t);
    const started = Date.now();
    const pair = await selectMuxPairAsync([slow, audio], {
      language: 'Portuguese',
    });
    const elapsed = Date.now() - started;

    assert.equal(pair, null);
    // 9s era o corte; sob carga da suíte completa o mesmo fluxo chega a ~9,2s,
    // então 10s mantém a prova (aborta em ~5s, longe dos 60s) sem flake.
    assert.ok(elapsed < 10_000, `select levou ${elapsed}ms (esperado <10000)`);
    const candidates = (lines.at(-1)?.candidates ?? []) as Array<{
      role: string;
      status: string;
    }>;
    assert.ok(
      candidates.some(
        (candidate) =>
          candidate.role === 'video' && candidate.status === 'open_timeout'
      ),
      `open_timeout ausente: ${JSON.stringify(candidates)}`
    );
  });

  it('avança para um candidato rápido quando o primeiro abre devagar', async (t) => {
    const slow = stream('https://slow2.faseg.test/movie.2160p.mkv', '2160p', 100);
    const fast = stream('https://fast.faseg.test/movie.2160p.mkv', '2160p', 100);
    const audio = stream(
      'https://pt2.faseg.test/audio.mkv',
      '360p',
      100,
      true
    );
    mockProbes(t, (url) => {
      if (url === audio.url) return record(false, 100, ['por']);
      return record(true, 100);
    }, slow.url);

    const started = Date.now();
    const pair = await selectMuxPairAsync([slow, fast, audio], {
      language: 'Portuguese',
    });
    const elapsed = Date.now() - started;

    assert.ok(pair);
    assert.equal(pair.video, fast);
    assert.ok(elapsed < 9_000, `select levou ${elapsed}ms (esperado <9000)`);
  });

  it('troca o vídeo por outro de mesma resolução quando só ele casa a duração do áudio', async (t) => {
    const bad = stream('https://bad.faseg.test/movie.2160p.mkv', '2160p', 100);
    const good = stream('https://good.faseg.test/movie.2160p.mkv', '2160p', 300);
    const audio = stream(
      'https://pt3.faseg.test/audio.mkv',
      '360p',
      300,
      true
    );
    mockProbes(t, (url) => {
      if (url === bad.url) return record(true, 100);
      if (url === good.url) return record(true, 300.74);
      return record(false, 300.74, ['por']);
    });
    const lines = diagnostics(t);

    const pair = await selectMuxPairAsync([bad, good, audio], {
      language: 'Portuguese',
    });

    assert.ok(pair, 'esperava par após trocar o vídeo');
    assert.equal(pair.video, good);
    assert.equal(pair.audio, audio);
    const logs = (lines.at(-1)?.candidates ?? []) as Array<{
      role: string;
      status: string;
    }>;
    assert.ok(Array.isArray(logs));
  });

  it('não inventa par quando nenhum vídeo same-res casa a duração', async (t) => {
    const bad = stream('https://onlybad.faseg.test/movie.2160p.mkv', '2160p', 100);
    const audio = stream(
      'https://pt4.faseg.test/audio.mkv',
      '360p',
      300,
      true
    );
    mockProbes(t, (url) => {
      if (url === bad.url) return record(true, 100);
      return record(false, 300, ['por']);
    });

    const pair = await selectMuxPairAsync([bad, audio], {
      language: 'Portuguese',
    });

    assert.equal(pair, null);
  });
});
