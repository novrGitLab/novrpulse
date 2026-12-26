import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  pullCursorItems,
  deriveStreamKey,
  deriveScopedSourceId,
  CURSOR_STREAM_VERSION,
  SCOPED_SOURCE_VERSION,
} from '../src/services/novrpulse/collectionCursorPull.js';
import { createNovrPulseAdapter, NOVRPULSE_WRITER_LOCK } from '../src/services/novrpulse/adapter.js';

/**
 * Focused tests for the manual durable `/v1/items` consumer.
 *
 * No network, no real database. The harness models transaction rollback and the
 * writer lock explicitly, so page storage + checkpoint failure paths are tested
 * as transactions rather than as isolated mocks.
 */

const DEPLOYMENT = 'collector-test-a';
const ENTITY = 'pulse';
const STREAM_KEY = deriveStreamKey({ deploymentId: DEPLOYMENT, entityCode: ENTITY });
const CBN_SCOPED_ID = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'cbn' });
const LEGACY_SCOPED_ID = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'legacy' });
const BROKEN_DISABLED_SOURCE = {
  id: 'broken',
  sourceCode: 'broken',
  name: 'Broken disabled feed',
  endpointUrl: null,
  adapterKey: 'unsupported',
  enabled: false,
  metadata: { region: 'AF' },
};

const ENABLED_SOURCE = {
  id: 'cbn',
  sourceCode: 'cbn',
  name: 'Central Bank',
  endpointUrl: 'https://cbn.test/feed',
  adapterKey: 'rss-v1',
  enabled: true,
  metadata: { region: 'NG' },
};
const DISABLED_SOURCE = {
  id: 'legacy',
  sourceCode: 'legacy',
  name: 'Legacy feed',
  endpointUrl: null,
  adapterKey: 'unsupported',
  enabled: false,
  metadata: { region: 'AF', url: 'https://legacy.test/' },
};

const ORIGINAL_HASH = 'ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789';

function durableItem(over = {}) {
  return {
    sourceCode: 'cbn',
    contentHash: ORIGINAL_HASH,
    externalId: 'guid-1',
    title: 'Regulator notice',
    summary: 'A summary',
    body: null,
    contentStatus: null,
    url: 'https://cbn.test/1',
    canonicalUrl: null,
    publisherName: 'Central Bank',
    publishedAt: null,
    observedAt: '2026-01-15T12:00:00.000Z',
    seq: '9007199254740993',
    ...over,
  };
}

function makeHarness({ cursor = '0', failStoreAfter, failCheckpoint = false, failLock = false, failHashConflict = false } = {}) {
  const state = {
    cursor,
    exists: cursor !== null,
    storedItems: [],
    sourcesUpserted: [],
    locks: 0,
    checkpointWrites: 0,
    txCount: 0,
    order: [],
    failStoreAfter,
    failCheckpoint,
    failLock,
    failHashConflict,
    beforeTransaction: null,
  };

  const npCollectionCursor = {
    async findUnique({ where }) {
      assert.equal(where.streamKey, STREAM_KEY);
      return state.exists ? { streamKey: where.streamKey, cursor: state.cursor } : null;
    },
    async upsert({ where, update, create }) {
      if (state.failCheckpoint) throw new Error('injected checkpoint failure');
      state.exists = true;
      state.cursor = update?.cursor ?? create.cursor;
      state.checkpointWrites += 1;
      return { streamKey: where.streamKey, cursor: state.cursor };
    },
  };

  const tx = { npCollectionCursor };
  const db = {
    npCollectionCursor,
    async $transaction(fn) {
      state.txCount += 1;
      state.order.push('txn');
      if (state.beforeTransaction) {
        const hook = state.beforeTransaction;
        state.beforeTransaction = null;
        hook();
      }
      const snapshot = {
        cursor: state.cursor,
        exists: state.exists,
        storedItems: [...state.storedItems],
        sourcesUpserted: [...state.sourcesUpserted],
        checkpointWrites: state.checkpointWrites,
      };
      try {
        return await fn(tx);
      } catch (error) {
        state.cursor = snapshot.cursor;
        state.exists = snapshot.exists;
        state.storedItems = snapshot.storedItems;
        state.sourcesUpserted = snapshot.sourcesUpserted;
        state.checkpointWrites = snapshot.checkpointWrites;
        throw error;
      }
    },
  };

  const adapter = {
    async acquireWriterLock() {
      state.locks += 1;
      state.order.push('lock');
      if (state.failLock) {
        const error = new Error('injected lock timeout');
        error.code = '55P03';
        throw error;
      }
    },
    async upsertScopedSourcesWithin(_tx, sources) {
      state.order.push('sources');
      state.sourcesUpserted.push(...sources.map((source) => source.id));
    },
    async storeBatchWithin(_tx, items) {
      state.order.push('store');
      if (state.failHashConflict) {
        const error = new Error('hash owned by another source');
        error.code = 'CONTENT_HASH_SOURCE_CONFLICT';
        throw error;
      }
      for (let i = 0; i < items.length; i += 1) {
        if (state.failStoreAfter === i) throw new Error('injected storage failure');
        state.storedItems.push(items[i]);
      }
      return { stored: items.length, skipped: 0, events: items.length };
    },
  };

  return { state, db, adapter };
}

