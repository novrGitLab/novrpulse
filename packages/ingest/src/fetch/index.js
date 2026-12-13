import dns from 'node:dns/promises';
import net from 'node:net';
import { Agent } from 'undici';
import ipaddr from 'ipaddr.js';

/**
 * Generic, dependency-free HTTP fetch for ingestion with security by default.
 *
 * Improvements over a naive fetch, and over the first NovrPulse version:
 *   - **SSRF guard.** Blocks private/loopback/link-local/metadata addresses and
 *     non-HTTP(S) schemes, and re-checks after DNS resolution so a hostname that
 *     resolves to an internal IP (DNS rebinding / misconfiguration) is refused.
 *   - **Size cap.** Reads the body with a running byte count and aborts past the
 *     cap, so a hostile or misconfigured endpoint cannot exhaust memory.
 *   - **Timeout.** Hard per-request abort.
 *   - **Bounded retries** with exponential backoff for transient failures.
 *   - **Identifiable User-Agent** so publishers can contact us.
 *
 * No app dependencies: the logger is injected.
 */

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_UA = 'NovrCollector/1.0 (+https://pulse.cybernovr.com)';

/**
 * Process-local provider attempt gate.
 *
 * The gate wraps the ACTUAL network dispatch, not the caller: a reservation is
 * taken only at the moment `fetch()` is about to be called — AFTER URL/DNS
 * validation but BEFORE the abort controller/timer is created, so a queued
 * attempt's wait is never charged against its request timeout. The previous
 * attempt's response — including any 429 — is observed and its shared deadline
 * written BEFORE its slot is released, and the next waiter then RE-READS the
 * latest deadline. Therefore:
 *
 *   - starts are >= `MIN_START_GAP_MS` apart across sources, retries and the
 *     final attempt; no queued caller can wake inside a later cooldown;
 *   - a 429 sets the shared cooldown before the gate is released;
 *   - a Retry-After longer than the floor extends the cooldown.
 *
 * The gate is process-local only; it does not coordinate workers or processes.
 */
const MIN_START_GAP_MS = 1100;
const MIN_COOLDOWN_MS = 60_000;
let cooldownUntil = 0;
let lastProviderStartAt = 0;
let providerQueue = Promise.resolve();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds. */
function retryAfterMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - nowMs()) : 0;
}

/**
 * True for the fixed search-provider API endpoints. Provider calls are serial
 * paced, never follow a redirect, and never retry at the transport layer
 * (`maxAttempts` defaults to 1 for them) so every attempt pays the gate.
 */
function isPacedProvider(url) {
  try {
    const u = new URL(url);
    return u.origin === 'https://api.search.brave.com' || u.origin === 'https://api.newscatcherapi.com';
  } catch {
    return false;
  }
}

/** Current tick; `Date.now` is read at call time so a test clock is honoured. */
const nowMs = () => Date.now();

/**
 * Acquire the single provider gate. Resolves to a `release` callback that MUST
 * be called once the attempt's response (or error) has been observed. Each
 * caller chains on the previous release, so the queue is strictly serial; after
 * waiting, the caller re-reads the LATEST start/cooldown deadlines and waits
 * again until it is actually clear (no stale pre-computed slot).
 */
async function acquireProviderGate() {
  const previous = providerQueue;
  let releaseQueue;
  providerQueue = new Promise((resolve) => { releaseQueue = resolve; });
  await previous;
  for (;;) {
    const wait = Math.max(0, lastProviderStartAt + MIN_START_GAP_MS - nowMs(), cooldownUntil - nowMs());
    if (wait <= 0) break;
    await sleep(wait);
  }
  lastProviderStartAt = nowMs();
  return releaseQueue;
}

/**
 * Raise the shared cooldown from an observed 429. Called INSIDE the gate, before
 * release, so the next admitted attempt waits for it.
 */
function observeRateLimit(headers) {
  const ms = Math.max(MIN_COOLDOWN_MS, retryAfterMs(headers));
  cooldownUntil = Math.max(cooldownUntil, nowMs() + ms);
}

// Test-only hooks: read/reset the process-local gate without starting a wait.
export function __getPacerDeadlineForTests() {
  return { lastProviderStartAt, cooldownUntil };
}
export function __resetPacerForTests() {
  cooldownUntil = 0;
  lastProviderStartAt = 0;
  providerQueue = Promise.resolve();
}


/** Error carrying an HTTP status so retry logic can classify it. */
export class FetchError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'FetchError';
    this.status = status;
    if (code) this.code = code;
  }
}

/** True for IPv4/IPv6 addresses that must never be fetched (SSRF guard). */
export function isBlockedAddress(ip) {
  try {
    return ipaddr.process(ip).range() !== 'unicast';
  } catch {
    return true;
  }
}

