import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';

// Initialize the config snapshot before any application import, including under
// ordinary node --test discovery. The local dotenv mock prevents all .env reads.
const synthetic = {
  NODE_ENV: 'test',
  DATABASE_URL: 'file:./qa-noop.db',
  JWT_SECRET: 'qa-only-' + 'a1b2c3d4'.repeat(8),
  NP_LLM_API_KEY: 'test-double-only',
  NP_LLM_BASE_URL: 'http://127.0.0.1:9/v1',
  LOG_LEVEL: 'silent',
};
const savedEnv = new Map(Object.keys(synthetic).map((key) => [key, process.env[key]]));
after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
Object.assign(process.env, synthetic);
const dotenvConfig = mock.method(dotenv, 'config', () => ({ parsed: {} }));
let config, prisma, classifyEvents, CLASSIFY_TIER, CLASSIFY_SCHEMA, CLASSIFY_BATCH_SIZE;
let novrPulseAnalysers, recommendEvents, rewriteEventToDraft;
try {
  ({ config } = await import('../src/config/env.js'));
  ({ prisma } = await import('../src/utils/prisma.js'));
  ({ classifyEvents, CLASSIFY_TIER, CLASSIFY_SCHEMA, CLASSIFY_BATCH_SIZE } = await import('../src/services/novrpulse/classify.js'));
  ({ novrPulseAnalysers } = await import('../src/services/novrpulse/analysers.js'));
  ({ recommendEvents, rewriteEventToDraft } = await import('../src/services/novrpulse/aiDraft.js'));
} finally {
  dotenvConfig.mock.restore();
}

// QA — TIER PROPAGATION and COUNT semantics through the REAL services.
//
// Config is synthetic (local setup disables dotenv and sets test values BEFORE
// application imports). The fake
// LLM returns a TYPED RESULT and records every request, so assertions pin which
// TIER the service asked for. Which MODEL a tier maps to is the client's job and
// is proven in novrpulseLlmCompatibility.qa.test.mjs. The fake Prisma below
// evaluates the REAL Prisma-style relation predicate publishItems.none so
// eligibility/restriction failures are caught, not masked.

// ── fake Prisma ────────────────────────────────────────────────────────────
function inPlay(item, cutoff) {
  return item.withdrawnAt === null || item.withdrawnAt === undefined
    ? (item.publishedAt === null || item.publishedAt === undefined)
      && (item.rejectedAt === null || item.rejectedAt === undefined)
      && item.createdAt instanceof Date && item.createdAt.getTime() >= cutoff.getTime()
    : false;
}

// Evaluate the subset of the Prisma where-clause the services build. Supports
// scalars, { in }, { gte }, { not: null }, OR[], and the relation filter
// publishItems: { none: {...} } / { some: {...} } (relation-aware, NOT ignored).
function matchScalar(row, where = {}) {
  for (const [k, v] of Object.entries(where)) {
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      if ('in' in v) { if (!v.in.includes(row[k])) return false; continue; }
      if ('gte' in v) { if (!(row[k] instanceof Date && row[k].getTime() >= new Date(v.gte).getTime())) return false; continue; }
      if ('not' in v) { if (v.not === null ? !(row[k] !== null && row[k] !== undefined) : row[k] === v.not) return false; continue; }
    }
    if (row[k] !== v) return false;
  }
  return true;
}
function matchEvent(row, where = {}) {
  if (Array.isArray(where.OR)) {
    return where.OR.some((clause) => Object.entries(clause).every(([k, v]) => {
      if (Array.isArray(v)) return v.some((c) => matchScalar(row, { [k]: c }));
      if (v && typeof v === 'object' && 'not' in v) return v.not === null ? (row[k] !== null && row[k] !== undefined) : row[k] !== v.not;
      return row[k] === v;
    }));
  }
  for (const [k, v] of Object.entries(where)) {
    if (k === 'publishItems') {
      const items = row.publishItems ?? [];
      if (v && v.none) { if (items.some((it) => inPlay(it, new Date(v.none.createdAt.gte)))) return false; continue; }
      if (v && v.some) { if (!items.some((it) => inPlay(it, new Date(v.some.createdAt.gte)))) return false; continue; }
    }
    if (v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      if ('in' in v) { if (!v.in.includes(row[k])) return false; continue; }
      if ('gte' in v) { if (!(row[k] instanceof Date && row[k].getTime() >= new Date(v.gte).getTime())) return false; continue; }
      if ('not' in v) { if (v.not === null ? !(row[k] !== null && row[k] !== undefined) : row[k] === v.not) return false; continue; }
    }
    if (row[k] !== v) return false;
  }
  return true;
}