function makeClient({ pages, sources = [ENABLED_SOURCE, DISABLED_SOURCE] } = {}) {
  const calls = [];
  return {
    calls,
    async listSources() {
      calls.push('listSources');
      return sources;
    },
    async getItems(after, limit) {
      calls.push(['getItems', after, limit]);
      const page = pages instanceof Map ? pages.get(after) : pages[after];
      if (!page) throw new Error(`No stubbed item page for after=${after}`);
      return typeof page === 'function' ? page() : page;
    },
  };
}

function page(items, nextCursor, complete) {
  return { items, nextCursor, complete };
}

function baseOptions(over = {}) {
  return {
    commit: true,
    enabled: true,
    deploymentId: DEPLOYMENT,
    entityCode: ENTITY,
    pageSize: 1,
    maxPages: 20,
    ...over,
  };
}

describe('durable cursor consumer: OFF and dry run', () => {
  test('OFF refuses before any collector or database access', async () => {
    let touched = false;
    await assert.rejects(
      () =>
        pullCursorItems({
          enabled: false,
          client: {
            async listSources() {
              touched = true;
              return [];
            },
          },
          db: {},
        }),
      { code: 'CURSOR_DISABLED' },
    );
    assert.equal(touched, false);
  });

  test('dry run reads the cursor and pages but performs no writes', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '10' });
    const client = makeClient({
      pages: new Map([
        ['10', page([
          durableItem({ seq: '11' }),
          durableItem({ sourceCode: 'legacy', url: 'https://legacy.test/1', seq: '12' }),
        ], '12', true)],
      ]),
    });

    const summary = await pullCursorItems({
      ...baseOptions({ commit: false, pageSize: 2 }),
      client,
      db,
      adapterFactory: () => adapter,
    });

    assert.equal(summary.mode, 'dry-run');
    assert.equal(summary.items, 2);
    assert.equal(summary.pages, 1);
    assert.equal(summary.cursor, '12');
    assert.equal(state.cursor, '10', 'database checkpoint is untouched');
    assert.equal(state.txCount, 0, 'dry run opens no transaction');
    assert.equal(state.locks, 0);
    assert.deepEqual(state.storedItems, []);
    assert.deepEqual(client.calls, ['listSources', ['getItems', '10', 2]]);
  });
});

