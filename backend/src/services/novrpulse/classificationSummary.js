/**
 * Additive, sanitized summary of the post-collection classification pass.
 *
 * The `/api/pulse/collect/run` response (and the async pass result) carries this
 * object alongside the unchanged legacy `classified` count so the UI can say WHY
 * a pass classified few stories: the model was not configured, every story
 * failed, or only some failed.
 *
 * Contract (frozen for the frontend):
 *   {
 *     status: 'completed' | 'partial' | 'failed' | 'not_configured',
 *     candidates: number,     // stories the pass selected
 *     classified: number,     // DISTINCT stories written (not the entry counter)
 *     skippedEntries: number, // malformed/out-of-range model entries skipped
 *     failedStories: number,  // DISTINCT candidate stories left unclassified
 *   }
 *
 * `classified` is the number of DISTINCT candidate stories written, so a model
 * that repeats an index cannot inflate it. It is derived from the classifier's
 * coverage (`resolvedIds`) when reported, else from DISTINCT successful result
 * ids, and only falls back to the legacy `classified` counter when neither is
 * available. The UNCHANGED legacy top-level response field `classified` keeps
 * the classifier's write counter (it is not this summary's value).
 *
 * `failedStories` is the number of CANDIDATE stories the pass could not resolve,
 * derived from the classifier's own truthful `unresolvedIds` when it reports them
 * (a malformed or empty per-story response, a duplicate index and a `count: 0`
 * write all leave a story unresolved with NO error record). Without
 * `unresolvedIds` it falls back to the ids in `results[].error` records plus the
 * candidates not named as successful in `results` — `skipped` is NEVER used as a
 * story count. `skippedEntries` is the remaining `skipped` (entries only, a
 * lossy model-output counter) and is never the failed-story count.
 *
 * Status: `completed` only when EVERY selected candidate story is resolved;
 * `partial` when some were written and some were not; `failed` when nothing was
 * resolved (or the result is missing/garbage). Raw provider/repository error
 * messages are NEVER copied into the summary — only integers and the closed
 * status string.
 */

export const CLASSIFICATION_STATUSES = ['completed', 'partial', 'failed', 'not_configured'];

/** A safe non-negative integer from an untrusted value. */
function count(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** A string id from an untrusted list. */
function idsOf(value) {
  return Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id.length > 0) : [];
}

/** The distinct story ids named in the failure records of a classification result. */
function failedIdsFromRecords(result) {
  const records = Array.isArray(result?.results) ? result.results : [];
  const ids = new Set();
  for (const record of records) {
    if (!record || typeof record !== 'object' || record.error === undefined) continue;
    for (const id of idsOf(record.ids)) ids.add(id);
  }
  return ids;
}

/** The distinct story ids the classification result reports as written. */
function succeededIds(result) {
  const records = Array.isArray(result?.results) ? result.results : [];
  const ids = new Set(idsOf(result?.resolvedIds));
  for (const record of records) {
    if (record && typeof record === 'object' && typeof record.id === 'string') ids.add(record.id);
  }
  return ids;
}

/**
 * Summarize a `classifyEvents()` result.
 *
 * @param {object|null|undefined} result the classification result
 * @returns {{status:'completed'|'partial'|'failed', candidates:number, classified:number, skippedEntries:number, failedStories:number}}
 */
export function summarizeClassification(result) {
  if (!result || typeof result !== 'object') {
    return { status: 'failed', candidates: 0, classified: 0, skippedEntries: 0, failedStories: 0 };
  }
  const candidates = count(result.candidates);

  // TRUTHFUL COVERAGE. Prefer the classifier's explicit per-candidate coverage
  // (built from actual writes at classify.js) — it is the only source that sees
  // malformed/empty per-story responses that increment `skipped` silently, and
  // DISTINCT story ids (the legacy `classified` counter increments per applied
  // ENTRY, so a duplicate model index can count one story twice).
  const hasExplicit = Array.isArray(result.unresolvedIds)
    && (result.unresolvedIds.length > 0 || Array.isArray(result.resolvedIds));
  let failedStories;
  let classified;
  if (hasExplicit) {
    // DISTINCT resolved stories, not the per-entry write counter.
    classified = new Set(idsOf(result.resolvedIds)).size;
    failedStories = new Set(idsOf(result.unresolvedIds)).size;
  } else {
    // Fallback for callers/summaries without the explicit coverage lists: count
    // DISTINCT successful result ids plus any candidate not otherwise accounted
    // for (see `succeededIds`), and every failure record not also succeeded.
    const succeeded = succeededIds(result);
    const failed = failedIdsFromRecords(result);
    for (const record of [...failed]) if (succeeded.has(record)) failed.delete(record);
    const unattributed = Math.max(0, candidates - succeeded.size - failed.size);
    classified = succeeded.size;
    failedStories = failed.size + unattributed;
    // No per-record success information either: the only write count available
    // is the legacy counter (`classified`), used as-is rather than reported 0.
    if (classified === 0 && count(result.classified) > 0) classified = count(result.classified);
  }
  failedStories = Math.max(failedStories, 0);
  // `skipped` is lossy (it mixes unresolved stories with malformed entries).
  const skippedEntries = Math.max(0, count(result.skipped) - failedStories);

  let status;
  if (failedStories === 0) {
    // Every selected candidate story is resolved (or nothing was selected).
    status = 'completed';
  } else if (classified > 0) {
    status = 'partial';
  } else {
    status = 'failed';
  }

  return { status, candidates, classified, skippedEntries, failedStories };
}

/**
 * The summary for a run where classification never started because no LLM
 * provider is configured.
 *
 * @returns {{status:'not_configured', candidates:number, classified:number, skippedEntries:number, failedStories:number}}
 */
export function notConfiguredSummary() {
  return { status: 'not_configured', candidates: 0, classified: 0, skippedEntries: 0, failedStories: 0 };
}

/**
 * The summary for an outer failure (the classification call threw). Deliberately
 * carries NO error text — raw provider/repository messages can include secrets
 * or internals and are only logged server-side.
 *
 * @param {number} [classified] stories known to have been written before failure
 * @returns {{status:'failed', candidates:number, classified:number, skippedEntries:number, failedStories:number}}
 */
export function failedClassificationSummary(classified = 0) {
  return { status: 'failed', candidates: 0, classified: count(classified), skippedEntries: 0, failedStories: 0 };
}

export default { summarizeClassification, notConfiguredSummary, failedClassificationSummary };
