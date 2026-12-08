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