describe('durable cursor consumer: commit path', () => {
  test('stores complete full pages with bigint strings, disabled sources and original metadata', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '9007199254740992' });
    const client = makeClient({
      pages: new Map([
        ['9007199254740992', page([durableItem({ seq: '9007199254740993' })], '9007199254740993', false)],
        ['9007199254740993', page([
          durableItem({
            sourceCode: 'legacy',
            url: 'https://legacy.test/1',
            canonicalUrl: 'https://legacy.test/canonical',
            body: 'Original body',
            summary: 'Ignored summary',
            contentStatus: 'full_text',
            externalId: 'guid-2',
            seq: '9007199254740994',
          }),
        ], '9007199254740994', true)],
      ]),
    });

    const summary = await pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter });

    assert.equal(summary.status, 'complete');
    assert.equal(summary.pages, 2);
    assert.equal(summary.items, 2);
    assert.equal(summary.stored, 2);
    assert.equal(summary.cursor, '9007199254740994');
    assert.equal(state.cursor, '9007199254740994');
    assert.equal(state.locks, 2);
    assert.deepEqual(client.calls.slice(1), [
      ['getItems', '9007199254740992', 1],
      ['getItems', '9007199254740993', 1],
    ]);

    const [first, second] = state.storedItems;
    assert.equal(first.contentHash, ORIGINAL_HASH, 'valid hash casing is preserved');
    assert.equal(first.link, 'https://cbn.test/1');
    assert.equal(first.rawUrl, 'https://cbn.test/1');
    assert.equal(first.eventCanonicalUrl, 'https://cbn.test/1');
    assert.equal(first.content, null, 'a null collector body stays null');
    assert.equal(first.summary, '');
    assert.equal(first.sourceSummary, 'A summary');
    assert.equal(first.publishedAt, null);
    assert.equal(first.externalId, 'guid-1');
    assert.equal(first.sourceId, CBN_SCOPED_ID);
    assert.notEqual(first.sourceId, 'cbn');
    assert.equal(first.sourceRegion, 'NG');
    assert.equal(first.contentStatus, null);

    assert.equal(second.sourceId, LEGACY_SCOPED_ID, 'disabled owned source stays resolvable');
    assert.notEqual(second.sourceId, 'legacy');
    assert.equal(second.sourceRegion, 'AF');
    assert.equal(second.link, 'https://legacy.test/canonical');
    assert.equal(second.rawUrl, 'https://legacy.test/1');
    assert.equal(second.eventCanonicalUrl, 'https://legacy.test/canonical');
    assert.equal(second.content, 'Original body');
    assert.equal(second.summary, '');
    assert.equal(second.sourceSummary, 'Ignored summary');
    assert.equal(second.contentStatus, 'full_text');
    assert.equal(second.externalId, 'guid-2');
    assert.deepEqual(state.sourcesUpserted.sort(), [CBN_SCOPED_ID, LEGACY_SCOPED_ID].sort());
    assert.deepEqual(state.order, ['txn', 'lock', 'sources', 'store', 'txn', 'lock', 'sources', 'store']);
  });

  test('unknown sources and malformed pages fail the whole page without advancing', async () => {
    const unknown = makeHarness({ cursor: '5' });
    const unknownClient = makeClient({
      pages: new Map([['5', page([durableItem({ sourceCode: 'missing', seq: '6' })], '6', true)]]),
    });
    await assert.rejects(
      () => pullCursorItems({ ...baseOptions(), client: unknownClient, db: unknown.db, adapterFactory: () => unknown.adapter }),
      { code: 'INVALID_SOURCE' },
    );
    assert.equal(unknown.state.cursor, '5');
    assert.equal(unknown.state.txCount, 0);
    assert.deepEqual(unknown.state.storedItems, []);

    const malformed = makeHarness({ cursor: '5' });
    const malformedClient = makeClient({
      pages: new Map([['5', page([durableItem({ seq: '6' })], '7', true)]]),
    });
    await assert.rejects(
      () => pullCursorItems({ ...baseOptions(), client: malformedClient, db: malformed.db, adapterFactory: () => malformed.adapter }),
      { code: 'INVALID_RESPONSE' },
    );
    assert.equal(malformed.state.cursor, '5');
    assert.equal(malformed.state.txCount, 0);
    assert.deepEqual(malformed.state.storedItems, []);
  });

  test('a disabled source with null URL fails closed instead of skipping the checkpoint', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '5' });
    const client = makeClient({
      sources: [BROKEN_DISABLED_SOURCE],
      pages: new Map([['5', page([durableItem({ sourceCode: 'broken', seq: '6' })], '6', true)]]),
    });

    await assert.rejects(
      () => pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter }),
      { code: 'INVALID_SOURCE' },
    );
    assert.equal(state.cursor, '5');
    assert.equal(state.txCount, 0);
    assert.deepEqual(state.storedItems, []);
  });

  test('a lock timeout propagates as failure and never advances the checkpoint', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '5', failLock: true });
    const client = makeClient({
      pages: new Map([['5', page([durableItem({ seq: '6' })], '6', true)]]),
    });

    await assert.rejects(
      () => pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter }),
      { code: '55P03' },
    );
    assert.equal(state.cursor, '5');
    assert.equal(state.checkpointWrites, 0);
    assert.deepEqual(state.storedItems, []);
  });

  test('a hash owned by a different source fails the page without checkpoint advance', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '5', failHashConflict: true });
    const client = makeClient({
      pages: new Map([['5', page([durableItem({ seq: '6' })], '6', true)]]),
    });

    await assert.rejects(
      () => pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter }),
      { code: 'CONTENT_HASH_SOURCE_CONFLICT' },
    );
    assert.equal(state.cursor, '5');
    assert.equal(state.checkpointWrites, 0);
  });
  test('storage failure rolls back the page and checkpoint (no partial advance)', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '5', failStoreAfter: 0 });
    const client = makeClient({
      pages: new Map([[
        '5',
        page([durableItem({ seq: '6' }), durableItem({ url: 'https://cbn.test/2', seq: '7' })], '7', true),
      ]]),
    });

    await assert.rejects(
      () => pullCursorItems({ ...baseOptions({ pageSize: 2 }), client, db, adapterFactory: () => adapter }),
      /injected storage failure/,
    );

    assert.equal(state.cursor, '5');
    assert.equal(state.checkpointWrites, 0);
    assert.deepEqual(state.storedItems, [], 'first item write was rolled back with the transaction');
  });

  test('checkpoint failure rolls back stored page writes', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '5', failCheckpoint: true });
    const client = makeClient({
      pages: new Map([['5', page([durableItem({ seq: '6' })], '6', true)]]),
    });

    await assert.rejects(
      () => pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter }),
      /injected checkpoint failure/,
    );

    assert.equal(state.cursor, '5');
    assert.deepEqual(state.storedItems, []);
    assert.equal(state.checkpointWrites, 0);
  });
});

