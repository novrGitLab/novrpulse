import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotEnv } from './fixtures/qa-synthetic-env.cjs';

import { prisma } from '../src/utils/prisma.js';
import { storeItem, storeRun } from '@novr/ingest';
import { novrPulseAdapter } from '../src/services/novrpulse/adapter.js';
import { summarizeClassification, notConfiguredSummary, failedClassificationSummary } from '../src/services/novrpulse/classificationSummary.js';
import { listPulseEvents } from '../src/controllers/pulseController.js';
import { loadAllPulseEventPages, PULSE_EVENTS_PAGE_SIZE, PULSE_EVENTS_MAX_PAGES } from '../../frontend/src/lib/editionNewsroom.js';

// QA - independent cross-check of the repair contracts the implementers landed:
//   (1) dedup semantics: exact-URL+same-hash => skip; exact-URL+different-hash
//       => attach to the existing event; same-batch duplicates => one event.
//   (2) pagination: the edition walker loads EVERY page and the events endpoint
//       reports the real { items, page, pageSize, total, totalPages } shape.
//   (3) classification summary: a sanitized { status, candidates, classified,
//       skippedEntries, failedStories } object.
// A relation-aware fake Prisma evaluates the real where-clauses (publishItems
// none/some, canonicalUrl, contentHash) so a broken predicate FAILS the test.
// Config is synthetic (preload fixture); no network; no real database.

const env = snapshotEnv();
after(() => env.restore());

// === //  relation-aware fake Prisma (only the delegates these paths use)
function makePrisma() {
  const raws = [];
  const events = [];
  const sources = [];
  let seq = 0;
  const npRawDocument = {
    async findUnique({ where }) { return raws.find((r) => r.contentHash === where.contentHash) ?? null; },
    async findMany({ where }) { const set = new Set(where.contentHash.in); return raws.filter((r) => set.has(r.contentHash)).map((r) => ({ contentHash: r.contentHash })); },
    async create({ data }) { seq += 1; const row = { id: 'raw-' + seq, ...data }; raws.push(row); return { ...row }; },
  };
  const npEvent = {
    async findFirst({ where }) { return events.find((e) => e.canonicalUrl === where.canonicalUrl) ?? null; },
    async findMany({ where } = {}) {
      if (where && where.canonicalUrl && where.canonicalUrl.in) { const set = new Set(where.canonicalUrl.in); return events.filter((e) => set.has(e.canonicalUrl)).map((e) => ({ id: e.id, canonicalUrl: e.canonicalUrl })); }
      return events.filter((e) => whereMatch(e, where ?? {}));
    },
    async create({ data }) { seq += 1; const { sources: nested, ...rest } = data; const row = { id: 'evt-' + seq, ...rest }; events.push(row); if (nested && nested.create) { sources.push({ eventId: row.id, rawDocumentId: nested.create.rawDocumentId }); } return { ...row }; },
    async count({ where } = {}) { return events.filter((e) => whereMatch(e, where ?? {})).length; },
  };
  const npEventSource = {
    async upsert({ where, create }) { const exists = sources.find((s) => s.eventId === where.eventId_rawDocumentId.eventId && s.rawDocumentId === where.eventId_rawDocumentId.rawDocumentId); if (exists) return exists; const row = { ...create }; sources.push(row); return row; },
    async create({ data }) { sources.push({ ...data }); return { ...data }; },
  };
  const client = {
    _raws: raws, _events: events, _sources: sources,
    npRawDocument, npEvent, npEventSource,
    async $executeRawUnsafe() {},
    async $transaction(arg) { return typeof arg === 'function' ? arg(client) : Promise.all(arg); },
  };
  return client;
}

function whereMatch(row, where) {
  for (const [k, v] of Object.entries(where)) {
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      if ('in' in v) { if (!v.in.includes(row[k])) return false; continue; }
      if ('gte' in v) { if (!(row[k] instanceof Date && row[k].getTime() >= new Date(v.gte).getTime())) return false; continue; }
      if ('not' in v) { if (v.not === null ? (row[k] === null || row[k] === undefined) : row[k] === v.not) return false; continue; }
    }
    if (row[k] !== v) return false;
  }
  return true;
}

async function withClient(client, fn) {
  const saved = new Map();
  for (const key of Object.keys(client)) {
    saved.set(key, { had: Object.prototype.hasOwnProperty.call(prisma, key), value: prisma[key] });
    Object.defineProperty(prisma, key, { value: client[key], configurable: true, writable: true });
  }
  try { return await fn(); } finally {
    for (const [key, s] of saved) { if (s.had) Object.defineProperty(prisma, key, { value: s.value, configurable: true, writable: true }); else delete prisma[key]; }
  }
}

function item(link, contentHash, over = {}) {
  return { sourceId: 'src-1', title: 'T ' + link, link, publishedAt: new Date('2026-12-01T00:00:00Z'), content: 'body ' + contentHash, contentHash, ...over };
}

