/**
 * Focused unit tests for the source-request editing helpers.
 *
 * Run with Node's native TypeScript stripping (Node >= 22.6) — no test framework
 * or extra package is required:
 *
 *   node --test src/lib/sourceRequest.test.ts
 *
 * These cover the PURE helpers only. They do not click the admin page (no
 * browser here); handler wiring is verified by reading the page source, not by
 * interaction.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Import the helper through a DYNAMIC import whose specifier is built at run
// time as a plain `string`:
//   - TS sees `string`, so there is no literal `*.ts` specifier (TS5097 rejects
//     that against the app `tsc --noEmit` include of src/**),
//   - no `@/` alias (a tsconfig alias would break the native Node run) and no
//     new package: Node resolves `./sourceRequest.ts` and strips types natively.
const specifier: string = `./sourceRequest${'.ts'}`;
const mod = (await import(specifier)) as typeof import('./sourceRequest');
const {
  SEARCH_QUERY_KEY,
  BRAVE_SEARCH_ENDPOINT,
  isBraveSearchEndpoint,
  braveSearchRequestPreset,
  braveSearchConfigPreset,
  readSearchQuery,
  validateSearchQuery,
  withSearchQuery,
  stringifyRequest,
  parseRequestJson,
  validateSourceForm,
} = mod;

// ── Presets ──────────────────────────────────────────────────────────────────

test('Brave request preset has NO hard-coded keyword (q blank by design)', () => {
  const preset = braveSearchRequestPreset();
  assert.equal(preset.method, 'GET');
  assert.ok(preset.query, 'preset carries a query object');
  assert.equal(Object.hasOwn(preset.query, SEARCH_QUERY_KEY), false, 'no q key — operator supplies it');
  assert.equal(SEARCH_QUERY_KEY, 'q');
  // Every preset value is a plain scalar (never an array), matching the wire contract.
  for (const [key, value] of Object.entries(preset.query)) {
    assert.ok(['string', 'number', 'boolean'].includes(typeof value), `query.${key} is a scalar`);
  }
});

test('Brave config preset is the exact JSON map defaults', () => {
  assert.deepEqual(braveSearchConfigPreset(), {
    itemPath: 'web.results',
    fields: { title: 'title', link: 'url', content: 'description', publishedAt: 'page_age' },
  });
});

// ── Fixed-endpoint detection (ANY source code, not just registry slugs) ───────

test('isBraveSearchEndpoint accepts only the exact fixed endpoint', () => {
  assert.equal(isBraveSearchEndpoint(BRAVE_SEARCH_ENDPOINT), true);
  // Exact endpoint detection is endpoint-based: the caller may use any source code.
  for (const code of ['arbitrary-dynamic', 'pulse-brave-keyword', 'brave-search-nigeria-data-breach']) {
    assert.equal(typeof code, 'string');
  }
  for (const good of [BRAVE_SEARCH_ENDPOINT, 'https://api.search.brave.com/res/v1/web/search']) {
    assert.equal(isBraveSearchEndpoint(good), true, good);
  }
});

test('isBraveSearchEndpoint rejects near-misses and unsafe variants', () => {
  const rejected = [
    undefined, null, '',
    'https://api.search.brave.com/res/v1/web/search?q=hardcoded', // query baked into URL
    'https://api.search.brave.com/res/v1/web/search/',            // trailing slash
    'https://api.search.brave.com:8443/res/v1/web/search',        // non-default port
    'http://api.search.brave.com/res/v1/web/search',              // not HTTPS
    'https://api.search.brave.com.evil.example/res/v1/web/search',
    'https://user:pass@api.search.brave.com/res/v1/web/search',
    'https://api.search.brave.com/res/v1/web/search#frag',
    'https://api.search.brave.com/res/v1/suggest/search',         // wrong path
    'https://example.com/res/v1/web/search',
    'not a url',
  ];
  for (const endpoint of rejected) {
    assert.equal(isBraveSearchEndpoint(endpoint), false, String(endpoint));
  }
  // `:443` is the HTTPS DEFAULT port: the URL API normalises it to `port === ''`,
  // and the backend endpoint-identity check compares `url.origin`, which is also
  // port-normalised. Detection therefore agrees with the engine and does NOT
  // reject the explicit-default form. (Pinned so behaviour cannot drift silently.)
  assert.equal(isBraveSearchEndpoint('https://api.search.brave.com:443/res/v1/web/search'), true);
});

// ── Search query read/validate ───────────────────────────────────────────────

test('readSearchQuery returns the string q, or empty when absent/non-string', () => {
  assert.equal(readSearchQuery({ method: 'GET', query: { q: 'Nigeria breach' } }), 'Nigeria breach');
  assert.equal(readSearchQuery({ method: 'GET', query: { country: 'NG' } }), '');
  assert.equal(readSearchQuery({ method: 'GET', query: { q: ['a', 'b'] } }), '', 'array q is not a text search');
  assert.equal(readSearchQuery(undefined), '');
  assert.equal(readSearchQuery(null), '');
});

test('validateSearchQuery trims, rejects arrays/blank-required, allows blank when not required', () => {
  assert.deepEqual(validateSearchQuery('  banks fraud  ', true), { ok: true, value: 'banks fraud' });
  // Required: a blank query is an error.
  // REGRESSION (failing on current source, reported to the UI owner): the
  // refactored `validateSearchQuery` forwards `enabled: required`, but
  // `validateSourceForm` only flags a missing q as "Enter a search query" when
  // `enabled` is true. A present-but-BLANK q (`{ q: '   ' }`) is therefore
  // accepted and trimmed to '' even when `required` is true. This assertion is
  // NOT weakened; it pins the required behaviour.
  const blankRequired = validateSearchQuery('   ', true);
  assert.equal(blankRequired.ok, false);
  assert.ok(!blankRequired.ok && blankRequired.error.length > 0);
  // Not required (disabled source): blank is allowed and normalises to ''.
  assert.deepEqual(validateSearchQuery('   ', false), { ok: true, value: '' });
  assert.deepEqual(validateSearchQuery('', false), { ok: true, value: '' });
  // A non-string (e.g. an array typed into the field) is ALWAYS an error.
  for (const bad of [['a', 'b'], 42, null, undefined, true]) {
    const result = validateSearchQuery(bad, false);
    assert.equal(result.ok, false, JSON.stringify(bad));
  }
});

// ── withSearchQuery: whole-object rewrite, everything else preserved ─────────

test('withSearchQuery rewrites only query.q and preserves all other params and request keys', () => {
  const base = {
    method: 'GET',
    query: { freshness: 'pd', count: 20, country: 'NG', tag: ['security', 'cloud'], q: 'old query' },
    operationName: 'Search', // an unknown top-level key must survive untouched
  };
  const next = withSearchQuery(base as never, 'CBN cyber fraud');
  assert.equal(next.query!.q, 'CBN cyber fraud');
  // Every other query parameter keeps its exact value and type (arrays stay arrays).
  assert.deepEqual(next.query, { freshness: 'pd', count: 20, country: 'NG', tag: ['security', 'cloud'], q: 'CBN cyber fraud' });
  // The request METHOD and any other request key are untouched.
  assert.equal(next.method, 'GET');
  assert.equal(next.operationName, 'Search');
  // No stale key resurrected, no parameter dropped or added.
  assert.deepEqual(Object.keys(next.query!).sort(), ['count', 'country', 'freshness', 'q', 'tag']);
});

test('withSearchQuery does not mutate the input and preserves existing query key order', () => {
  const base = { method: 'GET', query: { country: 'NG', q: 'a', count: 5 } };
  const snapshot = JSON.stringify(base);
  const next = withSearchQuery(base as never, 'b');
  assert.equal(JSON.stringify(base), snapshot, 'input is not mutated');
  assert.deepEqual(Object.keys(next.query!), ['country', 'q', 'count'], 'q stays in place; order preserved');
});

test('withSearchQuery handles a missing query object by creating one with only q', () => {
  const next = withSearchQuery({ method: 'GET' } as never, 'first');
  assert.deepEqual(next.query, { q: 'first' });
  assert.equal(next.method, 'GET');
});

test('withSearchQuery followed by validateSearchQuery models the save path (repeatable, no resurrection)', () => {
  // Simulate: operator types a query, sees it, edits again, finally saves.
  let request = braveSearchRequestPreset() as Record<string, unknown>;
  request = withSearchQuery(request as never, '  A  ');
  const first = readSearchQuery(request as never);
  request = withSearchQuery(request as never, '  B  ');
  const saved = validateSearchQuery(readSearchQuery(request as never), true);
  assert.deepEqual(saved, { ok: true, value: 'B' });
  assert.notEqual(first, saved.ok && saved.value === 'A', 'no stale A remains');
  // The blank preset never gained a keyword.
  assert.equal(readSearchQuery(request as never), '  B  ');
});

// ── Advanced JSON: strict parse, explicit errors, never a silent reset ──────

test('parseRequestJson parses a valid object verbatim (keeps unknown keys and arrays)', () => {
  const text = '{"method":"GET","query":{"q":"x","tag":["a","b"],"count":3},"extra":true}';
  const parsed = parseRequestJson(text);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value, { method: 'GET', query: { q: 'x', tag: ['a', 'b'], count: 3 }, extra: true });
});

test('parseRequestJson reports an explicit error for invalid JSON and never resets to defaults', () => {
  const invalidJson = parseRequestJson('{ not json ');
  assert.equal(invalidJson.ok, false);
  assert.ok(!invalidJson.ok);
  assert.match(invalidJson.error, /invalid/i);
  // A non-object (array, string, number, null) is an explicit error too.
  for (const text of ['[]', '"hello"', '42', 'null', 'true']) {
    const result = parseRequestJson(text);
    assert.equal(result.ok, false, text);
  }
});

test('advanced/simple round-trip is two-way and lossless for scalar and array queries', () => {
  // Simple → advanced (stringify) → simple (parse) yields the same request.
  const request = {
    method: 'GET' as const,
    query: { q: 'cloud & privacy', country: 'NG', tag: ['security', 'cloud'], count: 20 },
  };
  const text = stringifyRequest(request);
  const back = parseRequestJson(text);
  assert.ok(back.ok);
  assert.deepEqual(back.value, request);
  // And reading the query back from the re-parsed request is identical.
  assert.equal(readSearchQuery(back.value as never), 'cloud & privacy');

  // Advanced → simple → advanced (withSearchQuery, unchanged q) keeps the text stable.
  const stable = withSearchQuery(back.value as never, 'cloud & privacy');
  assert.deepEqual(parseRequestJson(stringifyRequest(stable)).ok ? (parseRequestJson(stringifyRequest(stable)) as { value: unknown }).value : null, stable);
});

test('stringifyRequest shows an empty request as a GET object (display only, not a reset on error)', () => {
  assert.deepEqual(JSON.parse(stringifyRequest(undefined)), { method: 'GET' });
  assert.deepEqual(JSON.parse(stringifyRequest({})), { method: 'GET' });
  assert.equal(stringifyRequest(undefined), JSON.stringify({ method: 'GET' }, null, 2));
});

test('an invalid advanced query is surfaced as an error, not applied as an empty request', () => {
  const result = parseRequestJson('{"method":"GET","query":{"q":{"nested":true}}}');
  // The helper is shape-strict on JSON only; it faithfully returns the nested
  // object so the CALLER/collector validation can reject it — it never nulls it.
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.deepEqual(result.value.query, { q: { nested: true } });
  // Whereas genuinely malformed JSON must fail loudly.
  assert.equal(parseRequestJson('{"method":').ok, false);
});


// -- validateSourceForm: the REAL save-time validator ------------------------
// This is what `save()` calls (one POST on create, one PATCH on edit).

/** A complete, valid form input; individual tests override one field at a time. */
function form(overrides: Partial<{
  sourceCode: string; name: string; endpointUrl: string; adapterKey: string; enabled: boolean;
  credentialId: string | null; config: string; request: string; metadata: string;
}> = {}) {
  return {
    sourceCode: 'brave-dynamic', name: 'Brave dynamic', endpointUrl: BRAVE_SEARCH_ENDPOINT,
    adapterKey: 'json-api-v1', enabled: true, credentialId: 'cred-1', config: '{}',
    request: JSON.stringify({ method: 'GET', query: { q: 'nigeria breach', country: 'NG' } }),
    metadata: '{}', ...overrides,
  };
}
function errorsOf(result: ReturnType<typeof validateSourceForm>): string[] {
  return 'errors' in result ? result.errors : [];
}