describe('durable cursor consumer: identity, replay and concurrency', () => {
  test('stream key is deterministic, versioned, and never contains the key id', () => {
    const first = deriveStreamKey({ deploymentId: DEPLOYMENT, entityCode: ENTITY });
    const second = deriveStreamKey({ deploymentId: DEPLOYMENT, entityCode: ENTITY });
    assert.equal(first, second);
    assert.equal(first, `novrpulse:${CURSOR_STREAM_VERSION}:${DEPLOYMENT}:${ENTITY}`);
    assert.ok(first.includes(DEPLOYMENT));
    assert.ok(first.includes(ENTITY));
    assert.ok(!first.includes('pulse-2026-01'));
    assert.throws(() => deriveStreamKey({ deploymentId: '', entityCode: ENTITY }), { code: 'MISSING_DEPLOYMENT_ID' });
  });

  test('scoped source IDs are stable per stream and distinct across streams/entities', () => {
    const first = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'cbn' });
    const second = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'cbn' });
    const otherDeployment = deriveScopedSourceId({ deploymentId: 'collector-other', entityCode: ENTITY, sourceCode: 'cbn' });
    const otherEntity = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: 'other-pulse', sourceCode: 'cbn' });
    const otherCode = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'ncc' });

    assert.equal(first, second);
    assert.match(first, new RegExp(`^${SCOPED_SOURCE_VERSION.replace('.', '\\.')}\\.[a-f0-9]{64}$`));
    assert.notEqual(first, 'cbn');
    assert.equal(new Set([first, otherDeployment, otherEntity, otherCode]).size, 4);
  });

  test('resume starts at the stored decimal cursor and a replay page does not rewind it', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '12' });
    const client = makeClient({
      pages: new Map([
        ['12', page([durableItem({ seq: '13' })], '13', true)],
        ['13', page([], '13', true)],
      ]),
    });

    const first = await pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter });
    assert.equal(first.cursor, '13');
    assert.equal(state.storedItems.length, 1);

    const replay = await pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter });
    assert.equal(replay.items, 0);
    assert.equal(replay.cursor, '13');
    assert.equal(state.cursor, '13');
    assert.equal(state.storedItems.length, 1, 'replay stored no duplicate page rows');
    assert.deepEqual(client.calls, [
      'listSources',
      ['getItems', '12', 1],
      'listSources',
      ['getItems', '13', 1],
    ]);
  });

  test('a newer concurrent checkpoint forces a stale rollback and bounded refetch', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '5' });
    state.beforeTransaction = () => {
      // Simulate another committed consumer advancing while we fetched after=5.
      state.cursor = '9';
      state.exists = true;
    };
    const client = makeClient({
      pages: new Map([
        ['5', page([durableItem({ seq: '6' })], '6', true)],
        ['9', page([durableItem({ seq: '10' })], '10', true)],
      ]),
    });

    const summary = await pullCursorItems({ ...baseOptions(), client, db, adapterFactory: () => adapter });

    assert.equal(summary.staleRetries, 1);
    assert.equal(summary.cursor, '10');
    assert.equal(state.cursor, '10');
    assert.deepEqual(state.storedItems.map((item) => item.seq), ['10']);
    assert.deepEqual(client.calls.slice(1), [
      ['getItems', '5', 1],
      ['getItems', '9', 1],
    ]);
  });
});

