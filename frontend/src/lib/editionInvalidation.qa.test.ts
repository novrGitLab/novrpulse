/**
 * QA — REAL QueryClient invalidation + hierarchy proof for the edition keys.
 *
 * Uses the installed @tanstack/query-core QueryClient (not a mock) to prove the
 * KEY HIERARCHY invariant the wizard relies on: invalidating ['pulse-events']
 * must invalidate every ['pulse-events', ...] descendant — including the
 * all-pages key ['pulse-events','all',{...filters}] — while leaving unrelated
 * keys untouched.
 *
 * Why this matters: the older flat key 'pulse-events-all' was NOT reachable by
 * invalidateQueries(['pulse-events']) (first key element differs), so the
 * all-pages cache went stale after pull/review. Nesting 'all' under
 * ['pulse-events', ...] makes prefix invalidation correct.
 *
 * Run: node --test src/lib/editionInvalidation.qa.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueryClient } from '@tanstack/query-core';

function seed() {
  const qc = new QueryClient();
  const keys = {
    paginated: ['pulse-events', { page: 1, pageSize: 100 }],
    allFilters: ['pulse-events', 'all', { since: '2026-12-01', isCybersecurity: true, function: 7 }],
    allBare: ['pulse-events', 'all'],
    unrelated: ['campaigns'],
    legacyFlat: ['pulse-events-all', { since: 'x' }], // should NOT be used anymore
  };
  for (const k of Object.values(keys)) qc.setQueryData(k, [{ ok: true }]);
  return { qc, keys };
}

test('invalidateQueries([pulse-events]) invalidates the paginated + all-pages descendants', async () => {
  const { qc, keys } = seed();
  await qc.invalidateQueries({ queryKey: ['pulse-events'] });
  assert.equal(qc.getQueryState(keys.paginated)?.isInvalidated, true, 'paginated key invalidated');
  assert.equal(qc.getQueryState(keys.allFilters)?.isInvalidated, true, 'all-pages key invalidated via hierarchy');
  assert.equal(qc.getQueryState(keys.allBare)?.isInvalidated, true, "'all' bare key invalidated");
});

test('invalidateQueries([pulse-events]) does NOT touch unrelated keys', async () => {
  const { qc, keys } = seed();
  await qc.invalidateQueries({ queryKey: ['pulse-events'] });
  assert.equal(qc.getQueryState(keys.unrelated)?.isInvalidated, false, 'campaigns untouched');
  assert.equal(qc.getQueryState(keys.legacyFlat)?.isInvalidated, false, 'a FLAT pulse-events-all key is NOT a descendant (regression guard)');
});

test('invalidateQueries([pulse-events, all]) targets only the all-pages subtree', async () => {
  const { qc, keys } = seed();
  await qc.invalidateQueries({ queryKey: ['pulse-events', 'all'] });
  assert.equal(qc.getQueryState(keys.allFilters)?.isInvalidated, true);
  assert.equal(qc.getQueryState(keys.allBare)?.isInvalidated, true);
  assert.equal(qc.getQueryState(keys.paginated)?.isInvalidated, false, 'paginated sibling not invalidated');
});