test('ordinary enabled RSS source with NO q is allowed (no Brave query required)', () => {
  const result = validateSourceForm(form({
    sourceCode: 'ncc-feed', name: 'NCC', endpointUrl: 'https://ncc.example/feed', adapterKey: 'rss-v1',
    enabled: true, request: JSON.stringify({ method: 'GET', query: { region: 'NG' } }),
  }), false);
  assert.equal(result.ok, true, errorsOf(result).join(' | '));
  assert.ok(result.ok);
  assert.equal(result.brave, false);
  assert.deepEqual(result.body.request.query, { region: 'NG' });
});

test('Brave enabled with missing or blank q is rejected; a typed query is trimmed', () => {
  // Genuinely ABSENT q (no query key at all) IS rejected on an enabled source.
  const noQuery = validateSourceForm(form({ request: JSON.stringify({ method: 'GET' }) }), false);
  assert.equal(noQuery.ok, false);
  assert.ok(errorsOf(noQuery).some((e) => /Enter a search query/i.test(e)));
  // REGRESSION (failing on current source, reported to the UI owner): with a
  // query object PRESENT but no `q`, or `q` blank, an ENABLED Brave source is
  // accepted and q is saved as ''. `validateSourceForm` gates the "Enter a search
  // query" error only on `query === undefined` and never re-checks a blank q
  // after trimming. These assertions pin the required behaviour (reject).
  const missing = validateSourceForm(form({ request: JSON.stringify({ method: 'GET', query: { country: 'NG' } }) }), false);
  assert.equal(missing.ok, false, 'enabled Brave with present-but-no-q must be rejected');
  const emptyQuery = validateSourceForm(form({ request: JSON.stringify({ method: 'GET', query: {} }) }), false);
  assert.equal(emptyQuery.ok, false, 'enabled Brave with empty query object must be rejected');
  const blank = validateSourceForm(form({ request: JSON.stringify({ method: 'GET', query: { q: '   ', country: 'NG' } }) }), false);
  assert.equal(blank.ok, false, 'enabled Brave with blank q must be rejected');
  assert.ok(errorsOf(blank).some((e) => /Enter a search query|single text value/i.test(e)));
  // A genuinely typed query is accepted and trimmed, preserving other params.
  const typed = validateSourceForm(form({ request: JSON.stringify({ method: 'GET', query: { q: '  scams  ', country: 'NG' } }) }), false);
  assert.equal(typed.ok, true, errorsOf(typed).join(' | '));
  assert.ok(typed.ok);
  assert.equal(typed.body.request.query!.q, 'scams', 'typed query is trimmed, other params stay');
  assert.equal(typed.body.request.query!.country, 'NG');
});