function makeStore(seed = {}) {
  const events = (seed.events ?? []).map((e) => ({ ...e }));
  const items = (seed.items ?? []).map((i) => ({ approvedAt: null, rejectedAt: null, publishedAt: null, withdrawnAt: null, ...i }));
  const judgements = (seed.judgements ?? []).map((j) => ({ ...j }));
  const queries = [];
  let itemSeq = 0; let ajSeq = 0;

  const npEvent = {
    async findUnique({ where }) {
      const e = events.find((r) => r.id === where.id);
      if (!e) return null;
      return { id: e.id, title: e.title, summary: e.summary ?? '', cyberRegion: e.cyberRegion ?? null,
        sources: e.sources ?? [], publishItems: e.publishItems ?? [] };
    },
    async findMany(args = {}) {
      queries.push(args);
      let rows = events.filter((r) => matchEvent(r, args.where ?? {}));
      rows = [...rows].sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));
      if (typeof args.take === 'number') rows = rows.slice(0, args.take);
      if (args.select && args.select.id && Object.keys(args.select).length === 1) return rows.map((r) => ({ id: r.id }));
      return rows.map((r) => ({ id: r.id, title: r.title, summary: r.summary ?? '', cyberRegion: r.cyberRegion ?? null, sources: (r.sources ?? []).slice(0, 1) }));
    },
    async updateMany({ where, data }) {
      const row = events.find((r) => r.id === where.id);
      if (!row || row.restoredAt) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  };
  const publishItem = {
    async create({ data }) { itemSeq += 1; const row = { id: 'pi-' + itemSeq, createdAt: new Date(), updatedAt: new Date(), ...data }; items.push(row); return { ...row }; },
    async findFirst({ where } = {}) { return items.find((r) => matchScalar(r, where)) ?? null; },
    async update({ where, data }) { const r = items.find((x) => x.id === where.id); Object.assign(r, data); return { ...r }; },
  };
  const publishItemEvent = { async create({ data }) { return { ...data }; } };
  const aiJudgement = { async create({ data }) { ajSeq += 1; const row = { id: 'aj-' + ajSeq, createdAt: new Date(), outcome: 'pending', ...data }; judgements.push(row); return { ...row }; } };
  const store = { events, items, judgements, queries, npEvent, publishItem, publishItemEvent, aiJudgement };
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
  try { return await fn(); } finally {
    for (const key of DELEGATES) { const s = saved.get(key); if (s.had) Object.defineProperty(prisma, key, { value: s.value, configurable: true, writable: true }); else delete prisma[key]; }
  }
}
after(() => { for (const k of DELEGATES) delete prisma[k]; });

