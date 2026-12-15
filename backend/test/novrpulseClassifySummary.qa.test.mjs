import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';

// Config snapshots process.env at import time. Do not depend on a QA preload
// (or read a developer's .env) when node --test discovers this file.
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
let prisma, classifyEvents, summarizeClassification, notConfiguredSummary, failedClassificationSummary;
try {
  ({ prisma } = await import('../src/utils/prisma.js'));
  ({ classifyEvents } = await import('../src/services/novrpulse/classify.js'));
  ({ summarizeClassification, notConfiguredSummary, failedClassificationSummary } = await import('../src/services/novrpulse/classificationSummary.js'));
} finally {
  dotenvConfig.mock.restore();
}

// QA - REAL classifier -> summary, end to end.
//
// Drives the ACTUAL classifyEvents() (fake Prisma + fake LLM only; no network)
// and feeds its ACTUAL result to summarizeClassification(). Assertions are on
// DISTINCT-STORY coverage (resolvedIds/unresolvedIds), not a fake happy object.
// A duplicate model index must NOT inflate classified; a failed batch must not
// hide as 'completed'. Raw provider error text must never reach the summary.

function makeStore(seed = []) {
  const rows = seed.map((r) => ({ restoredAt: null, isCybersecurity: null, isThreatIntel: null, cyberRegion: null, ...r }));
  const writes = [];
  const npEvent = {
    async findMany(args = {}) {
      // classification selector: OR of three flags IS NULL
      let out = rows.filter((r) => {
        const ors = args.where?.OR;
        if (!Array.isArray(ors)) return true;
        return ors.some((clause) => {
          const k = Object.keys(clause)[0];
          const c = clause[k];
          if (c && typeof c === 'object' && 'not' in c) return c.not === null ? (r[k] !== null && r[k] !== undefined) : r[k] !== c.not;
          return r[k] === null || r[k] === undefined;
        });
      });
      if (typeof args.take === 'number') out = out.slice(0, args.take);
      if (args.select && args.select.id && Object.keys(args.select).length === 1) return out.map((r) => ({ id: r.id }));
      return out.map((r) => ({ id: r.id, title: r.title ?? '', summary: r.summary ?? '', cyberRegion: r.cyberRegion ?? null,
        sources: r.sources ?? [{ rawDocument: { body: 'b', source: { name: 'S' } } }] }));
    },
    async updateMany({ where, data }) {
      const row = rows.find((r) => r.id === where.id);
      if (!row || row.restoredAt) return { count: 0 };
      Object.assign(row, data);
      writes.push(where.id);
      return { count: 1 };
    },
  };
  return { rows, writes, npEvent };
}