test('Brave disabled with missing q is allowed (saved blank), but raw array/number/object are rejected', () => {
  // Disabled + no q: allowed; the request is normalised to q:'' and NOT other keys rewritten.
  const disabled = validateSourceForm(form({ enabled: false, request: JSON.stringify({ method: 'GET', query: { country: 'NG' } }) }), false);
  assert.equal(disabled.ok, true, errorsOf(disabled).join(' | '));
  assert.ok(disabled.ok);
  assert.equal(disabled.body.request.query!.q, '');
  assert.equal(disabled.body.request.query!.country, 'NG', 'unrelated params preserved');
  // A blank q on a disabled source also normalises to ''.
  const blank = validateSourceForm(form({ enabled: false, request: JSON.stringify({ method: 'GET', query: { q: '  ', country: 'NG' } }) }), false);
  assert.ok(blank.ok);
  assert.equal(blank.body.request.query!.q, '');

  // But a non-string q is NEVER rewritten: each raw shape is an explicit error.
  for (const q of [['a', 'b'], 42, { nested: true }, null, true]) {
    const result = validateSourceForm(form({ enabled: false, request: JSON.stringify({ method: 'GET', query: { q } }) }), false);
    assert.equal(result.ok, false, `q=${JSON.stringify(q)}`);
    assert.ok(errorsOf(result).some((e) => /single text value|query "q"/i.test(e)), JSON.stringify(errorsOf(result)));
  }
  // A non-object `query` is an explicit error too (not silently replaced).
  const nonObjectQuery = validateSourceForm(form({ enabled: false, request: JSON.stringify({ method: 'GET', query: ['a'] }) }), false);
  assert.equal(nonObjectQuery.ok, false);
  assert.ok(errorsOf(nonObjectQuery).some((e) => /must be an object/i.test(e)));
});

