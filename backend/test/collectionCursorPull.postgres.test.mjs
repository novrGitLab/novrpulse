import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  pullCursorItems,
  deriveStreamKey,
  deriveScopedSourceId,
} from '../src/services/novrpulse/collectionCursorPull.js';
import {
  createNovrPulseAdapter,
  acquireWriterLock,
} from '../src/services/novrpulse/adapter.js';

/**
 * Real Prisma + PostgreSQL proof for the manual durable cursor consumer.
 *
 * REQUIRES an explicit isolated LOCAL database:
 *   NOVR_TEST_POSTGRES_URL=postgresql://.../novr_cursor_test_<suffix>
 *
 * Safety guard: loopback host only and a database name under the dedicated
 * `novr_cursor_test_` prefix. This prevents an accidental production, Events or
 * default Pulse database from being truncated by this suite. The database must
 * be throwaway and already migrated; this file never creates a database.
 */

function readSafeTestDatabaseUrl() {
  const raw = process.env.NOVR_TEST_POSTGRES_URL;
  if (!raw) {
    throw new Error(
      'NOVR_TEST_POSTGRES_URL is required: point it at an isolated, migrated LOCAL test database',
    );
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('NOVR_TEST_POSTGRES_URL must be a valid PostgreSQL URL');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('NOVR_TEST_POSTGRES_URL must use the postgresql protocol');
  }
  const host = parsed.hostname;
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error('NOVR_TEST_POSTGRES_URL must target a loopback LOCAL host');
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!/^novr_cursor_test_[a-z0-9_]+$/.test(databaseName)) {
    throw new Error('NOVR_TEST_POSTGRES_URL database must start with novr_cursor_test_');
  }
  return raw;
}

const TEST_DATABASE_URL = readSafeTestDatabaseUrl();
const prisma = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
const DEPLOYMENT = 'pg-test-deployment';
const ENTITY = 'pg-test-entity';
const STREAM_KEY = deriveStreamKey({ deploymentId: DEPLOYMENT, entityCode: ENTITY });
const HASH = 'A'.repeat(64);
const HASH_2 = 'B'.repeat(64);

const NCC_SOURCE = {
  id: 'ncc',
  sourceCode: 'ncc',
  name: 'NCC',
  endpointUrl: 'https://ncc.test/feed',
  adapterKey: 'rss-v1',
  enabled: true,
  metadata: { region: 'NG' },
};

const CBN_SOURCE = {
  id: 'cbn',
  sourceCode: 'cbn',
  name: 'Central Bank',
  endpointUrl: 'https://cbn.test/feed',
  adapterKey: 'rss-v1',
  enabled: true,
  metadata: { region: 'NG' },
};

function item(over = {}) {
  return {
    sourceCode: 'cbn',
    contentHash: HASH,
    externalId: 'guid-1',
    title: 'Regulator notice',
    summary: 'Upstream summary evidence',
    body: null,
    contentStatus: null,
    url: 'https://cbn.test/original',
    canonicalUrl: 'https://cbn.test/canonical',
    publisherName: 'Central Bank',
    publishedAt: null,
    observedAt: '2026-01-15T12:00:00.000Z',
    seq: '1',
    ...over,
  };
}

function client(pages, sources = [CBN_SOURCE, NCC_SOURCE]) {
  const calls = [];
  return {
    calls,
    async listSources() {
      calls.push('listSources');
      return sources;
    },
    async getItems(after) {
      calls.push(['getItems', after]);
      const page = pages.get(after);
      if (!page) throw new Error(`No stubbed page for after=${after}`);
      return typeof page === 'function' ? page() : page;
    },
  };
}

function opts(over = {}) {
  return {
    commit: true,
    enabled: true,
    deploymentId: DEPLOYMENT,
    entityCode: ENTITY,
    pageSize: 1,
    maxPages: 20,
    db: prisma,
    ...over,
  };
}

async function clean() {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE np_collection_cursor, np_event_source, np_event, np_raw_document, np_source CASCADE',
  );
}

async function rawRows() {
  return prisma.npRawDocument.findMany({ orderBy: { fetchedAt: 'asc' } });
}

