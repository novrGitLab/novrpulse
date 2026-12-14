import { test, describe, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';

import { fetchText, FetchError, isBlockedAddress, assertFetchable, isBraveSearchEndpoint } from '../src/fetch/index.js';

describe('fetch: SSRF guards', () => {
  test('blocks private, loopback, link-local and metadata IPv4 ranges', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.5.5', '169.254.169.254', '100.64.0.1', '0.0.0.0']) {
      assert.equal(isBlockedAddress(ip), true, `${ip} should be blocked`);
    }
  });
  test('blocks private/link-local IPv6 and v4-mapped', () => {
    for (const ip of ['::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1']) {
      assert.equal(isBlockedAddress(ip), true, `${ip} should be blocked`);
    }
  });
  test('allows public addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700::1111']) {
      assert.equal(isBlockedAddress(ip), false, `${ip} should be allowed`);
    }
  });

  test('assertFetchable rejects non-http(s) schemes', async () => {
    await assert.rejects(() => assertFetchable('file:///etc/passwd'), (e) => e instanceof FetchError && e.code === 'EBADSCHEME');
    await assert.rejects(() => assertFetchable('gopher://x'), (e) => e.code === 'EBADSCHEME');
  });
  test('assertFetchable rejects localhost and literal private IPs', async () => {
    await assert.rejects(() => assertFetchable('http://localhost/x'), (e) => e.code === 'EBADHOST');
    await assert.rejects(() => assertFetchable('http://127.0.0.1/x'), (e) => e.code === 'EBADIP');
    await assert.rejects(() => assertFetchable('http://169.254.169.254/latest/meta-data'), (e) => e.code === 'EBADIP');
  });
});

// fetchText uses the global fetch; stub it, and bypass DNS by using a literal
// public IP so assertFetchable passes without network. The fixed Brave endpoint
// now dispatches the collector-owned env key, so a SYNTHETIC test key is set for
// the whole file and restored afterwards (no real key is ever read).
const realFetch = globalThis.fetch;
const savedBraveEnv = process.env.BRAVE_SEARCH_API_KEY;
process.env.BRAVE_SEARCH_API_KEY = 'pulse-test-synthetic-brave-key';
afterEach(() => {
  globalThis.fetch = realFetch;
});
after(() => {
  if (savedBraveEnv === undefined) delete process.env.BRAVE_SEARCH_API_KEY;
  else process.env.BRAVE_SEARCH_API_KEY = savedBraveEnv;
});

function streamedResponse(bytes, { contentLength } = {}) {
  const headers = new Map();
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  let emitted = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => headers.get(k) ?? null },
    body: {
      getReader() {
        return {
          async read() {
            if (emitted >= bytes) return { done: true, value: undefined };
            const chunk = new Uint8Array(Math.min(64 * 1024, bytes - emitted));
            emitted += chunk.length;
            return { done: false, value: chunk };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
  };
}

describe('fetch: size cap and content-length', () => {
  test('rejects an oversized declared Content-Length', async () => {
    globalThis.fetch = async () => streamedResponse(0, { contentLength: 10 * 1024 * 1024 });
    await assert.rejects(
      () => fetchText('https://8.8.8.8/feed', { maxBytes: 1024, maxAttempts: 1, allowPrivate: false }),
      (e) => e instanceof FetchError && e.status === 413,
    );
  });
  test('aborts mid-stream when the body exceeds the cap', async () => {
    globalThis.fetch = async () => streamedResponse(4 * 1024 * 1024);
    await assert.rejects(
      () => fetchText('https://8.8.8.8/feed', { maxBytes: 1024, maxAttempts: 1 }),
      (e) => e.status === 413,
    );
  });
  test('returns a within-cap body', async () => {
    const payload = 'hello';
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => payload,
    });
    const res = await fetchText('https://8.8.8.8/feed', { maxBytes: 1024, maxAttempts: 1 });
    assert.equal(res.body, payload);
  });
});

// Build a stub response matching the shape fetchText consumes:
// `{ ok, status, headers: { get }, body | text }`.
function redirectResponse(status, location) {
  return {
    ok: false,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'location' ? location : null) },
    text: async () => '',
  };
}

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => payload,
  };
}