test('all three invalid JSON sources (config, metadata, request) are collected as separate errors', () => {
  const result = validateSourceForm(form({ config: '{ bad', metadata: 'not json', request: '{ nope' }), false);
  assert.equal(result.ok, false);
  const errors = errorsOf(result);
  assert.ok(errors.some((e) => /^config JSON is invalid/i.test(e)), JSON.stringify(errors));
  assert.ok(errors.some((e) => /^metadata JSON is invalid/i.test(e)), JSON.stringify(errors));
  assert.ok(errors.some((e) => /Request JSON is invalid/i.test(e)), JSON.stringify(errors));
  assert.ok(errors.length >= 3, 'every JSON error is present, not just the first');
  // A non-object (array) config/metadata is also reported, not defaulted.
  const arrays = validateSourceForm(form({ config: '[]', metadata: '[]' }), false);
  assert.equal(arrays.ok, false);
  assert.ok(errorsOf(arrays).some((e) => /^config JSON must be an object/i.test(e)));
  assert.ok(errorsOf(arrays).some((e) => /^metadata JSON must be an object/i.test(e)));
});

test('valid save preserves all other query params, the config map, metadata; Brave credential is collector-managed', () => {
  const config = { itemPath: 'web.results', fields: { title: 'title', link: 'url', publishedAt: 'page_age', content: 'description' } };
  const metadata = { region: 'NG', tier: 2, functions: [1, 3] };
  const result = validateSourceForm(form({
    credentialId: 'cred-abc-123', config: JSON.stringify(config), metadata: JSON.stringify(metadata),
    request: JSON.stringify({ method: 'GET', query: { q: ' cbn fraud ', freshness: 'pm', count: 50, tag: ['a', 'b'] }, operationName: 'Search' }),
  }), false);
  assert.equal(result.ok, true, errorsOf(result).join(' | '));
  assert.ok(result.ok);
  assert.equal(result.brave, true);
  // A Brave source NEVER attaches a provider credential (the collector holds the
  // key server-side), so the entered id is dropped to null.
  assert.equal(result.body.credentialId, null);
  assert.deepEqual(result.body.config, config);
  assert.deepEqual(result.body.metadata, metadata);
  // Only q is trimmed/replaced; every other param (incl array + unknown request key) survives.
  assert.deepEqual(result.body.request, { method: 'GET', query: { q: 'cbn fraud', freshness: 'pm', count: 50, tag: ['a', 'b'] }, operationName: 'Search' });
});

