/**
 * Query-editing helpers for the Collection sources admin page.
 *
 * A source `request` is `{ method: 'GET', query: { key: scalar | scalar[] } }`.
 * The collector already validates and persists it (`src/sources/request.js`);
 * this module only keeps the visible search box and the advanced JSON view in
 * agreement. It never drops unknown keys: a query edit rewrites `query.q` (and
 * `query` around it) while every other top-level request key and every other
 * query parameter keeps the latest valid value it had.
 */

export const SEARCH_QUERY_KEY = 'q';

type QueryScalar = string | number | boolean;
export type RequestQuery = Record<string, QueryScalar | QueryScalar[]>;
export type SourceRequest = { method?: 'GET'; query?: RequestQuery } & Record<string, unknown>;

export type RequestParse<T> = { ok: true; value: T } | { ok: false; error: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The fixed Brave Web Search endpoint (query lives in `request.query.q`). */
export const BRAVE_SEARCH_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

/**
 * True only for that exact fixed endpoint: HTTPS, no port/credentials/fragment,
 * path `/res/v1/web/search`, and no query string of its own (the query must come
 * from `request.query`). Anything else is not treated as a Brave source.
 */
export function isBraveSearchEndpoint(endpoint: string | null | undefined): boolean {
  if (typeof endpoint !== 'string' || !endpoint) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return url.protocol === 'https:' &&
    url.hostname === 'api.search.brave.com' &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.search &&
    url.pathname === '/res/v1/web/search';
}

/** Request defaults for a NEW Brave source: no query — the operator supplies it. */
export function braveSearchRequestPreset(): SourceRequest {
  return {
    method: 'GET',
    query: { freshness: 'pd', count: 20, country: 'ALL', search_lang: 'en', safesearch: 'moderate' },
  };
}

/** JSON adapter config map for a Brave Web Search response. */
export function braveSearchConfigPreset(): { itemPath: string; fields: Record<string, string> } {
  return {
    itemPath: 'web.results',
    fields: { title: 'title', link: 'url', content: 'description', publishedAt: 'page_age' },
  };
}

/** The editable Brave search query: a non-blank string (never an array). */
export function readSearchQuery(request: SourceRequest | null | undefined): string {
  const query = request?.query;
  const value = isObject(query) ? query[SEARCH_QUERY_KEY] : undefined;
  return typeof value === 'string' ? value : '';
}

/**
 * Trimmed query, or an error when the source must fetch results but has no
 * usable single-string `q`. `required` is false for a disabled source, which
 * may be saved blank — but a blank or array `q` is still an error. Kept as a
 * thin wrapper so the rules live in one place (`validateSourceForm`).
 */
export function validateSearchQuery(value: unknown, required: boolean): RequestParse<string> {
  // A non-string (array, number, null, undefined, boolean) is ALWAYS an error.
  if (typeof value !== 'string') return { ok: false, error: `Enter a search query (query "${SEARCH_QUERY_KEY}" must be a single text value).` };
  const text = value.trim();
  if (!text && required) return { ok: false, error: 'Enter a search query.' };
  return { ok: true, value: text };
}

/**
 * Replace only `query.q`, keeping every other request key and query parameter
 * from `base`. The key order of `base.query` is preserved, and unrelated
 * parameters come from `base` — not from any older JSON text — so repeated
 * edits cannot resurrect a stale value.
 */
export function withSearchQuery(base: SourceRequest, q: string): SourceRequest {
  const query = isObject(base.query) ? { ...(base.query as RequestQuery) } : {};
  query[SEARCH_QUERY_KEY] = q;
  return { ...base, query };
}

/** Pretty JSON for the advanced editor. Empty request is shown as `{ "method": "GET" }`. */
export function stringifyRequest(request: SourceRequest | null | undefined): string {
  if (!request || !Object.keys(request).length) return JSON.stringify({ method: 'GET' }, null, 2);
  return JSON.stringify(request, null, 2);
}

/**
 * Parse the advanced JSON text strictly. Invalid JSON, or a non-object, is an
 * explicit error — never a silent reset to `{ method: 'GET' }`.
 */
export function parseRequestJson(text: string): RequestParse<SourceRequest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `Request JSON is invalid: ${error instanceof Error ? error.message : 'could not parse'}` };
  }
  if (!isObject(parsed)) return { ok: false, error: 'Request JSON must be an object, for example { "method": "GET", "query": {} }.' };
  return { ok: true, value: parsed as SourceRequest };
}