const publicDispatcher = new Agent({
  connect: {
    lookup(host, options, callback) {
      dns.lookup(host, { family: options.family || 0, all: true }).then(records => {
        if (!records.length || records.some(record => isBlockedAddress(record.address))) {
          callback(new FetchError('Publisher address is unavailable', 400, 'EBADIP'));
          return;
        }
        if (options.all) callback(null, records);
        else callback(null, records[0].address, records[0].family);
      }, callback);
    },
  },
});

/** Validate a URL for fetching: scheme + hostname, and resolve to a safe IP. */
export async function assertFetchable(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new FetchError(`Invalid URL: ${url}`, 400, 'EINVALIDURL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FetchError(`Blocked scheme: ${parsed.protocol}`, 400, 'EBADSCHEME');
  }
  if (parsed.port && !['80', '443'].includes(parsed.port)) throw new FetchError('Publisher port is unavailable', 400, 'EBADPORT');
  if (parsed.username || parsed.password) throw new FetchError('Publisher URL contains credentials', 400, 'EBADHOST');
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new FetchError('Blocked host: localhost', 400, 'EBADHOST');
  }
  // Literal IP: check directly. Hostname: resolve and check every answer.
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new FetchError(`Blocked IP: ${host}`, 400, 'EBADIP');
    return parsed;
  }
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new FetchError(`DNS lookup failed: ${host}`, 502, 'EDNS');
  }
  if (!addrs.length) throw new FetchError(`DNS returned no address: ${host}`, 502, 'EDNS');
  for (const a of addrs) {
    if (isBlockedAddress(a.address)) {
      throw new FetchError(`Blocked address for ${host}: ${a.address}`, 400, 'EBADIP');
    }
  }
  return parsed;
}