describe('adapter writer ordering', () => {
  test('legacy storeBatch locks before hash/URL prefetch, and the cursor helper never nests transactions', async () => {
    const order = [];
    let transactions = 0;
    const tx = {
      npRawDocument: {
        async findMany() {
          order.push('prefetch-raw');
          return [];
        },
        async create({ data }) {
          order.push('raw-create');
          return { id: 'raw-1', ...data };
        },
        async update() {
          order.push('raw-update');
        },
      },
      npEvent: {
        async findMany() {
          order.push('prefetch-event');
          return [];
        },
        async create({ data }) {
          order.push('event-create');
          return { id: 'event-1', ...data };
        },
      },
      npEventSource: {
        async create() {
          order.push('pivot-create');
        },
      },
      async $executeRawUnsafe(sql, ...params) {
        if (sql.includes('pg_advisory_xact_lock')) {
          assert.equal(params[0], NOVRPULSE_WRITER_LOCK);
          order.push('lock');
        } else {
          assert.match(sql, /SET LOCAL lock_timeout = '5s'/);
          order.push('lock-timeout');
        }
      },
    };
    const fakePrisma = {
      ...tx,
      async $transaction(fn) {
        transactions += 1;
        order.push('txn');
        return fn(tx);
      },
    };
    const adapter = createNovrPulseAdapter(fakePrisma);
    const item = {
      sourceId: 'cbn',
      sourceRegion: 'NG',
      title: 'Title',
      summary: 'Summary',
      link: 'https://cbn.test/1',
      content: 'Body',
      contentHash: ORIGINAL_HASH,
      publisherName: 'Central Bank',
      publishedAt: null,
      contentStatus: null,
    };

    await adapter.storeBatch([item]);
    assert.equal(transactions, 1);
    const timeoutAt = order.indexOf('lock-timeout');
    const lockAt = order.indexOf('lock');
    assert.ok(timeoutAt !== -1 && timeoutAt < lockAt, 'lock_timeout must be set before the advisory lock');
    assert.ok(lockAt !== -1 && lockAt < order.indexOf('prefetch-raw'), 'lock must precede raw prefetch');
    assert.ok(lockAt < order.indexOf('prefetch-event'), 'lock must precede event prefetch');

    order.length = 0;
    await adapter.storeBatchWithin(tx, [{ ...item, contentHash: 'B'.repeat(64), link: 'https://cbn.test/2' }]);
    assert.equal(transactions, 1, 'cursor path must not open a nested transaction');
    assert.ok(!order.includes('txn'));
    assert.ok(!order.includes('lock'), 'caller owns the lock and transaction');
  });
});





