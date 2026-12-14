import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { collectSource, resolveSourceHeaders } from '../src/pipeline.js';
import { SOURCES, enabledCollectorSources, getSource } from '../src/sources.js';
import { parsers } from '../src/parse/index.js';

/**
 * Independent QA suite for the NewsCatcher wiring (2026-12-05).
 *
 * Written by the QA engineer, NOT the author. It proves the four moving parts
 * of the licensed-JSON source end-to-end with NO network:
 *   - `resolveSourceHeaders` env-template expansion + loud failure,
 *   - header injection into the injected fetch,
 *   - jsonMap parsing through the pipeline,
 *   - the frozen enabled set.
 *
 * The stub `fetch` is always injected; the ambient fetch is never reached. No
 * secret value is printed: the "missing" cases assert only on the error text and
 * on the fact the fetch was never called.
 */

const SECRET_VALUE = 'qa-fake-newscatcher-key-do-not-log';
const ENV_VAR = 'NEWSCATCHER_API_KEY';

afterEach(() => {
  delete process.env[ENV_VAR];
});

// ── 1. resolveSourceHeaders ───────────────────────────────────────────────────

describe('QA newscatcher: resolveSourceHeaders', () => {
  test('a {env:VAR} template expands from a set environment variable', () => {
    process.env[ENV_VAR] = SECRET_VALUE;
    const out = resolveSourceHeaders({
      id: 'newscatcher-ng-cyber',
      headers: { 'x-api-key': `{env:${ENV_VAR}}` },
    });
    assert.deepEqual(out, { 'x-api-key': SECRET_VALUE });
  });

  test('a MISSING env var throws a clear error naming the var, the header and the source', () => {
    delete process.env[ENV_VAR];
    let thrown;
    try {
      resolveSourceHeaders({
        id: 'newscatcher-ng-cyber',
        headers: { 'x-api-key': `{env:${ENV_VAR}}` },
      });
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown instanceof Error, 'must throw, not return a partial map');
    assert.match(thrown.message, new RegExp(ENV_VAR), 'error must name the missing var');
    assert.match(thrown.message, /x-api-key/, 'error must name the header');
    assert.match(thrown.message, /newscatcher-ng-cyber/, 'error must name the source');
    // The error must not leak a value that does not exist, and must not be a
    // silent empty-string fallback (that would become a real 401 at the vendor).
    assert.ok(!thrown.message.includes(SECRET_VALUE));
  });

  test('a non-template header value passes through verbatim', () => {
    const out = resolveSourceHeaders({
      id: 'x',
      headers: { 'x-api-key': 'literal-static-key', Accept: 'application/json' },
    });
    assert.deepEqual(out, { 'x-api-key': 'literal-static-key', Accept: 'application/json' });
  });

  test('a source with NO headers yields an empty object (headerless sources unaffected)', () => {
    assert.deepEqual(resolveSourceHeaders({ id: 'ncc', type: 'rss', feedUrl: 'https://x/feed' }), {});
    assert.deepEqual(resolveSourceHeaders({ id: 'ncc', headers: {} }), {});
  });

  test('the registry source itself resolves to the header shape the vendor expects', () => {
    process.env[ENV_VAR] = SECRET_VALUE;
    const src = getSource('newscatcher-ng-cyber');
    assert.deepEqual(resolveSourceHeaders(src), { 'x-api-key': SECRET_VALUE });
  });
});

// ── 2. Header injection into fetch ────────────────────────────────────────────

