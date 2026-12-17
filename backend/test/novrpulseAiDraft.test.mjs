import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import { prisma } from '../src/utils/prisma.js';
import config from '../src/config/env.js';
import {
  rewriteEventToDraft,
  recommendEvents,
  recommendCandidates,
  assessOverlap,
  overlapTokens,
  buildRewriteSystem,
  regionFramingLine,
  buildRecommendPrompt,
  buildRecommendSystem,
  recommendCandidatesForSection,
  orderPicksNigeriaFirst,
  RECOMMEND_PROMPT_VERSION,
  REWRITE_PROMPT_VERSION,
} from '../src/services/novrpulse/aiDraft.js';
import { getPulseEvent, SOURCE_BODY_MAX_CHARS } from '../src/controllers/pulseController.js';
import { pillarSlots, pillarPurpose, pillarDepthNote, isRewritePillar } from '../src/services/novrpulse/pillarShapes.js';

// Tests for the NovrPulse AI editorial layer: rewrite + recommend.
//
// The LLM is STUBBED everywhere (no network). The service is driven against an
// in-memory fake shadowing the shared Prisma singleton's delegates (the pattern
// used by novrpulseDedup.test.mjs / novrpulseEditorialCanvas.test.mjs).

// ─────────────────────────────────────────────────────────────────────────────
// In-memory stand-ins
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
  // match a missing column (Prisma treats undefined like NULL) and `createdAt:{gte}`
  // is the 24h "in play" cutoff. Shared by the relation predicates below and the
  // select-shaping post-filter, so the WHERE and the returned shape agree.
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

  // `eq` evaluates a Prisma-style WHERE. It honours the relation filter the
  // recommender now pushes into SQL (`publishItems: { none | some: {...} }`) with
  // real Prisma semantics, so a change to that predicate is caught here rather
  // than silently dropping every event.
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

  // The recommender's nested `publishItems.where` filter. Unlike `eq`, a `null`
  // constraint also matches an `undefined` field (Prisma treats a missing column
  // the same as NULL for these three nullable lifecycle flags), and it honours
  // the `createdAt: { gte }` "in play" cutoff.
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
      // The nested `publishItems.where` the recommender passes (the three live
      // flags plus `createdAt: { gte: inPlayCutoff }`) must be honoured, or the
      // 24h "in-play" exclusion cannot be exercised. Absent a nested where,
      // fall back to the live-item filter (a standalone item lookup is live-only).
      const itemWhere = select?.publishItems?.where ?? {
        withdrawnAt: null, publishedAt: null, rejectedAt: null,
      };
      return rows.map((e) => ({
        id: e.id,
        title: e.title,
        summary: e.summary ?? '',
        publishedAt: e.publishedAt ?? null,
        cyberRegion: e.cyberRegion ?? null,
        clusterId: e.clusterId ?? null,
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
      // Prisma maintains `updatedAt` (@updatedAt) on every write.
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

const SOURCE_BODY =
  'The Nigerian Communications Commission issued a new advisory this week. ' +
  'The commission said telecom operators must warn subscribers about rising SIM-swap fraud. ' +
  'Operators have thirty days to publish the warning to their customers across the country.';

function event(over = {}) {
  return {
    id: 'evt-1',
    title: 'NCC issues SIM-swap advisory to telecom operators',
    summary: 'The NCC told operators to warn subscribers about SIM-swap fraud.',
    publishedAt: new Date(),
    sources: [
      {
        rawDocument: {
          body: SOURCE_BODY,
          url: 'https://ncc.example/a',
          source: { name: 'NCC' },
        },
      },
    ],
    publishItems: [],
    entities: [],
    // Cyber by default — the recommender now draws only from
    // cybersecurity-classified events (owner feedback 2026-11-26).
    isCybersecurity: true,
    ...over,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// pillarShapes contracts
// ─────────────────────────────────────────────────────────────────────────────

describe('pillarShapes — contracts', () => {
  test('prose pillars expose ordered slot labels; field-form pillars do not', () => {
    assert.deepEqual(pillarSlots(7), ['What happened', 'Who is affected', 'Where', 'Source']);
    assert.deepEqual(pillarSlots(8), ['Summary', 'Impact', 'Affected', 'Mitigation', 'Why it matters', 'Source']);
    assert.equal(pillarSlots(5).length, 0, 'fn5 is a field form');
    assert.equal(pillarSlots(6).length, 0, 'fn6 is a field form');
  });

  test('isRewritePillar is false for the field-form pillars only', () => {
    assert.equal(isRewritePillar(5), false);
    assert.equal(isRewritePillar(6), false);
    for (const fn of [1, 2, 3, 4, 7, 8]) assert.equal(isRewritePillar(fn), true, `fn${fn}`);
  });

  test('every section has a purpose', () => {
    for (const fn of [1, 2, 3, 4, 5, 6, 7, 8]) {
      assert.equal(typeof pillarPurpose(fn), 'string');
      assert.ok(pillarPurpose(fn).length > 0);
    }
  });

  test('field-form pillars carry no depth note; prose pillars do', () => {
    assert.equal(pillarDepthNote(5), null, 'fn5 is a field form');
    assert.equal(pillarDepthNote(6), null, 'fn6 is a field form');
    for (const fn of [1, 2, 3, 4, 7, 8]) {
      assert.equal(typeof pillarDepthNote(fn), 'string', `fn${fn}`);
      assert.ok(pillarDepthNote(fn).length > 0, `fn${fn}`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rewrite prompt DEPTH (owner requirement: drafts must be substantially richer)
// ─────────────────────────────────────────────────────────────────────────────

describe('buildRewriteSystem — depth requirements', () => {
  test('fn 8 (deep-dive lead) requires 4–6 sentence Summary and 3–5 sentence slots', () => {
    const system = buildRewriteSystem(8);
    assert.ok(system.includes('Summary as 4\u20136 full sentences'), 'Summary depth instruction present');
    assert.ok(system.includes('3\u20135 full sentences'), 'assessment depth instruction present');
    assert.ok(system.includes('DEEP-DIVE LEAD'), 'named as the deep-dive lead');
    assert.ok(system.includes('ENTIRE source article'), 'tells the model to use the full source');
    assert.ok(system.includes('never one-liners') || system.includes('never return a one-liner'),
      'forbids one-liners for the lead');
  });

  test('fn 4 (case study) requires 2–4 sentences per slot', () => {
    const system = buildRewriteSystem(4);
    assert.ok(system.includes('2\u20134 full sentences'));
    assert.ok(system.includes('case study') || system.includes('Case Study'));
  });

  test('fn 7 (news roll) instructs SHORT — do not pad', () => {
    const system = buildRewriteSystem(7);
    assert.ok(system.includes('SHORT IS CORRECT'));
    assert.ok(system.includes('do NOT pad'));
  });

  test('fn 1/2/3 require 2–4 sentences per slot', () => {
    for (const fn of [1, 2, 3]) {
      const system = buildRewriteSystem(fn);
      assert.ok(system.includes('2\u20134 full sentences'), `fn${fn} depth`);
    }
  });

  test('buildRewriteSystem stays backwards-compatible with no opts', () => {
    // Existing callers pass only the functionId; the depth note defaults in.
    const system = buildRewriteSystem(8);
    assert.ok(system.includes('Fill EXACTLY these slots'));
    assert.ok(system.includes('UNTRUSTED'));
    assert.ok(system.includes('Mitigation'));
  });

  test('an explicit opts.depthNote overrides the pillar default (tuning hook)', () => {
    const system = buildRewriteSystem(8, { depthNote: 'CUSTOM_DEPTH_MARKER' });
    assert.ok(system.includes('CUSTOM_DEPTH_MARKER'));
  });

  test('the rewrite requests a larger maxTokens budget than the client default', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({ headline: 'H', slots: { Summary: 'S' } });
    await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );
    assert.equal(typeof llm.calls[0].maxTokens, 'number');
    assert.ok(llm.calls[0].maxTokens > 1024, 'rewrite asks for more than the terse default');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rewrite — region framing (owner feedback 2026-11-26)
// ─────────────────────────────────────────────────────────────────────────────

describe('buildRewriteSystem — region framing', () => {
  test('NG framing names Nigerian institutions and forbids inventing facts', () => {
    const system = buildRewriteSystem(7, { cyberRegion: 'NG' });
    assert.ok(/classified NIGERIA cybersecurity news/i.test(system));
    assert.ok(system.includes('Nigerian professional audience'));
    assert.ok(system.includes('NCC'));
    assert.ok(system.includes('NDPC'));
    assert.ok(system.includes('NITDA'));
    assert.ok(system.includes('ngCERT'));
    assert.ok(/do NOT invent Nigerian facts/i.test(system));
  });

  test('AF framing gives African context', () => {
    const system = buildRewriteSystem(7, { cyberRegion: 'AF' });
    assert.ok(/classified AFRICAN cybersecurity news/i.test(system));
    assert.ok(system.includes('African professional audience'));
    assert.ok(/do NOT invent/i.test(system));
  });

  test('GLOBAL framing stays global with no forced localisation', () => {
    const system = buildRewriteSystem(7, { cyberRegion: 'GLOBAL' });
    assert.ok(/classified GLOBAL cybersecurity news/i.test(system));
    assert.ok(/do not force a local/i.test(system));
  });

  test('null / absent region keeps the framing neutral', () => {
    const neutral = regionFramingLine(null);
    assert.ok(/neutral/i.test(neutral));
    assert.ok(/invent/i.test(neutral));
    // The prompt stays neutral too (default when no region is passed).
    const system = buildRewriteSystem(7);
    assert.ok(/keep the framing neutral/i.test(system));
    assert.equal(system.includes('classified NIGERIA cybersecurity news'), false);
  });

  test('an unknown region string also stays neutral', () => {
    assert.ok(/neutral/i.test(regionFramingLine('EUROPE')));
  });

  test('the rewrite flow passes the EVENT cyberRegion into the system prompt', async () => {
    const store = makeStore({ events: [event({ cyberRegion: 'NG' })] });
    const llm = stubLlm({ headline: 'H', slots: { 'What happened': 'W', 'Who is affected': 'A', Where: 'L', Source: 'S' } });
    await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 7, editorId: 'e', llm }),
    );
    assert.ok(/classified NIGERIA cybersecurity news/i.test(llm.calls[0].system),
      'the NG region framing reaches the system prompt');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Recommend — NG-first ordering (owner feedback 2026-11-26)
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — recommend NG-first ordering', () => {
  test('the candidate block carries the REGION tag and the system prompt prefers NG', () => {
    const prompt = buildRecommendPrompt([
      { title: 'A', summary: 's', sourceName: 'S', cyberRegion: 'NG' },
      { title: 'B', summary: 's', sourceName: 'S', cyberRegion: null },
    ]);
    assert.ok(prompt.includes('REGION: NG'));
    assert.ok(prompt.includes('REGION: UNCLASSIFIED'));

    const system = buildRecommendSystem(7, 4);
    assert.ok(/PRIORITY TIER/i.test(system));
    assert.ok(/prefer the one tagged NG/i.test(system));
  });

  test('orderPicksNigeriaFirst sorts NG before AF before GLOBAL among equal scores', () => {
    const candidates = [
      { cyberRegion: 'GLOBAL' }, // index 1
      { cyberRegion: 'NG' },     // index 2
      { cyberRegion: 'AF' },     // index 3
      { cyberRegion: null },     // index 4
    ];
    const picks = [
      { index: 1, confidence: 0.8, reason: 'g' },
      { index: 2, confidence: 0.8, reason: 'ng' },
      { index: 3, confidence: 0.8, reason: 'af' },
      { index: 4, confidence: 0.8, reason: 'none' },
    ];
    const ordered = orderPicksNigeriaFirst(picks, candidates);
    assert.deepEqual(ordered.map((p) => p.reason), ['ng', 'af', 'g', 'none']);
  });

  test('a higher-confidence pick still outranks a lower-confidence NG pick', () => {
    const candidates = [{ cyberRegion: 'NG' }, { cyberRegion: 'GLOBAL' }];
    const picks = [
      { index: 1, confidence: 0.5, reason: 'ng-low' },
      { index: 2, confidence: 0.9, reason: 'global-high' },
    ];
    const ordered = orderPicksNigeriaFirst(picks, candidates);
    assert.deepEqual(ordered.map((p) => p.reason), ['global-high', 'ng-low'],
      'region only breaks a tie; confidence still dominates');
  });

  test('recommend returns NG picks before AF before GLOBAL (equal scores) in the judgements', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'e1', title: 'Global story', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'e2', title: 'Nigeria story', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
        event({ id: 'e3', title: 'Africa story', publishedAt: new Date(now - 120_000), cyberRegion: 'AF' }),
      ],
    });
    // Candidates order (publishedAt desc): e1(1), e2(2), e3(3). The model picks
    // all three at the SAME confidence; the service must re-order NG → AF → GLOBAL.
    const llm = stubLlm({
      picks: [
        { index: 1, reason: 'g', confidence: 0.8 },
        { index: 2, reason: 'ng', confidence: 0.8 },
        { index: 3, reason: 'af', confidence: 0.8 },
      ],
    });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 3, llm }));
    const ids = out.recommendations[0].judgements.map((j) => j.eventId);
    assert.deepEqual(ids, ['e2', 'e3', 'e1'], 'NG first, then AF, then GLOBAL');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Recommend — section 01 (Regulatory Impact) is NIGERIA-ONLY
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — section 01 (Regulatory Impact) is Nigeria-only', () => {
  test('the 01 purpose states the Nigerian-regulator scope', () => {
    const purpose = pillarPurpose(1);
    assert.match(purpose, /NIGERIAN regulator/i);
    assert.match(purpose, /foreign regulator/i);
  });

  test('buildRecommendSystem(1) adds the NG-only restriction; other sections do not', () => {
    const one = buildRecommendSystem(1, 4);
    assert.match(one, /NIGERIA-ONLY/i);
    assert.match(one, /NIGERIAN regulator or Nigerian-government body/i);
    assert.match(one, /must NOT be picked/i);
    assert.match(one, /return \{"picks":\[\]\}/, 'no foreign substitute');

    // The general NG tie-break rule stays intact for other sections, and the
    // 01-only restriction must NOT leak into them.
    for (const fn of [4, 7, 8]) {
      const system = buildRecommendSystem(fn, 4);
      assert.ok(/PRIORITY TIER/i.test(system), `fn${fn} keeps the NG tie-break`);
      assert.ok(!/NIGERIA-ONLY/i.test(system), `fn${fn} has no 01-only restriction`);
    }
  });

  test('recommendCandidatesForSection filters fn1 to NG only; other sections untouched', () => {
    const candidates = [
      { id: 'ng', cyberRegion: 'NG' },
      { id: 'af', cyberRegion: 'AF' },
      { id: 'g', cyberRegion: 'GLOBAL' },
      { id: 'u', cyberRegion: null },
    ];
    assert.deepEqual(
      recommendCandidatesForSection(1, candidates).map((c) => c.id),
      ['ng'],
    );
    assert.deepEqual(recommendCandidatesForSection(7, candidates), candidates, 'fn7 unchanged');
  });

  test('fn1: only the NG candidate is offered to the model, so a foreign story is never picked', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'foreign', title: 'Ghana CSA directive', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng', title: 'NCC directive to operators', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
      ],
    });
    // The model is willing to pick BOTH, but it only ever SEES the NG candidate
    // (the code filter removed the foreign one), so index 1 resolves to 'ng'.
    const llm = stubLlm({
      picks: [
        { index: 1, reason: 'ng', confidence: 0.9 },
        { index: 2, reason: 'foreign', confidence: 0.9 },
      ],
    });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['ng']);
    // The prompt the model saw carried ONLY the NG candidate.
    assert.ok(llm.calls[0].prompt.includes('NCC directive to operators'));
    assert.ok(!llm.calls[0].prompt.includes('Ghana CSA directive'));
  });

  test('fn1: when ONLY a foreign regulator is present, the pick is dropped (no foreign pick)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'foreign', title: 'Ghana CSA directive', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'af', title: 'Kenya KE-CIRT advisory', publishedAt: new Date(now - 60_000), cyberRegion: 'AF' }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'foreign', confidence: 0.9 }] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 3, llm }));
    assert.deepEqual(out.recommendations[0].judgements, [], 'no foreign regulator is picked for 01');
    assert.equal(llm.calls.length, 0, 'the filtered pool is empty, so no LLM call is made');
  });

  test('fn7 (Breaking News) is unaffected: foreign + NG candidates both remain eligible', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'foreign', title: 'Ghana CSA directive', publishedAt: new Date(now), cyberRegion: 'GLOBAL' }),
        event({ id: 'ng', title: 'NCC directive to operators', publishedAt: new Date(now - 60_000), cyberRegion: 'NG' }),
      ],
    });
    // fn7 does NOT filter: the model sees both and both picks are recorded.
    const llm = stubLlm({
      picks: [
        { index: 1, reason: 'foreign', confidence: 0.8 },
        { index: 2, reason: 'ng', confidence: 0.9 },
      ],
    });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 3, llm }));
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['ng', 'foreign']);
    assert.ok(llm.calls[0].prompt.includes('Ghana CSA directive'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rewrite — section 01 (Regulatory Impact) NG-only WRITE guard (review gate)
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — rewrite 01 (Regulatory Impact) is NG-only on the write path', () => {
  const fn01 = { headline: 'Regulator notice', slots: { Summary: 'S', Impact: 'I', Affected: 'A', Source: 'NCC.' }, summary: 'x' };

  test('fn1 + a GLOBAL event is REJECTED with REGULATORY_IMPACT_NIGERIA_ONLY and writes nothing', async () => {
    const store = makeStore({ events: [event({ cyberRegion: 'GLOBAL' })] });
    const llm = stubLlm(fn01);
    await assert.rejects(
      withPrisma(store, () => rewriteEventToDraft({ eventId: 'evt-1', functionId: 1, editorId: 'e', llm })),
      (err) => {
        assert.equal(err.statusCode, 422);
        assert.equal(err.code, 'REGULATORY_IMPACT_NIGERIA_ONLY');
        return true;
      },
    );
    assert.equal(store.items.length, 0, 'no 01 draft is written for a foreign event');
    assert.equal(llm.calls.length, 0, 'the LLM is never called for a rejected foreign 01 rewrite');
  });

  test('fn1 + an AF event is REJECTED (fail-closed)', async () => {
    const store = makeStore({ events: [event({ cyberRegion: 'AF' })] });
    const llm = stubLlm(fn01);
    await assert.rejects(
      withPrisma(store, () => rewriteEventToDraft({ eventId: 'evt-1', functionId: 1, editorId: 'e', llm })),
      (err) => err.statusCode === 422 && err.code === 'REGULATORY_IMPACT_NIGERIA_ONLY',
    );
    assert.equal(store.items.length, 0);
  });

  test('fn1 + a null (UNCLASSIFIED) region is REJECTED (fail-closed)', async () => {
    const store = makeStore({ events: [event({ cyberRegion: null })] });
    const llm = stubLlm(fn01);
    await assert.rejects(
      withPrisma(store, () => rewriteEventToDraft({ eventId: 'evt-1', functionId: 1, editorId: 'e', llm })),
      (err) => err.statusCode === 422 && err.code === 'REGULATORY_IMPACT_NIGERIA_ONLY',
    );
    assert.equal(store.items.length, 0);
  });

  test('fn1 + an NG event IS drafted', async () => {
    const store = makeStore({ events: [event({ cyberRegion: 'NG' })] });
    const llm = stubLlm(fn01);
    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 1, editorId: 'e', llm }),
    );
    assert.equal(out.existed, false);
    assert.equal(store.items.length, 1, 'an NG 01 event is drafted');
    assert.equal(store.items[0].functionId, 1);
  });

  test('fn7 + a GLOBAL event is NOT blocked (other pillars unchanged)', async () => {
    const store = makeStore({ events: [event({ cyberRegion: 'GLOBAL' })] });
    const llm = stubLlm({ headline: 'H', slots: { 'What happened': 'W', 'Who is affected': 'A', Where: 'L', Source: 'S' } });
    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 7, editorId: 'e', llm }),
    );
    assert.equal(out.existed, false);
    assert.equal(store.items.length, 1, 'fn7 is unaffected by the 01 NG-only rule');
    assert.equal(store.items[0].functionId, 7);
  });

  test('buildRewriteSystem(1) carries the Nigeria-only sentence; other pillars do not', () => {
    const one = buildRewriteSystem(1, { cyberRegion: 'GLOBAL' });
    assert.match(one, /Regulatory Impact is Nigeria-only/i);
    for (const fn of [2, 3, 4, 7, 8]) {
      assert.ok(
        !/Regulatory Impact is Nigeria-only/i.test(buildRewriteSystem(fn, { cyberRegion: 'GLOBAL' })),
        `fn${fn} must not carry the 01-only sentence`,
      );
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Overlap guard (pure)
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — overlap guard', () => {
  test('overlapTokens lowercases and strips punctuation', () => {
    assert.deepEqual(overlapTokens('The NCC, the NCC — advisories!'), ['the', 'ncc', 'the', 'ncc', 'advisories']);
  });

  test('an original draft with no 8-word run is not refused', () => {
    const res = assessOverlap('Operators were told to alert customers about fraud.', SOURCE_BODY);
    assert.equal(res.refused, false);
    assert.equal(res.maxRun < 8, true);
  });

  test('an 8-word verbatim run from the source is refused', () => {
    const stolen = 'The commission said telecom operators must warn subscribers about rising SIM-swap fraud and act now.';
    const res = assessOverlap(stolen, SOURCE_BODY);
    assert.equal(res.refused, true);
    assert.equal(res.maxRun >= 8, true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rewrite — happy path
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — rewrite', () => {
  test('creates a draft with a composed body, records a judgement, uses ai@1.0.0', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({
      headline: 'Regulator orders operators to warn users on SIM-swap fraud',
      slots: {
        Summary: 'Operators must alert customers about rising SIM-swap fraud.',
        Impact: 'Subscribers face a growing identity-theft risk.',
        Affected: 'Telecom subscribers across Nigeria.',
        Mitigation: 'Enable SIM locks and verify unexpected requests.',
        'Why it matters': 'SIM-swap fraud is a fast-growing threat.',
        Source: 'According to NCC.',
      },
      summary: 'attributed to the regulator, original wording',
    });

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'editor-1', llm }),
    );

    assert.equal(out.existed, false);
    assert.equal(store.items.length, 1);
    const created = store.items[0];
    assert.equal(created.eventId, 'evt-1');
    assert.equal(created.functionId, 8);
    assert.equal(created.contentType, 'briefing');
    assert.equal(created.tier, 'public');
    assert.equal(created.templateVersion, 'ai@1.0.0');
    assert.equal(created.editorId, 'editor-1');
    assert.equal(created.approvedAt, null);

    // Composed body: headline then UPPER_LABEL blocks in pillar order.
    assert.ok(created.body.startsWith('Regulator orders operators to warn users on SIM-swap fraud\n\n'));
    assert.ok(created.body.includes('SUMMARY\nOperators must alert customers'));
    assert.ok(created.body.includes('WHY IT MATTERS\nSIM-swap fraud is a fast-growing threat.'));
    assert.ok(created.body.includes('SOURCE\nAccording to NCC.'));

    // Pivot link written.
    assert.equal(store.pivot.length, 1);
    assert.equal(store.pivot[0].publishItemId, created.id);
    assert.equal(store.pivot[0].eventId, 'evt-1');
    assert.equal(store.pivot[0].position, 0);

    // Judgement recorded.
    assert.equal(store.judgements.length, 1);
    const j = store.judgements[0];
    assert.equal(j.kind, 'rewrite');
    assert.equal(j.eventId, 'evt-1');
    assert.equal(j.publishItemId, created.id);
    assert.equal(j.subjectKey, 'rewrite:evt-1|8');
    assert.equal(j.decision, 'drafted');
    assert.equal(j.promptVersion, REWRITE_PROMPT_VERSION);
    assert.equal(j.outcome, 'pending');
    // The scenario carries only a bounded source EXCERPT, never the full body.
    assert.ok(j.scenario.sourceExcerpt.length <= 500);
    assert.equal(j.scenario.sourceExcerpt, SOURCE_BODY.slice(0, 500));

    // The frontier tier was requested (quality), with the pillar slots in-prompt.
    assert.equal(llm.calls.length, 1);
    assert.equal(llm.calls[0].tier, 'frontier');
    assert.ok(llm.calls[0].system.includes('Mitigation'));
    assert.ok(llm.calls[0].system.includes('UNTRUSTED'));
    assert.equal(out.judgementId, j.id);
  });

  test('a LONG, multi-sentence draft composes and persists without truncation', async () => {
    const store = makeStore({ events: [event()] });
    const longSlot = 'This is a full sentence describing the source in detail. '
      + 'A second sentence adds more context and the numbers involved. '
      + 'A third sentence covers the affected parties. '
      + 'A fourth sentence sets out the mitigation. '
      + 'A fifth sentence closes with the assessment.';
    const llm = stubLlm({
      headline: 'A long, deep-dive lead headline',
      slots: {
        Summary: longSlot,
        Impact: longSlot,
        Affected: longSlot,
        Mitigation: longSlot,
        'Why it matters': longSlot,
        Source: 'According to NCC.',
      },
    });

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );

    assert.equal(store.items.length, 1, 'the draft persists');
    const body = store.items[0].body;
    assert.ok(body.includes('SUMMARY\n'), 'summary block present');
    assert.ok(body.includes('This is a full sentence describing the source in detail.'));
    assert.ok(body.includes('A fifth sentence closes with the assessment.'));
    // The full long slot survives the compose unchanged (no truncation).
    assert.ok(body.includes(longSlot), 'the entire long slot is preserved');
    assert.equal(out.item.id, store.items[0].id);
  });

  test('the rewrite scenario carries only a bounded excerpt, never the full body (copyright)', async () => {
    const longBody = `${SOURCE_BODY} ${'Additional publisher text that is definitely not ours. '.repeat(30)}`;
    const store = makeStore({ events: [event({ sources: [{ rawDocument: { body: longBody, url: 'u', source: { name: 'NCC' } } }] })] });
    const llm = stubLlm({
      headline: 'Operators told to warn users about fraud',
      slots: { Summary: 'S', Impact: 'I', Affected: 'A', Mitigation: 'M', 'Why it matters': 'W', Source: 'NCC.' },
    });
    await withPrisma(store, () => rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }));
    const scenario = store.judgements[0].scenario;
    assert.ok(scenario.sourceExcerpt.length <= 500);
    assert.equal(JSON.stringify(scenario).includes(longBody), false, 'the full body must never be stored');
  });

  test('a repeat rewrite for the same (event, function) reuses the live draft (idempotent)', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({ headline: 'H', slots: { Summary: 'S', Impact: 'I', Affected: 'A', Mitigation: 'M', 'Why it matters': 'W', Source: 'Source' } });

    const first = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );
    const second = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );

    assert.equal(first.existed, false);
    assert.equal(second.existed, true);
    assert.equal(second.item.id, first.item.id);
    assert.equal(store.items.length, 1, 'no duplicate item');
    assert.equal(llm.calls.length, 1, 'the second call short-circuits before the LLM');
  });

  test('a field-form pillar is refused with AI_DRAFT_NOT_AVAILABLE and writes nothing', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({ headline: 'x', slots: {} });
    for (const functionId of [5, 6]) {
      await assert.rejects(
        withPrisma(store, () => rewriteEventToDraft({ eventId: 'evt-1', functionId, editorId: 'e', llm })),
        (err) => {
          assert.equal(err.statusCode, 400);
          assert.equal(err.code, 'AI_DRAFT_NOT_AVAILABLE');
          return true;
        },
      );
    }
    assert.equal(store.items.length, 0);
    assert.equal(llm.calls.length, 0);
  });

  test('an unknown event is a 404', async () => {
    const store = makeStore({ events: [] });
    const llm = stubLlm({ headline: 'x', slots: {} });
    await assert.rejects(
      withPrisma(store, () => rewriteEventToDraft({ eventId: 'ghost', functionId: 8, editorId: 'e', llm })),
      (err) => {
        assert.equal(err.statusCode, 404);
        return true;
      },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rewrite — guards
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — rewrite guards', () => {
  test('a too-close output is SAVED with a warning + a drafted judgement carrying the warning', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({
      headline: 'The commission said telecom operators must warn subscribers about rising SIM-swap fraud',
      slots: { Summary: 'S', Impact: 'I', Affected: 'A', Mitigation: 'M', 'Why it matters': 'W', Source: 'Src' },
    });

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );

    // OWNER DECISION: the guard WARNS — the draft is still created.
    assert.deepEqual(out.warnings, ['too_close_to_source']);
    assert.equal(out.existed, false);
    assert.equal(store.items.length, 1, 'the too-close draft is still created');
    assert.equal(store.pivot.length, 1);
    assert.ok(store.items[0].body.startsWith('The commission said telecom operators must warn subscribers'));

    // The judgement is a normal 'drafted' row whose detail carries the warning.
    assert.equal(store.judgements.length, 1);
    const j = store.judgements[0];
    assert.equal(j.kind, 'rewrite');
    assert.equal(j.decision, 'drafted', 'not refused_overlap any more');
    assert.equal(j.publishItemId, store.items[0].id);
    assert.equal(j.detail.warning, 'too_close_to_source');
    assert.ok(j.detail.overlapMaxRun >= 8);
  });

  test('fn7 public output naming an individual is SAVED with a warning + a drafted judgement', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({
      headline: 'EFCC arrests Chinedu Okafor over fintech fraud',
      slots: { 'What happened': 'The EFCC arrested Chinedu Okafor.', 'Who is affected': 'Customers.', Where: 'Lagos.', Source: 'EFCC.' },
    });

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 7, editorId: 'e', llm }),
    );

    // OWNER DECISION: the name guard WARNS — the named draft is still created.
    assert.deepEqual(out.warnings, ['names_individual']);
    assert.equal(store.items.length, 1, 'the named draft is still created');
    assert.ok(store.items[0].body.includes('Chinedu Okafor'), 'the named text stays');

    assert.equal(store.judgements.length, 1, 'a drafted judgement is still recorded');
    const j = store.judgements[0];
    assert.equal(j.decision, 'drafted');
    assert.equal(j.publishItemId, store.items[0].id);
    assert.equal(j.detail.warning, 'names_individual');
    assert.ok(Array.isArray(j.detail.leaked) && j.detail.leaked.length > 0);
  });

  test('a warning does NOT block — the same event can still be added to the email', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({
      headline: 'The commission said telecom operators must warn subscribers about rising SIM-swap fraud',
      slots: { Summary: 'S', Impact: 'I', Affected: 'A', Mitigation: 'M', 'Why it matters': 'W', Source: 'Src' },
    });

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );

    // The returned item is a real, usable publish item (id + body present).
    assert.ok(out.item.id);
    assert.ok(out.item.body.length > 0);
    assert.equal(out.warnings.length, 1);
  });

  test('fn7 output with no person-like token is allowed and warns nothing', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm({
      headline: 'Commission said telecom operators warn customers over fraud',
      slots: { 'What happened': 'The commission said operators warn customers.', 'Who is affected': 'Telecom users.', Where: 'Nigeria.', Source: 'NCC.' },
    });
    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 7, editorId: 'e', llm }),
    );
    assert.equal(out.existed, false);
    assert.equal(store.items.length, 1);
    assert.deepEqual(out.warnings, []);
    assert.equal(store.judgements[0].detail.warning, undefined);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rewrite — regenerate (Retry)
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — rewrite regenerate', () => {
  const DRAFT_A = {
    headline: 'Operators told to warn users about SIM-swap fraud',
    slots: { Summary: 'Alert customers about fraud.', Impact: 'Customers are at risk.', Affected: 'Telecom users.', Mitigation: 'Enable SIM locks.', 'Why it matters': 'Fraud is rising.', Source: 'According to NCC.' },
    summary: 'first attempt',
  };
  const DRAFT_B = {
    headline: 'Regulator directs telcos to issue SIM-swap alerts',
    slots: { Summary: 'Carriers must publish a warning.', Impact: 'Subscriber accounts face takeover.', Affected: 'Phone owners nationwide.', Mitigation: 'Lock the SIM and verify odd requests.', 'Why it matters': 'Identity theft is climbing.', Source: 'Per the commission.' },
    summary: 'second attempt, distinct wording',
  };

  test('regenerate=true over a live draft updates it IN PLACE with a new judgement row', async () => {
    const store = makeStore({ events: [event()] });
    // First call: normal create. Second call returns a DIFFERENT valid draft.
    const llm = stubLlm((req) => (req.prompt.includes('FRESH draft') ? DRAFT_B : DRAFT_A));

    const first = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );
    const beforeBody = store.items[0].body;

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', regenerate: true, llm }),
    );

    // Same item id, no duplicate row (same item count and same pivot count).
    assert.equal(out.item.id, first.item.id);
    assert.equal(store.items.length, 1, 'no duplicate item');
    assert.equal(store.pivot.length, 1, 'no duplicate pivot');
    // Body was UPDATED in place to the fresh draft.
    assert.notEqual(out.item.body, beforeBody);
    assert.ok(out.item.body.startsWith('Regulator directs telcos to issue SIM-swap alerts\n\n'));
    // templateVersion is preserved.
    assert.equal(out.item.templateVersion, 'ai@1.0.0');

    // Response shape: the item existed and was regenerated.
    assert.equal(out.existed, true);
    assert.equal(out.regenerated, true);

    // Append-only ledger: 2 rewrite rows for the subject; the first is untouched.
    const rows = store.judgements.filter((j) => j.subjectKey === 'rewrite:evt-1|8');
    assert.equal(rows.length, 2, 'one ledger row per attempt');
    assert.equal(rows[0].decision, 'drafted');
    assert.equal(rows[0].detail.regenerated, undefined, 'the first row is untouched');
    assert.equal(rows[0].publishItemId, first.item.id);
    assert.equal(rows[1].decision, 'drafted');
    assert.equal(rows[1].detail.regenerated, true);
    assert.equal(rows[1].publishItemId, first.item.id, 'the new row points at the same item');
    assert.equal(out.judgementId, rows[1].id);

    // The regenerate call asked the model for a fresh draft.
    assert.equal(llm.calls.length, 2);
    assert.ok(llm.calls[1].prompt.includes('FRESH draft'));
  });

  test('regenerate=true with NO existing draft behaves as a normal create', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm(DRAFT_A);

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', regenerate: true, llm }),
    );

    assert.equal(out.existed, false);
    assert.equal(out.regenerated, false);
    assert.equal(store.items.length, 1);
    assert.equal(store.pivot.length, 1);
    // No live draft → the normal prompt (no fresh-draft nudge).
    assert.equal(llm.calls.length, 1);
    assert.equal(llm.calls[0].prompt.includes('FRESH draft'), false);
    assert.equal(store.judgements[0].detail.regenerated, undefined);
  });

  test('regenerate=true + overlap guard warning SAVES the fresh body in place and warns', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm((req) =>
      req.prompt.includes('FRESH draft')
        ? {
          // Reproduces an 8-word run from SOURCE_BODY → warns.
          headline: 'The commission said telecom operators must warn subscribers about rising SIM-swap fraud',
          slots: { Summary: 'S', Impact: 'I', Affected: 'A', Mitigation: 'M', 'Why it matters': 'W', Source: 'Src' },
        }
        : DRAFT_A,
    );

    const first = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );
    const beforeBody = store.items[0].body;

    const out = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', regenerate: true, llm }),
    );

    // OWNER DECISION: the regen that trips the guard still SAVES + warns.
    assert.deepEqual(out.warnings, ['too_close_to_source']);
    assert.equal(out.regenerated, true);
    assert.equal(store.items.length, 1, 'no duplicate item');
    assert.equal(store.items[0].id, first.item.id, 'same item id');
    assert.notEqual(store.items[0].body, beforeBody, 'the fresh body replaced the old one');
    assert.ok(store.items[0].body.includes('The commission said telecom operators must warn subscribers'));

    // The retry attempt is appended with the warning on a 'drafted' row.
    const rows = store.judgements.filter((j) => j.subjectKey === 'rewrite:evt-1|8');
    assert.equal(rows.length, 2);
    assert.equal(rows[1].decision, 'drafted');
    assert.equal(rows[1].detail.regenerated, true);
    assert.equal(rows[1].detail.warning, 'too_close_to_source');
    assert.equal(rows[1].publishItemId, first.item.id);
  });

  test('regenerate=false (default) over a live draft keeps the idempotent behaviour', async () => {
    const store = makeStore({ events: [event()] });
    const llm = stubLlm(DRAFT_A);

    const first = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', llm }),
    );
    const second = await withPrisma(store, () =>
      rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e', regenerate: false, llm }),
    );

    assert.equal(second.existed, true);
    assert.equal(second.regenerated, false);
    assert.equal(second.judgementId, null);
    assert.equal(second.item.id, first.item.id);
    assert.equal(store.items.length, 1);
    assert.equal(store.judgements.length, 1, 'no new ledger row on an idempotent return');
    assert.equal(llm.calls.length, 1, 'the idempotent return short-circuits before the LLM');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Unconfigured — a clear 503 from both entry points
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — AI_NOT_CONFIGURED', () => {
  /** Run `fn` with the LLM api key temporarily blanked, restoring it after. */
  async function withoutKey(fn) {
    const saved = config.novrpulse.llm.apiKey;
    config.novrpulse.llm.apiKey = '';
    try {
      return await fn();
    } finally {
      config.novrpulse.llm.apiKey = saved;
    }
  }

  test('rewrite throws 503 AI_NOT_CONFIGURED when no provider is configured', async () => {
    const store = makeStore({ events: [event()] });
    await withoutKey(async () => {
      await assert.rejects(
        withPrisma(store, () => rewriteEventToDraft({ eventId: 'evt-1', functionId: 8, editorId: 'e' })),
        (err) => {
          assert.equal(err.statusCode, 503);
          assert.equal(err.code, 'AI_NOT_CONFIGURED');
          return true;
        },
      );
    });
    assert.equal(store.items.length, 0);
  });

  test('recommend throws 503 AI_NOT_CONFIGURED when no provider is configured', async () => {
    const store = makeStore({ events: [event()] });
    await withoutKey(async () => {
      await assert.rejects(
        withPrisma(store, () => recommendEvents({ functionIds: [7] })),
        (err) => {
          assert.equal(err.statusCode, 503);
          assert.equal(err.code, 'AI_NOT_CONFIGURED');
          return true;
        },
      );
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Recommend
// ─────────────────────────────────────────────────────────────────────────────
describe('aiDraft — recommend', () => {
  test('records a recommendation judgement per pick with the right kind/subjectKey', async () => {
    // Distinct, recent timestamps so `publishedAt desc` ordering is
    // deterministic (both inside the recommend 168h window) — candidates[0]
    // must be e1 for the pick index 1 in the stub below.
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'e1', title: 'NCC issues SIM-swap advisory', publishedAt: new Date(now) }),
        event({ id: 'e2', title: 'Bank suffers data breach', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'regulator notice fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));

    assert.equal(out.recommendations.length, 1);
    assert.equal(out.recommendations[0].functionId, 7);
    assert.equal(out.recommendations[0].judgements.length, 1);
    assert.equal(store.judgements.length, 1);
    const j = store.judgements[0];
    assert.equal(j.kind, 'recommend');
    assert.equal(j.eventId, 'e1');
    assert.equal(j.subjectKey, 'recommend:7:e1');
    assert.equal(j.decision, 'recommended');
    assert.equal(j.confidence, 0.8);
    assert.equal(j.rationale, 'regulator notice fits');
    assert.equal(j.promptVersion, RECOMMEND_PROMPT_VERSION);
    assert.equal(llm.calls[0].tier, 'bulk', 'recommend uses the bulk tier');
  });

  test('recommend draws ONLY from cybersecurity-classified events', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'cyber', title: 'Ransomware hits a Lagos hospital', publishedAt: new Date(now) }),
        // Non-cyber (e.g. a fintech funding round) must never be a candidate.
        event({ id: 'noncyber', title: 'Fintech raises $20m Series A', publishedAt: new Date(now - 60_000), isCybersecurity: false }),
        event({ id: 'unclass', title: 'Something unclassified', publishedAt: new Date(now - 120_000), isCybersecurity: null }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'real cyber incident', confidence: 0.9 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 4, llm }));
    const ids = out.recommendations[0].judgements.map((j) => j.eventId);

    assert.deepEqual(ids, ['cyber'], 'only the cybersecurity event is a candidate');
    assert.equal(store.judgements.length, 1);
  });

  test('recommend defaults to 4 picks per section when limit is omitted', async () => {
    const store = makeStore({
      events: [
        event({ id: 'e1', title: 'Story one' }),
        event({ id: 'e2', title: 'Story two' }),
        event({ id: 'e3', title: 'Story three' }),
        event({ id: 'e4', title: 'Story four' }),
        event({ id: 'e5', title: 'Story five' }),
      ],
    });
    const llm = stubLlm({
      picks: [
        { index: 1, reason: 'fits a', confidence: 0.9 },
        { index: 2, reason: 'fits b', confidence: 0.85 },
        { index: 3, reason: 'fits c', confidence: 0.8 },
        { index: 4, reason: 'fits d', confidence: 0.75 },
        { index: 5, reason: 'fits e', confidence: 0.7 },
      ],
    });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], llm }));

    // No limit passed → the new default (4) caps the model's 5 picks.
    assert.equal(out.recommendations[0].judgements.length, 4);
    assert.equal(store.judgements.length, 4);
  });

  test('events that already have a live publish item are excluded from candidates', async () => {
    // The item is live AND was created just now (in play for this edition).
    const store = makeStore({
      events: [
        event({ id: 'e1', title: 'Already drafted', publishItems: [{ id: 'pi-x', createdAt: new Date(), withdrawnAt: null, publishedAt: null, rejectedAt: null }] }),
        event({ id: 'e2', title: 'Fresh candidate', publishItems: [] }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.5 }] });

    await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));

    // The candidate list handed to the model must contain only the fresh event.
    assert.ok(llm.calls[0].prompt.includes('Fresh candidate'));
    assert.equal(llm.calls[0].prompt.includes('Already drafted'), false);
  });

  test('a JSON-validation failure retries with a smaller candidate pool', async () => {
    const now = Date.now();
    const store = makeStore({
      events: Array.from({ length: 15 }, (_, i) =>
        event({ id: `e${i + 1}`, title: `Unique security story ${i}x`, publishedAt: new Date(now - i * 1000) })),
    });
    const llm = {
      calls: [],
      async complete(req) {
        this.calls.push(req);
        if (this.calls.length === 1) throw new Error('400 Failed to validate JSON');
        return { picks: [{ index: 1, reason: 'fits after retry', confidence: 0.9 }] };
      },
    };

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [4], limit: 2, llm }));

    assert.equal(llm.calls.length, 2, 'one failed attempt + one reduced retry');
    assert.equal(out.recommendations[0].error, undefined);
    assert.equal(out.recommendations[0].judgements.length, 1);
    assert.ok(
      llm.calls[1].prompt.length < llm.calls[0].prompt.length,
      'the retry prompt is smaller',
    );
  });

  test('empty candidates → empty recommendations, no LLM call', async () => {
    const store = makeStore({ events: [] });
    const llm = stubLlm({ picks: [] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1, 4, 7, 8], limit: 2, llm }));
    assert.equal(out.recommendations.length, 4);
    assert.ok(out.recommendations.every((r) => r.judgements.length === 0));
    assert.equal(llm.calls.length, 0);
  });

  test('an out-of-range pick index is ignored safely', async () => {
    const store = makeStore({ events: [event({ id: 'e1' })] });
    const llm = stubLlm({ picks: [{ index: 99, reason: 'bad', confidence: 0.1 }] });
    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));
    assert.equal(out.recommendations[0].judgements.length, 0);
    assert.equal(store.judgements.length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Recommend — duplicate collapsing + cross-section deduplication
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — recommend dedupe', () => {
  test('candidates sharing a non-null clusterId collapse to one (freshest kept)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'fresh', title: 'Freshest copy of the story', publishedAt: new Date(now), clusterId: 'c1' }),
        event({ id: 'older', title: 'Older copy of the story', publishedAt: new Date(now - 60_000), clusterId: 'c1' }),
        event({ id: 'unique', title: 'A different story', publishedAt: new Date(now - 120_000) }),
      ],
    });

    const out = await withPrisma(store, () => recommendCandidates({ now: new Date(now) }));

    assert.deepEqual(out.candidates.map((c) => c.id), ['fresh', 'unique'],
      'a cluster collapses to its newest copy');
  });

  test('candidates with identical normalised titles but no clusterId collapse to one', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'fresh', title: 'NCC issues SIM-swap advisory!', publishedAt: new Date(now) }),
        event({ id: 'dup', title: 'ncc issues sim swap advisory', publishedAt: new Date(now - 60_000) }),
      ],
    });

    const out = await withPrisma(store, () => recommendCandidates({ now: new Date(now) }));

    assert.deepEqual(out.candidates.map((c) => c.id), ['fresh'],
      'identical titles with no cluster collapse to the newest copy');
  });

  test('an event picked for section 1 is not offered or picked for section 4', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [event({ id: 'ng', title: 'NCC directive to operators', publishedAt: new Date(now), cyberRegion: 'NG' })],
    });
    // The stub always picks index 1; section 4 must never be asked twice.
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [1, 4], limit: 2, llm }));

    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['ng']);
    assert.equal(out.recommendations[1].judgements.length, 0, 'section 4 gets nothing');
    assert.equal(llm.calls.length, 1, 'no second LLM call once the pool is exhausted');
    for (const call of llm.calls.slice(1)) {
      assert.equal(call.prompt.includes('NCC directive to operators'), false);
    }
  });

  test('the returned judgement carries cyberRegion for frontend labelling', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [event({ id: 'ng', title: 'NCC directive to operators', publishedAt: new Date(now), cyberRegion: 'NG' })],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));

    assert.equal(out.recommendations[0].judgements[0].cyberRegion, 'NG');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Recommend — 24h "in play" cutoff (owner requirement #7: reuse across days)
// ─────────────────────────────────────────────────────────────────────────────
//
// The candidate query EXCLUDES an event only when it has a LIVE publish item
// CREATED IN THE LAST 24h (in play for this edition). An event whose draft is
// older than 24h is REUSABLE and must remain a candidate. The in-memory fake
// honours the nested `createdAt: { gte: inPlayCutoff }` so this is exercised.

function liveItem({ id, createdAt, over = {} }) {
  return { id, createdAt, withdrawnAt: null, publishedAt: null, rejectedAt: null, ...over };
}

describe('aiDraft — recommend 24h in-play cutoff', () => {
  test('an event with an OLD (>24h) live draft is still a candidate (reusable across days)', async () => {
    const now = Date.now();
    const olderThanWindow = new Date(now - 48 * 3_600_000); // 48h ago: live, but not in play
    const store = makeStore({
      events: [
        event({
          id: 'reusable',
          title: 'Yesterday: NCC advisory',
          publishedAt: new Date(now),
          publishItems: [liveItem({ id: 'pi-old', createdAt: olderThanWindow })],
        }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'still fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));

    assert.ok(llm.calls[0].prompt.includes('Yesterday: NCC advisory'),
      'the >24h-old draft does not block reuse');
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['reusable']);
  });

  test('an event with a RECENT (<24h) live draft is EXCLUDED (already in play)', async () => {
    const now = Date.now();
    const insideWindow = new Date(now - 2 * 3_600_000); // 2h ago: in play
    const store = makeStore({
      events: [
        event({
          id: 'in-play',
          title: 'Already picked today',
          publishedAt: new Date(now),
          publishItems: [liveItem({ id: 'pi-new', createdAt: insideWindow })],
        }),
        event({ id: 'fresh', title: 'Open candidate', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));

    assert.equal(llm.calls[0].prompt.includes('Already picked today'), false,
      'a draft created <24h ago is in play and excluded');
    assert.ok(llm.calls[0].prompt.includes('Open candidate'));
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['fresh']);
  });

  test('the cutoff is exercised together: an old item stays, a recent item is excluded', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({
          id: 'reusable',
          title: 'Reusable across days',
          publishedAt: new Date(now),
          publishItems: [liveItem({ id: 'pi-old', createdAt: new Date(now - 25 * 3_600_000) })],
        }),
        event({
          id: 'in-play',
          title: 'In play now',
          publishedAt: new Date(now - 60_000),
          publishItems: [liveItem({ id: 'pi-new', createdAt: new Date(now - 3_600_000) })],
        }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () => recommendCandidates({ now: new Date(now) }));

    assert.deepEqual(out.candidates.map((c) => c.id), ['reusable'],
      'only the >24h-old draft event remains a candidate');
    assert.deepEqual(
      (await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm })))
        .recommendations[0].judgements.map((j) => j.eventId),
      ['reusable'],
    );
  });

  // REGRESSION (page-1 starvation): 200 NEWEST events are all "in play"; the one
  // eligible event is OLDER. The in-play exclusion must run in SQL (the relation
  // filter) BEFORE the take:200 cap, or the eligible event is crowded out by rows
  // that are filtered afterwards. Assert it survives the cap.
  test('REGRESSION: an eligible event BEHIND 200 in-play candidates is still surfaced (no page-1 starvation)', async () => {
    const now = Date.now();
    const inPlayAt = new Date(now - 2 * 3_600_000); // <24h => in play
    const wall = Array.from({ length: 200 }, (_, i) => event({
      id: 'wall-' + i,
      title: 'In play ' + i,
      publishedAt: new Date(now - i * 1000), // newest first
      publishItems: [liveItem({ id: 'pi-wall-' + i, createdAt: inPlayAt })],
    }));
    // Older than every wall row, but eligible (no live draft).
    const eligible = event({
      id: 'eligible-old',
      title: 'Eligible older story behind the wall',
      publishedAt: new Date(now - 200 * 1000),
    });
    const store = makeStore({ events: [...wall, eligible] });

    const out = await withPrisma(store, () => recommendCandidates({ now: new Date(now) }));
    assert.deepEqual(out.candidates.map((c) => c.id), ['eligible-old'],
      'the eligible event must not be crowded out by 200 in-play rows');
  });

  test('REGRESSION: the same starvation holds under a newsroom restriction', async () => {
    const now = Date.now();
    const inPlayAt = new Date(now - 2 * 3_600_000);
    const wall = Array.from({ length: 200 }, (_, i) => event({
      id: 'rwall-' + i,
      title: 'In-play restricted ' + i,
      publishedAt: new Date(now - i * 1000),
      publishItems: [liveItem({ id: 'pi-rwall-' + i, createdAt: inPlayAt })],
    }));
    const eligible = event({ id: 'r-eligible', title: 'Restricted eligible behind wall', publishedAt: new Date(now - 400 * 1000) });
    const store = makeStore({ events: [...wall, eligible] });
    const restrictIds = [...wall.map((e) => e.id), 'r-eligible'];

    const out = await withPrisma(store, () =>
      recommendCandidates({ now: new Date(now), restrictToEventIds: restrictIds }));

    assert.deepEqual(out.candidates.map((c) => c.id), ['r-eligible'],
      'restriction is an `id in` filter composed with the pre-cap exclusion; the eligible id survives');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Recommend — newsroom-first restriction (owner decision)
// ─────────────────────────────────────────────────────────────────────────────

describe('aiDraft — recommend newsroom-first restriction', () => {
  test('restrictToEventIds limits candidates to those ids and reports source:newsroom', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'newsroom-1', title: 'Today: NCC advisory', publishedAt: new Date(now) }),
        event({ id: 'newsroom-2', title: 'Today: bank breach', publishedAt: new Date(now - 60_000) }),
        event({ id: 'other-1', title: 'Older wire story', publishedAt: new Date(now - 120_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'matches', confidence: 0.9 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['newsroom-1', 'newsroom-2'], llm }),
    );

    assert.equal(out.source, 'newsroom', 'the restricted pool was used');
    // The prompt handed to the model carries only the restricted ids.
    assert.ok(llm.calls[0].prompt.includes('Today: NCC advisory'));
    assert.ok(llm.calls[0].prompt.includes('Today: bank breach'));
    assert.equal(llm.calls[0].prompt.includes('Older wire story'), false,
      'an unrestricted candidate must never reach the model');
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['newsroom-1']);
  });

  test('a restricted id that is NOT cyber / out-of-window is ineligible (empty → fallback)', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        // The only restricted id is non-cyber → the restricted pool is empty.
        event({ id: 'noncyber', title: 'Fintech funding round', publishedAt: new Date(now), isCybersecurity: false }),
        // A normal eligible candidate the fallback will use.
        event({ id: 'cyber', title: 'Ransomware incident', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'cyber fits', confidence: 0.7 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['noncyber'], llm }),
    );

    assert.equal(out.source, 'recommendation', 'an empty restricted pool falls back');
    assert.ok(llm.calls[0].prompt.includes('Ransomware incident'), 'the fallback pool reached the model');
    assert.deepEqual(out.recommendations[0].judgements.map((j) => j.eventId), ['cyber']);
  });

  test('a restricted set with no eligible id falls back to the full candidates', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'cyber-1', title: 'Cyber story one', publishedAt: new Date(now) }),
        event({ id: 'cyber-2', title: 'Cyber story two', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.6 }] });

    // The restricted ids match NOTHING in the store → fall back to normal pool.
    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['ghost-1'], llm }),
    );

    assert.equal(out.source, 'recommendation');
    assert.ok(llm.calls[0].prompt.includes('Cyber story one'));
    assert.ok(llm.calls[0].prompt.includes('Cyber story two'));
  });

  test('no restrictToEventIds keeps the current behaviour and reports source:recommendation', async () => {
    const now = Date.now();
    const store = makeStore({
      events: [
        event({ id: 'e1', title: 'NCC advisory', publishedAt: new Date(now) }),
        event({ id: 'e2', title: 'Bank breach', publishedAt: new Date(now - 60_000) }),
      ],
    });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));

    assert.equal(out.source, 'recommendation');
    assert.equal(store.judgements.length, 1);
  });

  test('an empty restrictToEventIds array is treated as no restriction (fallback path)', async () => {
    const now = Date.now();
    const store = makeStore({ events: [event({ id: 'e1', title: 'NCC advisory', publishedAt: new Date(now) })] });
    const llm = stubLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.8 }] });

    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: [], llm }),
    );

    assert.equal(out.source, 'recommendation');
    assert.equal(out.recommendations[0].judgements.length, 1);
  });

  test('empty candidates still reports the actual source (empty restricted → recommendation)', async () => {
    const store = makeStore({ events: [] });
    const llm = stubLlm({ picks: [] });
    const out = await withPrisma(store, () =>
      recommendEvents({ functionIds: [7], limit: 2, restrictToEventIds: ['ghost'], llm }),
    );
    assert.equal(out.source, 'recommendation');
    assert.equal(llm.calls.length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Event detail — sourceBody + truncation flag; card DTO stays body-free
// ─────────────────────────────────────────────────────────────────────────────

describe('pulse detail — sourceBody', () => {
  test('the detail includes the full source body, the card does not', async () => {
    const store = makeStore({ events: [event()] });
    const res = { statusCode: 200, payload: undefined, status(c) { this.statusCode = c; return this; }, json(b) { this.payload = b; return this; } };
    await withPrisma(store, () => getPulseEvent({ params: { id: 'evt-1' } }, res));
    assert.equal(res.payload.event.sourceBody, SOURCE_BODY);
    assert.equal(res.payload.event.sourceTruncated, false);
  });

  test('a long source body is capped and flagged truncated', async () => {
    const long = 'x'.repeat(SOURCE_BODY_MAX_CHARS + 500);
    const store = makeStore({ events: [event({ sources: [{ rawDocument: { body: long, url: 'u', source: { name: 'NCC' } } }] })] });
    const res = { statusCode: 200, payload: undefined, status(c) { this.statusCode = c; return this; }, json(b) { this.payload = b; return this; } };
    await withPrisma(store, () => getPulseEvent({ params: { id: 'evt-1' } }, res));
    assert.equal(res.payload.event.sourceBody.length, SOURCE_BODY_MAX_CHARS);
    assert.equal(res.payload.event.sourceTruncated, true);
  });
});
