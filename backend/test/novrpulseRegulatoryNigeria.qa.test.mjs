import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../src/utils/prisma.js';
import {
  recommendCandidatesForSection,
  recommendEvents,
  buildRecommendSystem,
  rewriteEventToDraft,
} from '../src/services/novrpulse/aiDraft.js';
import {
  createItemFromEvent,
  createManualItem,
  assertSectionRequirements,
} from '../src/controllers/publishController.js';
import { assertPillarRegion } from '../src/services/novrpulse/pillarRules.js';
import { SOURCES, getSource } from '@novr/ingest';

// INDEPENDENT QA tests for the "Section 01 (Regulatory Impact) is Nigeria-only"
// change on branch fix/regulatory-nigeria-only.
//
// The LLM is STUBBED everywhere (no network). The service is driven against an
// in-memory fake shadowing the shared Prisma singleton's delegates, reusing the
// harness pattern from novrpulseAiDraft.test.mjs (makeStore / stubLlm /
// withPrisma). This file is deliberately self-contained so a bug in the
// production-fact assertions here cannot be masked by that file's edits.

// ─────────────────────────────────────────────────────────────────────────────
// In-memory stand-ins (mirrors novrpulseAiDraft.test.mjs)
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
  // "in play" cutoff. Shared by the relation predicates and select shaping.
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
  // 24h in-play exclusion is modelled faithfully instead of dropping all rows.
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

  function matchesItemWhere(row, where = {}) {
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('gte' in v) return row[k] instanceof Date && row[k].getTime() >= new Date(v.gte).getTime();
        if ('in' in v) return v.in.includes(row[k]);
        if ('not' in v) return row[k] !== v.not;
      }
      if (v === null) return row[k] === null || row[k] === undefined;
      return row[k] === v;
    });
  }

  const npEvent = {
    async findUnique({ where }) {
      return events.find((e) => e.id === where.id) ?? null;
    },
    async findMany({ where = {}, orderBy, take, select } = {}) {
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
      const itemWhere = select?.publishItems?.where ?? {
        withdrawnAt: null, publishedAt: null, rejectedAt: null,
      };
      return rows.map((e) => ({
        id: e.id,
        title: e.title,
        summary: e.summary ?? '',
        publishedAt: e.publishedAt ?? null,
        cyberRegion: e.cyberRegion ?? null,
        publishItems: (e.publishItems ?? []).filter((p) => matchesItemWhere(p, itemWhere)),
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
    title: 'Regulator notice',
    summary: 'A regulator issued a notice.',
    publishedAt: new Date(),
    sources: [{ rawDocument: { body: 'body', url: 'u', source: { name: 'S' } } }],
    publishItems: [],
    entities: [],
    isCybersecurity: true,
    ...over,
  };
}

// A mixed candidate list spanning all four region tags.
const MIXED = [
  { id: 'ng', cyberRegion: 'NG' },
  { id: 'af', cyberRegion: 'AF' },
  { id: 'g', cyberRegion: 'GLOBAL' },
  { id: 'u', cyberRegion: null },
];

// ─────────────────────────────────────────────────────────────────────────────
// 1. Code filter: recommendCandidatesForSection
// ─────────────────────────────────────────────────────────────────────────────

describe('QA: recommendCandidatesForSection filters section 01 to NG only', () => {
  test('fn1(mixed) returns ONLY the NG candidate', () => {
    const out = recommendCandidatesForSection(1, MIXED);
    assert.deepEqual(out.map((c) => c.id), ['ng']);
    // Every returned candidate really is NG (not merely "not foreign").
    assert.ok(out.every((c) => c.cyberRegion === 'NG'));
  });

  test('fn7(mixed) returns ALL candidates unchanged (by identity, not copy)', () => {
    assert.deepEqual(recommendCandidatesForSection(7, MIXED), MIXED);
    assert.strictEqual(
      recommendCandidatesForSection(7, MIXED),
      MIXED,
      'non-01 sections must pass the SAME array reference through (no filtering/copy)',
    );
  });

  test('every non-01 section passes candidates through unchanged', () => {
    for (const fn of [2, 3, 4, 5, 6, 7, 8]) {
      assert.strictEqual(recommendCandidatesForSection(fn, MIXED), MIXED, `fn${fn}`);
    }
  });

  test('fn1 with no NG candidate returns an empty list (fail-closed)', () => {
    assert.deepEqual(
      recommendCandidatesForSection(1, [
        { id: 'g', cyberRegion: 'GLOBAL' },
        { id: 'af', cyberRegion: 'AF' },
        { id: 'u', cyberRegion: null },
      ]),
      [],
    );
  });

  test('an NG candidate preceded by foreign ones still survives the filter', () => {
    const out = recommendCandidatesForSection(1, [
      { id: 'gh', cyberRegion: 'GH' },
      { id: 'ke', cyberRegion: 'KE' },
      { id: 'ng', cyberRegion: 'NG' },
      { id: 'za', cyberRegion: 'ZA' },
    ]);
    assert.deepEqual(out.map((c) => c.id), ['ng']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Recommend 01 picks only NG
// ─────────────────────────────────────────────────────────────────────────────

describe('QA: recommend 01 (Regulatory Impact) picks only NG', () => {
  test('(a) the prompt handed to the model offers ONLY the NG candidate', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'ng-reg', title: 'NG-REGULATOR directive', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
        event({ id: 'global-reg', title: 'GLOBAL-REGULATOR ruling', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'af-reg', title: 'AF-REGULATOR circular', publishedAt: new Date(now - 120_000), cyberRegion: 'AF' }),
      ],
    });
    // Honour the prompt: pick the one NG candidate that was offered.
    const llm = stubLlm({ picks: [{ index: 1, reason: 'Nigerian regulator fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));

    const prompt = llm.calls[0].prompt;
    assert.ok(prompt.includes('NG-REGULATOR directive'), 'the NG candidate is offered');
    assert.ok(!prompt.includes('GLOBAL-REGULATOR ruling'), 'the GLOBAL candidate is NOT offered to section 01');
    assert.ok(!prompt.includes('AF-REGULATOR circular'), 'the AF candidate is NOT offered to section 01');

    assert.deepEqual(
      out.recommendations[0].judgements.map((j) => j.eventId),
      ['ng-reg'],
      'only the NG regulator becomes a 01 judgement',
    );
  });

  test('(b) a model that tries to pick a foreign index cannot yield a foreign 01 judgement', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        // Pre-filter candidate order (publishedAt desc): global-reg(1), ng-reg(2).
        event({ id: 'global-reg', title: 'GLOBAL-REGULATOR ruling', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng-reg', title: 'NG-REGULATOR directive', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
      ],
    });
    // The model is adversarial: it emits index 1 (which, in the UNFILTERED list,
    // is the foreign regulator) and index 2. Because section 01 received a
    // FILTERED list, index 1 is the NG candidate and index 2 is out of range.
    const llm = stubLlm({
      picks: [
        { index: 1, reason: 'trying foreign', confidence: 0.9 },
        { index: 2, reason: 'also trying foreign', confidence: 0.9 },
      ],
    });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));
    const ids = out.recommendations[0].judgements.map((j) => j.eventId);

    assert.deepEqual(ids, ['ng-reg'], 'the only resolvable 01 pick is the NG candidate');
    assert.ok(!ids.includes('global-reg'), 'the foreign regulator is NEVER recorded as a 01 judgement');

    // Explicitly: no foreign eventId recorded anywhere as a 01 recommend.
    const foreignIds = new Set(['global-reg']);
    for (const j of store.judgements.filter((x) => x.kind === 'recommend' && x.subjectKey?.startsWith('recommend:1:'))) {
      assert.ok(!foreignIds.has(j.eventId), `foreign eventId ${j.eventId} recorded as a 01 recommend`);
    }
    // Sanity: the prompt the model actually saw carried the foreign title nowhere
    // as an OFFERED candidate line (the title must not appear as an offered item).
    assert.ok(!llm.calls[0].prompt.includes('1. TITLE: GLOBAL-REGULATOR ruling'));
  });

  test('(b2) the section-01 prompt/section is built from the FILTERED list length, indices aligned', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g1', title: 'GLOBAL one', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'g2', title: 'GLOBAL two', publishedAt: new Date(now - 1000), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng1', title: 'NG one', publishedAt: new Date(now - 2000), cyberRegion: 'NG' }),
        event({ id: 'af1', title: 'AF one', publishedAt: new Date(now - 3000), cyberRegion: 'AF' }),
      ],
    });
    // After filtering, section 01 sees exactly ONE candidate (NG one) at index 1.
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));

    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['ng1']);
    assert.deepEqual(
      llm.calls[0].prompt.split('\n').filter((l) => /^\d+\. TITLE:/.test(l)),
      ['1. TITLE: NG one'],
      'exactly one offered candidate, numbered from 1',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. All-foreign candidates → 01 returns no judgements (no foreign fallback)
// ─────────────────────────────────────────────────────────────────────────────

describe('QA: 01 with only foreign candidates yields no foreign judgement', () => {
  test('candidates only [GLOBAL, AF] → 01 has an empty judgement list', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g', title: 'Global regulator story', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'af', title: 'African regulator story', publishedAt: new Date(now - 60_000), cyberRegion: 'AF' }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'best fit', confidence: 0.95 }] });

    const rec = (await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm })))
      .recommendations.find((r) => r.functionId === 1);

    assert.deepEqual(rec.judgements, [], 'no fallback to a foreign regulator for section 01');
  });

  test('no foreign eventId is recorded as a 01 recommend judgement', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g', title: 'Global regulator story', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'af', title: 'African regulator story', publishedAt: new Date(now - 60_000), cyberRegion: 'AF' }),
      ],
    });
    // The model ignores the prompt entirely and picks index 1 anyway.
    const llm = stubLlm({ picks: [{ index: 1, reason: 'ignoring the rule', confidence: 0.95 }] });

    await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));

    const oneJudgements = store.judgements.filter(
      (j) => j.kind === 'recommend' && j.subjectKey?.startsWith('recommend:1:'),
    );
    assert.equal(oneJudgements.length, 0, 'zero 01 recommend judgements when no NG candidate exists');
    // And specifically, no foreign id may be present.
    for (const j of oneJudgements) {
      assert.notEqual(j.eventId, 'g');
      assert.notEqual(j.eventId, 'af');
    }
  });

  test('the offered 01 candidate block is empty when no NG candidate exists (no foreign leak into prompt)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g', title: 'Global regulator story', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'af', title: 'African regulator story', publishedAt: new Date(now - 60_000), cyberRegion: 'AF' }),
      ],
    });
    const llm = stubLlm({ picks: [] });
    await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));

    assert.equal(llm.calls.length, 0, 'an empty section-01 pool skips the LLM entirely');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Provenance: judgement scenario records the FILTERED list