const DELEGATES = ['npEvent'];
async function withPrisma(store, fn) {
  const saved = new Map();
  for (const key of DELEGATES) { saved.set(key, { had: Object.hasOwn(prisma, key), value: prisma[key] }); Object.defineProperty(prisma, key, { value: store[key], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const [k, s] of saved) { if (s.had) Object.defineProperty(prisma, k, { value: s.value, configurable: true, writable: true }); else delete prisma[k]; } }
}
after(() => { for (const k of DELEGATES) delete prisma[k]; });

function evt(id) { return { id, title: 'T ' + id }; }
// A complete, valid single-story verdict.
const ok = { index: 1, isCybersecurity: true, cyberRegion: 'NG', isThreatIntel: false, cybersecurityReason: 'ransomware on a bank', confidence: 0.9 };

/** Fake client: routes each complete() by prompt story count via a queue. */
function fakeLlm(fn) { const calls = []; return { calls, async complete(req) { calls.push(req); return fn(req); }, model: () => 'm' }; }
function storyCount(prompt) { return (prompt.match(/^#\d+/gm) ?? []).length; }

async function runClassify(events, llmFn, opts = {}) {
  const store = makeStore(events);
  const llm = fakeLlm(llmFn);
  const result = await withPrisma(store, () => classifyEvents({ llm, ...opts }));
  return { result, store };
}

describe('QA real classifier -> summary (distinct-story coverage)', () => {
  test('EMPTY: no unclassified events -> completed, all zeros, no writes', async () => {
    const store = makeStore([]);
    const result = await withPrisma(store, () => classifyEvents({ llm: fakeLlm(() => ({ classifications: [] })) }));
    const s = summarizeClassification(result);
    assert.deepEqual(s, { status: 'completed', candidates: 0, classified: 0, skippedEntries: 0, failedStories: 0 });
  });

  test('MALFORMED SOLO: neither batch nor recovery yields a valid entry -> failed, 0 classified, 1 failed story', async () => {
    const { result } = await runClassify([evt('a')], () => ({ classifications: [{ nonsense: true }] }));
    assert.equal(result.candidates, 1);
    assert.equal(result.classified, 0, 'write count is 0 (no valid entry applied)');
    const s = summarizeClassification(result);
    // The one candidate was NOT resolved, so DISTINCT failed story = 1 => not completed.
    assert.equal(s.status, 'failed', 'an unresolved candidate is a failure, not a clean completion');
    assert.equal(s.candidates, 1);
    assert.equal(s.classified, 0);
    assert.equal(s.failedStories, 1);
  });

  test('DUPLICATE INDEX: write-count inflates but DISTINCT coverage does not (partial, 1 unresolved)', async () => {
    // Batch of 3 returns index 1 TWICE (both valid -> 2 writes to e1) and a
    // malformed entry for #2. e2/e3 are uncovered, so per-story recovery runs:
    // e2 and e3 solos both FAIL -> they stay unresolved. Truth: distinct resolved
    // = {e1} = 1, unresolved = {e2,e3} = 2, while the legacy write-count is 2
    // (the duplicate doubled e1). The summary must report coverage, not writes.
    const { result } = await runClassify(
      [evt('e1'), evt('e2'), evt('e3')],
      (req) => {
        if (storyCount(req.prompt) > 1) {
          return { classifications: [
            { ...ok, index: 1 },
            { ...ok, index: 1 }, // duplicate index -> same story, 2nd write
            { index: 2, isCybersecurity: 'yes' }, // malformed for e2
          ] };
        }
        throw new Error('solo down for ' + req.prompt.slice(0, 0));
      },
      { batchSize: 3 },
    );
    // TOP-LEVEL legacy counter (what the response spreads) vs NESTED summary:
    // the duplicate index writes e1 twice, so the legacy WRITE counter is 2, but
    // the nested summary.classified is DISTINCT resolved stories = 1.
    assert.equal(result.classified, 2, 'legacy top-level write counter counts the duplicate apply twice');
    const s = summarizeClassification(result);
    assert.equal(s.candidates, 3);
    assert.equal(s.classified, 1, 'nested summary.classified is DISTINCT resolved stories, not the write counter');
    assert.equal(result.resolvedIds.length, 1, 'DISTINCT resolved stories = 1 (e1 only)');
    assert.deepEqual([...result.unresolvedIds].sort(), ['e2', 'e3'], 'e2/e3 unresolved (malformed / failed solos)');
    assert.equal(s.failedStories, 2, 'coverage comes from unresolved ids, not writes');
    assert.equal(s.status, 'partial');
  });
  test('COMPLETE RECOVERY: batch collapses to one entry; per-story recovers the rest -> completed', async () => {
    const { result } = await runClassify(
      [evt('e1'), evt('e2'), evt('e3')],
      (req) => (storyCount(req.prompt) > 1 ? { classifications: [{ ...ok, index: 1 }] } : { classifications: [{ ...ok, index: 1 }] }),
      { batchSize: 3 },
    );
    const s = summarizeClassification(result);
    assert.equal(s.candidates, 3);
    assert.equal(s.classified, 3);
    assert.equal(s.failedStories, 0);
    assert.equal(s.status, 'completed');
  });

  test('BATCH FALLBACK: a failed batch is recovered per story -> completed', async () => {
    let batchCalls = 0;
    const { result } = await runClassify(
      [evt('a'), evt('b'), evt('c'), evt('d')],
      (req) => {
        if (storyCount(req.prompt) > 1) {
          batchCalls += 1;
          if (batchCalls === 2) throw new Error('SECRET_PROVIDER_BODY_500'); // second batch down
          return { classifications: [{ ...ok, index: 1 }, { ...ok, index: 2 }] };
        }
        return { classifications: [{ ...ok, index: 1 }] };
      },
      { batchSize: 2 },
    );
    const s = summarizeClassification(result);
    assert.equal(s.candidates, 4);
    assert.equal(s.classified, 4, 'the failed batch is recovered one story per call');
    assert.equal(s.failedStories, 0, 'no story is left unresolved');
    assert.equal(s.status, 'completed');
    // NO raw provider text anywhere in the summary.
    const blob = JSON.stringify(s);
    assert.equal(blob.includes('SECRET_PROVIDER_BODY'), false, 'raw provider message must not leak');
  });

  test('ALL BATCHES FAIL -> failed, distinct failed = candidates, classified 0, no raw text', async () => {
    const { result } = await runClassify(
      [evt('x1'), evt('x2')],
      () => { throw new Error('RAW_PROVIDER_400_BODY'); },
      { batchSize: 2 },
    );
    const s = summarizeClassification(result);
    assert.equal(s.status, 'failed');
    assert.equal(s.classified, 0);
    assert.equal(s.failedStories, 2);
    assert.equal(JSON.stringify(s).includes('RAW_PROVIDER_400_BODY'), false);
  });

  test('not_configured / outer-failure summaries are closed and text-free', () => {
    assert.deepEqual(notConfiguredSummary(), { status: 'not_configured', candidates: 0, classified: 0, skippedEntries: 0, failedStories: 0 });
    const f = failedClassificationSummary(2);
    assert.equal(f.status, 'failed');
    assert.equal(Object.keys(f).sort().join(','), 'candidates,classified,failedStories,skippedEntries,status');
  });
});
