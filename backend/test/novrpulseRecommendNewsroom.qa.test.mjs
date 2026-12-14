import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../src/utils/prisma.js';
import { recommendEvents, recommendCandidates } from '../src/services/novrpulse/aiDraft.js';
import { recommendSchema } from '../src/controllers/aiDraftController.js';

// ADVERSARIAL QA — newsroom-first recommender (feat/wizard-newsroom-first).
//
// Written independently of the author. The LLM is STUBBED and the DB is an
// in-memory fake; no network, no real provider calls. This file mirrors the
// established harness pattern (novrpulseAiDraft.test.mjs / novrpulseDedup.test.mjs)
// but is self-contained so it exercises the service on its own terms and does
// not depend on the author's suite being loaded.
//
// Focus: the `source` contract and the fallback semantics, cross-checked against
// the actual candidate pool handed to the model.

// ─────────────────────────────────────────────────────────────────────────────
// In-memory stand-in (faithful to the harness used elsewhere)
// ─────────────────────────────────────────────────────────────────────────────

function makeStore(seed = {}) {
  const events = (seed.events ?? []).map((e) => ({ ...e }));
  const items = (seed.items ?? []).map((i) => ({
    approvedAt: null,
    rejectedAt: null,
    publishedAt: null,
    withdrawnAt: null,
    ...i,
  }));
  const pivot = (seed.pivot ?? []).map((p) => ({ ...p }));
  const judgements = (seed.judgements ?? []).map((j) => ({ ...j }));
  let itemSeq = 0;
  let ajSeq = 0;

  // Does one publish item satisfy a Prisma publish-item `where`? Null constraints
  // match a missing column (undefined ~ NULL) and `createdAt:{gte}` is the 24h
  // "in play" cutoff.
  function matchesPublishItem(p, where = {}) {
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('gte' in v) return p[k] instanceof Date && p[k].getTime() >= new Date(v.gte).getTime();
        if ('in' in v) return v.in.includes(p[k]);
        if ('not' in v) return p[k] !== v.not;
      }
      if (v === null) return p[k] === null || p[k] === undefined;
      return p[k] === v;
    });
  }

  // `eq` evaluates a Prisma-style WHERE, including the relation filter the
  // recommender pushes into SQL (`publishItems: { none | some: {...} }`), so the
  // 24h in-play exclusion is modelled faithfully.
  function eq(row, where = {}) {
    return Object.entries(where).every(([k, v]) => {
      if (k === 'publishItems' && v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
        const items = row.publishItems ?? [];
        if ('none' in v) return !items.some((p) => matchesPublishItem(p, v.none));
        if ('some' in v) return items.some((p) => matchesPublishItem(p, v.some));
      }
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('not' in v) return row[k] !== v.not;
        if ('in' in v) return v.in.includes(row[k]);
        if ('gte' in v) return row[k] instanceof Date && row[k].getTime() >= new Date(v.gte).getTime();
      }
      return row[k] === v;
    });
  }

  const npEvent = {
    async findUnique({ where }) {
      return events.find((e) => e.id === where.id) ?? null;
    },
    async findMany({ where = {}, orderBy, take } = {}) {
      let rows = events.filter((e) => eq(e, where));
      // Honour BOTH the legacy single-key and the new array form
      // [{publishedAt:'desc'},{createdAt:'desc'},{id:'desc'}]. Sorting only; the
      // assertions are unchanged - this just models Prisma's deterministic order.
      if (orderBy) {
        const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
        const cmp = (a, b) => {
          for (const clause of clauses) {
            const [key, dir] = Object.entries(clause)[0];
            const av = key === 'publishedAt' || key === 'createdAt' ? (a[key]?.getTime?.() ?? 0) : a[key];
            const bv = key === 'publishedAt' || key === 'createdAt' ? (b[key]?.getTime?.() ?? 0) : b[key];
            const order = dir === 'desc' ? -1 : 1;
            if (av < bv) return -1 * order;
            if (av > bv) return 1 * order;
          }
          return 0;
        };
        rows = [...rows].sort(cmp);
      }
      if (typeof take === 'number') rows = rows.slice(0, take);
      return rows.map((e) => ({
        id: e.id,
        title: e.title,
        summary: e.summary ?? '',
        publishedAt: e.publishedAt ?? null,
        cyberRegion: e.cyberRegion ?? null,
        publishItems: (e.publishItems ?? []).filter(
          (p) => (p.withdrawnAt === null || p.withdrawnAt === undefined)
            && (p.publishedAt === null || p.publishedAt === undefined)
            && (p.rejectedAt === null || p.rejectedAt === undefined),
        ),
        sources: e.sources ?? [],
      }));
    },
  };

  const publishItem = {
    async create({ data }) {
      itemSeq += 1;
      const row = { id: `pi-${itemSeq}`, createdAt: new Date(), updatedAt: new Date(), approvedAt: null, rejectedAt: null, publishedAt: null, withdrawnAt: null, ...data };
      items.push(row);
      return { ...row };
    },
    async findFirst({ where } = {}) {
      return items.find((row) => eq(row, where)) ?? null;
    },
    async update({ where, data }) {
      const row = items.find((r) => r.id === where.id);
      if (!row) throw new Error(`publishItem.update: no row ${where.id}`);
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    },
  };

  const publishItemEvent = {
    async create({ data }) {
      pivot.push({ ...data });
      return { ...data };
    },
  };

  const aiJudgement = {
    async create({ data }) {
      ajSeq += 1;
      const row = {
        id: `aj-${ajSeq}`,
        createdAt: new Date(),
        reviewedAt: null,
        reason: null,
        reviewerId: null,
        confidence: null,
        rationale: null,
        detail: null,
        outcome: 'pending',
        ...data,
      };
      judgements.push(row);
      return { ...row };
    },
  };

  const store = { events, items, pivot, judgements, npEvent, publishItem, publishItemEvent, aiJudgement };
  store.$transaction = async (arg) => (typeof arg === 'function' ? arg(store) : Promise.all(arg));
  return store;
}

