import { test, describe, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../src/utils/prisma.js';
import { publishBriefing, previewBriefing } from '../src/controllers/briefingController.js';
import { publicOrigin } from '../src/services/publicNews.js';

// Publish → Preview → Send controller tests (owner requirement 2026-11-25).
//
// No live database and no live Plunk: the shared Prisma singleton's delegates are
// shadowed with an in-memory fake (the pattern used by novrpulseBriefing.test.mjs)
// and the global `fetch` is stubbed so the REAL plunkService request builder runs
// against a fake transport. That exercises the controller end to end — the
// renderer reuse, the guards, the test vs production send paths, the publication
// snapshot, the published stamps, and the honest 502 on a provider failure.

// ─────────────────────────────────────────────────────────────────────────────
// In-memory briefing-desk store, extended with briefingPublication.
// ─────────────────────────────────────────────────────────────────────────────

function makeStore(seed = {}) {
  const briefings = (seed.briefings ?? []).map((b) => ({ ...b }));
  const sections = (seed.sections ?? []).map((s) => ({ ...s }));
  const sectionItems = (seed.sectionItems ?? []).map((s) => ({ ...s }));
  const publishItems = (seed.publishItems ?? []).map((p) => ({
    publishedAt: null,
    ...p,
  }));
  const publications = [];

  let seq = 0;

  function withItems(section) {
    const items = sectionItems
      .filter((i) => i.sectionId === section.id)
      .sort((a, b) => a.position - b.position)
      .map((link) => ({
        ...link,
        publishItem: publishItems.find((p) => p.id === link.publishItemId) ?? null,
      }));
    return { ...section, items };
  }

  const briefing = {
    async findUnique({ where }) {
      const row = briefings.find((b) => b.id === where.id);
      if (!row) return null;
      const secs = sections
        .filter((s) => s.briefingId === row.id)
        .sort((a, b) => a.position - b.position)
        .map(withItems);
      return { ...row, sections: secs };
    },
    async updateMany({ where, data }) {
      const row=briefings.find(b=>b.id===where.id && b.publishedAt===null && (where.sendingAt!==null || !b.sendingAt));
      if(!row)return {count:0};
      Object.assign(row,data);return {count:1};
    },
    async update({ where, data }) {
      const row = briefings.find((b) => b.id === where.id);
      if (!row) throw new Error('record not found');
      Object.assign(row, data);
      return { ...row };
    },
  };

  const publishItem = {
    async update({ where, data }) {
      const row = publishItems.find((p) => p.id === where.id);
      if (!row) throw new Error('record not found');
      Object.assign(row, data);
      return { ...row };
    },
  };

  const briefingPublication = {
    async findFirst({ where, orderBy } = {}) {
      let rows = publications.filter((p) => p.briefingId === where.briefingId);
      if (orderBy?.version === 'desc') rows = rows.sort((a, b) => b.version - a.version);
      return rows[0] ? { ...rows[0] } : null;
    },
    async create({ data }) {
      seq += 1;
      const row = { id: `pub-${seq}`, ...data };
      publications.push(row);
      return { ...row };
    },
  };

  const $transaction = async (arg) => (typeof arg === 'function' ? arg(store) : Promise.all(arg));

  const store = {
    briefings,
    sections,
    sectionItems,
    publishItems,
    publications,
    briefing,
    publishItem,
    briefingPublication,
    $transaction,
  };
  return store;
}

const DELEGATES = ['briefing', 'publishItem', 'briefingPublication', '$transaction'];

async function withPrisma(store, fn) {
  const saved = new Map();
  for (const key of DELEGATES) {
    saved.set(key, {
      had: Object.prototype.hasOwnProperty.call(prisma, key),
      value: prisma[key],
    });
    Object.defineProperty(prisma, key, { value: store[key], configurable: true, writable: true });
  }
  try {
    return await fn();
  } finally {
    for (const key of DELEGATES) {
      const { had, value } = saved.get(key);
      if (had) Object.defineProperty(prisma, key, { value, configurable: true, writable: true });
      else delete prisma[key];
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Global fetch stub for the Plunk client.
// ─────────────────────────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
const calls = [];

/**
 * Install a fetch stub. `respond` maps a path to a response body (or a thrower).
 * Every call is recorded so the test can assert which Plunk endpoints were hit
 * (e.g. a test send must NOT hit a segment send).
 */
function stubFetch(routes) {
  calls.length = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    const handler = routes(path, opts);
    if (typeof handler === 'function') return handler();
    // A full Response-like object (e.g. jsonError) is returned as-is; a plain
    // object is treated as a successful JSON body.
    if (handler && typeof handler === 'object' && 'text' in handler) return handler;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(handler ?? {}),
    };
  };
}

function jsonError(status, message, code) {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify({ success: false, error: { message, code, statusCode: status } }),
  };
}

after(() => {
  globalThis.fetch = realFetch;
  for (const key of DELEGATES) delete prisma[key];
});

function fakeRes() {
  return {
    statusCode: 200,
    payload: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
    send(body) { this.payload = body; return this; },
  };
}

async function call(fn, req) {
  const res = fakeRes();
  try {
    await fn(req, res);
    return { statusCode: res.statusCode, payload: res.payload };
  } catch (error) {
    return { error };
  }
}

/** A section row with one publish item at position 0. */
function sectionWithItem({ functionId, body, templateVersion = 'canvas@1.0.0' }) {
  return {
    section: { id: `sec-${functionId}`, briefingId: 'br-1', functionId, position: functionId, state: 'ready', note: null },
    item: { id: `si-${functionId}`, sectionId: `sec-${functionId}`, publishItemId: `pi-${functionId}`, position: 0 },
    publish: { id: `pi-${functionId}`, functionId, contentType: 'briefing', body, tier: 'public', templateVersion, event: null },
  };
}

/** A seeded store with a ready briefing that has items. */
function seededStore(briefingOverrides = {}) {
  const s8 = sectionWithItem({ functionId: 8, body: 'A lead headline\n\nSUMMARY\nA summary.' });
  const s7 = sectionWithItem({ functionId: 7, body: 'A breaking item\n\nWHAT HAPPENED\nIt happened.' });
  return makeStore({
    briefings: [{ id: 'br-1', briefingDate: new Date('2026-11-25T00:00:00Z'), title: null, status: 'draft', publishedAt: null, ...briefingOverrides }],
    sections: [s8.section, s7.section, ...[1,2,3,4,5,6,9,10].map(functionId=>({id:'empty-'+functionId,briefingId:'br-1',functionId,position:functionId,state:'no_updates'}))],
    sectionItems: [s8.item, s7.item],
    publishItems: [s8.publish, s7.publish],
  });
}

beforeEach(() => { calls.length = 0; });

// ─────────────────────────────────────────────────────────────────────────────
// 1. Guards.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing publish: guards', () => {
  test('a briefing with no items is refused with 400 "Nothing to publish"', async () => {
    const store = makeStore({
      briefings: [{ id: 'br-1', briefingDate: new Date('2026-11-25T00:00:00Z'), title: null, status: 'draft' }],
      sections: [{ id: 'sec-1', briefingId: 'br-1', functionId: 1, position: 1, state: 'empty' }],
      sectionItems: [],
      publishItems: [],
    });
    stubFetch(() => ({}));
    const { error } = await withPrisma(store, () => call(publishBriefing, { user: { id: 'u', email: 'me@x.io' }, params: { id: 'br-1' }, body: { test: true } }));
    assert.ok(error);
    assert.equal(error.statusCode, 400);
    assert.equal(error.message, 'Nothing to publish');
    assert.equal(calls.length, 0, 'no Plunk call for an empty briefing');
  });

  test('an already-published briefing is refused with 409', async () => {
    const store = seededStore({ status: 'published' });
    stubFetch(() => ({}));
    const { error } = await withPrisma(store, () => call(publishBriefing, { user: { id: 'u', email: 'me@x.io' }, params: { id: 'br-1' }, body: { test: true } }));
    assert.ok(error);
    assert.equal(error.statusCode, 409);
    assert.equal(calls.length, 0);
  });

  test('an unknown briefing is a 404', async () => {
    const store = makeStore();
    stubFetch(() => ({}));
    const { error } = await withPrisma(store, () => call(publishBriefing, { user: { id: 'u' }, params: { id: 'ghost' }, body: { test: true } }));
    assert.equal(error.statusCode, 404);
  });

  test('production with no configured segment is 400 NO_SEGMENT_CONFIGURED', async () => {
    const store = seededStore();
    stubFetch(() => ({}));
    // config.novrpulse.pulseSegment is empty in the test env (no NP_PULSE_SEGMENT).
    const { error } = await withPrisma(store, () => call(publishBriefing, { user: { id: 'u' }, params: { id: 'br-1' }, body: {} }));
    assert.ok(error);
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, 'NO_SEGMENT_CONFIGURED');
    assert.match(error.message, /NP_PULSE_SEGMENT/);
    assert.equal(calls.length, 0, 'no Plunk call when no segment is configured');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Test send.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing publish: test send', () => {
  test('sends ONE transactional test to the given address and records a test row', async () => {
    const store = seededStore();
    stubFetch((path) => {
      assert.equal(path, '/v1/send');
      return { success: true, data: { emails: [{ email: 'proof-id', status: 'queued' }] } };
    });

    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', email: 'editor@novrcampaign.local' }, params: { id: 'br-1' }, body: { test: true, email: 'admin@novrcampaign.local' } }),
    );

    assert.equal(statusCode, 200);
    assert.deepEqual(payload, { sent: true, test: true, to: 'admin@novrcampaign.local' });

    assert.deepEqual(calls.map((c) => c.path), ['/v1/send']);
    assert.equal(calls[0].body.to, 'admin@novrcampaign.local');
    assert.equal(calls[0].body.subscribed, undefined);
    assert.match(calls[0].body.subject, /^\[Test\]/);
    assert.equal(store.publications[0].recipientSummary.providerId, 'proof-id');

    // Audit row written, kind 'test'; briefing NOT marked published.
    assert.equal(store.publications.length, 1);
    assert.equal(store.publications[0].kind, 'test');
    assert.equal(store.publications[0].html, null);
    assert.equal(store.briefings[0].status, 'draft');
    assert.equal(store.briefings[0].publishedAt, null);
    assert.equal(store.publishItems.every((p) => p.publishedAt === null), true);
  });

  test('defaults the test recipient to the caller when `email` is omitted', async () => {
    const store = seededStore();
    stubFetch((path) => {
      assert.equal(path, '/v1/send');
      return { success: true, data: { emails: [{ email: 'proof-id', status: 'queued' }] } };
    });

    const { payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', email: 'me@x.io' }, params: { id: 'br-1' }, body: { test: true } }),
    );
    assert.equal(payload.to, 'me@x.io');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Production send.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing publish: production send', () => {
  test('sends a campaign to the passed segment, snapshots, and marks published', async () => {
    const store = seededStore();
    stubFetch((path) => {
      if (path === '/campaigns') return { id: 'cmp-2' };
      if (path === '/campaigns/cmp-2/send') return { success: true, data: {} };
      throw new Error(`unexpected ${path}`);
    });

    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] } }),
    );

    assert.equal(statusCode, 200);
    assert.equal(payload.sent, true);
    assert.deepEqual(payload.segments, ['seg-abc']);
    assert.ok(payload.publicationId, 'a publication id is returned');

    // The campaign's create body targets the segment and carries the rendered HTML.
    const createCall = calls.find((c) => c.path === '/campaigns');
    assert.equal(createCall.body.audienceType, 'SEGMENT');
    assert.equal(createCall.body.segmentId, 'seg-abc');
    assert.ok(createCall.body.body.includes('<!DOCTYPE html>'), 'the rendered email HTML is the campaign body');
    assert.equal(createCall.body.type, 'MARKETING');
    assert.ok(calls.some((c) => c.path === '/campaigns/cmp-2/send'), 'the campaign is sent');

    // Publication snapshot written with the html + segments.
    assert.equal(store.publications.length, 1);
    assert.equal(store.publications[0].kind, 'production');
    assert.equal(store.publications[0].version, 1);
    assert.ok(store.publications[0].html.includes('<!DOCTYPE html>'));
    assert.deepEqual(store.publications[0].segments, ['seg-abc']);

    // Briefing + items marked published.
    assert.equal(store.briefings[0].status, 'published');
    assert.ok(store.briefings[0].publishedAt instanceof Date);
    assert.equal(store.publishItems.every((p) => p.publishedAt instanceof Date), true, 'every attached item is stamped');
  });

  test('a provider error becomes a 502 and does NOT mark the briefing published', async () => {
    const store = seededStore();
    stubFetch((path) => {
      if (path === '/campaigns') return { id: 'cmp-3' };
      if (path === '/campaigns/cmp-3/send') return jsonError(422, 'Segment is empty', 'EMPTY_SEGMENT');
      throw new Error(`unexpected ${path}`);
    });

    const { error } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-empty'] } }),
    );

    assert.ok(error);
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /Segment is empty/);
    assert.equal(store.publications.length, 0, 'no publication recorded on failure');
    assert.equal(store.briefings[0].status, 'draft', 'the briefing is not marked published');
    assert.equal(store.briefings[0].publishedAt, null);
    assert.equal(store.publishItems.every((p) => p.publishedAt === null), true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3b. Option A: auto-publish each story's full article at send (owner 2026-12-01).
// ─────────────────────────────────────────────────────────────────────────────

/** A section with one publish item linked to a real event id. */
function sectionWithEvent({ functionId, eventId }) {
  return {
    section: { id: `sec-${functionId}`, briefingId: 'br-1', functionId, position: functionId, state: 'ready', note: null },
    item: { id: `si-${functionId}`, sectionId: `sec-${functionId}`, publishItemId: `pi-${functionId}`, position: 0 },
    publish: {
      id: `pi-${functionId}`,
      functionId,
      contentType: 'briefing',
      body: `Head ${functionId}\n\nSUMMARY\nSomething happened on ${eventId}.`,
      tier: 'public',
      event: {
        id: eventId,
        cyberRegion: 'NG',
        // The publisher/source fallback link used when no article is published.
        canonicalUrl: `https://publisher.example/${eventId}`,
        title: `Event ${eventId}`,
        sources: [{ rawDocument: { publisherName: `Source ${eventId}`, source: { name: `Source ${eventId}` } } }],
      },
    },
  };
}

/** A store whose stories each link to a distinct event. */
function eventStore() {
  const s8 = sectionWithEvent({ functionId: 8, eventId: 'ev-8' });
  const s7 = sectionWithEvent({ functionId: 7, eventId: 'ev-7' });
  const manual = sectionWithItem({ functionId: 1, body: 'Manual piece\n\nSUMMARY\nWritten by us.' });
  return makeStore({
    briefings: [{ id: 'br-1', briefingDate: new Date('2026-11-25T00:00:00Z'), title: null, status: 'draft', publishedAt: null }],
    sections: [s8.section, s7.section, manual.section, ...[2,3,4,5,6,9,10].map((functionId) => ({ id: 'empty-' + functionId, briefingId: 'br-1', functionId, position: functionId, state: 'no_updates' }))],
    sectionItems: [s8.item, s7.item, manual.item],
    publishItems: [s8.publish, s7.publish, manual.publish],
  });
}

function stubCampaign(path) {
  if (path === '/campaigns') return { id: 'cmp-art' };
  if (path === '/campaigns/cmp-art/send') return { success: true, data: {} };
  throw new Error(`unexpected ${path}`);
}

describe('briefing publish: Option A auto-publishes full articles', () => {
  test('generates + publishes each linked event, reports a summary, and the send succeeds', async () => {
    const store = eventStore();
    stubFetch(stubCampaign);
    const saved = [];
    const generated = new Set();
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const deps = {
      isEligible: async () => true,
      // Before generation the record has no draft; after generation it does.
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, articleApprovedAt: null, articlePublished: null, cyberRegion: 'NG' }),
      generateArticle: async (id) => { generated.add(id); return { version: 1 }; },
      saveArticle: async (id, version, article, opts) => { saved.push({ id, version, article, opts }); },
    };

    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'user-9', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );

    assert.equal(statusCode, 200);
    assert.equal(payload.sent, true);
    assert.deepEqual(payload.articles, [
      { eventId: 'ev-7', status: 'published' },
      { eventId: 'ev-8', status: 'published' },
    ]);
    assert.deepEqual(payload.articleSummary, { published: 2, skipped: 0, failed: 0 });
    // The manually-authored piece (no event) is never an article candidate.
    assert.equal(payload.articles.some((a) => a.eventId === null || a.eventId === undefined), false);
    // Both events were published via saveArticle with the authenticated actor,
    // and only the manuscript fields were passed (no leak of draft metadata).
    assert.equal(saved.length, 2);
    assert.deepEqual(saved.map((s) => s.id).sort(), ['ev-7', 'ev-8']);
    assert.equal(saved.every((s) => s.opts.publishBy === 'user-9'), true);
    assert.equal(saved.every((s) => s.opts.region === 'NG'), true);
    assert.deepEqual(Object.keys(saved[0].article).sort(), ['headline', 'sections', 'standfirst']);
    // The email still went out and the briefing is published.
    assert.equal(store.briefings[0].status, 'published');
    assert.ok(calls.some((c) => c.path === '/campaigns/cmp-art/send'));
  });

  test('an already-published article is left as is (skipped)', async () => {
    const store = eventStore();
    stubFetch(stubCampaign);
    let saves = 0;
    const deps = {
      isEligible: async () => true,
      reviewRecord: async () => ({ articleVersion: 3, articleDraft: { headline: 'x', standfirst: 'y', sections: [] }, articleApprovedAt: new Date(), articlePublished: { headline: 'x' }, cyberRegion: 'NG' }),
      generateArticle: async () => { throw new Error('should not generate'); },
      saveArticle: async () => { saves += 1; },
    };

    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );

    assert.equal(statusCode, 200);
    assert.deepEqual(payload.articleSummary, { published: 0, skipped: 2, failed: 0 });
    assert.ok(payload.articles.every((a) => a.status === 'skipped' && a.reason === 'already published'));
    assert.equal(saves, 0);
  });

  test('an ineligible event is skipped', async () => {
    const store = eventStore();
    stubFetch(stubCampaign);
    const generated = new Set();
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const deps = {
      isEligible: async (id) => id === 'ev-8',
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, cyberRegion: 'NG' }),
      generateArticle: async (id) => { generated.add(id); return { version: 1 }; },
      saveArticle: async () => {},
    };

    const { payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );
    assert.equal(payload.articleSummary.published, 1);
    assert.equal(payload.articleSummary.skipped, 1);
    assert.equal(payload.articles.find((a) => a.eventId === 'ev-7').reason, 'not eligible for an article');
  });

  test('a generation failure for ONE story does not fail the send and the others are unaffected', async () => {
    const store = eventStore();
    stubFetch(stubCampaign);
    const saved = [];
    const generated = new Set();
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const deps = {
      isEligible: async () => true,
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, cyberRegion: 'NG' }),
      generateArticle: async (id) => {
        if (id === 'ev-8') throw Object.assign(new Error('The source does not support a complete story.'), { statusCode: 422 });
        generated.add(id);
        return { version: 1 };
      },
      saveArticle: async (id) => { saved.push(id); },
    };

    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );

    assert.equal(statusCode, 200, 'the send still succeeds');
    assert.equal(payload.sent, true);
    assert.deepEqual(payload.articleSummary, { published: 1, skipped: 0, failed: 1 });
    const failed = payload.articles.find((a) => a.status === 'failed');
    assert.equal(failed.eventId, 'ev-8');
    assert.match(failed.reason, /does not support a complete story/);
    assert.deepEqual(saved, ['ev-7'], 'the other story is still published');
    // The failure did not unmark the email publish.
    assert.equal(store.briefings[0].status, 'published');
    assert.ok(calls.some((c) => c.path === '/campaigns/cmp-art/send'), 'the email was still sent');
  });

  test('a test send never runs the article pass', async () => {
    const store = eventStore();
    stubFetch(() => ({ success: true, data: { emails: [{ email: 'p', status: 'queued' }] } }));
    let touched = false;
    const deps = { isEligible: async () => { touched = true; return true; } };

    const { payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', email: 'me@x.io' }, params: { id: 'br-1' }, body: { test: true }, briefingArticleDeps: deps }),
    );
    assert.equal(payload.test, true);
    assert.equal(payload.articles, undefined, 'no article pass on a test send');
    assert.equal(touched, false);
  });

  // ORDERING (owner fix 2026-12-03): the article pass runs BEFORE the send and is
  // AWAITED inline. Without a deps seam the DEFAULT deps run; the pass is still
  // synchronous with respect to the send, so its result is in the response and the
  // pass completed before the campaign was dispatched.
  test('the article pass runs INLINE BEFORE the send (no deps seam)', async () => {
    const store = eventStore();
    // Stub the default pass's Prisma eligibility probe so the pass runs without a
    // database: neither event is eligible → both skipped → no site link.
    const realNpEvent = prisma.npEvent;
    prisma.npEvent = { findFirst: async () => null };
    try {
      stubFetch(stubCampaign);
      const { statusCode, payload } = await withPrisma(store, () =>
        call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] } }),
      );

      assert.equal(statusCode, 200);
      assert.equal(payload.sent, true);
      // The pass completed inline BEFORE the response, so its result is present.
      assert.equal(payload.articlePass, 'completed', 'the pass is completed, not scheduled');
      assert.ok(Array.isArray(payload.articles), 'per-story article result is in the response');
      assert.ok(payload.articleSummary, 'the article summary is in the response');
      // The email still went out and the briefing is published.
      assert.ok(calls.some((c) => c.path === '/campaigns/cmp-art/send'), 'the email was still sent');
      assert.equal(store.briefings[0].status, 'published');
    } finally {
      if (realNpEvent === undefined) delete prisma.npEvent;
      else prisma.npEvent = realNpEvent;
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2b. REGRESSION (2026-12-14): manually typed pieces are not truncated, and the
// preview endpoint and the fake send render the SAME full text.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing publish: manual pieces are never truncated (preview = send)', () => {
  const LONG_FINAL =
    'This long closing sentence is intentionally well over the two-hundred-and-forty character teaser budget so a teaser-based render would silently drop its tail — which is exactly the defect being repaired here, since an editor typed every word of it.';

  function manualStore() {
    const s6 = sectionWithItem({
      functionId: 6,
      templateVersion: 'manual@2.0.0',
      body: [
        'Manual outreach headline',
        '',
        'WHAT WE DID',
        'First outreach paragraph.',
        '',
        'SECOND HEADING',
        'Second outreach paragraph.',
        '',
        LONG_FINAL,
      ].join('\n'),
    });
    return makeStore({
      briefings: [{ id: 'br-1', briefingDate: new Date('2026-11-25T00:00:00Z'), title: null, status: 'draft', publishedAt: null }],
      sections: [s6.section, ...[1, 2, 3, 4, 5, 7, 8, 9, 10].map((functionId) => ({ id: 'empty-' + functionId, briefingId: 'br-1', functionId, position: functionId, state: 'no_updates' }))],
      sectionItems: [s6.item],
      publishItems: [s6.publish],
    });
  }

  test('the preview renders the full manual text (paragraphs, headings, long sentence)', async () => {
    const store = manualStore();
    const { statusCode, payload } = await withPrisma(store, () => call(previewBriefing, { params: { id: 'br-1' } }));
    assert.equal(statusCode, 200);
    assert.ok(payload.html.includes('WHAT WE DID'), 'uppercase heading preserved');
    assert.ok(payload.html.includes('First outreach paragraph.'));
    assert.ok(payload.html.includes('Second outreach paragraph.'));
    assert.ok(payload.html.includes(LONG_FINAL), 'the full final sentence is present');
  });

  test('the fake send carries the same full manual text as the preview', async () => {
    const store = manualStore();
    stubFetch((path) => {
      if (path === '/campaigns') return { id: 'cmp-manual' };
      if (path === '/campaigns/cmp-manual/send') return { success: true, data: {} };
      throw new Error(`unexpected ${path}`);
    });

    const previewRes = await withPrisma(store, () => call(previewBriefing, { params: { id: 'br-1' } }));
    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] } }),
    );
    assert.equal(statusCode, 200);
    assert.equal(payload.sent, true);

    const sendHtml = calls.find((c) => c.path === '/campaigns').body.body;
    assert.ok(sendHtml.includes(LONG_FINAL), 'the sent email carries the full final sentence');
    assert.ok(sendHtml.includes('WHAT WE DID'), 'the sent email keeps the uppercase heading');
    assert.equal(sendHtml, previewRes.payload.html, 'manual-only preview and send are byte-identical');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3c. FIX 1: ordering (pass BEFORE send) + FIX 2: both links per story.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing publish: ordering + per-story links', () => {
  test('the article pass runs BEFORE the send — the published article exists when the send is dispatched', async () => {
    const store = eventStore();
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const saved = new Set(); // event ids whose article was published by the pass
    const generated = new Set();
    const deps = {
      isEligible: async () => true,
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, cyberRegion: 'NG' }),
      generateArticle: async (id) => { generated.add(id); return { version: 1 }; },
      saveArticle: async (id) => { saved.add(id); },
    };

    // At the exact moment the campaign is created (the send), every event that the
    // pass claims to have published for the email MUST already have been saved.
    let savedAtSend = null;
    stubFetch((path) => {
      if (path === '/campaigns') {
        savedAtSend = new Set(saved);
        return { id: 'cmp-order' };
      }
      if (path === '/campaigns/cmp-order/send') return { success: true, data: {} };
      throw new Error(`unexpected ${path}`);
    });

    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );

    assert.equal(statusCode, 200);
    assert.deepEqual(payload.articleSummary, { published: 2, skipped: 0, failed: 0 });
    // ORDERING: both articles were saved BEFORE the campaign was dispatched.
    assert.ok(savedAtSend, 'the send ran');
    assert.deepEqual([...savedAtSend].sort(), ['ev-7', 'ev-8'], 'both articles were live before the send');
  });

  test('a story whose article was NOT published links to the publisher (no dead /news/ link)', async () => {
    const store = eventStore();
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const generated = new Set();
    const deps = {
      // Only ev-8 is eligible; ev-7 is skipped (ineligible) → not on the site.
      isEligible: async (id) => id === 'ev-8',
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, cyberRegion: 'NG' }),
      generateArticle: async (id) => { generated.add(id); return { version: 1 }; },
      saveArticle: async () => {},
    };

    stubFetch((path) => {
      if (path === '/campaigns') return { id: 'cmp-links' };
      if (path === '/campaigns/cmp-links/send') return { success: true, data: {} };
      throw new Error(`unexpected ${path}`);
    });
    const { payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );
    assert.equal(payload.articleSummary.published, 1);
    assert.equal(payload.articleSummary.skipped, 1);
    assert.equal(payload.articles.find((a) => a.eventId === 'ev-7').reason, 'not eligible for an article');

    const body = calls.find((c) => c.path === '/campaigns').body.body;
    // The un-published ev-7 story must NOT carry a dead /news/ link …
    assert.ok(!body.includes(publicOrigin + '/news/ev-7'), 'no dead /news/ link for the un-published story');
    // … it must link to the publisher instead.
    assert.ok(body.includes('https://publisher.example/ev-7'), 'the un-published story links to its publisher');
    // The published ev-8 story DOES get its NovrPulse article link …
    assert.ok(body.includes(publicOrigin + '/news/ev-8'), 'the published story links to our article');
  });

  test('a published story renders BOTH the NovrPulse article link and the source link', async () => {
    const store = eventStore();
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const generated = new Set();
    const deps = {
      isEligible: async () => true,
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, cyberRegion: 'NG' }),
      generateArticle: async (id) => { generated.add(id); return { version: 1 }; },
      saveArticle: async () => {},
    };
    stubFetch(stubCampaign);
    await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );
    const body = calls.find((c) => c.path === '/campaigns').body.body;
    assert.ok(body.includes(publicOrigin + '/news/ev-8'), 'the NovrPulse article link is present');
    assert.ok(body.includes('Read the full story on NovrPulse'), 'the NovrPulse link is labelled');
    assert.ok(body.includes('https://publisher.example/ev-8'), 'the source/publisher link is present');
    assert.ok(body.includes('Source ev-8'), 'the source link is labelled with the publisher name');
  });

  test('when no article can be published the send proceeds and stories fall back to publisher links', async () => {
    const store = eventStore();
    // Every story fails inside the per-story guard: the walk continues, the send
    // still goes out, and no story gets a /news/ link.
    const deps = {
      isEligible: async () => true,
      reviewRecord: async () => { throw new Error('cannot prepare a draft'); },
    };
    stubFetch(stubCampaign);
    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );
    assert.equal(statusCode, 200, 'the send still succeeds');
    assert.equal(payload.sent, true);
    assert.equal(payload.articleSummary.failed, 2, 'both stories failed to publish');
    const body = calls.find((c) => c.path === '/campaigns').body.body;
    assert.ok(!body.includes(publicOrigin + '/news/'), 'no /news/ link when no article is live');
    assert.ok(body.includes('https://publisher.example/ev-8'), 'the story falls back to the publisher link');
  });

  test('a catastrophic pass failure is caught and the send still proceeds with publisher fallback links', async () => {
    const store = eventStore();
    // Force the pass walk itself to throw (outside the per-story catch) by making
    // an injected dep getter throw when the deps object is destructured.
    const deps = {
      get isEligible() { throw new Error('catastrophic'); },
    };
    stubFetch(stubCampaign);
    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );
    assert.equal(statusCode, 200, 'the send still succeeds');
    assert.equal(payload.sent, true);
    assert.equal(payload.articlePass, 'failed', 'the response says the pass failed');
    assert.deepEqual(payload.articleSummary, { published: 0, skipped: 0, failed: 0 });
    const body = calls.find((c) => c.path === '/campaigns').body.body;
    assert.ok(!body.includes(publicOrigin + '/news/'), 'no /news/ link when the pass failed');
    assert.ok(body.includes('https://publisher.example/ev-8'), 'the story falls back to the publisher link');
  });

  // AUTHZ (security fix 2026-12-03): publishing a full public article is ADMIN-only
  // (`/articles/:id/publish` requires ADMIN). Because the article pass publishes as
  // a side effect of sending, a non-ADMIN (e.g. SENDER) must NOT run it.
  test('a SENDER send skips the pass, publishes nothing, and uses publisher links', async () => {
    const store = eventStore();
    // The seam would publish if it ran — but it must never be invoked for a SENDER.
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const generated = new Set();
    const saved = [];
    const deps = {
      isEligible: async () => true,
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, cyberRegion: 'NG' }),
      generateArticle: async (id) => { generated.add(id); return { version: 1 }; },
      saveArticle: async (id) => { saved.push(id); },
    };
    stubFetch(stubCampaign);

    const { statusCode, payload } = await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'sender-1', role: 'SENDER' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );

    assert.equal(statusCode, 200, 'the email still goes out');
    assert.equal(payload.sent, true);
    assert.equal(payload.articlePass, 'skipped', 'the pass is skipped for a non-ADMIN');
    assert.deepEqual(payload.articleSummary, { published: 0, skipped: 0, failed: 0 });
    assert.deepEqual(payload.articles, []);
    assert.deepEqual(saved, [], 'no article was published for a SENDER');
    const body = calls.find((c) => c.path === '/campaigns').body.body;
    assert.ok(!body.includes(publicOrigin + '/news/'), 'a SENDER send emits NO /news/ links');
    assert.ok(body.includes('https://publisher.example/ev-8'), 'stories use publisher fallback links');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Preview byte-identity — the send uses the SAME renderer as the preview.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing publish: renderer parity', () => {
  test('the campaign body is byte-identical to the preview endpoint output', async () => {
    const store = seededStore();
    stubFetch((path) => {
      if (path === '/campaigns') return { id: 'cmp-4' };
      if (path === '/campaigns/cmp-4/send') return {};
      throw new Error(`unexpected ${path}`);
    });

    // 1. What the preview endpoint returns for the same briefing.
    const previewRes = await withPrisma(store, () => call(previewBriefing, { params: { id: 'br-1' } }));
    const previewHtml = previewRes.payload.html;

    // 2. What the publish send puts in the campaign body.
    await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] } }),
    );
    const sendHtml = calls.find((c) => c.path === '/campaigns').body.body;

    assert.equal(sendHtml, previewHtml, 'the sent email is byte-identical to the preview');
  });

  // DIVERGENCE (2026-12-03): for an EVENT-BEARING story that the article pass does
  // NOT publish into a site article, the preview shows the site link OPTIMISTICALLY
  // (the preview endpoint has no publish information) while the sent email falls
  // back to the publisher link. This pins the intended divergence so a future change
  // cannot silently re-add optimistic send links.
  test('an event-bearing un-published story links to /news/ in the preview but to the publisher in the sent email', async () => {
    const store = eventStore();
    // ev-7 is ineligible → skipped → NOT on the site; ev-8 publishes.
    const draft = { headline: 'Full headline', standfirst: 'A standfirst.', sections: [{ heading: 'H', paragraphs: ['P'] }] };
    const generated = new Set();
    const deps = {
      isEligible: async (id) => id === 'ev-8',
      reviewRecord: async (id) => ({ articleVersion: generated.has(id) ? 1 : 0, articleDraft: generated.has(id) ? draft : null, cyberRegion: 'NG' }),
      generateArticle: async (id) => { generated.add(id); return { version: 1 }; },
      saveArticle: async () => {},
    };
    stubFetch((path) => {
      if (path === '/campaigns') return { id: 'cmp-diverge' };
      if (path === '/campaigns/cmp-diverge/send') return { success: true, data: {} };
      throw new Error(`unexpected ${path}`);
    });

    // 1. Preview: the site link is optimistic for the un-published ev-7 story.
    const previewRes = await withPrisma(store, () => call(previewBriefing, { params: { id: 'br-1' } }));
    const previewHtml = previewRes.payload.html;
    assert.ok(previewHtml.includes(publicOrigin + '/news/ev-7'), 'the preview optimistically shows a /news/ link');
    assert.ok(previewHtml.includes('Read the full story on NovrPulse'), 'the preview labels the optimistic site link');

    // 2. Send: ev-7's article was NOT published, so the email uses the publisher link.
    await withPrisma(store, () =>
      call(publishBriefing, { user: { id: 'u', role: 'ADMIN' }, params: { id: 'br-1' }, body: { segments: ['seg-abc'] }, briefingArticleDeps: deps }),
    );
    const sendHtml = calls.find((c) => c.path === '/campaigns').body.body;
    assert.ok(!sendHtml.includes(publicOrigin + '/news/ev-7'), 'the sent email has NO /news/ link for the un-published story');
    assert.ok(sendHtml.includes('https://publisher.example/ev-7'), 'the sent email falls back to the publisher link');
    // The published ev-8 story still gets its site link in the send.
    assert.ok(sendHtml.includes(publicOrigin + '/news/ev-8'), 'the published story keeps its /news/ link');

    assert.notEqual(sendHtml, previewHtml, 'preview and send intentionally diverge for un-published event-bearing stories');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Route guard.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing publish: route', () => {
  test('the publish POST route is registered', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const path = fileURLToPath(new URL('../src/routes/briefingRoutes.js', import.meta.url));
    const text = await readFile(path, 'utf8');
    assert.match(
      text,
      /router\.post\('\/:id\/publish',\s*asyncHandler\(briefingController\.publishBriefing\)\);/,
      'the publish route must be registered',
    );
  });
});
