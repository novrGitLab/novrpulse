// ── The edition's newsroom: load EVERY page of today's stories ────────────────
//
// The wizard recommends from "today's newsroom", which spans MULTIPLE pages of
// `GET /api/pulse/events`. A single page (the old `pageSize: 100` call) silently
// dropped every story after the first page, so a busy day recommended from a
// partial pool. This module owns the page-by-page loader as a small, pure,
// testable unit: the React hook (`usePulseEventsAll`) only supplies `fetchPage`.
//
// Endpoint contract (pulseController.listPulseEvents), for EVERY page:
//   { items, page, pageSize, total, totalPages }
//   • page       — echoed request page (1-based)
//   • pageSize   — echoed server page size (cap 100)
//   • total      — rows matching the filter (≥ 0)
//   • totalPages — Math.ceil(total / pageSize)
//   • order      — publishedAt desc (nulls last) — SERVER-authoritative
//
// STRICT loading rules (a malformed or inconsistent response is an ERROR, never
// a silently incomplete success):
//   * page 1 establishes a SNAPSHOT: { total, totalPages }.
//   * every later page must echo the SAME pageSize and the SAME total/totalPages
//     snapshot (the endpoint counts on every request). A page whose totals differ
//     means rows were purged/inserted mid-load — changes the promised set — so it
//     throws PULSE_EVENTS_SNAPSHOT_CHANGED (explicit retry), never a silent shrink.
//   * every page must return EXACTLY the cardinality the cursor implies:
//       min(pageSize, total - (page - 1) * pageSize)
//     A short or over-long page throws PULSE_EVENTS_PAGE_CARDINALITY.
//   * every item must carry a valid non-empty string id, and an id seen on an
//     earlier page is a CONTRADICTION (the endpoint pages by a stable order) —
//     it throws PULSE_EVENTS_DUPLICATE_ID rather than silently dropping stories.
//   * after the last page, the DISTINCT id count must equal `total` or the load is
//     incomplete: PULSE_EVENTS_INCOMPLETE.
//   * the genuinely empty list (page 1, total 0, totalPages 0, no items) is valid;
//     any other empty page throws PULSE_EVENTS_EMPTY_PAGE_INVALID.
//   * the authoritative SERVER order is preserved through dedup; we NEVER re-sort.
//   * PULSE_EVENTS_MAX_PAGES (50) is an explicit safety bound.

/** The wizard's page size. This is the endpoint's server-side maximum. */
export const PULSE_EVENTS_PAGE_SIZE = 100;

/**
 * Upper bound on pages we will follow in one load. 50 pages × 100 = 5,000
 * stories for a single day: far beyond any real edition, so hitting it means the
 * server cursor is broken — we stop rather than hammer it.
 */
export const PULSE_EVENTS_MAX_PAGES = 50;

function typedError(code, message, detail) {
  const err = new Error(message);
  err.code = code;
  if (detail !== undefined) err.detail = detail;
  return err;
}

function pageInvalid(detail) {
  return typedError(
    'PULSE_EVENTS_PAGE_INVALID',
    'The news list returned an unexpected response. Refresh and try again.',
    detail,
  );
}

function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * Validate one page against the endpoint contract, the page we requested, the
 * snapshot, and the exact cardinality the cursor implies. Throws a typed,
 * user-safe error on ANY deviation.
 *
 * @param {unknown} data raw page response
 * @param {{page:number, pageSize:number, snapshot:{total:number,totalPages:number}|null}} expected
 * @returns {{items:any[], snapshot:{total:number,totalPages:number}}}
 */
function validatePage(data, { page, pageSize, snapshot }) {
  if (!data || typeof data !== 'object') throw pageInvalid('not-an-object');
  const { items, page: gotPage, pageSize: gotPageSize, total, totalPages } = data;
  if (!Array.isArray(items)) throw pageInvalid('items');

  if (!isInt(gotPage) || gotPage !== page) {
    throw pageInvalid({ field: 'page', got: gotPage, expected: page });
  }
  if (!isInt(gotPageSize) || gotPageSize !== pageSize) {
    throw pageInvalid({ field: 'pageSize', got: gotPageSize, expected: pageSize });
  }
  if (!isInt(total) || total < 0) throw pageInvalid({ field: 'total', got: total });
  if (!isInt(totalPages) || totalPages < 0 || totalPages !== Math.ceil(total / pageSize)) {
    throw pageInvalid({ field: 'totalPages', got: totalPages, expected: Math.ceil(total / pageSize) });
  }

  // The snapshot is fixed by page 1; a later page that disagrees changes the
  // promised set (concurrent insert/purge) — an explicit retry, not a shrink.
  if (snapshot !== null && (total !== snapshot.total || totalPages !== snapshot.totalPages)) {
    throw typedError(
      'PULSE_EVENTS_SNAPSHOT_CHANGED',
      'The news list changed while it was loading. Refresh to load the complete list again.',
      { page, got: { total, totalPages }, expected: snapshot },
    );
  }

  // Exact cardinality for this page given the snapshot's total.
  const expectedCount = Math.min(pageSize, total - (page - 1) * pageSize);
  if (items.length !== expectedCount) {
    throw typedError(
      'PULSE_EVENTS_PAGE_CARDINALITY',
      `The news list returned ${items.length} stories for page ${page} but ${expectedCount} were expected. Refresh and try again.`,
      { page, got: items.length, expected: expectedCount },
    );
  }

  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id.length === 0) {
      throw pageInvalid('item-id');
    }
  }

  // An empty page is only legitimate for a genuinely empty list.
  if (items.length === 0 && !(page === 1 && total === 0 && totalPages === 0)) {
    throw typedError(
      'PULSE_EVENTS_EMPTY_PAGE_INVALID',
      `The news list returned an empty page ${page} while more pages were expected. Refresh and try again.`,
      { page },
    );
  }

  return { items, snapshot: { total, totalPages } };
}