export type SourceFormInput = {
  sourceCode: string;
  name: string;
  endpointUrl: string;
  adapterKey: string;
  enabled: boolean;
  credentialId: string | null;
  config: string;
  request: string;
  metadata: string;
};

export type SaveBody = {
  name: string;
  endpointUrl: string | null;
  adapterKey: string;
  enabled: boolean;
  credentialId: string | null;
  config: Record<string, unknown>;
  metadata: Record<string, unknown>;
  request: SourceRequest;
  sourceCode?: string;
};

export type SaveValidation = { ok: true; brave: boolean; body: SaveBody } | { ok: false; errors: string[] };

function parseObjectJson(label: 'config' | 'metadata', text: string): RequestParse<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `${label} JSON is invalid — fix it before saving. (${error instanceof Error ? error.message : 'could not parse'})` };
  }
  if (!isObject(parsed)) return { ok: false, error: `${label} JSON must be an object.` };
  return { ok: true, value: parsed };
}

/**
 * Save-time validation, independent of React. Collects every error instead of
 * returning on the first, so the form can show config/metadata/request/query
 * problems together. Search-query rules apply only to a fixed Brave endpoint:
 * an ordinary RSS/HTML/JSON source never needs `q`. Every other request key,
 * other query parameters, config and metadata are preserved; a blank or
 * explicitly typed query is trimmed, never silently blanked.
 *
 * Brave credential rule: a fixed Brave endpoint is authenticated by the
 * COLLECTOR's own server-side `BRAVE_SEARCH_API_KEY`, so the save body ALWAYS
 * sends `credentialId: null` for Brave (any stale form value is ignored). Every
 * other provider keeps the credentialId the operator entered unchanged.
 */
export function validateSourceForm(input: SourceFormInput, editing: boolean): SaveValidation {
  const errors: string[] = [];
  if (!input.name.trim()) errors.push('Enter a name for this source.');
  if (!editing && !input.sourceCode.trim()) errors.push('Enter a source code for this source.');
  if (input.endpointUrl.trim() && !/^https?:\/\//i.test(input.endpointUrl.trim())) errors.push('The endpoint URL must start with http:// or https://.');

  const config = parseObjectJson('config', input.config);
  if (!config.ok) errors.push((config as { error: string }).error);
  const metadata = parseObjectJson('metadata', input.metadata);
  if (!metadata.ok) errors.push((metadata as { error: string }).error);
  const request = parseRequestJson(input.request);
  if (!request.ok) errors.push((request as { error: string }).error);

  const brave = isBraveSearchEndpoint(input.endpointUrl.trim());
  let finalRequest: SourceRequest | null = request.ok ? (request.value as SourceRequest) : null;
  if (finalRequest && brave) {
    const query = finalRequest.query;
    const rawQ = isObject(query) ? query[SEARCH_QUERY_KEY] : undefined;
    const text = typeof rawQ === 'string' ? rawQ.trim() : '';
    if (query !== undefined && !isObject(query)) errors.push('The request "query" must be an object, for example { "q": "text" }.');
    else if (rawQ !== undefined && typeof rawQ !== 'string') errors.push('The search query (query "q") must be a single text value, not a list or number.');
    else if (input.enabled && !text) errors.push('Enter a search query.');
    else finalRequest = withSearchQuery(finalRequest, text);
  }

  if (errors.length || !finalRequest) return { ok: false, errors };
  const finalConfig = config.ok ? (config.value as Record<string, unknown>) : {};
  const finalMetadata = metadata.ok ? (metadata.value as Record<string, unknown>) : {};
  return {
    ok: true,
    brave,
    body: {
      name: input.name.trim(),
      endpointUrl: input.endpointUrl.trim() || null,
      adapterKey: input.adapterKey,
      enabled: input.enabled,
      // Brave: collector-managed key, never a provider credential.
      credentialId: brave ? null : (input.credentialId || null),
      config: finalConfig,
      metadata: finalMetadata,
      request: finalRequest,
      ...(editing ? {} : { sourceCode: input.sourceCode.trim() }),
    },
  };
}