const DELEGATES = ['npEvent', 'publishItem', 'publishItemEvent', 'aiJudgement', '$transaction'];

async function withPrisma(store, fn) {
  const saved = new Map();
  for (const key of DELEGATES) {
    saved.set(key, { had: Object.prototype.hasOwnProperty.call(prisma, key), value: prisma[key] });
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

after(() => {
  for (const key of DELEGATES) delete prisma[key];
});

/** An LLM stub returning a fixed result; records the requests it received. */
function stubLlm(result, model = 'stub-frontier') {
  const calls = [];
  return {
    calls,
    async complete(request) {
      calls.push(request);
      return typeof result === 'function' ? result(request) : result;
    },
    model: () => model,
  };
}

function event(over = {}) {
  return {
    id: 'evt-1',
    title: 'NCC issues SIM-swap advisory to telecom operators',
    summary: 'The NCC told operators to warn subscribers about SIM-swap fraud.',
    publishedAt: new Date(),
    sources: [
      { rawDocument: { body: 'body', url: 'https://ncc.example/a', source: { name: 'NCC' } } },
    ],
    publishItems: [],
    entities: [],
    isCybersecurity: true,
    ...over,
  };
}

/** A pickup that is "in play" for this edition (live, not withdrawn/published/rejected). */
function inPlayItem(id = 'pi-x') {
  return { id, withdrawnAt: null, publishedAt: null, rejectedAt: null, createdAt: new Date() };
}

/** Extract the titles the model actually saw in the CANDIDATES prompt. */
function promptTitles(prompt) {
  return prompt
    .split('\n')
    .filter((l) => l.startsWith('1. TITLE:') || /^\s*\d+\. TITLE:/.test(l))
    .map((l) => l.replace(/^\s*\d+\. TITLE:\s*/, ''));
}

/** Map a candidate title to its event id for cross-checks. */
function idOfTitle(store, title) {
  return store.events.find((e) => e.title === title)?.id ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Restricted ids that ARE eligible → exactly those, source:'newsroom'
// ─────────────────────────────────────────────────────────────────────────────

describe('QA recommend — restricted pool is exactly the eligible ids', () => {
  test('candidates are EXACTLY the eligible restricted ids; source:newsroom', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'nr-1', title: 'NR one', publishedAt: new Date(now) }),
        event({ id: 'nr-2', title: 'NR two', publishedAt: new Date(now - 60_000) }),
        event({ id: 'nr-3', title: 'NR three', publishedAt: new Date(now - 120_000) }),
        event({ id: 'other', title: 'Other wire', publishedAt: new Date(now - 5_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 3, restrictToEventIds: ['nr-1', 'nr-2', 'nr-3'], llm }),
    );

    assert.equal(out.source, 'newsroom');

    // The pool handed to the model is a SET-equality match on the restricted ids.
    const titles = promptTitles(llm.calls[0].prompt);
    const ids = titles.map((t) => idOfTitle(store, t)).sort();
    assert.deepEqual(ids, ['nr-1', 'nr-2', 'nr-3']);
    assert.equal(titles.includes('Other wire'), false, 'unrestricted candidate must not leak in');

    // Returned picks only ever come from the restricted set.
    const pickedIds = out.recommendations[0].judgements.map((j) => j.eventId);
    for (const id of pickedIds) assert.ok(['nr-1', 'nr-2', 'nr-3'].includes(id));
  });

  test('a subset of eligible ids restricts the pool (extra eligible ids excluded)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'nr-1', title: 'Chosen NR one', publishedAt: new Date(now) }),
        event({ id: 'nr-2', title: 'Chosen NR two', publishedAt: new Date(now - 60_000) }),
        // Eligible but NOT in the restricted set.
        event({ id: 'nr-3', title: 'Not chosen NR', publishedAt: new Date(now - 200) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['nr-1', 'nr-2'], llm }),
    );

    assert.equal(out.source, 'newsroom');
    const titles = promptTitles(llm.calls[0].prompt);
    assert.equal(titles.includes('Not chosen NR'), false, 'eligible-but-unrestricted must be excluded');
    assert.deepEqual(titles.sort(), ['Chosen NR one', 'Chosen NR two']);
  });

  test('the model can only pick restricted ids — a pick index maps into the restricted pool', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'nr-1', title: 'Alpha', publishedAt: new Date(now) }),
        event({ id: 'nr-2', title: 'Beta', publishedAt: new Date(now - 60_000) }),
        event({ id: 'other', title: 'Gamma', publishedAt: new Date(now - 120_000) }),
      ],
    });
    // Pick index 2 → the second candidate in the restricted pool = nr-2 (not 'other').
    const llm = stubLlm({ picks: [{ index: 2, reason: 'second fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['nr-1', 'nr-2'], llm }),
    );
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['nr-2']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Restricted ids ALL ineligible → fallback, source:'recommendation', non-empty
// ─────────────────────────────────────────────────────────────────────────────

describe('QA recommend — restricted pool empty falls back', () => {
  test('all restricted ids non-cyber → fallback to full pool, source:recommendation, non-empty', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'nc', title: 'Fintech round', publishedAt: new Date(now), isCybersecurity: false }),
        event({ id: 'cy', title: 'Ransomware incident', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'cyber fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['nc'], llm }),
    );

    assert.equal(out.source, 'recommendation');
    const titles = promptTitles(llm.calls[0].prompt);
    assert.deepEqual(titles, ['Ransomware incident'], 'the fallback pool is the normal eligible set');
    assert.ok(out.recommendations[0].judgements.length > 0, 'fallback yields a non-empty pick');
  });

  test('all restricted ids out of the publishedAt window → fallback, source:recommendation', async () => {
    // RECOMMEND_WINDOW_HOURS = 168. 30 days old is far outside.
    const now = Date.now();
    const thirtyDays = 30 * 24 * 3_600_000;
    const store = makeStore({
      events: [
        event({ id: 'old', title: 'Ancient story', publishedAt: new Date(now - thirtyDays) }),
        event({ id: 'fresh', title: 'Fresh cyber story', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['old'], llm }),
    );

    assert.equal(out.source, 'recommendation');
    assert.deepEqual(promptTitles(llm.calls[0].prompt), ['Fresh cyber story']);
  });

  test('all restricted ids already drafted <24h (in play) → fallback, source:recommendation', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'drafted', title: 'Already in play', publishedAt: new Date(now), publishItems: [inPlayItem()] }),
        event({ id: 'open', title: 'Open candidate', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['drafted'], llm }),
    );

    assert.equal(out.source, 'recommendation');
    assert.deepEqual(promptTitles(llm.calls[0].prompt), ['Open candidate'],
      'the fallback excludes the in-play event too');
  });

  test('restricted ids that do not exist at all → fallback, source:recommendation', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [event({ id: 'live', title: 'Live cyber', publishedAt: new Date(now) })],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['ghost-a', 'ghost-b'], llm }),
    );

    assert.equal(out.source, 'recommendation');
    assert.deepEqual(promptTitles(llm.calls[0].prompt), ['Live cyber']);
  });

  test('restricted pool empty AND normal pool empty → recommendations empty, source:recommendation, no LLM call', async () => {
    const store = makeStore({ events: [] });
    const llm = stubLlm({ picks: [] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [1, 7], limit: 2, restrictToEventIds: ['ghost'], llm }),
    );

    assert.equal(out.source, 'recommendation');
    assert.equal(out.recommendations.length, 2);
    assert.ok(out.recommendations.every((r) => r.judgements.length === 0));
    assert.equal(llm.calls.length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Mixed (some eligible, some not) → only the eligible ones, source:'newsroom'
// ─────────────────────────────────────────────────────────────────────────────

describe('QA recommend — mixed restricted set', () => {
  test('one eligible + one non-cyber → pool has only the eligible one', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'ok', title: 'Eligible cyber', publishedAt: new Date(now) }),
        event({ id: 'bad', title: 'Non-cyber', publishedAt: new Date(now - 60_000), isCybersecurity: false }),
        event({ id: 'other', title: 'Unrestricted cyber', publishedAt: new Date(now - 120_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 3, restrictToEventIds: ['ok', 'bad'], llm }),
    );

    assert.equal(out.source, 'newsroom');
    assert.deepEqual(promptTitles(llm.calls[0].prompt), ['Eligible cyber']);
  });

  test('one eligible + one already-drafted → pool has only the eligible one', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'ok', title: 'Eligible cyber', publishedAt: new Date(now) }),
        event({ id: 'used', title: 'In play', publishedAt: new Date(now - 60_000), publishItems: [inPlayItem()] }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['ok', 'used'], llm }),
    );

    assert.equal(out.source, 'newsroom');
    assert.deepEqual(promptTitles(llm.calls[0].prompt), ['Eligible cyber']);
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['ok']);
  });

  test('one eligible + one out-of-window → pool has only the eligible one', async () => {
    const now = Date.now();
    const thirtyDays = 30 * 24 * 3_600_000;
    const store = makeStore({
      events: [
        event({ id: 'ok', title: 'Eligible cyber', publishedAt: new Date(now) }),
        event({ id: 'stale', title: 'Stale story', publishedAt: new Date(now - thirtyDays) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['ok', 'stale'], llm }),
    );

    assert.equal(out.source, 'newsroom');
    assert.deepEqual(promptTitles(llm.calls[0].prompt), ['Eligible cyber']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Empty array / undefined → current behaviour, source:'recommendation'
// ─────────────────────────────────────────────────────────────────────────────

describe('QA recommend — no effective restriction', () => {
  test('undefined restrictToEventIds → source:recommendation, full pool', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'e1', title: 'Story one', publishedAt: new Date(now) }),
        event({ id: 'e2', title: 'Story two', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));
    assert.equal(out.source, 'recommendation');
    assert.deepEqual(promptTitles(llm.calls[0].prompt).sort(), ['Story one', 'Story two']);
  });

  test('empty array [] → source:recommendation, full pool (treated as no restriction)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'e1', title: 'Story one', publishedAt: new Date(now) }),
        event({ id: 'e2', title: 'Story two', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: [], llm }),
    );
    assert.equal(out.source, 'recommendation');
    assert.deepEqual(promptTitles(llm.calls[0].prompt).sort(), ['Story one', 'Story two']);
  });

  test('recommendCandidates([]) reports source:recommendation with the normal pool', async () => {
    // `recommendCandidates` takes `now` as a Date (it calls now.getTime()).
    const now = new Date();
    const store = makeStore({ events: [event({ id: 'e1', title: 'Story one', publishedAt: now })] });
    const r = await withPrisma(store, () => recommendCandidates({ now, restrictToEventIds: [] }));
    assert.equal(r.source, 'recommendation');
    assert.deepEqual(r.candidates.map((c) => c.id), ['e1']);
  });

  test('recommendCandidates with no opts reports source:recommendation', async () => {
    const now = new Date();
    const store = makeStore({ events: [event({ id: 'e1', title: 'Story one', publishedAt: now })] });
    const r = await withPrisma(store, () => recommendCandidates({ now }));
    assert.equal(r.source, 'recommendation');
    assert.deepEqual(r.candidates.map((c) => c.id), ['e1']);
  });

  // REGRESSION (page-1 starvation): 200 NEWEST events are in play; the eligible
  // event is older. If the in-play exclusion ran AFTER the take:200 cap it would
  // crowd the eligible one out. The exclusion is a SQL relation filter BEFORE the
  // cap, so the eligible event must survive.
  test('REGRESSION: an eligible older event BEHIND 200 in-play candidates is surfaced', async () => {
    const now = Date.now();
    const inPlayAt = new Date(now - 2 * 3_600_000);
    const wall = Array.from({ length: 200 }, (_, i) => event({
      id: 'wall-' + i,
      title: 'In-play wall ' + i,
      publishedAt: new Date(now - i * 1000),
      publishItems: [{ id: 'pi-w' + i, withdrawnAt: null, publishedAt: null, rejectedAt: null, createdAt: inPlayAt }],
    }));
    const eligible = event({ id: 'eligible-old', title: 'Eligible older story', publishedAt: new Date(now - 200 * 1000) });
    const store = makeStore({ events: [...wall, eligible] });

    const r = await withPrisma(store, () => recommendCandidates({ now: new Date(now) }));
    assert.deepEqual(r.candidates.map((c) => c.id), ['eligible-old'],
      'the eligible event must not be starved by 200 in-play rows');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Source/candidate CONSISTENCY cross-check (the strongest invariant)
// ─────────────────────────────────────────────────────────────────────────────

describe('QA recommend — source consistency invariant', () => {
  // For each scenario, independently recompute eligibility and assert:
  //   source==='newsroom'       ⇒ every pool id ∈ restricted ids
  //   source==='recommendation' ⇒ the restricted ids did NOT fully constrain
  //                               (no restriction, OR restricted∩eligible = ∅)
  const now = Date.now();
  const thirtyDays = 30 * 24 * 3_600_000;

  const scenarios = [
    {
      name: 'all restricted eligible',
      events: [
        event({ id: 'a', title: 'A', publishedAt: new Date(now) }),
        event({ id: 'b', title: 'B', publishedAt: new Date(now - 60_000) }),
        event({ id: 'x', title: 'X', publishedAt: new Date(now - 120_000) }),
      ],
      restrict: ['a', 'b'],
      // eligible ids matching the restricted set
      expectedEligibleRestricted: ['a', 'b'],
    },
    {
      name: 'one eligible one non-cyber',
      events: [
        event({ id: 'a', title: 'A', publishedAt: new Date(now) }),
        event({ id: 'b', title: 'B', publishedAt: new Date(now - 60_000), isCybersecurity: false }),
      ],
      restrict: ['a', 'b'],
      expectedEligibleRestricted: ['a'],
    },
    {
      name: 'no eligible restricted (fallback)',
      events: [
        event({ id: 'a', title: 'A', publishedAt: new Date(now), isCybersecurity: false }),
        event({ id: 'b', title: 'B', publishedAt: new Date(now - 60_000) }),
      ],
      restrict: ['a'],
      expectedEligibleRestricted: [],
    },
    {
      name: 'stale restricted (fallback)',
      events: [
        event({ id: 'a', title: 'A', publishedAt: new Date(now - thirtyDays) }),
        event({ id: 'b', title: 'B', publishedAt: new Date(now - 60_000) }),
      ],
      restrict: ['a'],
      expectedEligibleRestricted: [],
    },
    {
      name: 'drafted restricted (fallback)',
      events: [
        event({ id: 'a', title: 'A', publishedAt: new Date(now), publishItems: [inPlayItem()] }),
        event({ id: 'b', title: 'B', publishedAt: new Date(now - 60_000) }),
      ],
      restrict: ['a'],
      expectedEligibleRestricted: [],
    },
    {
      name: 'no restriction at all',
      events: [
        event({ id: 'a', title: 'A', publishedAt: new Date(now) }),
        event({ id: 'b', title: 'B', publishedAt: new Date(now - 60_000) }),
      ],
      restrict: undefined,
      expectedEligibleRestricted: null, // n/a
    },
  ];

  for (const sc of scenarios) {
    test(`invariant holds: ${sc.name}`, async () => {
      const store = makeStore({ events: sc.events });
      const restrictedIds = sc.restrict;
      // Some picks so we can assert returned ids too.
      const llm = stubLlm({
        picks: [
          { index: 1, reason: 'a', confidence: 0.9 },
          { index: 2, reason: 'b', confidence: 0.8 },
          { index: 3, reason: 'c', confidence: 0.7 },
        ],
      });

      const out = await withPrisma(store, () =>
        recommendEvents({ functionIds: [7], limit: 3, restrictToEventIds: restrictedIds, llm }),
      );

      const pool = promptTitles(llm.calls[0].prompt).map((t) => idOfTitle(store, t));
      const hasRestriction = Array.isArray(restrictedIds) && restrictedIds.length > 0;
      const restrictedEligible = (sc.expectedEligibleRestricted ?? []).slice().sort();

      if (out.source === 'newsroom') {
        // Every candidate in the pool MUST be one of the restricted ids.
        assert.ok(hasRestriction, 'newsroom source implies a restriction existed');
        for (const id of pool) {
          assert.ok(restrictedIds.includes(id), `pool id ${id} must be within restricted ids`);
        }
        // And the restricted∩eligible set must be non-empty (otherwise fallback).
        assert.ok(restrictedEligible.length > 0, 'newsroom source implies a non-empty eligible restricted set');
        // Pool ⊆ eligible∩restricted, and for full-pool scenarios equality holds.
        assert.deepEqual([...pool].sort(), restrictedEligible);
        // Every returned judgement event id must be in restricted ids.
        for (const j of out.recommendations[0].judgements) {
          assert.ok(restrictedIds.includes(j.eventId), `judgement ${j.eventId} within restricted ids`);
        }
      } else {
        assert.equal(out.source, 'recommendation');
        // recommendation implies the restriction did not fully constrain the pool.
        const didNotFullyConstrain = !hasRestriction || restrictedEligible.length === 0;
        assert.ok(didNotFullyConstrain,
          'source:recommendation must coincide with no-effective-restriction');
      }
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Controller Joi schema for restrictToEventIds
// ─────────────────────────────────────────────────────────────────────────────

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

describe('QA controller — recommendSchema restrictToEventIds', () => {
  test('accepts an array of uuids', async () => {
    const v = await recommendSchema.validateAsync({ restrictToEventIds: [UUID_A, UUID_B] });
    assert.deepEqual(v.restrictToEventIds, [UUID_A, UUID_B]);
  });

  test('accepts an empty array (no restriction)', async () => {
    const v = await recommendSchema.validateAsync({ restrictToEventIds: [] });
    assert.deepEqual(v.restrictToEventIds, []);
  });

  test('accepts when restrictToEventIds is absent (optional)', async () => {
    const v = await recommendSchema.validateAsync({ limit: 2 });
    assert.equal(v.restrictToEventIds, undefined);
  });

  test('REJECTS a non-uuid string item', async () => {
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: ['not-a-uuid'] }),
      (err) => {
        assert.equal(err.isJoi, true);
        return true;
      },
    );
  });

  test('REJECTS an array mixing a valid uuid with a non-uuid', async () => {
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: [UUID_A, 'nope'] }),
      (err) => {
        assert.equal(err.isJoi, true);
        return true;
      },
    );
  });

  test('REJECTS a non-array value (string)', async () => {
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: UUID_A }),
      (err) => {
        assert.equal(err.isJoi, true);
        return true;
      },
    );
  });

  test('accepts exactly 200 uuids (the cap boundary)', async () => {
    const ids = Array.from({ length: 200 }, (_, i) =>
      `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`);
    const v = await recommendSchema.validateAsync({ restrictToEventIds: ids });
    assert.equal(v.restrictToEventIds.length, 200);
  });

  test('REJECTS 201 uuids (over the cap)', async () => {
    const ids = Array.from({ length: 201 }, (_, i) =>
      `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`);
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: ids }),
      (err) => {
        assert.equal(err.isJoi, true);
        return true;
      },
    );
  });

  test('stripUnknown drops unexpected fields but keeps the validated restriction', async () => {
    const v = await recommendSchema.validateAsync(
      { restrictToEventIds: [UUID_A], sneaky: 'x' },
      { stripUnknown: true },
    );
    assert.deepEqual(v.restrictToEventIds, [UUID_A]);
    assert.equal('sneaky' in v, false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Edge cases: duplicates and the large (200) list
// ─────────────────────────────────────────────────────────────────────────────

describe('QA recommend — duplicate and large restrict lists', () => {
  test('duplicate ids produce NO duplicate candidates', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [event({ id: 'nr-1', title: 'Only one', publishedAt: new Date(now) })],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({
        functionIds: [7],
        limit: 3,
        restrictToEventIds: ['nr-1', 'nr-1', 'nr-1'],
        llm,
      }),
    );

    assert.equal(out.source, 'newsroom');
    const titles = promptTitles(llm.calls[0].prompt);
    assert.deepEqual(titles, ['Only one'], 'the id appears exactly once');
    assert.equal(out.recommendations[0].judgements.length, 1, 'no duplicate judgement per duplicate id');
  });

  test('a large (200) restrict list is bounded — only eligible ids appear, no blow-up', async () => {
    const now = Date.now();
    // 3 eligible events that are in the restricted list; the other 197 are ghosts.
    const events = [
      event({ id: 'e-1', title: 'Eligible one', publishedAt: new Date(now) }),
      event({ id: 'e-2', title: 'Eligible two', publishedAt: new Date(now - 60_000) }),
      event({ id: 'e-3', title: 'Eligible three', publishedAt: new Date(now - 120_000) }),
    ];
    const restrict = ['e-1', 'e-2', 'e-3'];
    for (let i = 0; i < 197; i += 1) restrict.push(`ghost-${i}`);

    const store = makeStore({ events });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 3, restrictToEventIds: restrict, llm }),
    );

    assert.equal(out.source, 'newsroom');
    assert.deepEqual(promptTitles(llm.calls[0].prompt).sort(), ['Eligible one', 'Eligible three', 'Eligible two']);
  });

  test('a 200-ghost restrict list with no match falls back to a non-empty full pool', async () => {
    const now = Date.now();
    const restrict = Array.from({ length: 200 }, (_, i) => `ghost-${i}`);
    const store = makeStore({
      events: [event({ id: 'live', title: 'Live cyber', publishedAt: new Date(now) })],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 3, restrictToEventIds: restrict, llm }),
    );

    assert.equal(out.source, 'recommendation');
    assert.deepEqual(promptTitles(llm.calls[0].prompt), ['Live cyber']);
  });
});
