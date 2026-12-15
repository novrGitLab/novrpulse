import { fetchText } from './fetch/index.js';
import { parsers } from './parse/index.js';
import { enrichItemsFullText, resolveFullTextOptions, createFetchBudget } from './enrich/fullText.js';

/**
 * Fixed search-provider endpoints. A source whose endpoint is one of these is an
 * API snippet source: it must NEVER fetch a result page, regardless of the
 * `noFullText`/`enrich` flags a DB row may omit (the DB projection drops
 * unknown flags). This is endpoint identity only — there is no separate search
 * dispatcher, provider module or parser.
 */
const NO_FULL_TEXT_ENDPOINTS = Object.freeze([
  { origin: 'https://api.search.brave.com', path: '/res/v1/web/search' },
  { origin: 'https://api.newscatcherapi.com', path: '/news-api/search' },
]);

/** True when the source endpoint is a fixed provider API (never scrape). */
function isProviderApiEndpoint(source) {
  let url;
  try {
    url = new URL(source.feedUrl ?? '');
  } catch {
    return false;
  }
  return NO_FULL_TEXT_ENDPOINTS.some((e) => url.origin === e.origin && url.pathname === e.path);
}

/**
 * Compose a source's `request.query` onto its `feedUrl` with the SAME
 * `searchParams` semantics the DB projection uses (`buildRequestUrl`): each key
 * is set (delete then append, arrays appended, sorted by key), so a registry
 * source can be collected directly without a DB round-trip and a DB-projected
 * URL (already composed) is never double-appended.
 */
function composeFetchUrl(source) {
  const request = source.request;
  if (!request || typeof request !== 'object' || !request.query || typeof request.query !== 'object') {
    return source.feedUrl;
  }
  let url;
  try {
    url = new URL(source.feedUrl);
  } catch {
    return source.feedUrl;
  }
  for (const key of Object.keys(request.query).sort((a, b) => a.localeCompare(b))) {
    const value = request.query[key];
    url.searchParams.delete(key);
    for (const entry of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(entry));
  }
  return url.toString();
}

/**
 * The generic ingestion pipeline.
 *
 * One source in, one {@link CollectResult} out: fetch → parse → canary →
 * freshness → items. It knows nothing about NovrPulse, events, functions or
 * entities. A consumer supplies:
 *   - `sources`  an array of `{ id, type, feedUrl, enabled, ... }`
 *   - `parsers`  (optional) a parser registry override
 *   - `fetch`    (optional) a fetch implementation override (for tests)
 *   - `logger`   (optional) an injected logger
 *
 * The pipeline never throws for a bad source: every failure becomes a status on
 * the result, so one broken source cannot abort a run.
 *
 * @typedef {object} CollectResult
 * @property {string} sourceId
 * @property {boolean} ok
 * @property {'ok'|'canary_failed'|'fetch_failed'|'parse_failed'|'stale'|'no_parser'|'disabled'} status
 * @property {number} itemCount      items within the freshness window
 * @property {number} totalSeen      items parsed before freshness filtering
 * @property {string|null} newestAt  newest item date before filtering
 * @property {Array<import('../parse/item.js').NormalisedItem>} items
 * @property {string|null} error
 * @property {object|null} canary
 */

export const MIN_ITEMS = 1;
export const DEFAULT_MAX_AGE_DAYS = 7;

/**
 * Keep only items published within `maxAgeDays`. Undated items are dropped:
 * an undated item cannot be shown to be fresh.
 */
export function filterFresh(items, maxAgeDays, now = Date.now()) {
  const cutoff = now - maxAgeDays * 86_400_000;
  return items.filter((i) => {
    if (!i.publishedAt) return false;
    const t = Date.parse(i.publishedAt);
    return !Number.isNaN(t) && t >= cutoff;
  });
}

/**
 * Age partition for SEARCH providers: retain undated (counted), drop only DATED
 * items older than `maxAgeDays`, count unparseable dates as undated.
 */
export function partitionByAge(items, maxAgeDays, now = Date.now()) {
  const cutoff = now - maxAgeDays * 86_400_000;
  const kept = [];
  let droppedStale = 0;
  let undated = 0;
  let unparsed = 0;
  for (const item of items ?? []) {
    if (!item.publishedAt) { kept.push(item); undated += 1; continue; }
    const t = Date.parse(item.publishedAt);
    if (!Number.isFinite(t)) { kept.push(item); undated += 1; unparsed += 1; continue; }
    if (maxAgeDays > 0 && t < cutoff) { droppedStale += 1; continue; }
    kept.push(item);
  }
  return { kept, droppedStale, undated, unparsed };
}

/**
 * Canary verdict: the expected shape of a healthy source. Passes when there is
 * at least one item, at least half the items carry a link, and at least one has
 * a title. A failure means the source is empty or its layout changed.
 */