async function eventRows() {
  return prisma.npEvent.findMany({ orderBy: { canonicalUrl: 'asc' } });
}

async function cursorRow(streamKey = STREAM_KEY) {
  return prisma.npCollectionCursor.findUnique({ where: { streamKey } });
}

describe('real Prisma/PostgreSQL durable cursor', () => {
  before(async () => {
    await prisma.$queryRawUnsafe('SELECT 1');
    await clean();
  });

  after(async () => {
    await prisma.$disconnect();
  });

  test('persists actual raw/event payloads, original raw URL, canonical event URL, null body and empty summary', async () => {
    await clean();
    const api = client(new Map([['0', { items: [item({ publishedAt: '2025-12-31T23:59:59.123Z' })], nextCursor: '1', complete: true }]]));
    const summary = await pullCursorItems(opts({ client: api }));

    assert.equal(summary.cursor, '1');
    const raws = await rawRows();
    assert.equal(raws.length, 1);
    assert.equal(raws[0].url, 'https://cbn.test/original');
    assert.equal(raws[0].body, null);
    assert.equal(raws[0].contentStatus, null);
    assert.equal(raws[0].externalId, 'guid-1');
    assert.equal(raws[0].sourceSummary, 'Upstream summary evidence');
    assert.equal(raws[0].observedAt.toISOString(), '2026-01-15T12:00:00.000Z');
    assert.equal(raws[0].sourceId, deriveScopedSourceId({
      deploymentId: DEPLOYMENT,
      entityCode: ENTITY,
      sourceCode: 'cbn',
    }));

    const events = await eventRows();
    assert.equal(events.length, 1);
    assert.equal(events[0].canonicalUrl, 'https://cbn.test/canonical');
    assert.equal(events[0].summary, '');
    assert.equal(events[0].publishedAt.toISOString(), '2025-12-31T23:59:59.123Z');
    assert.notEqual(events[0].publishedAt.toISOString(), raws[0].observedAt.toISOString());
    assert.equal((await cursorRow()).cursor, '1');
  });


  test('round-trips null evidence and preserves empty event summary', async () => {
    await clean();
    const api = client(new Map([['0', {
      items: [item({
        contentHash: HASH_2,
        externalId: null,
        summary: null,
        observedAt: null,
        url: 'https://cbn.test/null-evidence',
        canonicalUrl: 'https://cbn.test/null-evidence-c',
      })],
      nextCursor: '1',
      complete: true,
    }]]));
    await pullCursorItems(opts({ client: api }));

    const [raw] = await rawRows();
    assert.equal(raw.externalId, null);
    assert.equal(raw.sourceSummary, null);
    assert.equal(raw.observedAt, null);
    assert.equal(raw.body, null);
    const [event] = await eventRows();
    assert.equal(event.summary, '');
  });

  test('same-source replay fills missing real evidence without overwriting existing values', async () => {
    await clean();
    const first = client(new Map([['0', {
      items: [item({
        contentHash: HASH_2,
        externalId: null,
        summary: null,
        observedAt: null,
        url: 'https://cbn.test/replay',
        canonicalUrl: 'https://cbn.test/replay-c',
      })],
      nextCursor: '1',
      complete: true,
    }]]));
    await pullCursorItems(opts({ client: first }));

    const scopedId = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'cbn' });
    const adapter = createNovrPulseAdapter(prisma);
    await adapter.storeBatch([{
      sourceId: scopedId,
      sourceRegion: 'NG',
      title: 'Regulator notice',
      summary: '',
      sourceSummary: 'Filled evidence',
      externalId: 'filled-guid',
      observedAt: '2026-02-01T10:00:00.000Z',
      link: 'https://cbn.test/replay-c',
      eventCanonicalUrl: 'https://cbn.test/replay-c',
      rawUrl: 'https://cbn.test/replay',
      content: null,
      contentHash: HASH_2,
      publisherName: 'Central Bank',
      publishedAt: null,
      contentStatus: null,
    }]);
    let [raw] = await rawRows();
    assert.equal(raw.externalId, 'filled-guid');
    assert.equal(raw.sourceSummary, 'Filled evidence');
    assert.equal(raw.observedAt.toISOString(), '2026-02-01T10:00:00.000Z');

    await adapter.storeBatch([{
      sourceId: scopedId,
      sourceRegion: 'NG',
      title: 'Regulator notice',
      summary: '',
      sourceSummary: 'Weaker replay summary',
      externalId: 'weaker-guid',
      observedAt: '2027-01-01T00:00:00.000Z',
      link: 'https://cbn.test/replay-c',
      eventCanonicalUrl: 'https://cbn.test/replay-c',
      rawUrl: 'https://cbn.test/replay',
      content: null,
      contentHash: HASH_2,
      publisherName: 'Central Bank',
      publishedAt: null,
      contentStatus: null,
    }]);
    [raw] = await rawRows();
    assert.equal(raw.externalId, 'filled-guid');
    assert.equal(raw.sourceSummary, 'Filled evidence');
    assert.equal(raw.observedAt.toISOString(), '2026-02-01T10:00:00.000Z');
  });
  test('same-page same hash under different scoped sources rolls back every write', async () => {
    await clean();
    await prisma.npSource.create({
      data: {
        id: 'curated-sentinel',
        name: 'Curated sentinel',
        url: 'https://curated.example/sentinel',
        region: 'NG',
        functions: [],
        type: 'rss',
        licence: 'unknown',
        paywall: false,
        hasRss: true,
        enabled: true,
      },
    });
    const api = client(new Map([['0', {
      items: [
        item({ seq: '1' }),
        item({
          sourceCode: 'ncc',
          seq: '2',
          url: 'https://ncc.test/1',
          canonicalUrl: 'https://ncc.test/c1',
        }),
      ],
      nextCursor: '2',
      complete: true,
    }]]));

    await assert.rejects(
      () => pullCursorItems(opts({ client: api, pageSize: 2 })),
      { code: 'CONTENT_HASH_SOURCE_CONFLICT' },
    );

    assert.equal(await prisma.npSource.count(), 1, 'only the preexisting curated source remains');
    const curated = await prisma.npSource.findUnique({ where: { id: 'curated-sentinel' } });
    assert.equal(curated.url, 'https://curated.example/sentinel');
    assert.equal((await rawRows()).length, 0);
    assert.equal((await eventRows()).length, 0);
    assert.equal(await prisma.npEventSource.count(), 0);
    assert.equal(await cursorRow(), null);
  });

  test('same-page same-source duplicate keeps one raw/event/pivot and advances to last seq', async () => {
    await clean();
    const api = client(new Map([['0', {
      items: [
        item({ seq: '1' }),
        item({
          seq: '2',
          externalId: 'second-guid',
          summary: 'Second summary',
          observedAt: '2026-02-01T10:00:00.000Z',
        }),
      ],
      nextCursor: '2',
      complete: true,
    }]]));

    await pullCursorItems(opts({ client: api, pageSize: 2 }));

    const raws = await rawRows();
    assert.equal(raws.length, 1);
    assert.equal(raws[0].externalId, 'guid-1', 'first evidence is not clobbered');
    assert.equal(raws[0].sourceSummary, 'Upstream summary evidence');
    assert.equal(raws[0].observedAt.toISOString(), '2026-01-15T12:00:00.000Z');
    assert.equal(raws[0].url, 'https://cbn.test/original');
    assert.equal(raws[0].body, null);
    const events = await eventRows();
    assert.equal(events.length, 1);
    assert.equal(events[0].summary, '');
    assert.equal(await prisma.npEventSource.count(), 1);
    assert.equal((await cursorRow()).cursor, '2');
  });  test('atomic rollback on injected storage failure after real adapter writes', async () => {
    await clean();
    const api = client(new Map([['0', { items: [item()], nextCursor: '1', complete: true }]]));
    const failingFactory = (db) => {
      const real = createNovrPulseAdapter(db);
      return {
        ...real,
        async storeBatchWithin(tx, items) {
          await real.storeBatchWithin(tx, items);
          throw new Error('injected storage failure');
        },
      };
    };

    await assert.rejects(
      () => pullCursorItems(opts({ client: api, adapterFactory: failingFactory })),
      /injected storage failure/,
    );

    assert.equal((await rawRows()).length, 0);
    assert.equal((await eventRows()).length, 0);
    assert.equal(await cursorRow(), null);
  });

  test('atomic rollback on checkpoint failure after real storage writes', async () => {
    await clean();
    const api = client(new Map([['0', { items: [item()], nextCursor: '1', complete: true }]]));
    const failingDb = {
      npCollectionCursor: prisma.npCollectionCursor,
      $transaction: (fn, options) =>
        prisma.$transaction(async (tx) => {
          const cursor = {
            findUnique: tx.npCollectionCursor.findUnique.bind(tx.npCollectionCursor),
            async upsert() {
              throw new Error('injected checkpoint failure');
            },
          };
          const proxy = new Proxy(tx, {
            get(target, prop) {
              if (prop === 'npCollectionCursor') return cursor;
              const value = target[prop];
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return fn(proxy);
        }, options),
    };

    await assert.rejects(
      () => pullCursorItems(opts({ client: api, db: failingDb })),
      /injected checkpoint failure/,
    );

    assert.equal((await rawRows()).length, 0);
    assert.equal((await eventRows()).length, 0);
    assert.equal(await cursorRow(), null);
  });

  test('restart resumes at the durable checkpoint and replay is idempotent', async () => {
    await clean();
    const firstClient = client(new Map([
      ['0', { items: [item({ seq: '1' })], nextCursor: '1', complete: true }],
    ]));
    await pullCursorItems(opts({ client: firstClient }));
    assert.equal((await cursorRow()).cursor, '1');

    const secondClient = client(new Map([
      ['1', { items: [item({ contentHash: HASH_2, url: 'https://cbn.test/2', canonicalUrl: 'https://cbn.test/c2', seq: '2' })], nextCursor: '2', complete: true }],
    ]));
    await pullCursorItems(opts({ client: secondClient }));
    assert.equal((await cursorRow()).cursor, '2');
    assert.equal((await rawRows()).length, 2);

    const replayClient = client(new Map([
      ['2', { items: [], nextCursor: '2', complete: true }],
    ]));
    const replay = await pullCursorItems(opts({ client: replayClient }));
    assert.equal(replay.items, 0);
    assert.equal((await cursorRow()).cursor, '2');
    assert.equal((await rawRows()).length, 2);
  });

  test('two concurrent consumers: one stale retry, one stored page, no duplicate provenance', async () => {
    await clean();
    let arrived = 0;
    let release;
    const barrier = new Promise((resolve) => { release = resolve; });
    const pageFor = () => ({
      items: [item()],
      nextCursor: '1',
      complete: true,
    });
    const sharedClient = {
      async listSources() { return [CBN_SOURCE]; },
      async getItems(after) {
        if (after === '0') {
          arrived += 1;
          if (arrived === 2) release();
          await barrier;
          return pageFor();
        }
        return { items: [], nextCursor: '1', complete: true };
      },
    };

    const [a, b] = await Promise.all([
      pullCursorItems(opts({ client: sharedClient })),
      pullCursorItems(opts({ client: sharedClient })),
    ]);

    assert.equal((await rawRows()).length, 1);
    assert.equal((await cursorRow()).cursor, '1');
    assert.ok(a.staleRetries + b.staleRetries >= 1, 'at least one consumer must observe a stale checkpoint');
  });

  test('legacy storeBatch participates in the same real PostgreSQL writer lock', async () => {
    await clean();
    const adapter = createNovrPulseAdapter(prisma);
    await adapter.upsertSource({
      id: 'legacy-lock-source',
      name: 'Legacy lock source',
      url: 'https://legacy-lock.test/',
      region: 'NG',
      functions: [],
      type: 'rss',
      licence: 'unknown',
      paywall: false,
      hasRss: true,
      feedUrl: 'https://legacy-lock.test/feed',
      enabled: true,
    });

    let acquired;
    const lockAcquired = new Promise((resolve) => { acquired = resolve; });
    let releaseHold;
    const hold = new Promise((resolve) => { releaseHold = resolve; });
    const holding = prisma.$transaction(async (tx) => {
      await acquireWriterLock(tx);
      acquired();
      await hold;
    }, { timeout: 15_000 });
    await lockAcquired;

    let settled = false;
    const legacy = adapter.storeBatch([{
      sourceId: 'legacy-lock-source',
      sourceRegion: 'NG',
      title: 'Legacy write',
      link: 'https://legacy-lock.test/item',
      content: 'Body',
      contentHash: 'C'.repeat(64),
      publishedAt: null,
      contentStatus: 'full_text',
    }]).finally(() => { settled = true; });

    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(settled, false, 'legacy writer must wait for the shared advisory lock');
    releaseHold();
    await holding;
    await legacy;
    assert.equal(settled, true);
    assert.equal((await rawRows()).length, 1);
  });

  test('scoped IDs isolate curated and same-code foreign-stream catalogue rows', async () => {
    await clean();
    await prisma.npSource.create({
      data: {
        id: 'cbn',
        name: 'Curated CBN',
        url: 'https://curated.example/cbn',
        region: 'NG',
        functions: [1],
        type: 'rss',
        licence: 'unknown',
        paywall: false,
        hasRss: true,
        enabled: true,
      },
    });

    const streamA = { deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'cbn' };
    const idA = deriveScopedSourceId(streamA);
    await pullCursorItems(opts({
      client: client(new Map([['0', { items: [item()], nextCursor: '1', complete: true }]])),
    }));

    const streamB = { deploymentId: 'pg-test-other-deployment', entityCode: ENTITY, sourceCode: 'cbn' };
    const idB = deriveScopedSourceId(streamB);
    await pullCursorItems(opts({
      deploymentId: streamB.deploymentId,
      client: client(new Map([['0', {
        items: [item({ contentHash: HASH_2, url: 'https://cbn.test/foreign', canonicalUrl: 'https://cbn.test/foreign-c', seq: '1' })],
        nextCursor: '1',
        complete: true,
      }]])),
    }));

    assert.notEqual(idA, idB);
    const curated = await prisma.npSource.findUnique({ where: { id: 'cbn' } });
    assert.equal(curated.name, 'Curated CBN');
    assert.equal(curated.url, 'https://curated.example/cbn');
    assert.equal(curated.functions.length, 1);
    assert.ok(await prisma.npSource.findUnique({ where: { id: idA } }));
    assert.ok(await prisma.npSource.findUnique({ where: { id: idB } }));
    const raws = await rawRows();
    assert.deepEqual(raws.map((row) => row.sourceId).sort(), [idA, idB].sort());
  });

  test('incompatible existing scoped provenance is rejected without checkpoint advance', async () => {
    await clean();
    const scopedId = deriveScopedSourceId({ deploymentId: DEPLOYMENT, entityCode: ENTITY, sourceCode: 'cbn' });
    await prisma.npSource.create({
      data: {
        id: scopedId,
        name: 'Foreign owner',
        url: 'https://foreign.example/',
        region: 'GLOBAL',
        functions: [],
        type: 'rss',
        licence: 'unknown',
        paywall: false,
        hasRss: true,
        enabled: true,
      },
    });
    const api = client(new Map([['0', { items: [item()], nextCursor: '1', complete: true }]]));

    await assert.rejects(
      () => pullCursorItems(opts({ client: api })),
      { code: 'SOURCE_PROVENANCE_CONFLICT' },
    );
    assert.equal(await cursorRow(), null);
    assert.equal((await rawRows()).length, 0);
  });

  test('cursor DB CHECK constraint rejects noncanonical and out-of-range values', async () => {
    await clean();
    await assert.rejects(
      () => prisma.npCollectionCursor.create({ data: { streamKey: 'bad-leading', cursor: '01' } }),
    );
    await assert.rejects(
      () => prisma.npCollectionCursor.create({ data: { streamKey: 'bad-range', cursor: '9223372036854775808' } }),
    );
    await assert.rejects(
      () => prisma.npCollectionCursor.create({ data: { streamKey: 'bad-sign', cursor: '-1' } }),
    );
    const max = await prisma.npCollectionCursor.create({
      data: { streamKey: 'max-ok', cursor: '9223372036854775807' },
    });
    assert.equal(max.cursor, '9223372036854775807');
  });
});