describe('QA newscatcher: header injection into fetch', () => {
  const jsonBody = JSON.stringify({
    results: [
      { title: 'NG cyber story', url: 'https://outlet.example/a', published_at: '2026-12-04T10:00:00Z', summary: 'a summary' },
    ],
  });

  test('with a header template, the resolved header reaches the injected fetch', async () => {
    process.env[ENV_VAR] = SECRET_VALUE;
    let seen;
    const fetchStub = async (url, opts = {}) => {
      seen = { url, headers: opts.headers };
      return { status: 200, body: jsonBody };
    };
    const src = getSource('newscatcher-ng-cyber');
    const r = await collectSource(src, { fetch: fetchStub, fullTextFetch: { enabled: false }, now: Date.parse('2026-12-05T12:00:00Z') });

    assert.ok(seen, 'fetch must have been called');
    assert.equal(seen.headers?.['x-api-key'], SECRET_VALUE, 'resolved x-api-key must reach fetch');
    assert.equal(r.ok, true, `expected ok, got ${r.status}: ${r.error}`);
  });

  test('with a MISSING env var the source FAILS as fetch_failed and fetch is NEVER called', async () => {
    delete process.env[ENV_VAR];
    let called = false;
    const fetchStub = async () => {
      called = true;
      return { status: 200, body: jsonBody };
    };
    const src = getSource('newscatcher-ng-cyber');
    const r = await collectSource(src, { fetch: fetchStub, fullTextFetch: { enabled: false } });

    assert.equal(called, false, 'a missing key must not issue a headerless request (that is a silent 401)');
    assert.equal(r.ok, false);
    assert.equal(r.status, 'fetch_failed');
    assert.match(r.error, new RegExp(ENV_VAR), 'error must name the missing var');
  });

  test('headerless sources pass NO headers object to fetch (opt-in, not always-on)', async () => {
    let seenOpts;
    const fetchStub = async (url, opts = {}) => {
      seenOpts = opts;
      return { status: 200, body: `<rss version="2.0"><channel><item><title>A</title><link>https://x/1</link><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>` };
    };
    const r = await collectSource(
      { id: 'ncc', enabled: true, type: 'rss', feedUrl: 'https://8.8.8.8/feed' },
      { fetch: fetchStub, fullTextFetch: { enabled: false } },
    );
    assert.equal(r.ok, true, `expected ok, got ${r.status}: ${r.error}`);
    assert.equal(seenOpts.headers, undefined, 'a source without headers must not send a headers key');
  });
});

// ── 3. jsonMap end-to-end through the pipeline ────────────────────────────────

describe('QA newscatcher: jsonMap end-to-end via the pipeline', () => {
  const NOW = Date.parse('2026-12-05T12:00:00Z');
  const body = JSON.stringify({
    results: [
      { title: 'Story one', url: 'https://outlet.example/1', published_at: '2026-12-04T10:00:00Z', summary: 'summary one' },
      { title: 'Story two', url: 'https://outlet.example/2', published_at: '2026-12-03T10:00:00Z', summary: 'summary two' },
    ],
    status: 'ok',
  });

  test('a json source with a map parses the mapped fields into NormalisedItems', async () => {
    process.env[ENV_VAR] = SECRET_VALUE;
    const src = getSource('newscatcher-ng-cyber');
    const r = await collectSource(src, {
      fetch: async () => ({ status: 200, body }),
      fullTextFetch: { enabled: false },
      now: NOW,
    });

    assert.equal(r.ok, true, `expected ok, got ${r.status}: ${r.error}`);
    assert.equal(r.itemCount, 2);
    const [first] = r.items;
    assert.equal(first.title, 'Story one');
    assert.equal(first.link, 'https://outlet.example/1');
    assert.equal(first.publishedAt, '2026-12-04T10:00:00.000Z');
    assert.equal(first.content, 'summary one');
    assert.ok(first.contentHash, 'a content hash is still computed');
  });

  test('the SAME body under the WP-REST parser fails — proving json dispatches to jsonMap, not WP', async () => {
    // The WP parser expects an array of `{title:{rendered}, link, date, ...}`.
    // This NewsCatcher shape has `results` and `url`/`published_at`, so a WP
    // parse would throw / yield nothing. The registry says `parser: 'json'`.
    const wpParser = parsers.wpRest;
    let threwOrEmpty;
    try {
      const out = wpParser(body, getSource('newscatcher-ng-cyber'));
      threwOrEmpty = !Array.isArray(out.items) || out.items.length === 0;
    } catch {
      threwOrEmpty = true;
    }
    assert.equal(threwOrEmpty, true, 'the WP parser must not silently consume this JSON shape');

    // And the real dispatch key is 'json'.
    const src = getSource('newscatcher-ng-cyber');
    assert.equal(src.parser ?? src.type, 'json');
    assert.equal(typeof parsers[src.parser ?? src.type], 'function');
    // Both keys must BEHAVE identically (parse the same body the same way).
    const mapped = { results: [{ title: 'X', url: 'https://x/1', published_at: '2026-12-04T10:00:00Z', summary: 's' }] };
    const viaJson = parsers.json(JSON.stringify(mapped), src);
    const viaJsonMap = parsers.jsonMap(JSON.stringify(mapped), src);
    assert.equal(viaJson.items[0].title, 'X');
    assert.deepEqual(
      viaJson.items.map((i) => i.link),
      viaJsonMap.items.map((i) => i.link),
      'json and jsonMap must dispatch to equivalent parsers',
    );
  });

  test('a json source whose itemPath does not resolve to an array is parse_failed', async () => {
    process.env[ENV_VAR] = SECRET_VALUE;
    const r = await collectSource(
      {
        id: 'bad-json',
        enabled: true,
        type: 'json',
        feedUrl: 'https://8.8.8.8/api',
        headers: { 'x-api-key': `{env:${ENV_VAR}}` },
        map: { itemPath: 'results', fields: { title: 'title' } },
      },
      { fetch: async () => ({ status: 200, body: JSON.stringify({ results: { not: 'an array' } }) }), fullTextFetch: { enabled: false } },
    );
    assert.equal(r.ok, false);
    assert.equal(r.status, 'parse_failed');
  });
});