export function evaluateCanary(parsed) {
  const items = parsed.items || [];
  const withTitle = items.filter((i) => i.title).length;
  const withLink = items.filter((i) => i.link).length;
  const withDate = items.filter((i) => i.publishedAt).length;
  const hasEnough = items.length >= MIN_ITEMS;
  const linksIntact = items.length === 0 ? false : withLink >= Math.ceil(items.length * 0.5);
  return {
    hasItems: hasEnough,
    hasTitles: withTitle === items.length && items.length > 0,
    linksIntact,
    hasDates: withDate > 0,
    itemCount: items.length,
    passed: hasEnough && linksIntact && withTitle > 0,
  };
}

/**
 * Resolve a source's extra request headers.
 *
 * A header value may be a `{env:NAME}` template, expanded from the process
 * environment at run time, so API keys never live in the registry (which is
 * committed to git). A missing variable fails loudly here: a named missing
 * variable is far easier to diagnose than the vendor's 401.
 *
 * @param {object} source
 * @returns {Record<string, string>}
 */
export function resolveSourceHeaders(source) {
  const headers = source.headers ?? {};
  // Database credentials are already resolved. A caller-supplied literal such as
  // {env:NAME} must never become access to collector environment secrets.
  if (source.headersResolved === true) return { ...headers };
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string' && value.startsWith('{env:') && value.endsWith('}')) {
      const varName = value.slice(5, -1);
      const resolved = process.env[varName];
      if (!resolved) throw new Error(`missing env ${varName} for header ${name} on source ${source.id}`);
      out[name] = resolved;
    } else {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Collect one source.
 *
 * @param {object} source        `{ id, type, feedUrl, enabled }`
 * @param {object} [opts]
 * @param {Record<string,Function>} [opts.parsers]
 * @param {Function} [opts.fetch]
 * @param {object}   [opts.logger]
 * @param {number}   [opts.maxAgeDays]
 * @param {number}   [opts.now]
 * @param {object}   [opts.fullTextFetch]  full-text option overrides
 * @param {{ remaining:number }} [opts.fullTextBudget]  shared per-run fetch budget
 * @returns {Promise<CollectResult>}
 */
export async function collectSource(source, opts = {}) {
  const {
    parsers: registry = parsers,
    fetch: fetchImpl = fetchText,
    logger,
    maxAgeDays = DEFAULT_MAX_AGE_DAYS,
    now = Date.now(),
    fullTextFetch,
    fullTextBudget,
  } = opts;

  const base = {
    sourceId: source.id,
    itemCount: 0,
    totalSeen: 0,
    newestAt: null,
    items: [],
    error: null,
    canary: null,
  };

  if (!source.enabled || !source.feedUrl) return { ...base, ok: false, status: 'disabled' };

  const parserKey = source.parser ?? source.type;
  const parser = registry[parserKey];
  if (!parser) return { ...base, ok: false, status: 'no_parser', error: `no parser for type ${parserKey}` };

  // A fixed provider API endpoint (Brave/NewsCatcher) is identified from the
  // URL alone: it must never be full-text enriched, regardless of the
  // `noFullText`/`enrich` flags a DB row may omit.
  const providerApi = isProviderApiEndpoint(source);

  let headers;
  try {
    headers = resolveSourceHeaders(source);
  } catch (err) {
    return { ...base, ok: false, status: 'fetch_failed', error: err.message };
  }

  // ── Fetch (the ONE standard path: guarded fetch → parse) ────────────────────
  let parsed;
  {
    let body;
    try {
      const fetchOpts = { logger, label: source.id };
      if (Object.keys(headers).length) fetchOpts.headers = headers;
      const res = await fetchImpl(composeFetchUrl(source), fetchOpts);
      // A returned non-2xx (a transport or injected fetch that hands back the
      // status instead of throwing) is a PROVIDER failure: never parse the error
      // page and never let it fall through to `canary_failed`. Preserve the real
      // HTTP status before parsing.
      if (typeof res?.status === 'number' && (res.status < 200 || res.status > 299)) {
        return {
          ...base,
          ok: false,
          status: 'fetch_failed',
          error: `GET ${source.id} returned HTTP ${res.status}`,
          httpStatus: res.status,
        };
      }
      body = res.body;
    } catch (err) {
      return { ...base, ok: false, status: 'fetch_failed', error: err.message, httpStatus: err?.status ?? null };
    }
    try {
      parsed = parser(body, source);
    } catch (err) {
      return { ...base, ok: false, status: 'parse_failed', error: err.message };
    }
  }

  const totalSeen = parsed.items.length;
  const dates = parsed.items
    .map((i) => (i.publishedAt ? Date.parse(i.publishedAt) : NaN))
    .filter((t) => !Number.isNaN(t));
  const newestAt = dates.length ? new Date(Math.max(...dates)).toISOString() : null;

  const canary = parsed.emptyConfirmed ? { ...evaluateCanary(parsed), passed: true, emptyConfirmed: true } : evaluateCanary(parsed);
  if (!canary.passed) {
    logger?.warn?.({ sourceId: source.id, canary }, 'canary failed');
    return { ...base, ok: false, status: 'canary_failed', itemCount: totalSeen, totalSeen, newestAt, canary };
  }

  let fresh;
  let undated = 0;
  let unparsed = 0;
  if (providerApi) {
    const part = partitionByAge(parsed.items, maxAgeDays, now);
    fresh = part.kept;
    undated = part.undated;
    unparsed = part.unparsed;
  } else {
    fresh = filterFresh(parsed.items, maxAgeDays, now);
  }
  if (fresh.length < MIN_ITEMS) {
    logger?.warn?.({ sourceId: source.id, totalSeen, newestAt, maxAgeDays }, 'no items within freshness window');
    return { ...base, ok: false, status: 'stale', itemCount: 0, totalSeen, newestAt, canary, undated, unparsed };
  }

  const options = resolveFullTextOptions(fullTextFetch);
  const budget = fullTextBudget ?? createFetchBudget(options.maxPerRun);
  // NewsCatcher remains snippet-only. Brave uses the guarded shared extractor.
  const brave = (() => { try { const u = new URL(source.feedUrl); return u.origin === 'https://api.search.brave.com' && u.pathname === '/res/v1/web/search'; } catch { return false; } })();
  const isSearch = (providerApi && !brave) || (!brave && (parsed.noFullText === true || source.noFullText === true));
  const enriched = options.enabled && !isSearch && parsed.enrich !== false && source.enrich !== false && !source.paywall && ![source.licence, source.licenceStatus].some(v => String(v).toLowerCase() === 'denied')
    ? await enrichItemsFullText(fresh, { fetch: fetchImpl, logger, options, budget, publisherUrl: brave ? undefined : (source.url || source.feedUrl) })
    : fresh;
  const items = brave ? enriched
    .map(item => ({ ...item,
      publisherName: item.publisherName || (() => { try { return new URL(item.link).hostname.replace(/^www\./, ''); } catch { return null; } })(),
      contentStatus: item.contentStatus || 'snippet_only',
    }))
    // Brave is a DISCOVERY source: if the article body could not be extracted
    // (403/JS-only/paywall/timeout), a one-sentence snippet is not a usable
    // story, so it is DROPPED rather than stored as `snippet_only`. Only items
    // whose full text was pulled (materially longer than the snippet) survive.
    .filter(item => item.contentStatus !== 'snippet_only')
    : enriched;
  const droppedSnippetOnly = brave ? enriched.length - items.length : 0;
  logger?.info?.(
    { sourceId: source.id, itemCount: items.length, totalSeen, newestAt, ...(droppedSnippetOnly ? { droppedSnippetOnly } : {}) },
    'source ok',
  );
  return {
    ...base,
    ok: true,
    status: 'ok',
    itemCount: items.length,
    totalSeen,
    newestAt,
    items,
    canary,
    undated,
    unparsed,
  };
}

/** Bounded-concurrency map, so a run never hammers every source at once. */
async function mapWithConcurrency(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    while (next < list.length) {
      const i = next;
      next += 1;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Run the pipeline over many sources.
 *
 * @param {object} params
 * @param {Array<object>} params.sources
 * @param {string[]} [params.sourceIds]  restrict to these ids
 * @param {number}   [params.concurrency=3]
 * @param {number}   [params.maxAgeDays]
 * @param {object}   [params.logger]
 * @param {Record<string,Function>} [params.parsers]
 * @param {Function} [params.fetch]
 * @param {object}   [params.fullTextFetch]  `{ enabled, maxPerRun, minFetchedChars }`
 *   Full-text upgrade for every item. Defaults to enabled (see
 *   {@link DEFAULT_FULL_TEXT}); pass `{ enabled: false }` to disable.
 * @returns {Promise<{ ranAt:string, sources:Array<object>, items:Array<object>, ok:boolean }>}
 */
export async function runPipeline({
  sources,
  sourceIds,
  concurrency = 3,
  maxAgeDays,
  logger,
  parsers: registry,
  fetch: fetchImpl,
  now,
  fullTextFetch,
} = {}) {
  let list = sources ?? [];
  if (sourceIds?.length) list = list.filter((s) => sourceIds.includes(s.id));

  // One budget for the whole run, shared across sources, so `maxPerRun` caps
  // the total article fetches regardless of how many sources are configured.
  const fullTextOptions = resolveFullTextOptions(fullTextFetch);
  const fullTextBudget = createFetchBudget(fullTextOptions.maxPerRun);

  const ranAt = new Date().toISOString();
  const results = await mapWithConcurrency(list, concurrency, (s) =>
    collectSource(s, {
      logger,
      parsers: registry,
      fetch: fetchImpl,
      maxAgeDays,
      now,
      fullTextFetch: fullTextOptions,
      fullTextBudget,
    }),
  );

  const health = [];
  const items = [];
  for (const r of results) {
    health.push({
      sourceId: r.sourceId,
      ok: r.ok,
      status: r.status,
      itemCount: r.itemCount,
      totalSeen: r.totalSeen,
      newestAt: r.newestAt,
      error: r.error,
    });
    for (const item of r.items) items.push({ sourceId: r.sourceId, ...item });
  }

  const report = { ranAt, sources: health, items, ok: health.every((h) => h.ok) };
  logger?.info?.({ ranAt, sources: health.length, items: items.length, ok: report.ok }, 'pipeline run complete');
  return report;
}

export default { collectSource, runPipeline, filterFresh, partitionByAge, evaluateCanary };