function fakeLlm(result) {
  const calls = [];
  return { calls, async complete(req) { calls.push(req); return typeof result === 'function' ? result(req) : result; }, model: (t) => ('model-' + t) };
}
async function withApiKey(fn) {
  const saved = config.novrpulse.llm.apiKey;
  config.novrpulse.llm.apiKey = 'test-double-only';
  try { return await fn(); } finally { config.novrpulse.llm.apiKey = saved; }
}
function evt(id, over = {}) {
  return { id, title: 'T ' + id, summary: '', publishedAt: new Date(), isCybersecurity: null, isThreatIntel: null, cyberRegion: null,
    sources: [{ rawDocument: { body: 'body', url: 'https://x/' + id, source: { name: 'Src' } } }], publishItems: [], ...over };
}
function balancedEntries(prompt) {
  const n = (prompt.match(/^#\d+/gm) ?? []).length;
  return Array.from({ length: n }, (_, i) => ({ index: i + 1, isCybersecurity: false, cyberRegion: null, isThreatIntel: false }));
}

// ── classification ──────────────────────────────────────────────────────────
describe('QA tier propagation — classification', () => {
  test('classification always asks the BULK tier with the permissive envelope', async () => {
    const store = makeStore({ events: [evt('a')] });
    const llm = fakeLlm({ classifications: [{ index: 1, isCybersecurity: false, cyberRegion: null, isThreatIntel: false }] });
    await withApiKey(() => withPrisma(store, () => classifyEvents({ llm })));
    assert.equal(llm.calls[0].tier, CLASSIFY_TIER);
    assert.equal(CLASSIFY_TIER, 'bulk');
    assert.deepEqual(llm.calls[0].schema, CLASSIFY_SCHEMA);
  });

  test('counts: candidates / batches / classified / skipped are consistent', async () => {
    const store = makeStore({ events: [evt('a'), evt('b'), evt('c')] });
    const llm = fakeLlm((req) => ({ classifications: balancedEntries(req.prompt) }));
    const r = await withApiKey(() => withPrisma(store, () => classifyEvents({ llm })));
    assert.equal(r.candidates, 3);
    assert.equal(r.batches, 1);
    assert.equal(r.classified, 3);
    assert.equal(r.skipped, 0);
  });

  test('batchSize splits the run into multiple BULK calls', async () => {
    const store = makeStore({ events: Array.from({ length: CLASSIFY_BATCH_SIZE + 1 }, (_, i) => evt('e' + i)) });
    const llm = fakeLlm((req) => ({ classifications: balancedEntries(req.prompt) }));
    const r = await withApiKey(() => withPrisma(store, () => classifyEvents({ llm, batchSize: CLASSIFY_BATCH_SIZE })));
    assert.equal(r.batches, 2);
    assert.equal(r.classified, CLASSIFY_BATCH_SIZE + 1);
    assert.ok(llm.calls.every((c) => c.tier === 'bulk'));
  });

  test('an LLM failure leaves events UNCLASSIFIED and counts them as skipped', async () => {
    const store = makeStore({ events: [evt('a')] });
    const llm = { calls: [], async complete() { this.calls.push(1); throw new Error('provider 400'); } };
    const r = await withApiKey(() => withPrisma(store, () => classifyEvents({ llm })));
    assert.equal(r.classified, 0);
    assert.equal(r.skipped, 1);
    assert.equal(store.events[0].isCybersecurity, null);
  });
});

// ── analysers ───────────────────────────────────────────────────────────────
describe('QA tier propagation — understanding analysers', () => {
  test('summarise asks FRONTIER; classify/extractEntities ask BULK', async () => {
    const calls = [];
    const llm = { async complete(req) { calls.push(req.tier); return { summary: 's', whatItMeans: 'w', functions: [7], event_type: 'incident', reasoning: 'r', entities: [] }; } };
    const item = { title: 'T', content: 'body text', sourceId: 's' };
    await novrPulseAnalysers.summarise(item, { llm });
    await novrPulseAnalysers.classify(item, { llm });
    await novrPulseAnalysers.extractEntities(item, { llm });
    assert.deepEqual(calls.slice().sort(), ['bulk', 'bulk', 'frontier']);
  });
});

// ── recommend eligibility / restriction ─────────────────────────────────────
describe('QA tier propagation — recommend eligibility & restriction', () => {
  const NOW = Date.now();
  test('recommend asks the BULK tier', async () => {
    const store = makeStore({ events: [evt('a', { title: 'Ransomware hits bank', summary: 'cyber', isCybersecurity: true, publishedAt: new Date(NOW) })] });
    const llm = fakeLlm({ picks: [{ index: 1, reason: 'fits', confidence: 0.9 }] });
    await withApiKey(() => withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm })));
    assert.ok(llm.calls.length >= 1);
    assert.ok(llm.calls.every((c) => c.tier === 'bulk'));
  });

  test('only cybersecurity events are recommendable (eligibility)', async () => {
    const store = makeStore({ events: [
      evt('cyber', { title: 'Cyber A', isCybersecurity: true, publishedAt: new Date(NOW) }),
      evt('tech', { title: 'Tech B', isCybersecurity: false, publishedAt: new Date(NOW - 1000) }),
      evt('none', { title: 'Unclassified C', isCybersecurity: null, publishedAt: new Date(NOW - 2000) }),
    ] });
    const llm = fakeLlm({ picks: [] });
    await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));
    const prompt = llm.calls[0].prompt;
    assert.ok(prompt.includes('Cyber A'));
    assert.ok(!prompt.includes('Tech B'));
    assert.ok(!prompt.includes('Unclassified C'));
  });

  test('an event already DRAFTED in the last 24h is excluded (publishItems none predicate)', async () => {
    const store = makeStore({ events: [
      evt('open', { title: 'Open candidate', isCybersecurity: true, publishedAt: new Date(NOW) }),
      evt('inplay', { title: 'In play', isCybersecurity: true, publishedAt: new Date(NOW - 1000),
        publishItems: [{ id: 'pi-1', createdAt: new Date(NOW - 3_600_000), withdrawnAt: null, publishedAt: null, rejectedAt: null }] }),
    ] });
    const llm = fakeLlm({ picks: [] });
    await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));
    const prompt = llm.calls[0].prompt;
    assert.ok(prompt.includes('Open candidate'));
    assert.ok(!prompt.includes('In play'), 'a live draft inside 24h must not be a candidate');
  });

  test('section 01 (Nigeria-only) receives ONLY NG candidates', async () => {
    const store = makeStore({ events: [
      evt('ng', { title: 'NCC advisory', isCybersecurity: true, cyberRegion: 'NG', publishedAt: new Date(NOW) }),
      evt('af', { title: 'Kenya breach', isCybersecurity: true, cyberRegion: 'AF', publishedAt: new Date(NOW - 1000) }),
      evt('gl', { title: 'Global actor', isCybersecurity: true, cyberRegion: 'GLOBAL', publishedAt: new Date(NOW - 2000) }),
    ] });
    const llm = fakeLlm({ picks: [] });
    await withApiKey(() => withPrisma(store, () => recommendEvents({ functionIds: [1], limit: 2, llm })));
    const prompt = llm.calls[0].prompt;
    assert.ok(prompt.includes('NCC advisory'));
    assert.ok(!prompt.includes('Kenya breach'));
    assert.ok(!prompt.includes('Global actor'));
  });

  test('a per-section LLM failure yields AI_PROVIDER_ERROR and empty picks (no 500)', async () => {
    const store = makeStore({ events: [evt('a', { isCybersecurity: true, publishedAt: new Date(NOW) })] });
    const llm = { calls: [], async complete() { throw new Error('provider non-JSON'); } };
    const out = await withApiKey(() => withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm })));
    assert.equal(out.recommendations[0].error, 'AI_PROVIDER_ERROR');
    assert.deepEqual(out.recommendations[0].judgements, []);
  });

  test('REGRESSION (page-1 starvation): a candidate behind a wall of in-play events is STILL surfaced', async () => {
    // 200 of the newest events are already "in play"; the eligible one is older.
    // If the query filters AFTER take:200 it is dropped; the correct query pushes
    // publishItems.none into the WHERE so the eligible event survives the cap.
    const wall = Array.from({ length: 200 }, (_, i) => evt('wall-' + i, {
      title: 'In play ' + i, isCybersecurity: true, publishedAt: new Date(NOW - i * 1000),
      publishItems: [{ id: 'pi-w' + i, createdAt: new Date(NOW - 3_600_000), withdrawnAt: null, publishedAt: null, rejectedAt: null }],
    }));
    const eligible = evt('eligible', { title: 'Eligible older story', isCybersecurity: true, publishedAt: new Date(NOW - 500 * 1000) });
    const store = makeStore({ events: [...wall, eligible] });
    const llm = fakeLlm({ picks: [] });
    await withPrisma(store, () => recommendEvents({ functionIds: [7], limit: 2, llm }));
    const prompt = llm.calls[0].prompt;
    assert.ok(prompt.includes('Eligible older story'), 'eligible event must not be starved by the take:200 cap');
  });
});

// ── rewrite ─────────────────────────────────────────────────────────────────
describe('QA tier propagation — rewrite', () => {
  test('rewrite asks FRONTIER with the larger token budget the wrapper must send', async () => {
    const store = makeStore({ events: [evt('a', { isCybersecurity: true, cyberRegion: 'GLOBAL' })] });
    const llm = fakeLlm({ headline: 'H', summary: 's', slots: {} });
    await withApiKey(() => withPrisma(store, () => rewriteEventToDraft({ eventId: 'a', functionId: 8, editorId: 'e', llm })));
    assert.equal(llm.calls[0].tier, 'frontier');
    assert.ok(llm.calls[0].maxTokens > 1024);
  });

  test('section 01 rewrite of a NON-NG event never reaches the model', async () => {
    const store = makeStore({ events: [evt('a', { isCybersecurity: true, cyberRegion: 'GLOBAL' })] });
    const llm = fakeLlm({ headline: 'H', slots: {} });
    await assert.rejects(() => withApiKey(() => withPrisma(store, () => rewriteEventToDraft({ eventId: 'a', functionId: 1, editorId: 'e', llm }))));
    assert.equal(llm.calls.length, 0);
  });
});