// ── 4. Enabled set is frozen at 23 and the press sources are off ─────────────

describe('QA newscatcher: enabled set and press-source gating', () => {
  const enabledIds = () => enabledCollectorSources().map((s) => s.id);

  test('the enabled set is exactly 34 (all search entries enabled as JSON sources)', () => {
    assert.equal(enabledCollectorSources().length, 34);
  });

  test('newscatcher-ng-cyber is enabled and dispatchable with a feedUrl', () => {
    const src = getSource('newscatcher-ng-cyber');
    assert.ok(src, 'the source must exist');
    assert.equal(src.enabled, true);
    assert.equal(src.type, 'json');
    assert.equal(src.parser, 'json');
    assert.ok(src.feedUrl, 'must have a feedUrl');
    assert.equal(src.licence, 'licensed');
    assert.ok(enabledIds().includes('newscatcher-ng-cyber'), 'must be in the enabled set');
  });

  test('the 7 press ids are all disabled and NOT in the enabled set', () => {
    const press = ['punch', 'thisday', 'dailytrust', 'sahara', 'legit', 'channels-tv', 'peoples-gazette'];
    const on = new Set(enabledIds());
    for (const id of press) {
      const src = getSource(id);
      assert.ok(src, `${id} must exist in the registry (not dropped)`);
      assert.equal(src.enabled, false, `${id} must be disabled`);
      assert.ok(!on.has(id), `${id} must not be collected`);
    }
  });

  test('every enabled source still has a feedUrl and a dispatchable parser', () => {
    for (const s of enabledCollectorSources()) {
      assert.ok(s.feedUrl, `${s.id} must have feedUrl`);
      const key = s.parser ?? s.type;
      assert.ok(key in parsers, `${s.id} dispatch key "${key}" must be a registered parser`);
    }
  });
});

// ── 5. collect.mjs source-id filter (regression: the first id was dropped) ────
//
// collect.mjs runs at import time (it calls runCollectors and process.exit), so
// it cannot be imported. Instead we load the REAL committed filter expression
// from the file and execute it against controlled argv shapes. If the source
// expression cannot be located, the test FAILS loudly rather than being skipped.

describe('QA newscatcher: collect.mjs source-id filter', () => {
  const collectUrl = new URL('../../../backend/scripts/collect.mjs', import.meta.url);
  const source = readFileSync(fileURLToPath(collectUrl), 'utf8');

  // Grab the `const sourceIds = args.filter((a, i) => ...);` statement verbatim.
  const match = source.match(/const sourceIds = args\.filter\(\s*\(a, i\) =>[\s\S]*?\);/);
  assert.ok(match, 'the collect.mjs sourceIds filter expression must be present in the working tree');

  /** Evaluate the REAL expression with injected bindings. */
  function runFilter(args) {
    const outIdx = args.indexOf('--out');
    const ageIdx = args.indexOf('--max-age-days');
    // eslint-disable-next-line no-new-func
    const fn = new Function('args', 'outIdx', 'ageIdx', `${match[0]}\nreturn sourceIds;`);
    return fn(args, outIdx, ageIdx);
  }

  test('given [id1, id2] with no flags, BOTH are selected (the bug dropped the first)', () => {
    const ids = runFilter(['id1', 'id2']);
    assert.deepEqual(ids, ['id1', 'id2'], 'the first positional id must survive');
  });

  test('a single positional id is selected', () => {
    assert.deepEqual(runFilter(['ncc']), ['ncc']);
  });

  test('flag values are not mistaken for source ids', () => {
    assert.deepEqual(runFilter(['--out', 'run.json', 'id1', 'id2']), ['id1', 'id2']);
    assert.deepEqual(runFilter(['--max-age-days', '14', 'id1']), ['id1']);
    assert.deepEqual(runFilter(['id1', '--out', 'run.json', '--max-age-days', '7', 'id2']), ['id1', 'id2']);
  });

  test('--json and other boolean flags are excluded', () => {
    assert.deepEqual(runFilter(['--json', 'id1', 'id2']), ['id1', 'id2']);
  });

  test('no positional ids yields an empty list (all enabled sources)', () => {
    assert.deepEqual(runFilter(['--json']), []);
  });
});