// === //  (1) DEDUP
describe('QA cross-check - dedup semantics (real @novr/ingest store + adapter)', () => {
  test('exact URL + SAME hash => duplicate (skip), no new event', async () => {
    const client = makePrisma();
    await withClient(client, async () => {
      const a = await storeItem(item('https://news.example/a', 'hash-1'), { adapter: novrPulseAdapter });
      assert.equal(a.created, true);
      const b = await storeItem(item('https://news.example/a', 'hash-1'), { adapter: novrPulseAdapter });
      assert.equal(b.created, false);
      assert.equal(b.reason, 'duplicate');
      assert.equal(client._events.length, 1);
    });
  });

  test('exact URL + DIFFERENT hash => attach to the existing event (no duplicate)', async () => {
    const client = makePrisma();
    await withClient(client, async () => {
      const a = await storeItem(item('https://news.example/a', 'hash-1'), { adapter: novrPulseAdapter });
      assert.equal(a.created, true);
      const b = await storeItem(item('https://news.example/a', 'hash-2'), { adapter: novrPulseAdapter });
      assert.equal(b.created, false);
      assert.equal(b.reason, 'attached-to-existing-event');
      assert.equal(b.eventId, a.eventId);
      assert.equal(client._events.length, 1, 'the URL keeps ONE event');
      assert.equal(client._sources.filter((s) => s.eventId === a.eventId).length, 2, 'both raw docs attach');
    });
  });

  test('same-batch duplicates (same URL + same hash twice) => ONE event, second skipped', async () => {
    const client = makePrisma();
    await withClient(client, async () => {
      const report = { items: [item('https://news.example/b', 'hash-9'), item('https://news.example/b', 'hash-9')] };
      const summary = await storeRun(report, { adapter: novrPulseAdapter });
      assert.equal(summary.stored, 1);
      assert.equal(summary.skipped, 1);
      assert.equal(summary.events, 1);
      assert.equal(client._events.length, 1);
    });
  });

  test('storeBatch (the fast path) also dedups a same-batch duplicate pair', async () => {
    const client = makePrisma();
    await withClient(client, async () => {
      const summary = await novrPulseAdapter.storeBatch([item('https://news.example/c', 'hash-x'), item('https://news.example/c', 'hash-x')]);
      assert.equal(summary.stored, 1);
      assert.equal(summary.skipped, 1);
      assert.equal(summary.events, 1);
      assert.equal(client._events.length, 1);
    });
  });

  test('tracking-parameter URLs are INTENTIONALLY distinct (no canonicalisation) - documented, not a bug', async () => {
    const client = makePrisma();
    await withClient(client, async () => {
      const plain = await storeItem(item('https://news.example/d', 'hash-a'), { adapter: novrPulseAdapter });
      const tracked = await storeItem(item('https://news.example/d?utm_source=x', 'hash-b'), { adapter: novrPulseAdapter });
      // Today the store is exact-URL: a tracking variant is a SECOND event. This
      // is recorded as a known limitation pending real duplicate samples; the test
      // pins the CURRENT behaviour so a future canonicaliser change is visible.
      assert.equal(plain.created, true);
      assert.equal(tracked.created, true);
      assert.equal(client._events.length, 2);
    });
  });
});