describe('fetch: redirect SSRF guard', () => {
  test('rejects a redirect to cloud metadata and never fetches the target', async () => {
    const calls = [];
    globalThis.fetch = async (u, init) => {
      calls.push({ url: String(u), redirect: init.redirect });
      if (String(u) === 'https://8.8.8.8/feed') {
        return redirectResponse(302, 'http://169.254.169.254/latest/meta-data/');
      }
      throw new Error(`unexpected fetch of ${u}`);
    };

    await assert.rejects(
      () => fetchText('https://8.8.8.8/feed', { maxAttempts: 1 }),
      (e) => e instanceof FetchError && e.code === 'EBADIP',
    );
    // The metadata URL must never have been requested.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://8.8.8.8/feed');
    assert.equal(calls[0].redirect, 'manual');
  });

  test('follows a legitimate redirect chain to a public host', async () => {
    const payload = 'feed-body';
    globalThis.fetch = async (u) => {
      const url = String(u);
      if (url === 'https://8.8.8.8/feed') {
        return redirectResponse(302, 'https://1.1.1.1/real-feed');
      }
      if (url === 'https://1.1.1.1/real-feed') return okResponse(payload);
      throw new Error(`unexpected fetch of ${url}`);
    };

    const res = await fetchText('https://8.8.8.8/feed', { maxAttempts: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body, payload);
  });

  test('rejects a redirect chain that exceeds the hop cap', async () => {
    let n = 0;
    globalThis.fetch = async () => {
      n += 1;
      // Always redirect to another public literal IP, ad infinitum.
      return redirectResponse(302, `https://8.8.8.${n + 1}/hop`);
    };

    await assert.rejects(
      () => fetchText('https://8.8.8.8/feed', { maxAttempts: 1, maxRedirects: 3 }),
      (e) => e instanceof FetchError && e.code === 'ETOOMANYREDIRECTS',
    );
    // 1 initial + 3 followed hops = 4 requests before the cap is enforced.
    assert.equal(n, 4);
  });

  test('rejects a redirect to a blocked (non-http) scheme', async () => {
    globalThis.fetch = async () => redirectResponse(302, 'file:///etc/passwd');
    await assert.rejects(
      () => fetchText('https://8.8.8.8/feed', { maxAttempts: 1 }),
      (e) => e instanceof FetchError && e.code === 'EBADSCHEME',
    );
  });

  test('does not re-validate redirect targets when allowPrivate is set', async () => {
    const payload = 'internal';
    globalThis.fetch = async (u) => {
      if (String(u) === 'https://8.8.8.8/feed') {
        return redirectResponse(302, 'http://10.0.0.5/internal-feed');
      }
      if (String(u) === 'http://10.0.0.5/internal-feed') return okResponse(payload);
      throw new Error(`unexpected fetch of ${u}`);
    };

    const res = await fetchText('https://8.8.8.8/feed', { maxAttempts: 1, allowPrivate: true });
    assert.equal(res.body, payload);
  });
});

describe('fetch: credential headers do not cross origins', () => {
  test('a SAME-host 302 re-sends the custom headers (x-api-key stays)', async () => {
    const seen = [];
    globalThis.fetch = async (u, init) => {
      const url = String(u);
      seen.push({ url, key: init.headers['x-api-key'] ?? null });
      // Same hostname (8.8.8.8), different path.
      if (url === 'https://8.8.8.8/search') {
        return redirectResponse(302, 'https://8.8.8.8/results');
      }
      if (url === 'https://8.8.8.8/results') return okResponse('body');
      throw new Error(`unexpected fetch of ${url}`);
    };

    await fetchText('https://8.8.8.8/search', {
      maxAttempts: 1,
      headers: { 'x-api-key': 'SECRET-KEY' },
    });

    assert.equal(seen.length, 2);
    assert.equal(seen[0].key, 'SECRET-KEY');
    assert.equal(seen[1].key, 'SECRET-KEY', 'same-host hop must keep x-api-key');
  });

  test('a CROSS-host 302 STRIPS the custom headers (no x-api-key leak)', async () => {
    const seen = [];
    globalThis.fetch = async (u, init) => {
      const url = String(u);
      seen.push({ url, key: init.headers['x-api-key'] ?? null, ua: init.headers['User-Agent'] });
      if (url === 'https://8.8.8.8/search') {
        return redirectResponse(302, 'https://1.1.1.1/results');
      }
      if (url === 'https://1.1.1.1/results') return okResponse('body');
      throw new Error(`unexpected fetch of ${url}`);
    };

    await fetchText('https://8.8.8.8/search', {
      maxAttempts: 1,
      headers: { 'x-api-key': 'SECRET-KEY' },
    });

    assert.equal(seen.length, 2);
    assert.equal(seen[0].key, 'SECRET-KEY', 'the original host still receives the key');
    assert.equal(seen[1].key, null, 'a DIFFERENT host must NOT receive x-api-key');
    // Defaults are still sent to the cross-origin hop (UA/Accept, no credential).
    assert.ok(seen[1].ua, 'default User-Agent must still be sent cross-origin');
  });
});

describe('fetch: fixed providers are zero-hop, serial paced and origin-scoped', () => {
  test('a fixed provider 302 is refused with ZERO second requests (URL identity)', async () => {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return redirectResponse(302, 'https://api.search.brave.com/res/v1/elsewhere'); };
    await assert.rejects(
      () => fetchText('https://api.search.brave.com/res/v1/web/search?q=a', { allowPrivate: true, maxRedirects: 3 }),
      (e) => e instanceof FetchError && e.code === 'EREDIRECT',
    );
    assert.equal(calls, 1, 'never follows even a same-origin path move');
  });

  test('an https->http downgrade on the SAME host does not forward credential headers', async () => {
    const seen = [];
    globalThis.fetch = async (u, init) => {
      const url = String(u);
      seen.push({ url, key: init.headers['x-api-key'] ?? null });
      if (url === 'https://8.8.8.8/search') return redirectResponse(302, 'http://8.8.8.8/results');
      if (url === 'http://8.8.8.8/results') return okResponse('body');
      throw new Error(`unexpected fetch of ${url}`);
    };
    await fetchText('https://8.8.8.8/search', { maxAttempts: 1, headers: { 'x-api-key': 'SECRET-KEY' } });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].key, 'SECRET-KEY', 'the original https origin receives the key');
    assert.equal(seen[1].key, null, 'the plaintext downgrade must NOT receive x-api-key');
  });

  test('provider attempts are serialized >=1.1s apart with a real clock', async () => {
    const starts = [];
    globalThis.fetch = async () => {
      starts.push(Date.now());
      return okResponse('{"web":{"results":[]}}');
    };
    const urls = Array.from({ length: 3 }, (_, i) => `https://api.search.brave.com/res/v1/web/search?q=${i}`);
    await Promise.all(urls.map((u) => fetchText(u, { allowPrivate: true, maxAttempts: 1 })));
    assert.equal(starts.length, 3);
    const sorted = starts.slice().sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i] - sorted[i - 1] >= 1000, `gap ${sorted[i] - sorted[i - 1]}ms`);
  });

  test('the Brave endpoint dispatches the env key, strips a caller token, and fails closed without it', async () => {
    const BRAVE = 'https://api.search.brave.com/res/v1/web/search';
    assert.equal(isBraveSearchEndpoint(`${BRAVE}?q=x`), true, 'the shared predicate recognises Brave');
    assert.equal(isBraveSearchEndpoint('https://api.search.brave.com/res/v1/suggest/search'), false);

    // Env key wins; a caller token is removed so exactly one header is sent.
    const seen = [];
    globalThis.fetch = async (_u, init) => {
      seen.push(init.headers);
      return okResponse('{"web":{"results":[]}}');
    };
    await fetchText(`${BRAVE}?q=a`, { allowPrivate: true, maxAttempts: 1, headers: { 'X-Subscription-Token': 'caller-forged' } });
    assert.equal(seen[0]['X-Subscription-Token'], 'pulse-test-synthetic-brave-key', 'the env key is injected');
    assert.equal(Object.keys(seen[0]).filter((k) => k.toLowerCase() === 'x-subscription-token').length, 1, 'exactly one token header');

    // Absent/BLANK/MALFORMED env: fails closed BEFORE any dispatch (static, no echo).
    const previous = process.env.BRAVE_SEARCH_API_KEY;
    for (const value of [undefined, '', '   ', 'bad key with space']) {
      if (value === undefined) delete process.env.BRAVE_SEARCH_API_KEY; else process.env.BRAVE_SEARCH_API_KEY = value;
      let calls = 0;
      globalThis.fetch = async () => { calls += 1; return okResponse('{}'); };
      let caught;
      try { await fetchText(`${BRAVE}?q=b`, { allowPrivate: true, maxAttempts: 1 }); } catch (err) { caught = err; }
      assert.ok(caught && caught.code === 'EBRAVEKEY', `${JSON.stringify(value)} must fail closed`);
      assert.match(caught.message, /BRAVE_SEARCH_API_KEY/);
      assert.ok(!caught.message.includes('bad key with space'), 'never echoes the value');
      assert.equal(calls, 0, 'zero dispatches without a valid key');
    }
    process.env.BRAVE_SEARCH_API_KEY = previous;
  });

});