describe('adapter evidence payloads and hash provenance', () => {
  function fakePrisma({ existingRaw = [], existingEvents = [] } = {}) {
    const calls = { rawCreate: [], rawUpdate: [], rawFind: [], eventFind: [], eventCreate: [], pivotUpsert: [] };
    const tx = {
      npRawDocument: {
        async findMany(args) { calls.rawFind.push(args); return existingRaw; },
        async create({ data }) { calls.rawCreate.push(data); return { id: 'raw-1', ...data }; },
        async update(args) { calls.rawUpdate.push(args); },
      },
      npEvent: {
        async findMany(args) { calls.eventFind.push(args); return existingEvents; },
        async create({ data }) { calls.eventCreate.push(data); return { id: 'event-1', ...data }; },
      },
      npEventSource: {
        async upsert(args) { calls.pivotUpsert.push(args); },
        async create(args) { calls.pivotUpsert.push(args); },
      },
      async $executeRawUnsafe() {},
      async $queryRaw() { return []; },
    };
    const prismaFake = {
      ...tx,
      async $transaction(fn) { return fn(tx); },
    };
    return { adapter: createNovrPulseAdapter(prismaFake), tx, calls };
  }

  const evidenceItem = {
    sourceId: 'npsrc.v1.scoped',
    sourceRegion: 'NG',
    title: 'Title',
    summary: '',
    sourceSummary: 'Upstream evidence summary',
    externalId: 'guid-evidence-1',
    observedAt: '2026-01-15T12:00:00.000Z',
    link: 'https://e.test/canonical',
    eventCanonicalUrl: 'https://e.test/canonical',
    rawUrl: 'https://e.test/original',
    content: null,
    contentHash: ORIGINAL_HASH,
    publisherName: 'Publisher',
    publishedAt: '2025-12-31T23:59:59.123Z',
    contentStatus: null,
  };

  test('stores original raw URL, canonical event URL, null body, and an empty event summary', async () => {
    const { adapter, tx, calls } = fakePrisma();
    await adapter.storeBatchWithin(tx, [evidenceItem]);

    assert.equal(calls.rawCreate.length, 1);
    assert.equal(calls.rawCreate[0].url, 'https://e.test/original');
    assert.equal(calls.rawCreate[0].body, null);
    assert.equal(calls.rawCreate[0].contentStatus, null);
    assert.equal(calls.rawCreate[0].externalId, 'guid-evidence-1');
    assert.equal(calls.rawCreate[0].sourceSummary, 'Upstream evidence summary');
    assert.equal(calls.rawCreate[0].observedAt.toISOString(), '2026-01-15T12:00:00.000Z');
    assert.notEqual(calls.rawCreate[0].observedAt.toISOString(), '2025-12-31T23:59:59.123Z');

    assert.equal(calls.eventCreate.length, 1);
    assert.equal(calls.eventCreate[0].canonicalUrl, 'https://e.test/canonical');
    assert.equal(calls.eventCreate[0].summary, '');
    assert.equal(calls.eventCreate[0].publishedAt.toISOString(), '2025-12-31T23:59:59.123Z');
    assert.notEqual(calls.eventCreate[0].publishedAt.toISOString(), calls.rawCreate[0].observedAt.toISOString());
    assert.equal(calls.eventCreate[0].body, undefined, 'source summary is never article body');
  });

  test('same-source replay attaches a missing event link idempotently', async () => {
    const { adapter, tx, calls } = fakePrisma({
      existingRaw: [{ id: 'raw-existing', sourceId: evidenceItem.sourceId, contentHash: ORIGINAL_HASH, publisherName: null, contentStatus: null, externalId: null, sourceSummary: null, observedAt: null }],
      existingEvents: [{ id: 'event-existing', canonicalUrl: 'https://e.test/canonical' }],
    });
    const summary = await adapter.storeBatchWithin(tx, [evidenceItem]);
    assert.equal(summary.skipped, 1);
    assert.equal(calls.rawCreate.length, 0);
    assert.equal(calls.eventCreate.length, 0);
    assert.equal(calls.pivotUpsert.length, 1);
    assert.deepEqual(calls.pivotUpsert[0], {
      where: { eventId_rawDocumentId: { eventId: 'event-existing', rawDocumentId: 'raw-existing' } },
      update: {},
      create: { eventId: 'event-existing', rawDocumentId: 'raw-existing' },
    });
  });

  test('same-source replay fills missing evidence without clobbering existing evidence', async () => {
    const missing = fakePrisma({
      existingRaw: [{ id: 'raw-missing', sourceId: evidenceItem.sourceId, contentHash: ORIGINAL_HASH, publisherName: null, contentStatus: null, externalId: null, sourceSummary: null, observedAt: null }],
    });
    await missing.adapter.storeBatchWithin(missing.tx, [evidenceItem]);
    assert.equal(missing.calls.rawUpdate.length, 1);
    assert.equal(missing.calls.rawUpdate[0].data.externalId, 'guid-evidence-1');
    assert.equal(missing.calls.rawUpdate[0].data.sourceSummary, 'Upstream evidence summary');
    assert.equal(missing.calls.rawUpdate[0].data.observedAt.toISOString(), '2026-01-15T12:00:00.000Z');

    const existing = fakePrisma({
      existingRaw: [{
        id: 'raw-existing',
        sourceId: evidenceItem.sourceId,
        contentHash: ORIGINAL_HASH,
        publisherName: 'Publisher',
        contentStatus: null,
        externalId: 'guid-existing',
        sourceSummary: 'Existing summary',
        observedAt: new Date('2025-01-01T00:00:00.000Z'),
      }],
    });
    await existing.adapter.storeBatchWithin(existing.tx, [evidenceItem]);
    assert.equal(existing.calls.rawUpdate.length, 0, 'existing evidence is not overwritten by a replay');
  });
  test('same-page same hash under a different scoped source fails and cannot be skipped silently', async () => {
    const { adapter, tx, calls } = fakePrisma();
    await assert.rejects(
      () => adapter.storeBatchWithin(tx, [
        evidenceItem,
        { ...evidenceItem, sourceId: 'npsrc.v1.other-scoped', rawUrl: 'https://e.test/other' },
      ]),
      { code: 'CONTENT_HASH_SOURCE_CONFLICT' },
    );
    assert.equal(calls.rawCreate.length, 1, 'only the first insert ran before the conflict');
    assert.equal(calls.eventCreate.length, 1);
  });

  test('same-page same-source duplicate is idempotent and keeps one raw/event link', async () => {
    const { adapter, tx, calls } = fakePrisma();
    const summary = await adapter.storeBatchWithin(tx, [
      evidenceItem,
      { ...evidenceItem, rawUrl: 'https://e.test/original-again' },
    ]);
    assert.equal(summary.stored, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(calls.rawCreate.length, 1);
    assert.equal(calls.eventCreate.length, 1);
    assert.equal(calls.pivotUpsert.length, 1);
    assert.equal(calls.pivotUpsert[0].create.eventId, 'event-1');
    assert.equal(calls.pivotUpsert[0].create.rawDocumentId, 'raw-1');
  });
  test('same hash under a different source fails hard in the strict cursor path', async () => {
    const { adapter, tx, calls } = fakePrisma({
      existingRaw: [{ id: 'raw-other', sourceId: 'npsrc.v1.other', contentHash: ORIGINAL_HASH, publisherName: null, contentStatus: null }],
    });
    await assert.rejects(
      () => adapter.storeBatchWithin(tx, [evidenceItem]),
      { code: 'CONTENT_HASH_SOURCE_CONFLICT' },
    );
    assert.equal(calls.rawCreate.length, 0);
    assert.equal(calls.eventCreate.length, 0);
  });
});

describe('durable cursor consumer: policy hooks and reusable inventory', () => {
  test('a pageGuard failure stores nothing and advances no checkpoint', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '10' });
    const client = makeClient({
      pages: new Map([['10', page([durableItem({ seq: '11' })], '11', true)]]),
    });

    await assert.rejects(
      () => pullCursorItems({
        ...baseOptions(),
        client,
        db,
        adapterFactory: () => adapter,
        pageGuard: () => {
          throw Object.assign(new Error('unknown source'), { code: 'PILOT_UNKNOWN_SOURCE' });
        },
      }),
      { code: 'PILOT_UNKNOWN_SOURCE' },
    );
    assert.equal(state.cursor, '10');
    assert.equal(state.txCount, 0);
    assert.deepEqual(state.storedItems, []);
  });

  test('an assertActive failure inside the transaction rolls the page back', async () => {
    const { state, db, adapter } = makeHarness({ cursor: '10' });
    const client = makeClient({
      pages: new Map([['10', page([durableItem({ seq: '11' })], '11', true)]]),
    });
    let calls = 0;

    await assert.rejects(
      () => pullCursorItems({
        ...baseOptions(),
        client,
        db,
        adapterFactory: () => adapter,
        assertActive: async () => {
          calls += 1;
          if (calls >= 3) throw Object.assign(new Error('expired'), { code: 'PILOT_EXPIRED' });
        },
      }),
      { code: 'PILOT_EXPIRED' },
    );
    assert.equal(state.cursor, '10');
    assert.deepEqual(state.storedItems, []);
  });

  test('providedSources is reused instead of fetching the inventory again', async () => {
    const { db, adapter } = makeHarness({ cursor: '10' });
    const client = makeClient({
      pages: new Map([['10', page([durableItem({ seq: '11' })], '11', true)]]),
    });

    const summary = await pullCursorItems({
      ...baseOptions(),
      client,
      db,
      adapterFactory: () => adapter,
      providedSources: [ENABLED_SOURCE],
    });

    assert.equal(summary.mode, 'commit');
    assert.equal(client.calls.some((call) => call === 'listSources'), false);
  });
});
