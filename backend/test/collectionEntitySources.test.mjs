import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCollectionClient, mapCollectionSource } from '../src/services/novrpulse/collectionClient.js';
import { pullItemsAndCreateEvents } from '../src/services/novrpulse/collectionPull.js';

const source = { id: 'custom.news', sourceCode: 'custom.news', name: 'Custom', endpointUrl: 'https://example.com/feed', adapterKey: 'rss-v1', enabled: true, metadata: {} };
const cfg = { baseUrl: 'http://localhost:4100', consumerId: 'pulse', keyId: 'pulse-test', apiKey: 'COLLECTION_ENTITY_TEST_SECRET', timeoutMs: 1000 };
process.env.COLLECTION_ENTITY_TEST_SECRET = 'test-only-secret';
const response = (value, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(value) });

test('source and licence pages consume every offset with signed queries', async () => {
  const calls = [];
  const client = createCollectionClient(cfg, { fetchImpl: async (url, options) => {
    calls.push({ url, options });
    const u = new URL(url), key = u.pathname.endsWith('licences') ? 'licences' : 'sources';
    return response({ [key]: [u.searchParams.get('offset')], nextOffset: u.searchParams.get('offset') === '0' ? 100 : null });
  } });
  assert.deepEqual(await client.listSources(), ['0', '100']);
  assert.deepEqual(await client.listLicences(), ['0', '100']);
  assert.equal(new Set(calls.map((c) => c.options.headers['X-Nonce'])).size, 4);
  assert.equal(mapCollectionSource(source).url, source.endpointUrl);
  assert.deepEqual(mapCollectionSource(source).functions, []);
});

test('partial entity run persists new source metadata and continues after an empty page', async () => {
  let saved, parents;
  const client = {
    listSources: async () => [{ ...source, metadata: { region: 'NG', functions: [7] } }],
    startRun: async ({ sourceIds }) => { assert.deepEqual(sourceIds, []); return { runId: 'run' }; },
    getRun: async () => ({ status: 'partial', sources: [{ ok: false }] }),
    getRunItems: async (_id, cursor) => cursor ? { items: [], complete: true } : { items: [], nextCursor: 'next', complete: false },
  };
  await pullItemsAndCreateEvents({ client, entitySources: true, sourceIds: [], adapter: {
    upsertSource: async (s) => { parents = s; }, storeBatch: async (items) => { saved = items; return {}; },
  } });
  assert.deepEqual(saved, []);
  assert.equal(parents, undefined);
  client.startRun = async () => ({ runId: 'run' });
  client.getRunItems = async () => ({ items: [{ sourceId: source.id }], complete: true });
  await pullItemsAndCreateEvents({ client, entitySources: true, adapter: {
    upsertSource: async (s) => { parents = s; }, storeBatch: async (items) => { saved = items; return {}; },
  } });
  assert.equal(parents.id, source.id);
  assert.equal(saved[0].sourceRegion, 'NG');
});

test('evicted runs and incomplete pages fail without storage', async () => {
  const client = { startRun: async () => ({ runId: 'run' }), getRun: async () => ({ status: 'evicted' }) };
  await assert.rejects(pullItemsAndCreateEvents({ client }), { code: 'RUN_EVICTED' });
  client.getRun = async () => ({ status: 'completed' });
  client.getRunItems = async () => ({ items: [], complete: false, nextCursor: null });
  await assert.rejects(pullItemsAndCreateEvents({ client }), { code: 'INVALID_PAGINATION' });
});

test('safe read retries sign afresh; collection POST is never retried', async () => {
  const nonces = [];
  const client = createCollectionClient(cfg, { fetchImpl: async (_url, options) => {
    nonces.push(options.headers['X-Nonce']);
    return nonces.length === 1 ? response({}, 503) : response({ status: 'completed' });
  } });
  await client.getRun('run');
  assert.equal(new Set(nonces).size, 2);
  let calls = 0;
  const failing = createCollectionClient(cfg, { fetchImpl: async () => { calls += 1; throw new Error('lost response'); } });
  await assert.rejects(failing.startRun());
  assert.equal(calls, 1);
});

