import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  getGlobalDispatcher,
  Headers,
  MockAgent,
  setGlobalDispatcher,
} from 'undici';
import { settingsStore } from '../../config/index.js';
import { SettingsRepository } from '../../db/repositories/settings.js';
import {
  makeRequest,
  parseRetryAfter,
  RateLimitedError,
  cooldownKey,
} from './index.js';

describe('parseRetryAfter', () => {
  test('parses delay-seconds', () => {
    assert.equal(parseRetryAfter('120'), 120);
  });

  test('parses an HTTP-date', (t) => {
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
    t.after(() => mock.timers.reset());
    const future = new Date(Date.UTC(2026, 0, 1, 0, 1));
    assert.equal(parseRetryAfter(future.toUTCString()), 60);
  });

  test('returns undefined for missing or invalid values', () => {
    assert.equal(parseRetryAfter(null), undefined);
    assert.equal(parseRetryAfter(''), undefined);
    assert.equal(parseRetryAfter('not a date'), undefined);
  });

  test('rejects non-standard delay-seconds values', () => {
    assert.equal(parseRetryAfter('1e6'), undefined);
    assert.equal(parseRetryAfter('0x10'), undefined);
    assert.equal(parseRetryAfter('1.5'), undefined);
    assert.equal(parseRetryAfter('-1'), undefined);
    assert.equal(parseRetryAfter('+1'), undefined);
  });
});

describe('RateLimitedError', () => {
  test('formats a human-readable retry-after duration', () => {
    const error = new RateLimitedError(90);
    assert.equal(error.name, 'RateLimitedError');
    assert.equal(error.message, 'Too Many Requests (retry after 1m 30s)');
  });
});

describe('cooldownKey', () => {
  const key = (url: string, headers: Record<string, string> = {}) =>
    cooldownKey(new URL(url), new Headers(headers), '').key;

  test('shares the key across paths and searches with the same API key', () => {
    assert.equal(
      key('https://indexer.test/api?t=search&q=a&apikey=one'),
      key('https://indexer.test/getnzb?id=b&apikey=one')
    );
  });

  test('separates different API keys in query, header and userinfo', () => {
    assert.notEqual(
      key('https://indexer.test/api?apikey=one'),
      key('https://indexer.test/api?apikey=two')
    );
    assert.notEqual(
      key('https://indexer.test/api', { 'X-Api-Key': 'one' }),
      key('https://indexer.test/api', { 'X-Api-Key': 'two' })
    );
    assert.notEqual(
      key('https://one:pass@indexer.test/api'),
      key('https://two:pass@indexer.test/api')
    );
  });

  test('treats userinfo like the Authorization header it becomes', () => {
    assert.equal(
      key('https://user:pass@indexer.test/api'),
      key('https://indexer.test/api', {
        Authorization: `Basic ${Buffer.from('user:pass').toString('base64')}`,
      })
    );
  });

  test('separates forwarded client IPs', () => {
    assert.notEqual(
      key('https://addon.test/stream', { 'X-Forwarded-For': '1.1.1.1' }),
      key('https://addon.test/stream', { 'X-Forwarded-For': '2.2.2.2' })
    );
  });

  test('separates egresses', () => {
    const url = new URL('https://indexer.test/api');
    assert.notEqual(
      cooldownKey(url, new Headers(), '0').key,
      cooldownKey(url, new Headers(), '1').key
    );
  });
});

describe('makeRequest', () => {
  test('skips the network while an endpoint is cooling down', async (t) => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const agent = new MockAgent();
    agent.disableNetConnect();
    const previous = getGlobalDispatcher();
    setGlobalDispatcher(agent);
    t.after(() => setGlobalDispatcher(previous));
    let hits = 0;
    agent
      .get('https://indexer.test')
      .intercept({ path: '/api?apikey=one' })
      .reply(() => {
        hits++;
        return {
          statusCode: 429,
          responseOptions: { headers: { 'Retry-After': '60' } },
        };
      })
      .persist();

    const response = await makeRequest('https://indexer.test/api?apikey=one', {
      timeout: 1000,
    });
    assert.equal(response.status, 429);
    await assert.rejects(
      makeRequest('https://indexer.test/api?apikey=one', { timeout: 1000 }),
      RateLimitedError
    );
    assert.equal(hits, 1);
  });

  test('reports the final URL and preserves headers on same-origin redirects', async (t) => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const agent = new MockAgent();
    agent.disableNetConnect();
    const previous = getGlobalDispatcher();
    setGlobalDispatcher(agent);
    t.after(() => setGlobalDispatcher(previous));
    const origin = agent.get('https://redirect.test');
    origin
      .intercept({ path: '/start', method: 'GET' })
      .reply(302, '', { headers: { location: '/final' } });
    origin.intercept({
      path: '/final',
      method: 'GET',
      headers: {
        authorization: 'Bearer f43-secret',
        cookie: 'session=f43-secret',
      },
    }).reply(200, 'ok');

    const response = await makeRequest('https://redirect.test/start', {
      timeout: 1000,
      headers: {
        authorization: 'Bearer f43-secret',
        cookie: 'session=f43-secret',
      },
    });
    assert.equal(response.url, 'https://redirect.test/final');
    assert.equal(await response.text(), 'ok');
  });

  test('reports the final URL and strips sensitive headers cross-origin', async (t) => {
    mock.method(SettingsRepository, 'getAll', async () => []);
    mock.method(SettingsRepository, 'getVersion', async () => 0);
    await settingsStore.initialise();
    const agent = new MockAgent();
    agent.disableNetConnect();
    const previous = getGlobalDispatcher();
    setGlobalDispatcher(agent);
    t.after(() => setGlobalDispatcher(previous));
    agent
      .get('https://redirect.test')
      .intercept({ path: '/start', method: 'GET' })
      .reply(302, '', {
        headers: { location: 'https://cdn.test/final' },
      });
    let sentHeaders = '';
    agent
      .get('https://cdn.test')
      .intercept({ path: '/final', method: 'GET' })
      .reply((opts) => {
        sentHeaders = JSON.stringify(opts.headers);
        return { statusCode: 200, data: 'ok' };
      });

    const response = await makeRequest('https://redirect.test/start', {
      timeout: 1000,
      headers: {
        authorization: 'Bearer f43-secret',
        cookie: 'session=f43-secret',
        'x-safe': 'kept',
      },
    });
    assert.equal(response.url, 'https://cdn.test/final');
    assert.equal(await response.text(), 'ok');
    assert.match(sentHeaders, /x-safe/);
    assert.doesNotMatch(sentHeaders, /authorization|cookie|f43-secret/i);
  });
});
