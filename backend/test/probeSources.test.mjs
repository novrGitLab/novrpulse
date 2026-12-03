import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { FetchError } from '@novr/ingest/fetch';
import { probe } from '../scripts/probe-sources.mjs';

// probe-sources.mjs classification tests (fix 2026-12-03).
//
// `fetchText` THROWS a `FetchError` (carrying `.status`) on a non-2xx response, so
// the HTTP verdict must be derived from the CAUGHT error, not from `res.status`.
// `res.headers` is a WHATWG `Headers` (`.get()`), not a plain object. These tests
// inject a fake `fetch` so no network/SSRF guard runs.

const headers = (ct) => ({ get: (key) => (String(key).toLowerCase() === 'content-type' ? ct : null) });

describe('probe-sources: classification', () => {
  test('a thrown 403 FetchError classifies as BLOCKED', async () => {
    const r = await probe('https://example.org/feed', {
      fetch: async () => { throw new FetchError('GET https://example.org/feed → 403', 403); },
    });
    assert.equal(r.verdict, 'BLOCKED');
    assert.equal(r.status, 403);
  });

  test('a thrown 429 FetchError classifies as BLOCKED', async () => {
    const r = await probe('https://example.org/feed', {
      fetch: async () => { throw new FetchError('GET https://example.org/feed → 429', 429); },
    });
    assert.equal(r.verdict, 'BLOCKED');
    assert.equal(r.status, 429);
  });

  test('a thrown 500 FetchError classifies as ERROR (not BLOCKED)', async () => {
    const r = await probe('https://example.org/feed', {
      fetch: async () => { throw new FetchError('GET https://example.org/feed → 500', 500); },
    });
    assert.equal(r.verdict, 'ERROR');
    assert.equal(r.status, 500);
  });

  test('a thrown SSRF/transport error (no status) falls back to the message heuristic', async () => {
    const r = await probe('https://example.org/feed', {
      fetch: async () => { throw new FetchError('Blocked address for example.org: 10.0.0.1', 400, 'EBADIP'); },
    });
    // status 400 < 403 path here is 400 → ERROR branch takes it (HTTP 400). The
    // EBADIP code still surfaces through the status-less path when status is absent.
    assert.equal(r.verdict, 'ERROR');

    const r2 = await probe('https://example.org/feed', {
      fetch: async () => { throw new Error('Blocked address for example.org'); },
    });
    assert.equal(r2.verdict, 'BLOCKED', 'a status-less blocked message is BLOCKED');
    assert.equal(r2.status, undefined);
  });

  test('content-type is read via WHATWG Headers .get(), so JSON is detected', async () => {
    const r = await probe('https://example.org/api', {
      fetch: async () => ({
        status: 200,
        headers: headers('application/json; charset=utf-8'),
        body: JSON.stringify({ items: [1, 2, 3] }),
      }),
    });
    assert.equal(r.verdict, 'USABLE (JSON — needs a jsonMap config)');
    assert.ok(r.detail.includes('items'), 'the JSON shape is reported');
  });

  test('an HTML body with no feed classifies as NOT-A-FEED', async () => {
    const r = await probe('https://example.org/', {
      fetch: async () => ({ status: 200, headers: headers('text/html'), body: '<html><body>hi</body></html>' }),
    });
    assert.equal(r.verdict, 'NOT-A-FEED');
  });

  test('an RSS body parses and reports an item count', async () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>A</title><link>https://example.org/a</link></item>
      <item><title>B</title><link>https://example.org/b</link></item>
    </channel></rss>`;
    const r = await probe('https://example.org/feed', {
      fetch: async () => ({ status: 200, headers: headers('application/rss+xml'), body: rss }),
    });
    assert.equal(r.verdict, 'USABLE (RSS)');
    assert.equal(r.detail, '2 items');
  });
});