test('provider credential reads and writes expose metadata only and preserve literal secret bytes', async () => {
  const calls = [];
  const credential = { id: 'credential-id', name: 'Provider', authType: 'bearer', secretConfigured: true,
    secret: 'must-not-escape', ciphertext: 'encrypted', secretSuffix: 'escape' };
  const client = createCollectionClient(cfg, { fetchImpl: async (url, options) => {
    calls.push({ url, options });
    if (new URL(url).pathname === '/v1/provider-credentials' && options.method === 'GET')
      return response({ credentials: [credential], nextOffset: null });
    return response({ credential });
  } });
  const literal = 'literal$token!%2F+key';
  const created = await client.createProviderCredential({ name: 'Provider', authType: 'bearer', allowedOrigin: 'https://provider.example', secret: literal });
  assert.equal(JSON.parse(calls[0].options.body).secret, literal);
  assert.equal(created.credential.secret, undefined);
  assert.equal(created.credential.ciphertext, undefined);
  assert.equal(created.credential.secretSuffix, undefined);
  assert.equal((await client.listProviderCredentials())[0].secret, undefined);
  await client.updateProviderCredential('credential-id', { enabled: false });
  assert.equal(calls.at(-1).options.method, 'PATCH');
});

test('source mapping and PATCH preserve credentials and structured query configuration', async () => {
  const request = { method: 'GET', query: { country: 'ng', limit: 3, tag: ['security', 'cloud'], search: 'cloud & privacy' } };
  const configured = { ...source, credentialId: 'credential-id', request };
  assert.deepEqual(mapCollectionSource(configured).request, request);
  assert.equal(mapCollectionSource(configured).credentialId, 'credential-id');
  let sent;
  const client = createCollectionClient(cfg, { fetchImpl: async (_url, options) => {
    sent = JSON.parse(options.body); return response({ source: configured });
  } });
  await client.updateSource(source.id, { credentialId: null, request });
  assert.deepEqual(sent, { credentialId: null, request });
});

test('provider errors do not reflect a submitted secret', async () => {
  const client = createCollectionClient(cfg, { fetchImpl: async () => response({ error: {
    code: 'INVALID_PROVIDER_CREDENTIAL', message: 'bad sensitive-key', details: { secret: 'sensitive-key' },
  } }, 400) });
  await assert.rejects(client.createProviderCredential({ secret: 'sensitive-key' }), (error) => {
    assert.equal(error.code, 'INVALID_PROVIDER_CREDENTIAL');
    assert.equal(error.raw, undefined);
    assert.ok(!error.message.includes('sensitive-key'));
    return true;
  });
});


test('disabled imported sources without endpoints do not block collection', async () => {
  let started = false;
  const disabled = { ...source, id: 'cbn', sourceCode: 'cbn', enabled: false, endpointUrl: null, adapterKey: 'unsupported', metadata: { url: 'https://www.cbn.gov.ng' } };
  assert.equal(mapCollectionSource(disabled).feedUrl, null);
  await pullItemsAndCreateEvents({ entitySources: true, client: {
    listSources: async () => [disabled, source],
    startRun: async () => { started = true; return { runId: 'run' }; },
    getRun: async () => ({ status: 'completed', sources: [] }),
    getRunItems: async () => ({ items: [], complete: true }),
  }, adapter: { upsertSource: async () => {}, storeBatch: async () => ({}) } });
  assert.equal(started, true);
});

test('failed empty runs record health before propagating failure', async () => {
  let health;
  await assert.rejects(pullItemsAndCreateEvents({ entitySources: false, client: {
    startRun: async () => ({ runId: 'run' }),
    getRun: async () => ({ status: 'failed', sources: [{ sourceId: source.id, ok: false }] }),
    getRunItems: async () => ({ items: [], complete: true }),
  }, adapter: { recordSourceHealth: async rows => { health = rows; } } }), { code: 'RUN_FAILED' });
  assert.equal(health[0].ok, false);
});

test('API key mode sends entity headers without HMAC and preserves secret bytes', async () => {
  process.env.ENTITY_API_TEST = 'literal-api-key';
  try {
    const client = createCollectionClient({ ...cfg, authMode: 'api_key', apiKeyEnv: 'ENTITY_API_TEST' }, { fetchImpl: async (_url, options) => {
      assert.equal(options.headers['X-Entity-Code'], 'pulse');
      assert.equal(options.headers['X-Api-Key'], 'literal-api-key');
      assert.equal(options.headers['X-Signature'], undefined);
      return response({ status: 'completed' });
    } });
    await client.getRun('run');
  } finally { delete process.env.ENTITY_API_TEST; }
});

test('delete source uses the authenticated collector endpoint',async()=>{
 let captured;const client=createCollectionClient(cfg,{fetchImpl:async(url,options)=>{captured={url,options};return new Response(null,{status:204})}});
 await client.deleteSource('custom.news');assert.equal(captured.options.method,'DELETE');assert.equal(new URL(captured.url).pathname,'/v1/sources/custom.news');
});
