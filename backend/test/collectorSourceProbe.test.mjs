import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request } from 'node:http';
import router from '../src/routes/collectorRoutes.js';
import { config } from '../src/config/env.js';

// Probe proxy route + first-collection routes: the probe response is passed
// through as-is, actionable collector errors keep their status/message, and
// an unreachable collector becomes a plain-language 502 (never a bare
// "Collector request failed").
const probeResult = {
  verdict: 'USABLE (RSS)', adapterKey: 'rss-v1', technique: 'rss',
  endpointUrl: 'https://techcabal.com/feed', sampleCount: 24, newestItemAt: '2026-12-10T10:00:00.000Z',
  robots: { status: 'allowed', url: 'https://techcabal.com/robots.txt' }, licence: 'unknown',
  draft: {
    sourceCode: 'techcabal', name: 'TechCabal', endpointUrl: 'https://techcabal.com/feed',
    adapterKey: 'rss-v1', config: {}, metadata: { url: 'techcabal.com', licence: 'unknown' }, enabled: true,
  },
  draftValid: true, draftError: null, missing: null, candidates: [], fieldMap: null,
  trace: [{ step: 'fetch', url: 'https://techcabal.com/feed', status: 200, outcome: 'rss', detail: '24 items' }],
};

function setupApp(stubFetch) {
  const previous = config.novrpulse.collection;
  const previousFetch = globalThis.fetch;
  config.novrpulse.collection = { ...previous, entitySources: true, baseUrl: 'http://localhost:4100', consumerId: 'pulse', keyId: 'test', apiKey: 'PROBE_TEST_SECRET' };
  process.env.PROBE_TEST_SECRET = 'probe-test-secret';
  globalThis.fetch = stubFetch;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { role: req.headers['x-test-role'] }; next(); });
  app.use(router);
  app.use((error, _req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  const ready = new Promise((resolve) => server.once('listening', resolve));
  const call = (method, path, role, body) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.address().port, path, method, headers: {
      'content-type': 'application/json', 'x-test-role': role,
    } }, (res) => {
      let data = ''; res.on('data', (part) => { data += part; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const teardown = async () => {
    await new Promise((resolve) => server.close(resolve));
    config.novrpulse.collection = previous;
    globalThis.fetch = previousFetch;
    delete process.env.PROBE_TEST_SECRET;
  };
  return { ready, call, teardown };
}

test('probe proxies the request and passes the verdict through as-is', async () => {
  let calls = 0, forwarded;
  const { ready, call, teardown } = setupApp(async (url, options) => {
    calls += 1; forwarded = JSON.parse(options.body);
    assert.match(url, /\/v1\/sources\/probe$/);
    return { ok: true, status: 200, text: async () => JSON.stringify(probeResult) };
  });
  await ready;
  try {
    const denied = await call('POST', '/sources/probe', 'SENDER', { url: 'techcabal.com' });
    assert.equal(denied.status, 403);
    assert.equal(calls, 0);
    const res = await call('POST', '/sources/probe', 'ADMIN', { url: 'techcabal.com', name: 'TechCabal' });
    assert.equal(res.status, 200);
    assert.equal(calls, 1);
    assert.equal(forwarded.url, 'techcabal.com');
    assert.equal(forwarded.name, 'TechCabal');
    assert.deepEqual(res.body, probeResult);
  } finally { await teardown(); }
});

test('probe rejects invalid input before calling the collector', async () => {
  let calls = 0;
  const { ready, call, teardown } = setupApp(async () => {
    calls += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify(probeResult) };
  });
  await ready;
  try {
    assert.equal((await call('POST', '/sources/probe', 'ADMIN', {})).status, 400);
    assert.equal((await call('POST', '/sources/probe', 'ADMIN', { url: 'x', sourceCode: 'bad code!' })).status, 400);
    assert.equal((await call('POST', '/sources/probe', 'ADMIN', { url: 'x'.repeat(4001) })).status, 400);
    assert.equal(calls, 0);
  } finally { await teardown(); }
});

test('probe passes actionable collector errors through with their status and message', async () => {
  const { ready, call, teardown } = setupApp(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.url.includes('rate-limited')) return { ok: false, status: 429, headers: { get: () => null }, text: async () => JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Source probe limit exceeded (10/minute)' } }) };
    return { ok: false, status: 400, headers: { get: () => null }, text: async () => JSON.stringify({ error: { code: 'INVALID_URL', message: 'URL must use http(s) and be publicly reachable' } }) };
  });
  await ready;
  try {
    const limited = await call('POST', '/sources/probe', 'ADMIN', { url: 'https://rate-limited.example' });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'RATE_LIMITED');
    assert.match(limited.body.error.message, /10\/minute/);
    const invalid = await call('POST', '/sources/probe', 'ADMIN', { url: 'ftp://example.com/feed' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.code, 'INVALID_URL');
    assert.match(invalid.body.error.message, /http\(s\)/);
  } finally { await teardown(); }
});

test('probe transport failure becomes a plain-language 502, not a bare collector error', async () => {
  const { ready, call, teardown } = setupApp(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:4100'); });
  await ready;
  try {
    const res = await call('POST', '/sources/probe', 'ADMIN', { url: 'techcabal.com' });
    assert.equal(res.status, 502);
    assert.match(res.body.message, /collector/i);
    assert.ok(!res.body.message.includes('Collector request failed'));
  } finally { await teardown(); }
});

test('collections route starts a first-collection run and runs route reports its result', async () => {
  const calls = [];
  const { ready, call, teardown } = setupApp(async (url, options) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
    if (url.includes('/v1/collections')) return { ok: true, status: 202, text: async () => JSON.stringify({ runId: 'abc123XYZ', status: 'running' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ runId: 'abc123XYZ', status: 'complete', ranAt: '2026-12-10T10:01:00.000Z', ok: true, itemCount: 3, sources: [], expiresAt: null }) };
  });
  await ready;
  try {
    assert.equal((await call('POST', '/collections', 'SENDER', { sourceIds: ['techcabal'] })).status, 403);
    assert.equal((await call('POST', '/collections', 'ADMIN', { sourceIds: [] })).status, 400);
    const started = await call('POST', '/collections', 'ADMIN', { sourceIds: ['techcabal'] });
    assert.equal(started.status, 202);
    assert.equal(started.body.runId, 'abc123XYZ');
    assert.equal(started.body.status, 'running');
    assert.equal(calls.find((c) => c.url.includes('/v1/collections')).body.sourceIds[0], 'techcabal');
    const run = await call('GET', '/runs/abc123XYZ', 'ADMIN');
    assert.equal(run.status, 200);
    assert.equal(run.body.itemCount, 3);
    assert.equal(run.body.status, 'complete');
    assert.equal((await call('GET', '/runs/bad%20id!', 'ADMIN')).status, 400);
  } finally { await teardown(); }
});