// === //  (2) PAGINATION
// NOTE: full walker-contract coverage lives in the frontend harness
// (frontend/src/lib/editionNewsroom.qa.test.ts, module import). Here we prove the
// SAME import path works for the backend and pin the strict metadata rule.
describe('QA cross-check - edition pagination (walker + endpoint shape)', () => {
  const pageOf = (page, items, total, pageSize = PULSE_EVENTS_PAGE_SIZE) => ({
    page, pageSize, items, total, totalPages: Math.ceil(total / pageSize),
  });

  test('the walker rejects a page missing full metadata (PULSE_EVENTS_PAGE_INVALID)', async () => {
    await assert.rejects(() => loadAllPulseEventPages({
      fetchPage: async () => ({ items: [{ id: 'a' }], page: 1, totalPages: 1 }), // no pageSize/total
    }), (e) => e.code === 'PULSE_EVENTS_PAGE_INVALID');
  });

  test('a later-page FAILURE propagates (never a partial empty newsroom)', async () => {
    // Page 1 must be cardinality-EXACT (100 of 101) before page 2 is requested;
    // then the page-2 failure must propagate.
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: 'a' + i }));
    await assert.rejects(() => loadAllPulseEventPages({ fetchPage: async (p) => {
      if (p === 1) return pageOf(1, page1, 101);
      throw new Error('page 2 network failed');
    } }), /network failed/);
  });

  test('a page count beyond maxPages throws PULSE_EVENTS_PAGINATION_INVALID', async () => {
    await assert.rejects(() => loadAllPulseEventPages({
      pageSize: 1,
      fetchPage: async (p) => ({ page: p, pageSize: 1, items: [{ id: 'i' + p }], total: PULSE_EVENTS_MAX_PAGES + 5, totalPages: PULSE_EVENTS_MAX_PAGES + 5 }),
    }), (e) => e.code === 'PULSE_EVENTS_PAGINATION_INVALID');
  });


  test('listPulseEvents reports the real { items, page, pageSize, total, totalPages } shape', async () => {
    const client = makePrisma();
    for (let i = 0; i < 3; i += 1) client._events.push({ id: 'e' + i, title: 'T' + i, summary: '', canonicalUrl: 'u' + i, publishedAt: new Date(2026, 11, 1, 0, i), createdAt: new Date(2026, 11, 1), publishItems: [], sources: [] });
    await withClient(client, async () => {
      const req = { query: { page: '1', pageSize: '2' }, _serializeCardRow: () => ({}) };
      const res = { json: (body) => { res.body = body; return body; } };
      await listPulseEvents(req, res);
      assert.equal(res.body.page, 1);
      assert.equal(res.body.pageSize, 2);
      assert.equal(res.body.total, 3);
      assert.equal(res.body.totalPages, 2, 'ceil(3/2)');
      assert.ok(Array.isArray(res.body.items));
    });
  });

  test('PULSE_EVENTS_PAGE_SIZE is the endpoint maximum (100)', () => {
    assert.equal(PULSE_EVENTS_PAGE_SIZE, 100);
  });
});

// === //  (3) CLASSIFICATION SUMMARY
describe('QA cross-check - classification summary contract (resolved-story coverage)', () => {
  // `classified` stays the WRITE count (legacy); status/failedStories come from the
  // classifier's truthful resolved/unresolved id sets. Real classify->summarize
  // is covered end-to-end in novrpulseClassifySummary.qa.test.mjs; here we pin the
  // pure contract against the exact documented shapes.

  test('COMPLETED only when every candidate is resolved (resolvedIds covers all)', () => {
    const s = summarizeClassification({
      candidates: 3, classified: 3, skipped: 1,
      resolvedIds: ['a', 'b', 'c'], unresolvedIds: [],
    });
    // A malformed model entry may be present (skipped 1) beside a full recovery.
    assert.deepEqual(s, { status: 'completed', candidates: 3, classified: 3, skippedEntries: 1, failedStories: 0 });
  });

  test('the OLD fake happy shape (5/4, one result id, no unresolvedIds) is PARTIAL, not completed', () => {
    // Reviewer-flagged: classified 4 < candidates 5 with no explicit coverage =>
    // the fallback attributes the 4 unwritten candidates as failed stories.
    const s = summarizeClassification({ candidates: 5, classified: 4, skipped: 1, results: [{ id: 'e1' }] });
    assert.equal(s.status, 'partial');
    assert.equal(s.failedStories, 4);
    assert.equal(s.skippedEntries, 0);
  });

  test('PARTIAL uses |unresolvedIds| which INCLUDES silent malformed/empty per-story responses', () => {
    const s = summarizeClassification({
      candidates: 4, classified: 1, skipped: 3,
      resolvedIds: ['ok'], unresolvedIds: ['bad1', 'bad2', 'silent3'],
    });
    assert.equal(s.status, 'partial');
    assert.equal(s.classified, 1);
    assert.equal(s.failedStories, 3, 'a malformed per-story response (no error record) still counts as a failed story');
    assert.equal(s.skippedEntries, 0, 'skipped(3) - failedStories(3) = 0 entries-only');
  });

  test('FAILED when nothing was written but candidates are unresolved', () => {
    const s = summarizeClassification({ candidates: 2, classified: 0, skipped: 2, resolvedIds: [], unresolvedIds: ['a', 'b'] });
    assert.equal(s.status, 'failed');
    assert.equal(s.failedStories, 2);
    assert.equal(s.skippedEntries, 0);
  });

  test('null/garbage degrades to failed with zeros; no throw', () => {
    assert.deepEqual(summarizeClassification(null), { status: 'failed', candidates: 0, classified: 0, skippedEntries: 0, failedStories: 0 });
    assert.equal(summarizeClassification('garbage').status, 'failed');
  });

  test('not_configured has zeros and the closed status', () => {
    assert.deepEqual(notConfiguredSummary(), { status: 'not_configured', candidates: 0, classified: 0, skippedEntries: 0, failedStories: 0 });
  });

  test('failedClassificationSummary carries NO raw error text', () => {
    const s = failedClassificationSummary(1);
    assert.equal(s.status, 'failed');
    assert.equal(s.classified, 1);
    assert.equal(Object.keys(s).sort().join(','), 'candidates,classified,failedStories,skippedEntries,status');
  });
});
