import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  getProbeCircuitSnapshot,
  resetProbeCircuits,
  selectMuxPairAsync,
  type ParsedStream,
} from '@aiostreams/core';
import aiomuxDashboard from './api/dashboard/aiomux.js';

function rawStatus(
  port: number,
  requestPath: string,
  method = 'DELETE'
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: requestPath, method },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('dashboard /aiomux routes', () => {
  it('returns sanitized diagnostics snapshot, resets circuits, and deletes sync-offset entries', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aiomux-dash-'));
    const prevCacheDir = process.env.MUX_HLS_CACHE_DIR;
    process.env.MUX_HLS_CACHE_DIR = dir;
    writeFileSync(
      path.join(dir, 'sync-offsets.json'),
      JSON.stringify([
        [
          'release-key-1',
          {
            offsetSec: 0.42,
            updatedAt: Date.now(),
            state: 'ok',
            syncVersion: 3,
          },
        ],
      ])
    );

    const app = express();
    app.use(express.json());
    app.use('/dashboard/aiomux', aiomuxDashboard);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/dashboard/aiomux`;

      const snapRes = await fetch(base);
      assert.equal(snapRes.status, 200);
      const snapBody = (await snapRes.json()) as {
        success: boolean;
        data: {
          sessions: unknown[];
          circuits: unknown[];
          syncOffsets: Array<{ key: string; offsetSec: number }>;
          recentSelections: unknown[];
        };
      };
      assert.equal(snapBody.success, true);
      assert.ok(Array.isArray(snapBody.data.sessions));
      assert.ok(Array.isArray(snapBody.data.circuits));
      assert.ok(Array.isArray(snapBody.data.recentSelections));
      assert.equal(snapBody.data.syncOffsets.length, 1);
      assert.equal(snapBody.data.syncOffsets[0]?.key, 'release-key-1');
      assert.equal(snapBody.data.syncOffsets[0]?.offsetSec, 0.42);
      assert.deepEqual(snapBody.data.circuits, getProbeCircuitSnapshot());

      const resetRes = await fetch(`${base}/circuits/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(resetRes.status, 200);
      const resetBody = (await resetRes.json()) as {
        success: boolean;
        data: { cleared: number };
      };
      assert.equal(resetBody.success, true);
      assert.equal(resetBody.data.cleared, resetProbeCircuits());

      const delRes = await fetch(`${base}/sync-offsets/release-key-1`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const delMissing = await fetch(`${base}/sync-offsets/release-key-1`, {
        method: 'DELETE',
      });
      assert.equal(delMissing.status, 404);
    } finally {
      server.close();
      if (prevCacheDir === undefined) delete process.env.MUX_HLS_CACHE_DIR;
      else process.env.MUX_HLS_CACHE_DIR = prevCacheDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects invalid sync-offset keys without touching cached entries', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aiomux-dash-keys-'));
    const prevCacheDir = process.env.MUX_HLS_CACHE_DIR;
    process.env.MUX_HLS_CACHE_DIR = dir;
    writeFileSync(
      path.join(dir, 'sync-offsets.json'),
      JSON.stringify([
        [
          'release-key-1',
          {
            offsetSec: 0.42,
            updatedAt: Date.now(),
            state: 'ok',
            syncVersion: 3,
          },
        ],
      ])
    );

    const app = express();
    app.use(express.json());
    app.use('/dashboard/aiomux', aiomuxDashboard);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/dashboard/aiomux`;
      const invalidKeys = [
        '.',
        '..',
        '%2e%2e',
        '%2F',
        'a%2Fb',
        '..%2Fsecret',
        'foo%5Cbar',
        'bad%00key',
        'a'.repeat(513),
      ];
      for (const keyPath of invalidKeys) {
        const status = await rawStatus(
          port,
          `/dashboard/aiomux/sync-offsets/${keyPath}`
        );
        assert.equal(status, 400, `expected 400 for ${keyPath}`);
      }

      const stillThere = await fetch(`${base}/sync-offsets/release-key-1`, {
        method: 'DELETE',
      });
      assert.equal(stillThere.status, 200);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevCacheDir === undefined) delete process.env.MUX_HLS_CACHE_DIR;
      else process.env.MUX_HLS_CACHE_DIR = prevCacheDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps recent selection diagnostics sanitized even with sensitive logging enabled', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aiomux-dash-diag-'));
    const prevCacheDir = process.env.MUX_HLS_CACHE_DIR;
    const prevSensitive = process.env.LOG_SENSITIVE_INFO;
    process.env.MUX_HLS_CACHE_DIR = dir;
    process.env.LOG_SENSITIVE_INFO = '1';

    const secrets = {
      query: 'query-secret-9f8e7d6c5b4a',
      filename: 'filename-secret-a1b2c3d4e5f6',
      addon: 'addon-secret-0a1b2c3d4e5f',
      preset: 'preset-secret-9z8y7x6w5v4u',
      instance: 'instance-secret-1q2w3e4r5t6y',
      cookie: 'cookie-secret-7u8i9o0p1a2s',
      auth: 'auth-secret-3d4f5g6h7j8k',
      quality: 'quality-secret-2s3d4f5g6h7j',
      urlPath: 'opaque-token-path-abcdef123456',
    };
    const basicAuth = Buffer.from('user-name-here:pass-sup3r-s3cret').toString(
      'base64'
    );
    const mediaServer = createServer((_req, res) => {
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      mediaServer.listen(0, '127.0.0.1', resolve)
    );
    const { port: mediaPort } = mediaServer.address() as AddressInfo;
    const app = express();
    app.use(express.json());
    app.use('/dashboard/aiomux', aiomuxDashboard);
    const dashboardServer = app.listen(0, '127.0.0.1');
    try {
      const sensitiveVideo = {
        id: 'sensitive-video',
        type: 'http',
        url: `http://127.0.0.1:${mediaPort}/${secrets.urlPath}/video.mkv?token=${secrets.query}`,
        filename: `DashLeakProbe.1080p.mkv?token=${secrets.filename} Authorization: Bearer ${secrets.auth} Cookie: session=${secrets.cookie}`,
        requestHeaders: { authorization: `Basic ${basicAuth}` },
        addon: {
          instanceId: `instance Authorization: Bearer ${secrets.instance}`,
          preset: {
            id: `preset token=${secrets.preset}`,
            type: 'test',
            options: {},
          },
          manifestUrl: 'https://addon.example/manifest.json',
          enabled: true,
          name: `Addon https://addon.example/manifest?token=${secrets.addon}`,
          timeout: 30,
        },
        parsedFile: {
          audioChannels: ['2.0'],
          visualTags: [],
          audioTags: [],
          languages: ['English'],
          resolution: '1080p',
          quality: `WEB-DL token=${secrets.quality}`,
        },
      } as unknown as ParsedStream;
      assert.equal(
        await selectMuxPairAsync([sensitiveVideo], { timeoutMs: 5_000 }),
        null
      );

      await new Promise<void>((resolve) =>
        dashboardServer.once('listening', resolve)
      );
      const { port: dashPort } = dashboardServer.address() as AddressInfo;
      const response = await fetch(
        `http://127.0.0.1:${dashPort}/dashboard/aiomux`
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        success: boolean;
        data: {
          recentSelections: Array<{
            outcome: string;
            candidates: Array<Record<string, unknown>>;
          }>;
        };
      };
      assert.equal(body.success, true);
      const serialized = JSON.stringify(body);
      for (const secret of [...Object.values(secrets), basicAuth]) {
        assert.ok(!serialized.includes(secret), `leaked ${secret}`);
      }
      const entry = body.data.recentSelections.find((item) =>
        item.candidates.some(
          (candidate) =>
            typeof candidate.filename === 'string' &&
            candidate.filename.startsWith('DashLeakProbe.1080p')
        )
      );
      assert.ok(entry, 'sensitive selection diagnostics recorded');
      const row = entry.candidates.find(
        (candidate) =>
          typeof candidate.filename === 'string' &&
          candidate.filename.startsWith('DashLeakProbe.1080p')
      )!;
      assert.equal(row.host, '127.0.0.1');
      assert.equal(row.path, '/[redacted]/video.mkv');
      assert.equal(
        row.filename,
        'DashLeakProbe.1080p.mkv?token=[redacted] Authorization: [redacted]'
      );
      assert.equal('headers' in row, false);
    } finally {
      dashboardServer.closeAllConnections?.();
      await new Promise<void>((resolve) =>
        dashboardServer.close(() => resolve())
      );
      mediaServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
      if (prevCacheDir === undefined) delete process.env.MUX_HLS_CACHE_DIR;
      else process.env.MUX_HLS_CACHE_DIR = prevCacheDir;
      if (prevSensitive === undefined) delete process.env.LOG_SENSITIVE_INFO;
      else process.env.LOG_SENSITIVE_INFO = prevSensitive;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