/**
 * Load every page of a paginated pulse-events list, sequentially, preserving the
 * server's authoritative order.
 *
 * @param {{fetchPage:(page:number)=>Promise<any>, pageSize?:number, maxPages?:number}} options
 * @returns {Promise<{items:any[], pageCount:number, pages:number[], total:number}>}
 *   `items` in SERVER order (distinct ids; distinct count === `total`).
 */
export async function loadAllPulseEventPages({
  fetchPage,
  pageSize = PULSE_EVENTS_PAGE_SIZE,
  maxPages = PULSE_EVENTS_MAX_PAGES,
} = {}) {
  if (typeof fetchPage !== 'function') {
    throw new TypeError('loadAllPulseEventPages requires a fetchPage function');
  }
  if (!isInt(pageSize) || pageSize < 1) {
    throw new TypeError('loadAllPulseEventPages requires a positive integer pageSize');
  }
  if (!isInt(maxPages) || maxPages < 1) {
    throw new TypeError('loadAllPulseEventPages requires a positive integer maxPages');
  }

  const seen = new Set();
  const items = [];
  const pages = [];
  let page = 1;
  let snapshot = null;

  for (;;) {
    if (page > maxPages) {
      throw typedError(
        'PULSE_EVENTS_PAGINATION_INVALID',
        `The news list needs more than the ${maxPages}-page safety limit. Refresh and try again.`,
        { page },
      );
    }

    const data = await fetchPage(page);
    const validated = validatePage(data, { page, pageSize, snapshot });
    pages.push(page);
    if (snapshot === null) snapshot = validated.snapshot;

    for (const item of validated.items) {
      // First occurrence wins, but a repeat id means the server's promised
      // distinct set is contradicted — never silently drop a story.
      if (seen.has(item.id)) {
        throw typedError(
          'PULSE_EVENTS_DUPLICATE_ID',
          'The news list returned the same story twice while paging. Refresh and try again.',
          { page, id: item.id },
        );
      }
      seen.add(item.id);
      items.push(item); // server order preserved — NEVER re-sorted here
    }

    if (snapshot.total === 0) break; // empty list (validated only for page 1)
    if (page >= snapshot.totalPages) break;
    page += 1;
  }

  if (items.length !== snapshot.total) {
    throw typedError(
      'PULSE_EVENTS_INCOMPLETE',
      `The news list loaded ${items.length} of ${snapshot.total} stories. Refresh and try again.`,
      { got: items.length, expected: snapshot.total },
    );
  }

  return { items, pageCount: pages.length, pages, total: snapshot.total };
}

// ── Pure helpers for the wizard (testable without React) ─────────────────────

/**
 * Build the `POST /api/ai/recommend` body for the newsroom-first call.
 *
 * `newsroomIds` MUST already be in the SERVER's authoritative newest-first order
 * (the caller preserves server order through filtering/dedup — it does not sort).
 * Below/at the API cap the whole day is sent; above it, only the FIRST
 * `maxIds` (the newest, server-ordered) are sent, which is deterministic.
 * `truncated` lets the UI disclose the subset. Non-array/empty input → `{}`
 * (the server's normal pool, the documented fallback).
 *
 * @param {*} newsroomIds server-ordered ids of today's newsroom (array expected)
 * @param {number} [maxIds=200] the `restrictToEventIds` request cap
 * @returns {{body: {restrictToEventIds?: any[]}, truncated: boolean}}
 */
export function buildRecommendRequest(newsroomIds, maxIds = 200) {
  if (!Array.isArray(newsroomIds) || newsroomIds.length === 0) {
    return { body: {}, truncated: false };
  }
  if (newsroomIds.length <= maxIds) {
    return { body: { restrictToEventIds: newsroomIds }, truncated: false };
  }
  return {
    body: { restrictToEventIds: newsroomIds.slice(0, maxIds) },
    truncated: true,
  };
}
