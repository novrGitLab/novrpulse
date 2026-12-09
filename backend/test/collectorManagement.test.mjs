import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request } from 'node:http';
import router from '../src/routes/collectorRoutes.js';
import { config } from '../src/config/env.js';

test('management routes require admin and return credential metadata without secrets', async () => {
  const previous = config.novrpulse.collection;
  const previousFetch = globalThis.fetch;
  config.novrpulse.collection = { ...previous, entitySources: true, baseUrl: 'http://localhost:4100', consumerId: 'pulse', keyId: 'test', apiKey: 'MANAGEMENT_TEST_SECRET' };
  process.env.MANAGEMENT_TEST_SECRET = 'caller-test-key';
  let calls = 0, forwarded;
  globalThis.fetch = async (_url, options) => {
    calls += 1;
    forwarded = JSON.parse(options.body);
    return { ok: true, status: 201, text: async () => JSON.stringify({ credential: {
      id: '11111111-1111-4111-8111-111111111111', name: 'Provider', secretConfigured: true,
      secret: forwarded.secret, ciphertext: 'private',
    } }) };
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { role: req.headers['x-test-role'] }; next(); });
  app.use(router);
  app.use((error, _req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const post = (role, body) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.address().port, path: '/provider-credentials', method: 'POST', headers: {
      'content-type': 'application/json', 'x-test-role': role,
    } }, (res) => {
      let data = ''; res.on('data', (part) => { data += part; });
      res.on('end', () => resolve({ status: res.statusCode, text: data }));
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  try {
    const body = { name: 'Provider', authType: 'bearer', allowedOrigin: 'https://provider.example', secret: 'literal-secret' };
    assert.equal((await post('SENDER', body)).status, 403);
    assert.equal(calls, 0);
    const created = await post('ADMIN', body);
    assert.equal(created.status, 201);
    assert.equal(forwarded.secret, body.secret);
    assert.ok(!created.text.includes('literal-secret'));
    assert.ok(!created.text.includes('ciphertext'));
    const invalid = await post('ADMIN', { ...body, secret: 'private invalid secret' });
    assert.equal(invalid.status, 400);
    assert.ok(!invalid.text.includes('private invalid secret'));
    assert.equal(calls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    config.novrpulse.collection = previous;
    globalThis.fetch = previousFetch;
    delete process.env.MANAGEMENT_TEST_SECRET;
  }
});
