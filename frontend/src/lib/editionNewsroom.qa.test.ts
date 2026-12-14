/**
 * QA unit tests for the pure EDITION code.
 *
 * The pagination walker and buildRecommendRequest are pure module exports and are
 * imported directly (no reimplementation). describeCollectionResult / collectedCount
 * still live inside the large PulseToday.tsx (React + JSX), which Node's type
 * stripping cannot execute, so they are SOURCE-EXTRACTED as an explicitly weak
 * fallback (a rename makes the extractor throw -> test fails). Prefer moving them
 * to a plain .js module.
 *
 * Run: node --test src/lib/editionNewsroom.qa.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));

const walkerSpecifier: string = './editionNewsroom' + '.js';
const walker = (await import(walkerSpecifier)) as typeof import('./editionNewsroom');
const { loadAllPulseEventPages, buildRecommendRequest, PULSE_EVENTS_PAGE_SIZE, PULSE_EVENTS_MAX_PAGES } = walker;

function extractFunction(source: string, name: string): string {
  const re = new RegExp('function\\s+' + name + '\\s*\\(', 'm');
  const m = re.exec(source);
  if (!m) throw new Error('helper not found in source: ' + name);
  const start = m.index;
  let i = source.indexOf('{', start);
  if (i === -1) throw new Error('no body for: ' + name);
  let depth = 0;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error('unterminated body for: ' + name);
}
function evalHelpers(functionSources: string[], exportNames: string[]) {
  const sandbox: Record<string, unknown> = { Math, Number, Array, Object };
  vm.createContext(sandbox);
  const tail = exportNames.map((n) => n + ': ' + n).join(', ');
  vm.runInContext(functionSources.join('\n') + '\nthis.__out = { ' + tail + ' };', sandbox);
  return sandbox.__out as Record<string, (...a: unknown[]) => unknown>;
}
function plain(v: unknown) { return JSON.parse(JSON.stringify(v)); }

const todaySrc = readFileSync(resolve(here, '../screens/PulseToday.tsx'), 'utf8');
const todayHelpers = evalHelpers(
  [extractFunction(todaySrc, 'summaryCount'), extractFunction(todaySrc, 'collectedCount'), extractFunction(todaySrc, 'describeCollectionResult')],
  ['describeCollectionResult', 'collectedCount'],
) as {
  describeCollectionResult: (r: unknown) => { tone: string; parts: string[]; notices: string[] };
  collectedCount: (r: unknown) => number | null;
};

// buildRecommendRequest: FIRST-200 by SERVER order (no client sort), maxIds override.
test('buildRecommendRequest: <=200 sends the whole server-ordered day, not truncated', () => {
  const ids = Array.from({ length: 200 }, (_, i) => 'id' + i);
  const out = buildRecommendRequest(ids);
  assert.equal(out.truncated, false);
  assert.deepEqual(plain(out.body.restrictToEventIds), plain(ids));
});
test('buildRecommendRequest: >200 sends the FIRST 200 in SERVER order (tied timestamps keep server order)', () => {
  // Server order is authoritative; ids 0..249 are already newest-first with many
  // ties on publishedAt. We must keep head[0..199] verbatim, NOT re-sort.
  const ids = Array.from({ length: 250 }, (_, i) => 'id' + i);
  const out = buildRecommendRequest(ids);
  assert.equal(out.truncated, true);
  assert.deepEqual(plain(out.body.restrictToEventIds), plain(ids.slice(0, 200)));
});
test('buildRecommendRequest: custom maxIds cap honoured', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.deepEqual(plain(buildRecommendRequest(ids, 2)), { body: { restrictToEventIds: ['a', 'b'] }, truncated: true });
});
test('buildRecommendRequest: empty / non-array sends {} (server fallback), not truncated', () => {
  for (const v of [[], null, undefined, 'x', 42]) assert.deepEqual(plain(buildRecommendRequest(v)), { body: {}, truncated: false }, JSON.stringify(v));
});

// collectedCount: numeric collector items / report.items array only (never events)
test('collectedCount: numeric root items, else report.items array, else null (never events)', () => {
  assert.equal(todayHelpers.collectedCount({ items: 12 }), 12);
  assert.equal(todayHelpers.collectedCount({ items: [{}, {}, {}] }), 3);
  assert.equal(todayHelpers.collectedCount({ report: { items: [{}, {}] } }), 2);
  assert.equal(todayHelpers.collectedCount({ events: 99 }), null);
  assert.equal(todayHelpers.collectedCount({}), null);
  assert.equal(todayHelpers.collectedCount(null), null);
});

// describeCollectionResult
test('describeCollectionResult: completed shows Collected/Stored/Skipped/Classified, tone ok', () => {
  const out = todayHelpers.describeCollectionResult({ items: 2, stored: 2, skipped: 1, classification: { status: 'completed', candidates: 5, classified: 4, skippedEntries: 1, failedStories: 0 } });
  assert.equal(out.tone, 'ok');
  assert.deepEqual(plain(out.parts), ['Collected: 2', 'Stored: 2', 'Skipped: 1', 'Classified: 4']);
  assert.deepEqual(plain(out.notices), []);
});
test('describeCollectionResult: unknown collected shape => Collected: unavailable + notice (never fake 0)', () => {
  const out = todayHelpers.describeCollectionResult({ events: 5, stored: 5, classification: { status: 'completed', classified: 5, failedStories: 0, skippedEntries: 0 } });
  assert.equal(out.parts[0], 'Collected: unavailable');
  assert.ok(out.notices.some((n) => /not reported/i.test(n)));
});
test('describeCollectionResult: not_configured HIDES the classified figure', () => {
  const out = todayHelpers.describeCollectionResult({ items: 3, stored: 3, skipped: 0, classification: { status: 'not_configured', candidates: 0, classified: 0, skippedEntries: 0, failedStories: 0 } });
  assert.ok(!out.parts.some((p) => p.startsWith('Classified:')));
  assert.deepEqual(plain(out.notices), []);
});
test('describeCollectionResult: failed => warn tone + failure notice (no raw text)', () => {
  const out = todayHelpers.describeCollectionResult({ items: 1, stored: 1, classification: { status: 'failed', classified: 0, failedStories: 2, skippedEntries: 0 } });
  assert.equal(out.tone, 'warn');
  assert.ok(out.notices[0].includes('2 stories'));
});
test('describeCollectionResult: partial => ok tone + entries-count notice', () => {
  const out = todayHelpers.describeCollectionResult({ items: 2, stored: 2, classification: { status: 'partial', classified: 1, failedStories: 2, skippedEntries: 3 } });
  assert.equal(out.tone, 'ok');
  assert.ok(out.notices.some((n) => n.includes('5 entries')));
});

// walker helpers
const PS = PULSE_EVENTS_PAGE_SIZE;
function page(pageNo: number, items: { id: string }[], total: number) {
  return { page: pageNo, pageSize: PS, items, total, totalPages: Math.ceil(total / PS) };
}
const ids = (n: number, prefix = 'i') => Array.from({ length: n }, (_, i) => ({ id: prefix + i }));
function codeIs(code: string) { return (e: { code?: string }) => e.code === code; }

test('walker: multi-page exact cardinality, server order preserved, total returned', async () => {
  const total = 150; // two pages: 100 + 50
  const fetched: number[] = [];
  const out = await loadAllPulseEventPages({ fetchPage: async (p: number) => {
    fetched.push(p);
    return p === 1 ? page(1, ids(100, 'a'), total) : page(2, ids(50, 'b'), total);
  } });
  assert.deepEqual(fetched, [1, 2]);
  assert.equal(out.items.length, 150);
  assert.equal(out.total, 150);
  assert.equal(out.items[0].id, 'a0', 'server order preserved (first id from page 1)');
  assert.equal(out.items.at(-1)!.id, 'b49');
});

test('walker: 150 total but pages of ONE row each => PULSE_EVENTS_PAGE_CARDINALITY (reject)', async () => {
  await assert.rejects(() => loadAllPulseEventPages({ fetchPage: async (p: number) => page(p, ids(1, 'p' + p + '-'), 150) }), codeIs('PULSE_EVENTS_PAGE_CARDINALITY'));
});

test('walker: intermediate SHORT non-empty page => PULSE_EVENTS_PAGE_CARDINALITY', async () => {
  // page1 full 100, page2 should be 50 but returns only 10 (non-empty, short).
  await assert.rejects(() => loadAllPulseEventPages({ fetchPage: async (p: number) => p === 1 ? page(1, ids(100, 'a'), 150) : page(2, ids(10, 'b'), 150) }), codeIs('PULSE_EVENTS_PAGE_CARDINALITY'));
});

test('walker: DUPLICATE id overlapping pages => PULSE_EVENTS_DUPLICATE_ID', async () => {
  await assert.rejects(() => loadAllPulseEventPages({ fetchPage: async (p: number) => {
    if (p === 1) return page(1, ids(100, 'a'), 150);
    const p2 = ids(50, 'b'); p2[0] = { id: 'a0' }; // repeats page-1 id
    return page(2, p2, 150);
  } }), codeIs('PULSE_EVENTS_DUPLICATE_ID'));
});

test('walker: concurrent shrink (page2 total/totalPages differ) => PULSE_EVENTS_SNAPSHOT_CHANGED', async () => {
  await assert.rejects(() => loadAllPulseEventPages({ fetchPage: async (p: number) => {
    if (p === 1) return page(1, ids(100, 'a'), 150);
    return page(2, ids(50, 'b'), 120); // total shrank mid-load
  } }), codeIs('PULSE_EVENTS_SNAPSHOT_CHANGED'));
});

test('walker: a full multi-page load returns DISTINCT count === total (three pages 100+100+1)', async () => {
  // With exact per-page cardinality + the duplicate-id guard, a successful load
  // CANNOT return fewer distinct rows than total (INCOMPLETE is the belt-and-
  // braces final check; the reachable guarantee is: distinct === total).
  const out = await loadAllPulseEventPages({ fetchPage: async (p: number) =>
    p === 1 ? page(1, ids(100, 'a'), 201) : p === 2 ? page(2, ids(100, 'b'), 201) : page(3, ids(1, 'c'), 201) });
  assert.equal(out.items.length, 201);
  assert.equal(out.total, 201);
  assert.equal(new Set(out.items.map((i: { id: string }) => i.id)).size, 201);
});

test('walker: legitimately empty list (page1,total0,totalPages0,items[]) succeeds', async () => {
  const out = await loadAllPulseEventPages({ fetchPage: async (p: number) => page(p, [], 0) });
  assert.deepEqual(out.items, []);
  assert.equal(out.total, 0);
});

test('walker: later-page network failure propagates', async () => {
  await assert.rejects(() => loadAllPulseEventPages({ fetchPage: async (p: number) => { if (p === 1) return page(1, ids(100, 'a'), 150); throw new Error('page 2 down'); } }), /page 2 down/);
});
test('PULSE_EVENTS_PAGE_SIZE is 100, MAX_PAGES 50', () => {
  assert.equal(PULSE_EVENTS_PAGE_SIZE, 100);
  assert.equal(PULSE_EVENTS_MAX_PAGES, 50);
});
