import { it } from 'node:test';
import assert from 'node:assert/strict';
import {
  logRingBuffer,
  setLogLevel,
  withLoopbackUrl,
} from '../index.js';

it('logs loopback reader failures without URLs or tokens', async (t) => {
  const previous = process.env.LOG_LEVEL;
  setLogLevel('warn');
  const lines: Record<string, unknown>[] = [];
  const onLine = ({ line }: { line: string }) => {
    if (line.includes('loopback reader failed')) {
      lines.push(JSON.parse(line) as Record<string, unknown>);
    }
  };
  logRingBuffer.bus.on('line', onLine);
  t.after(() => {
    logRingBuffer.bus.removeListener('line', onLine);
    setLogLevel(previous ?? 'error');
  });

  await withLoopbackUrl(
    {
      size: 1,
      open: async () => {
        throw new Error('sentinel-loopback-f43');
      },
    },
    async (url) => {
      const response = await fetch(url, {
        headers: {
          range: 'bytes=0-0',
          authorization: 'Bearer f43-secret',
        },
      });
      assert.equal(response.status, 502);
    }
  );

  const line = lines.at(-1);
  assert.ok(line);
  assert.equal(line.method, 'GET');
  assert.equal(line.range, true);
  assert.equal(line.sequential, false);
  assert.match(String(line.error), /sentinel-loopback-f43/);
  assert.doesNotMatch(JSON.stringify(line), /f43-secret|127\.0\.0\.1|\?token/);
});
