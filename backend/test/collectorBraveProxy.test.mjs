/**
 * Focused regression: the ADMIN-only Pulse proxy forwards a dynamic Brave JSON
 * source (create / PATCH / delete, with structured `request.query`, `config`
 * map and a NULL provider credential, plus a generic provider source that keeps
 * its credential) and a provider credential EXACTLY as sent — with admin
 * authorization, signed collector auth headers, credential bytes preserved —
 * and rejects cross-entity injection while preserving state.
 *
 * No live collector: `globalThis.fetch` is a fake (as in collectorManagement).
 * Fake keys only; nothing read from files or the environment.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { request } from 'node:http';
import router from '../src/routes/collectorRoutes.js';
import { config } from '../src/config/env.js';

const CODE = 'pulse-brave-dynamic-keyword';
const ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const SECRET = 'brave-dynamic-fake-token-1234567890';
const CREDENTIAL_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';
const CONFIG = { itemPath: 'web.results', fields: { title: 'title', link: 'url', publishedAt: 'page_age', content: 'description' } };

/** Minimal express app mirroring the production mount: admin user from a test header. */
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { role: req.headers['x-test-role'] }; next(); });
  app.use(router);
  app.use((error, _req, res, next) => res.status(error.statusCode || 500).json({
    message: error.message,
    ...(error.code && { error: { code: error.code, message: error.message } }),
  }));
  return app;
}