/** Read a response body as UTF-8 text, aborting past `maxBytes`. */
async function readCapped(res, maxBytes, url) {
  if (!res.body) return res.text ? res.text() : '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FetchError(`Body exceeded ${maxBytes}B for ${url}`, 413, 'ETOOBIG');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * Fetch text with security guards, timeout, size cap and bounded retries.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.maxAttempts]
 * @param {number} [opts.maxRedirects]
 * @param {boolean} [opts.rejectRedirects] refuse ANY 3xx outright (throws a
 *   `FetchError` with the 3xx status and code `EREDIRECT`) without issuing a
 *   second request. `maxRedirects: 0` is likewise honored. The fixed
 *   search-provider endpoints ALWAYS behave this way, independently of opts,
 *   so a token-bearing provider request can never be followed anywhere.
 * @param {string} [opts.userAgent]
 * @param {object} [opts.headers]     extra request headers, merged over the defaults (opt-in).
 *   Secret-bearing headers (e.g. `x-api-key`) are sent ONLY while the hop's
 *   ORIGIN equals the ORIGINAL request origin: a cross-origin redirect — or an
 *   https→http downgrade on the same host — drops them (keeping the default
 *   UA/Accept), so a 3xx cannot leak credentials to a different origin or over
 *   plaintext. Same-origin hops keep them.
 * @param {object}  [opts.logger]     injected logger (optional)
 * @param {boolean} [opts.allowPrivate] escape hatch for trusted internal use (default false)
 * @param {string}  [opts.allowedHost] when set, every redirect hop must stay on this
 *   publisher host (www-insensitive) or the fetch fails — full-article collection uses it.
 * @returns {Promise<{status:number, headers:Headers, body:string}>}
 */
export async function fetchText(url, opts = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    rejectRedirects = false,
    userAgent = DEFAULT_UA,
    logger,
    allowPrivate = false,
    allowedHost,
    headers = {},
  } = opts;

  // Fixed providers never hop, enforced from the URL ALONE (before the attempt
  // loop and the gate) so ANY caller of the fixed provider endpoints — Brave,
  // NewsCatcher or a generic JSON source projected onto them — refuses a 3xx
  // with ZERO further requests, even if it omitted the options. They also never
  // retry below the gate: each attempt pays the serial provider gate. For a
  // fixed provider the redirect refusal ALWAYS wins over any hop budget.
  const paced = isPacedProvider(url);
  const noFollow = paced || rejectRedirects || maxRedirects <= 0;
  const attempts = paced ? 1 : maxAttempts;
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    // ONE gate slot covers the WHOLE attempt from the actual dispatch through
    // the response. It is admitted AFTER the SSRF/DNS guard but BEFORE the abort
    // controller is even created, so NO timeout timer is armed while we wait
    // behind another attempt: a 60–120s provider cooldown can never be mistaken
    // for a request timeout. The slot is ALWAYS released in the outer finally.
    let release = null;
    let controller = null;
    let timer = null;
    let timedOut = false;
    try {
      if (!allowPrivate) await assertFetchable(url);

      // Follow redirects manually, re-validating EVERY hop. `redirect: 'follow'`
      // would let a public host 302 us to an internal address (e.g. cloud
      // metadata) that the one-time pre-flight check never saw.
      //
      // The custom `headers` (which may carry a credential such as `x-api-key`)
      // are forwarded ONLY while the hop's full ORIGIN equals the ORIGINAL
      // request's origin (scheme+host+port — a hostname match alone would
      // forward the key across an https→http downgrade). A cross-origin
      // redirect receives the defaults only, so a 3xx cannot exfiltrate it.
      const origin = new URL(url).origin;
      let current = url;
      let res;
      for (let hop = 0; ; hop += 1) {
        if (allowedHost && new URL(current).hostname.toLowerCase().replace(/^www\./, '') !== allowedHost) {
          throw new FetchError('Article moved outside its publisher', 400, 'EBADHOST');
        }
        const sameOrigin = new URL(current).origin === origin;
        // Fixed providers: admit the ACTUAL dispatch here, AFTER DNS validation,
        // but BEFORE arming this request's abort timer.
        if (paced && !release) release = await acquireProviderGate();
        if (!controller) {
          controller = new AbortController();
          timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
        }
        res = await fetch(current, {
          ...(!allowPrivate && { dispatcher: publicDispatcher }),
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': userAgent,
            Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, application/json, */*',
            'Accept-Language': 'en',
            ...(sameOrigin ? headers : {}),
          },
        });

        const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
        if (!location) break;
        await res.body?.cancel?.();
        // Explicit refusal wins over any hop budget: never issue a second
        // request for this URL. The status is surfaced so callers (Brave) can
        // record it and the error carries no Location.
        if (noFollow) {
          throw new FetchError(`GET ${url} redirected (${res.status}); redirects refused`, res.status, 'EREDIRECT');
        }
        if (hop >= maxRedirects) {
          throw new FetchError(`GET ${url} exceeded ${maxRedirects} redirects`, 400, 'ETOOMANYREDIRECTS');
        }
        // Resolve against the current URL, then re-run the SSRF guard before
        // following, so no hop can point at a private/metadata address.
        const nextUrl = new URL(location, current);
        if (!allowPrivate) await assertFetchable(nextUrl);
        current = nextUrl.toString();
      }

      if (!res.ok) {
        const error = new FetchError(`GET ${url} → ${res.status}`, res.status);
        // A 429 raises the SHARED deadline NOW, while the provider gate is
        // still held, so the next admitted attempt (retry or next source)
        // waits for it. The error still carries Retry-After downstream.
        if (res.status === 429) observeRateLimit(res.headers);
        error.retryAfterMs = retryAfterMs(res.headers);
        throw error;
      }

      const declared = Number(res.headers.get('content-length') || 0);
      if (declared > maxBytes) {
        throw new FetchError(`Body too large (${declared}B) for ${url}`, 413, 'ETOOBIG');
      }
      const body = await readCapped(res, maxBytes, current);
      return { status: res.status, headers: res.headers, body };
    } catch (err) {
      lastErr = err;
      // An AbortError is only a TIMEOUT if OUR timer fired. Caller/external
      // aborts still run the finally (releasing the provider gate) but are not
      // reported as a 408.
      if (timedOut && err.name === 'AbortError') {
        lastErr = new FetchError(`GET ${url} timed out after ${timeoutMs}ms`, 408, 'ETIMEDOUT');
      }
      // A 429 reached OUTSIDE the response path still raises the shared deadline
      // while the slot is held (before release), so the next waiter sees it.
      if (lastErr.status === 429) {
        cooldownUntil = Math.max(cooldownUntil, nowMs() + Math.max(MIN_COOLDOWN_MS, lastErr.retryAfterMs || 0));
      }
      const transient =
        lastErr.status === 408 || lastErr.status === 429 || (lastErr.status >= 500 && lastErr.status < 600);
      if (attempt >= attempts || !transient) throw lastErr;
      const wait = Math.min(2000, 250 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 100);
      logger?.warn?.({ url, attempt, status: lastErr.status }, 'fetch retry');
      await sleep(wait);
    } finally {
      // Clear THIS attempt's timer and release the slot ONLY after the
      // response/429 observation, so a queued attempt cannot wake on a stale
      // deadline. Both happen on EVERY path (success, error, caller abort).
      if (timer) clearTimeout(timer);
      release?.();
    }
  }
  logger?.warn?.({ url, status: lastErr?.status, message: lastErr?.message }, 'fetch failed');
  throw lastErr;
}
export default { fetchText, assertFetchable, isBlockedAddress, FetchError };