// ─────────────────────────────────────────────────────────────────────────────

describe('QA: judgement scenario records the FILTERED candidate list (provenance)', () => {
  test('a 01 judgement scenario.candidates carries ONLY the NG candidate (index-aligned)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g', title: 'GLOBAL-REGULATOR ruling', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng', title: 'NG-REGULATOR directive', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
        event({ id: 'af', title: 'AF-REGULATOR circular', publishedAt: new Date(now - 120_000), cyberRegion: 'AF' }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'NG fits', confidence: 0.9 }] });

    await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));

    const j = store.judgements.find((x) => x.kind === 'recommend' && x.subjectKey?.startsWith('recommend:1:'));
    assert.ok(j, 'a 01 recommend judgement was recorded');
    // The scenario records the FILTERED list the model actually saw, not the
    // full pool — a foreign candidate must never appear.
    assert.deepEqual(j.scenario.candidates, [{ index: 1, title: 'NG-REGULATOR directive' }]);
    assert.ok(
      !JSON.stringify(j.scenario.candidates).includes('GLOBAL-REGULATOR ruling'),
      'the foreign regulator is not in the recorded scenario',
    );
  });

  test('a non-01 judgement scenario.candidates is unchanged (full pool, index-aligned)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g', title: 'Global breach', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng', title: 'NG breach', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'global fits', confidence: 0.9 }] });

    await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 3, llm }));

    const j = store.judgements.find((x) => x.kind === 'recommend');
    assert.deepEqual(j.scenario.candidates, [
      { index: 1, title: 'Global breach' },
      { index: 2, title: 'NG breach' },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Other sections unaffected
// ─────────────────────────────────────────────────────────────────────────────

describe('QA: other sections are unaffected by the 01 restriction', () => {
  test('07 with [NG, GLOBAL] still allows the GLOBAL pick', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g', title: 'Global breach', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng', title: 'NG breach', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'global fits', confidence: 0.9 }] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 3, llm }));

    // fn7 does NOT filter: the GLOBAL candidate is offered and can be picked.
    assert.ok(llm.calls[0].prompt.includes('Global breach'), 'GLOBAL candidate offered to 07');
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['g']);
  });

  test('04 and 08 still receive the full candidate pool (foreign included)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'g1', title: 'Global regulator fines bank', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'g2', title: 'Global chipmaker suffers breach', publishedAt: new Date(now - 30_000), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng', title: 'NG story 04/08', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'global fits', confidence: 0.9 }] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [4, 8], limit: 3, llm }));

    for (const r of out.recommendations) {
      assert.ok([4, 8].includes(r.functionId));
      assert.ok(llm.calls.some((c) => /Global (regulator|chipmaker)/.test(c.prompt)),
        `fn${r.functionId} must offer a GLOBAL candidate`);
    }
    // Cross-section dedup: fn4 picks g1; fn8 then picks the next GLOBAL (g2).
    const byFn = Object.fromEntries(out.recommendations.map((r) => [r.functionId, r.judgements.map((j) => j.eventId)]));
    assert.deepEqual(byFn[4], ['g1']);
    assert.deepEqual(byFn[8], ['g2']);
  });

  test('buildRecommendSystem(1) carries the NG-only rule; 04/07/08 do not', () => {
    const one = buildRecommendSystem(1, 4);
    assert.match(one, /NIGERIA-ONLY/i);
    assert.match(one, /NIGERIAN regulator or Nigerian-government body/i);
    assert.match(one, /must NOT be picked/i);
    for (const fn of [4, 7, 8]) {
      assert.ok(!/NIGERIA-ONLY/i.test(buildRecommendSystem(fn, 4)), `fn${fn} must not carry the 01-only rule`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Registry (@novr/ingest SOURCES)
// ─────────────────────────────────────────────────────────────────────────────

describe('QA: source registry keeps section 01 Nigeria-only', () => {
  test('no source feeding function 1 has region !== "NG"', () => {
    const offenders = SOURCES.filter((s) => s.functions.includes(1) && s.region !== 'NG');
    assert.deepEqual(offenders.map((s) => `${s.id}:${s.region}`), [],
      'every source feeding Regulatory Impact (01) must be region NG');
  });

  test('csa-ghana includes 7 and excludes 1; still disabled', () => {
    const s = getSource('csa-ghana');
    assert.ok(s, 'csa-ghana exists');
    assert.ok(s.functions.includes(7), 'csa-ghana feeds section 7');
    assert.ok(!s.functions.includes(1), 'csa-ghana must NOT feed section 1');
    assert.equal(s.enabled, false, 'csa-ghana still disabled');
    assert.equal(s.region, 'GH', 'csa-ghana region unchanged');
  });

  test('ke-cirt includes 7 and excludes 1; still disabled', () => {
    const s = getSource('ke-cirt');
    assert.ok(s, 'ke-cirt exists');
    assert.ok(s.functions.includes(7), 'ke-cirt feeds section 7');
    assert.ok(!s.functions.includes(1), 'ke-cirt must NOT feed section 1');
    assert.equal(s.enabled, false, 'ke-cirt still disabled');
    assert.equal(s.region, 'KE', 'ke-cirt region unchanged');
  });

  test('the 01-feeding set is non-empty and every member is enabled-agnostic NG', () => {
    const feeders = SOURCES.filter((s) => s.functions.includes(1));
    assert.ok(feeders.length > 0, 'at least one source feeds section 01');
    for (const s of feeders) assert.equal(s.region, 'NG', `${s.id} feeds 01 but region=${s.region}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Edge: UNCLASSIFIED (cyberRegion null) is excluded from 01 (fail-closed)
// ─────────────────────────────────────────────────────────────────────────────

describe('QA: UNCLASSIFIED candidate is excluded from section 01 (fail-closed)', () => {
  test('recommendCandidatesForSection(1) drops a null-region candidate', () => {
    // DOCUMENTED BEHAVIOUR: section 01 admits ONLY cyberRegion === 'NG'. A null
    // (UNCLASSIFIED) region is NOT NG, so it is excluded — fail-closed: an
    // unclassified story is never assumed to be a Nigerian regulator.
    const withUnclassified = [
      { id: 'ng', cyberRegion: 'NG' },
      { id: 'u', cyberRegion: null },
    ];
    assert.deepEqual(
      recommendCandidatesForSection(1, withUnclassified).map((c) => c.id),
      ['ng'],
      'the null-region candidate is excluded from 01',
    );
  });

  test('a 01 pool of ONLY an unclassified candidate is empty', () => {
    assert.deepEqual(recommendCandidatesForSection(1, [{ id: 'u', cyberRegion: null }]), []);
  });

  test('an UNCLASSIFIED event never becomes a 01 judgement even if the model picks it', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'u', title: 'Unclassified regulator-ish story', publishedAt: new Date(now), cyberRegion: null }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'looks regulatory', confidence: 0.9 }] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));

    assert.deepEqual(out.recommendations[0].judgements, [], 'unclassified candidate is not admitted for 01');
    assert.equal(llm.calls.length, 0, 'the unclassified candidate is not even offered to section 01');
  });

  test('the same unclassified candidate IS offered and pickable for a non-01 section (fn7)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'u', title: 'Unclassified regulator-ish story', publishedAt: new Date(now), cyberRegion: null }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits 7', confidence: 0.9 }] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 3, llm }));

    assert.ok(llm.calls[0].prompt.includes('REGION: UNCLASSIFIED'), 'fn7 still offers the unclassified candidate');
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['u']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. The SHARED rule + EVERY write/approve path (close the reviewer HIGH finding)
// ─────────────────────────────────────────────────────────────────────────────
//
// The 01 NG-only rule must hold on ALL paths that can persist or sign off an fn1
// item — not just ai-draft + approve. These tests drive the REAL controllers on
// the from-event path, the manual path, the ai-draft path, and the approve gate,
// against the same in-memory Prisma fake.

/** Fake response + controller invoker (mirrors the other controller suites). */
function fakeRes() {
  const res = {
    statusCode: 200,
    payload: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
  };
  return res;
}

async function callController(fn, req) {
  const res = fakeRes();
  try {
    await fn(req, res);
    return { statusCode: res.statusCode, payload: res.payload };
  } catch (error) {
    return { error };
  }
}

/** An event good enough for the from-event path, with a chosen region. */
function regionEvent(id, cyberRegion) {
  return {
    id,
    title: 'Regulator notice',
    summary: 'A regulator issued a notice.',
    whatItMeans: '',
    body: 'Full article text.',
    canonicalUrl: 'https://reg.example/a',
    region: 'Abuja',
    cyberRegion,
    eventType: 'advisory',
    functions: [1],
    sources: [
      { rawDocument: { url: 'https://reg.example/a', source: { name: 'Regulator', licence: 'open', licenceStatus: 'verified' } } },
    ],
    entities: [{ role: 'mentioned', entity: { type: 'agency', canonicalName: 'Regulator' } }],
  };
}

describe('shared rule: assertPillarRegion is the single source of truth', () => {
  test('fn1 + non-NG throws 422 REGULATORY_IMPACT_NIGERIA_ONLY; fn1 + NG is a no-op', () => {
    for (const region of ['GLOBAL', 'AF', 'GH', 'KE', null, undefined]) {
      assert.throws(
        () => assertPillarRegion(1, region),
        (err) => err.statusCode === 422
          && err.code === 'REGULATORY_IMPACT_NIGERIA_ONLY'
          && err.details?.functionId === 1
          && err.details?.cyberRegion === (region ?? null),
        `region=${region}`,
      );
    }
    assert.doesNotThrow(() => assertPillarRegion(1, 'NG'));
  });

  test('every other functionId is a no-op regardless of region', () => {
    for (const fn of [2, 3, 4, 5, 6, 7, 8, null, undefined]) {
      assert.doesNotThrow(() => assertPillarRegion(fn, 'GLOBAL'));
      assert.doesNotThrow(() => assertPillarRegion(fn, null));
    }
  });
});

describe('QA: from-event path enforces the 01 NG-only rule (POST /api/publish/from-event)', () => {
  test('fn1 + GLOBAL event → 422 REGULATORY_IMPACT_NIGERIA_ONLY and NOTHING is created', async () => {
    const store = makeStore({ events: [regionEvent('evt-foreign', 'GLOBAL')] });
    const { error } = await withPrisma(store, () =>
      callController(createItemFromEvent, { user: { id: 'e' }, body: { eventId: 'evt-foreign', functionId: 1 } }),
    );
    assert.ok(error, 'a foreign fn1 from-event must be refused');
    assert.equal(error.statusCode, 422);
    assert.equal(error.code, 'REGULATORY_IMPACT_NIGERIA_ONLY');
    assert.equal(store.items.length, 0, 'no fn1 draft may be written for a foreign event');
    assert.equal(store.pivot.length, 0, 'no pivot row may be written either');
  });

  test('fn1 + AF event → 422 (fail-closed), nothing created', async () => {
    const store = makeStore({ events: [regionEvent('evt-af', 'AF')] });
    const { error } = await withPrisma(store, () =>
      callController(createItemFromEvent, { user: { id: 'e' }, body: { eventId: 'evt-af', functionId: 1 } }),
    );
    assert.equal(error.statusCode, 422);
    assert.equal(error.code, 'REGULATORY_IMPACT_NIGERIA_ONLY');
    assert.equal(store.items.length, 0);
  });

  test('fn1 + null (UNCLASSIFIED) region → 422 (fail-closed), nothing created', async () => {
    const store = makeStore({ events: [regionEvent('evt-null', null)] });
    const { error } = await withPrisma(store, () =>
      callController(createItemFromEvent, { user: { id: 'e' }, body: { eventId: 'evt-null', functionId: 1 } }),
    );
    assert.equal(error.statusCode, 422);
    assert.equal(error.code, 'REGULATORY_IMPACT_NIGERIA_ONLY');
    assert.equal(store.items.length, 0);
  });

  test('fn1 + NG event → the draft IS created (201)', async () => {
    const store = makeStore({ events: [regionEvent('evt-ng', 'NG')] });
    const { statusCode, payload } = await withPrisma(store, () =>
      callController(createItemFromEvent, { user: { id: 'e' }, body: { eventId: 'evt-ng', functionId: 1 } }),
    );
    assert.equal(statusCode, 201);
    assert.equal(store.items.length, 1);
    assert.equal(store.items[0].functionId, 1);
    assert.equal(payload.item.functionId, 1);
  });

  test('fn7 + GLOBAL event → still allowed (other pillars unchanged)', async () => {
    const store = makeStore({ events: [regionEvent('evt-foreign', 'GLOBAL')] });
    const { statusCode } = await withPrisma(store, () =>
      callController(createItemFromEvent, { user: { id: 'e' }, body: { eventId: 'evt-foreign', functionId: 7 } }),
    );
    assert.equal(statusCode, 201, 'a foreign event is fine for a non-01 pillar');
    assert.equal(store.items.length, 1);
    assert.equal(store.items[0].functionId, 7);
  });
});

describe('QA: manual path enforces the 01 NG-only rule (POST /api/publish)', () => {
  const manual = (over = {}) => ({ headline: 'H', text: 'T', ...over });

  test('fn1 with NO backing event → 422 REGULATORY_IMPACT_NIGERIA_ONLY, nothing created', async () => {
    const store = makeStore({});
    const { error } = await withPrisma(store, () =>
      callController(createManualItem, { user: { id: 'e' }, body: manual({ functionId: 1 }) }),
    );
    assert.ok(error, 'an fn1 manual item with no NG event must be refused');
    assert.equal(error.statusCode, 422);
    assert.equal(error.code, 'REGULATORY_IMPACT_NIGERIA_ONLY');
    assert.equal(store.items.length, 0);
  });

  test('fn1 with a FOREIGN linked event → 422, nothing created', async () => {
    const store = makeStore({ events: [regionEvent('evt-foreign', 'GLOBAL')] });
    const { error } = await withPrisma(store, () =>
      callController(createManualItem, { user: { id: 'e' }, body: manual({ functionId: 1, eventId: 'evt-foreign' }) }),
    );
    assert.equal(error.statusCode, 422);
    assert.equal(error.code, 'REGULATORY_IMPACT_NIGERIA_ONLY');
    assert.equal(store.items.length, 0);
  });

  test('fn1 with a NULL-region linked event → 422, nothing created', async () => {
    const store = makeStore({ events: [regionEvent('evt-null', null)] });
    const { error } = await withPrisma(store, () =>
      callController(createManualItem, { user: { id: 'e' }, body: manual({ functionId: 1, eventId: 'evt-null' }) }),
    );
    assert.equal(error.statusCode, 422);
    assert.equal(error.code, 'REGULATORY_IMPACT_NIGERIA_ONLY');
    assert.equal(store.items.length, 0);
  });

  test('fn1 with an NG linked event → the draft IS created, linked to the event', async () => {
    const store = makeStore({ events: [regionEvent('evt-ng', 'NG')] });
    const { statusCode, payload } = await withPrisma(store, () =>
      callController(createManualItem, { user: { id: 'e' }, body: manual({ functionId: 1, eventId: 'evt-ng' }) }),
    );
    assert.equal(statusCode, 201);
    assert.equal(store.items.length, 1);
    assert.equal(store.items[0].functionId, 1);
    assert.equal(store.items[0].eventId, 'evt-ng');
    assert.equal(payload.item.eventId, 'evt-ng');
  });

  test('a non-01 manual item with NO event is unchanged (eventId null, 201)', async () => {
    const store = makeStore({});
    const { statusCode, payload } = await withPrisma(store, () =>
      callController(createManualItem, { user: { id: 'e' }, body: manual({ functionId: 3 }) }),
    );
    assert.equal(statusCode, 201);
    assert.equal(store.items[0].eventId, null);
    assert.equal(payload.item.eventId, null);
  });

  test('a non-01 manual item MAY link an NG event (no 01 restriction)', async () => {
    const store = makeStore({ events: [regionEvent('evt-ng', 'NG')] });
    const { statusCode } = await withPrisma(store, () =>
      callController(createManualItem, { user: { id: 'e' }, body: manual({ functionId: 7, eventId: 'evt-ng' }) }),
    );
    assert.equal(statusCode, 201);
    assert.equal(store.items[0].functionId, 7);
    assert.equal(store.items[0].eventId, 'evt-ng');
  });
});

describe('QA: ai-draft and approve paths still enforce the rule (regression)', () => {
  test('ai-draft fn1 + foreign event → 422 REGULATORY_IMPACT_NIGERIA_ONLY (still)', async () => {
    const store = makeStore({ events: [event({ id: 'evt-1', cyberRegion: 'GLOBAL' })] });
    const llm = stubLlm({ headline: 'H', slots: { Summary: 'S' } });
    await assert.rejects(
      withPrisma(store, () => rewriteEventToDraft({ eventId: 'evt-1', functionId: 1, editorId: 'e', llm })),
      (err) => err.statusCode === 422 && err.code === 'REGULATORY_IMPACT_NIGERIA_ONLY',
    );
    assert.equal(store.items.length, 0);
  });

  test('approve fn1 + non-NG linked event → 422 REGULATORY_IMPACT_NIGERIA_ONLY (still)', () => {
    const item = { id: 'pi-01', eventId: 'evt-x', functionId: 1, regulatoryImpact: 'Affects NDPA.' };
    assert.throws(
      () => assertSectionRequirements(item, { id: 'evt-x', cyberRegion: 'GLOBAL' }),
      (err) => err.statusCode === 422 && err.code === 'REGULATORY_IMPACT_NIGERIA_ONLY',
    );
    // A missing event is fail-closed too.
    assert.throws(
      () => assertSectionRequirements(item, null),
      (err) => err.statusCode === 422 && err.code === 'REGULATORY_IMPACT_NIGERIA_ONLY',
    );
    // ...but an NG event with a filled field passes.
    assert.doesNotThrow(() => assertSectionRequirements(item, { id: 'evt-x', cyberRegion: 'NG' }));
  });

  test('approve fn1 keeps REGULATORY_IMPACT_REQUIRED ordering before the region rule', () => {
    const item = { id: 'pi-01', eventId: 'evt-x', functionId: 1, regulatoryImpact: '' };
    assert.throws(
      () => assertSectionRequirements(item, { id: 'evt-x', cyberRegion: 'GLOBAL' }),
      (err) => err.statusCode === 422 && err.code === 'REGULATORY_IMPACT_REQUIRED',
      'the empty-field error must fire first',
    );
  });
});