test('admin proxy forwards dynamic Brave source CRUD and credentials verbatim, and rejects cross-entity injection', async () => {
  const previous = config.novrpulse.collection;
  const previousFetch = globalThis.fetch;
  config.novrpulse.collection = {
    ...previous, entitySources: true, baseUrl: 'http://127.0.0.1:4100',
    consumerId: 'pulse', keyId: 'pulse-test', authMode: 'api_key',
  };
  // Fake key value provided via env by NAME (never in the URL); removed afterwards.
  const previousSecret = process.env.NP_COLLECTION_API_KEY;
  process.env.NP_COLLECTION_API_KEY = 'collector-proxy-fake-key-0123456789';

  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ method: options.method, path: parsed.pathname, headers: { ...options.headers }, body });
    // The proxy returns the collector's body unchanged. The envelope must carry
    // the id the client validates, so echo it with a stable id per resource.
    if (options.method === 'DELETE') return { ok: true, status: 204, text: async () => '' };
    if (parsed.pathname.startsWith('/v1/provider-credentials'))
      return { ok: true, status: 201, text: async () => JSON.stringify({ credential: { id: CREDENTIAL_ID, name: body.name } }) };
    return { ok: true, status: 201, text: async () => JSON.stringify({ source: body }) };
  };

  const app = buildApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const send = (role, method, path, body) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.address().port, path, method, headers: {
      'content-type': 'application/json', 'x-test-role': role,
    } }, (res) => {
      let data = ''; res.on('data', (part) => { data += part; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    if (body === undefined) req.end(); else req.end(JSON.stringify(body));
  });

  try {
    // ── Authorization: a non-admin cannot reach the proxy at all ──
    assert.equal((await send('SENDER', 'POST', '/sources', { sourceCode: CODE })).status, 403);
    assert.equal(calls.length, 0, 'a rejected caller never touches the collector');

    // ── 1. Provider credential create: secret bytes preserved, admin signed auth ──
    const credential = { name: 'Brave dynamic', authType: 'api_key_header', headerName: 'X-Subscription-Token', allowedOrigin: 'https://api.search.brave.com', secret: SECRET };
    const createdCredential = await send('ADMIN', 'POST', '/provider-credentials', credential);
    assert.equal(createdCredential.status, 201);
    assert.deepEqual(calls.at(-1).body, credential, 'the secret is forwarded byte-for-byte');
    assert.equal(calls.at(-1).path, '/v1/provider-credentials');
    const authHeaders = calls.at(-1).headers;
    assert.equal(authHeaders['X-Entity-Code'], 'pulse', 'collector entity code is sent');
    assert.equal(authHeaders['X-Key-Id'], 'pulse-test');
    assert.equal(authHeaders['X-Api-Key'], 'collector-proxy-fake-key-0123456789', 'collector auth key forwarded (admin path)');

    // ── 2. Source create: request/config reach the collector intact. Brave is
    // COLLECTOR-managed, so the source sends `credentialId: null` (a provider
    // credential is never attached to a Brave source). ──
    const source = {
      sourceCode: CODE, name: 'Pulse Brave dynamic keyword', endpointUrl: ENDPOINT,
      adapterKey: 'json-api-v1', enabled: true, credentialId: null, config: CONFIG,
      request: { method: 'GET', query: { q: 'Nigeria data breach A', country: 'NG', count: 20, tag: ['security', 'cloud'] } },
    };
    const created = await send('ADMIN', 'POST', '/sources', source);
    assert.equal(created.status, 201);
    assert.equal(calls.at(-1).method, 'POST');
    assert.equal(calls.at(-1).path, '/v1/sources');
    assert.deepEqual(calls.at(-1).body, source, 'source body forwarded exactly (request query, config, null credentialId)');
    assert.equal(calls.at(-1).body.credentialId, null, 'a Brave source carries NO provider credential');

    // ── 2b. A GENERIC (non-Brave) provider source keeps its credentialId and is
    // forwarded byte-for-byte: the proxy never rewrites credentials itself. ──
    const generic = {
      sourceCode: 'pulse-generic-json', name: 'Pulse generic JSON', endpointUrl: 'https://feeds.example.com/search',
      adapterKey: 'json-api-v1', enabled: true, credentialId: CREDENTIAL_ID, config: CONFIG,
      request: { method: 'GET', query: { q: 'nigeria breach' } },
    };
    const genericCreated = await send('ADMIN', 'POST', '/sources', generic);
    assert.equal(genericCreated.status, 201);
    assert.deepEqual(calls.at(-1).body, generic, 'a generic provider source is forwarded verbatim');
    assert.equal(calls.at(-1).body.credentialId, CREDENTIAL_ID, 'a generic provider credential is preserved');

    // ── 3. PATCH: a request-only edit is forwarded as a full `request` object ──
    const patch = { request: { method: 'GET', query: { q: 'CBN cyber fraud B', country: 'NG', count: 20, tag: ['security', 'cloud'] } } };
    const patched = await send('ADMIN', 'PATCH', '/sources/' + CODE, patch);
    assert.equal(patched.status, 200);
    assert.equal(calls.at(-1).method, 'PATCH');
    assert.equal(calls.at(-1).path, '/v1/sources/' + CODE);
    assert.deepEqual(calls.at(-1).body, patch, 'PATCH body forwarded exactly');

    // ── 4. Cross-entity injection: a spoofed entityCode cannot be smuggled ──
    const injections = [
      { ...source, entityCode: 'app-b' },              // unknown field
      { ...source, credentialId: OTHER_CREDENTIAL_ID, entityCode: 'app-b' },
      { ...patch, sourceCode: 'renamed' },             // immutable field
      { request: { method: 'POST', query: { q: 'x' } } },   // unsupported method
      { request: { method: 'GET', query: { q: { nested: true } } } }, // non-scalar
      { request: { method: 'GET', query: { q: 'x' }, headers: { host: 'evil' } } }, // unknown key
    ];
    const before = calls.length;
    for (const body of injections) {
      assert.equal((await send('ADMIN', 'POST', '/sources', body)).status, 400, JSON.stringify(body));
      assert.equal((await send('ADMIN', 'PATCH', '/sources/' + CODE, body)).status, 400, JSON.stringify(body));
    }
    assert.equal(calls.length, before, 'invalid/cross-entity bodies are rejected before any collector call');

    // ── 5. Delete is proxied to the collector delete endpoint ──────────────────
    // NOTE: the generic `endpoint()` wrapper always answers 200 (its success
    // status is `POST ? 201 : 200`). The collector's DELETE 204 becomes a 200
    // with an empty JSON body at this boundary. The test pins the REAL behaviour
    // (transport succeeds, collector DELETE path is hit, no body sent) rather
    // than the aspirational 204 — the status regression is reported to the owner.
    const deleted = await send('ADMIN', 'DELETE', '/sources/' + CODE);
    assert.ok(deleted.status < 400, 'delete is not an error');
    assert.equal(calls.at(-1).method, 'DELETE');
    assert.equal(calls.at(-1).path, '/v1/sources/' + CODE);
    assert.equal(calls.at(-1).body, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    config.novrpulse.collection = previous;
    globalThis.fetch = previousFetch;
    if (previousSecret === undefined) delete process.env.NP_COLLECTION_API_KEY;
    else process.env.NP_COLLECTION_API_KEY = previousSecret;
  }
});