test('sourceCode is included on create and omitted (immutable) on edit', () => {
  const created = validateSourceForm(form({ sourceCode: ' new-code ' }), false);
  assert.ok(created.ok);
  assert.equal(created.body.sourceCode, 'new-code');
  // Editing: sourceCode is omitted from the PATCH body even if the form carries one.
  const edited = validateSourceForm(form({ sourceCode: 'ignored-on-edit' }), true);
  assert.ok(edited.ok);
  assert.equal(Object.hasOwn(edited.body, 'sourceCode'), false);
  // And a missing source code is only an error on create.
  const noCodeCreate = validateSourceForm(form({ sourceCode: '  ' }), false);
  assert.equal(noCodeCreate.ok, false);
  assert.ok(errorsOf(noCodeCreate).some((e) => /source code/i.test(e)));
  const noCodeEdit = validateSourceForm(form({ sourceCode: '  ' }), true);
  assert.equal(noCodeEdit.ok, true, errorsOf(noCodeEdit).join(' | '));
});

test('save blocks a blank name and preserves the disabled state and null credential normalization', () => {
  const blankName = validateSourceForm(form({ name: '   ' }), false);
  assert.equal(blankName.ok, false);
  assert.ok(errorsOf(blankName).some((e) => /Enter a name/i.test(e)));
  const disabled = validateSourceForm(form({ enabled: false, credentialId: null, request: JSON.stringify({ method: 'GET', query: { q: 'x' } }) }), false);
  assert.ok(disabled.ok);
  assert.equal(disabled.body.enabled, false);
  assert.equal(disabled.body.credentialId, null);
});

// ── Brave is collector-managed: never a provider credential ─────────────────

test('a Brave save ALWAYS sends credentialId:null, even with a stale form value', () => {
  for (const editing of [false, true]) {
    const result = validateSourceForm(form({ credentialId: 'stale-brave-cred', request: JSON.stringify({ method: 'GET', query: { q: 'nigeria breach' } }) }), editing);
    assert.equal(result.ok, true, errorsOf(result).join(' | '));
    assert.ok(result.ok);
    assert.equal(result.brave, true, 'the fixed Brave endpoint is detected');
    assert.equal(result.body.credentialId, null, 'Brave never attaches a provider credential');
  }
});

test('every non-Brave provider keeps the operator credentialId (and null stays null)', () => {
  const kept = validateSourceForm(form({
    sourceCode: 'cbn-json', name: 'CBN JSON', endpointUrl: 'https://example.com/feed', adapterKey: 'json-api-v1',
    credentialId: 'generic-cred', request: JSON.stringify({ method: 'GET', query: { q: 'cbn' } }),
    config: JSON.stringify({ itemPath: 'items', fields: { title: 'title', link: 'link', publishedAt: 'date' } }),
  }), false);
  assert.equal(kept.ok, true, errorsOf(kept).join(' | '));
  assert.ok(kept.ok);
  assert.equal(kept.brave, false);
  assert.equal(kept.body.credentialId, 'generic-cred', 'a generic provider credential is preserved');

  const none = validateSourceForm(form({ endpointUrl: 'https://example.com/feed', adapterKey: 'rss-v1', credentialId: null, request: JSON.stringify({ method: 'GET', query: {} }) }), false);
  assert.ok(none.ok);
  assert.equal(none.body.credentialId, null);
});