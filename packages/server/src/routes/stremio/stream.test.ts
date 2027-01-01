import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AIOStreams as AIOStreamsInstance,
  AIOStreamsResponse,
  ParsedStream,
  UserData,
} from '@aiostreams/core';

process.env.NODE_ENV ??= 'test';
process.env.SECRET_KEY ??= '0'.repeat(64);
process.env.BASE_URL = 'http://localhost:3000';
process.env.LOG_LEVEL ??= 'error';

let root: string;

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'stremio-stream-route-test-'));
  const { initDb, initialiseConfig } = await import('@aiostreams/core');
  await initDb(`sqlite://${join(root, 'db.sqlite')}`);
  await initialiseConfig();
});

after(async () => {
  const { closeDb } = await import('@aiostreams/core');
  await closeDb();
  rmSync(root, { recursive: true, force: true });
});

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

it('refreshes Stremio donor streams on click without nested Stream Merge work', async (t) => {
  const { AIOStreams, StremioTransformer, muxRegistry } =
    await import('@aiostreams/core');
  const { default: streamRouter } = await import('./stream.js');
  const refreshedStreams = [{ id: 'fresh' }] as unknown as ParsedStream[];
  const calls: {
    id: string;
    type: string;
    preCaching?: boolean;
    refreshStreams?: () => Promise<ParsedStream[]>;
  }[] = [];
  const donorCalls: { id: string; type: string }[] = [];
  let hiddenDonorLookups = 0;

  t.mock.method(
    AIOStreams.prototype,
    'initialise',
    async function (this: AIOStreamsInstance) {
      return this;
    }
  );
  t.mock.method(AIOStreams.prototype, 'shouldStopAutoPlay', async () => false);
  t.mock.method(
    AIOStreams.prototype,
    'getHiddenMergeDonors',
    () => {
      hiddenDonorLookups += 1;
      return [];
    }
  );
  t.mock.method(
    AIOStreams.prototype,
    'getMergeDonorStreams',
    async (id: string, type: string) => {
      donorCalls.push({ id, type });
      return refreshedStreams;
    }
  );
  t.mock.method(
    AIOStreams.prototype,
    'getStreams',
    async (
      id: string,
      type: string,
      preCaching?: boolean,
      refreshStreams?: () => Promise<ParsedStream[]>
    ) => {
      calls.push({ id, type, preCaching, refreshStreams });
      return {
        success: true,
        data: {
          streams: [],
          statistics: [],
        },
        errors: [],
      } as AIOStreamsResponse<{ streams: ParsedStream[]; statistics: [] }>;
    }
  );
  t.mock.method(
    AIOStreams.prototype,
    'getStreamContext',
    () =>
      ({ toFormatterContext: () => ({}) }) as unknown as ReturnType<
        AIOStreamsInstance['getStreamContext']
      >
  );
  t.mock.method(StremioTransformer.prototype, 'transformStreams', async () => ({
    streams: [],
  }));

  const app = express();
  app.use((req, _res, next) => {
    req.userData = {
      uuid: 'test-user',
      encryptedPassword: 'test-password',
    } as UserData;
    req.requestIp = '127.0.0.1';
    next();
  });
  app.use(streamRouter);
  const server = createServer(app);

  try {
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const { port } = server.address() as AddressInfo;
    const response = await fetch(
      `http://127.0.0.1:${port}/movie/tt1234567.json`
    );
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, 'tt1234567');
    assert.equal(calls[0].type, 'movie');
    assert.ok(calls[0].refreshStreams);

    const clickRefresh = calls[0].refreshStreams;
    const sessionId = muxRegistry.createPending(async () => {
      assert.deepStrictEqual(await clickRefresh(), refreshedStreams);
      return null;
    });
    assert.equal(donorCalls.length, 0);
    assert.equal(await muxRegistry.resolve(sessionId), null);
    assert.deepEqual(donorCalls, [{ id: 'tt1234567', type: 'movie' }]);
    // The refresh path must not recurse into the full streams pipeline.
    assert.equal(calls.length, 1);
    assert.equal(hiddenDonorLookups, 0);

    assert.equal(await muxRegistry.resolve(sessionId), null);
    assert.equal(calls.length, 1);
    assert.equal(donorCalls.length, 2);
  } finally {
    await close(server);
  }
});
