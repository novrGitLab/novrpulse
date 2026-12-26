import crypto from 'node:crypto';
import net from 'node:net';

import { assertFetchable } from '@novr/ingest';
import config from '../../config/env.js';

/**
 * Pulse-side client for the stateless collector's frozen HMAC v1 API.
 *
 * This module is the CLIENT counterpart of `novr-collection/src/auth/hmac.js`.
 * It deliberately re-implements the canonical-string/signature algorithm rather
 * than importing the collector's code: Pulse depends on the *wire contract*,
 * not on the collector's module. A test (`novrpulseCollectionClient.test.mjs`)
 * imports the collector's pure `verifyRequest` and asserts byte-for-byte
 * agreement, so the two signers can never silently drift.
 *
 * Scheme (see docs/decisions/adr-0001-collector-hmac-auth.md):
 *   headers  X-Consumer-Id, X-Key-Id, X-Date, X-Nonce, X-Content-SHA256, X-Signature
 *   canonical METHOD \n PATH \n CANONICAL_QUERY \n X-Consumer-Id \n X-Key-Id \n
 *             X-Date \n X-Nonce \n X-Content-SHA256   (no trailing newline)
 *   X-Signature       base64url(HMAC-SHA256(secret, canonicalString))
 *   X-Content-SHA256  base64url(SHA-256(rawBody))  (empty-body hash for GET)
 *
 * Secrets are read from the environment by NAME at call time and are never
 * logged, returned or embedded in an error.
 */

/** The empty-body SHA-256, base64url. Used for GET requests with no body. */
export const EMPTY_BODY_SHA256 = crypto.createHash('sha256').update('').digest('base64url');

/** Largest cursor the collector accepts (signed 64-bit). */
export const MAX_SIGNED_BIGINT = 9223372036854775807n;

/** The collector's durable item projection. No other field may pass through. */
const DURABLE_ITEM_FIELDS = Object.freeze([
  'sourceCode', 'contentHash', 'externalId', 'title', 'summary', 'body',
  'contentStatus', 'url', 'canonicalUrl', 'publisherName', 'publishedAt',
  'observedAt', 'seq',
]);

function invalidResponse(message) {
  return new CollectionApiError(message, { code: 'INVALID_RESPONSE' });
}

/**
 * Validate and canonicalise a decimal item cursor.
 *
 * Accepts a nonnegative decimal string in signed 64-bit range, or an exact
 * nonnegative safe JS integer as an explicit legacy compatibility path. Unsafe
 * numbers, negatives, empty strings, exponents and malformed values are
 * rejected. `seq`/`nextCursor` stay decimal strings end-to-end.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeItemCursor(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw invalidResponse('Invalid item cursor');
    return String(value);
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw invalidResponse('Invalid item cursor');
  const parsed = BigInt(value);
  if (parsed > MAX_SIGNED_BIGINT) throw invalidResponse('Item cursor out of range');
  return parsed.toString();
}

/** Validate the page size used for /v1/items (1-200). */
function normalizeItemLimit(value) {
  if (!Number.isInteger(value) || value <= 0 || value > 200) {
    throw invalidResponse('Item page size must be an integer between 1 and 200');
  }
  return value;
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isNullableString(value) {
  return value === null || typeof value === 'string';
}

function isNullableDate(value) {
  return value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));
}

/**
 * Validate and explicitly project ONE durable item. Unknown fields are refused
 * so a collector response can never leak arbitrary raw/provider payloads.
 *
 * @param {unknown} item
 * @returns {object}
 */
export function projectCollectionItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalidResponse('Invalid durable item');
  if (Object.keys(item).some((key) => !DURABLE_ITEM_FIELDS.includes(key))) {
    throw invalidResponse('Unexpected durable item field');
  }
  const {
    sourceCode, contentHash, externalId, title, summary, body, contentStatus,
    url, canonicalUrl, publisherName, publishedAt, observedAt, seq,
  } = item;

  if (typeof sourceCode !== 'string' || !sourceCode) throw invalidResponse('Invalid item sourceCode');
  // The collector treats a supplied hash as an opaque, case-sensitive value;
  // preserve a valid one exactly and refuse a weak/malformed one rather than
  // regenerating evidence here.
  if (typeof contentHash !== 'string' || !/^[a-f0-9]{32,128}$/i.test(contentHash)) {
    throw invalidResponse('Invalid item contentHash');
  }
  if (typeof title !== 'string') throw invalidResponse('Invalid item title');
  if (!isNullableString(summary) || !isNullableString(body) || !isNullableString(contentStatus)) {
    throw invalidResponse('Invalid item text field');
  }
  if (!isNullableString(externalId) || !isNullableString(publisherName)) {
    throw invalidResponse('Invalid item metadata field');
  }
  if (typeof url !== 'string' || !isHttpUrl(url)) throw invalidResponse('Invalid item url');
  if (canonicalUrl !== null && (typeof canonicalUrl !== 'string' || !isHttpUrl(canonicalUrl))) {
    throw invalidResponse('Invalid item canonicalUrl');
  }
  if (!isNullableDate(publishedAt) || !isNullableDate(observedAt)) {
    throw invalidResponse('Invalid item date');
  }
  if (seq === null || seq === undefined) throw invalidResponse('Missing item seq');

  return {
    sourceCode,
    contentHash,
    externalId,
    title,
    summary,
    body,
    contentStatus,
    url,
    canonicalUrl,
    publisherName,
    publishedAt,
    observedAt,
    seq: normalizeItemCursor(seq),
  };
}

/**
 * Validate one complete `/v1/items` page: strictly increasing seq values above
 * the requested cursor, a canonical next cursor, and consistent completeness.
 *
 * @param {unknown} payload
 * @param {object} params
 * @param {unknown} params.after
 * @param {number} [params.limit=100]
 * @returns {{ items:object[], nextCursor:string, complete:boolean }}
 */
export function validateItemsPage(payload, { after, limit = 100 } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalidResponse('Invalid item page');
  if (!Array.isArray(payload.items)) throw invalidResponse('Invalid item page items');
  if (typeof payload.complete !== 'boolean') throw invalidResponse('Invalid item page completeness');

  const afterCursor = normalizeItemCursor(after);
  const pageSize = normalizeItemLimit(limit);
  if (payload.items.length > pageSize) throw invalidResponse('Item page exceeds requested size');
  if (payload.complete === false && payload.items.length < pageSize) {
    throw invalidResponse('Incomplete item page is shorter than the requested size');
  }

  const items = payload.items.map(projectCollectionItem);
  const afterValue = BigInt(afterCursor);
  let previous = afterValue;
  for (const item of items) {
    const value = BigInt(item.seq);
    if (value <= previous) throw invalidResponse('Item sequence is not strictly advancing');
    previous = value;
  }

  const nextCursor = normalizeItemCursor(payload.nextCursor);
  if (items.length > 0) {
    if (nextCursor !== items.at(-1).seq) throw invalidResponse('Item page nextCursor does not match the last item');
  } else {
    if (nextCursor !== afterCursor) throw invalidResponse('Empty item page did not preserve the cursor');
    if (payload.complete !== true) throw invalidResponse('Empty item page cannot be incomplete');
  }

  return { items, nextCursor, complete: payload.complete };
}

/** Error carrying the collector's `{ error: { code, message } }` envelope. */
export class CollectionApiError extends Error {
  /**
   * @param {string} message
   * @param {object} [opts]
   * @param {number} [opts.status]  HTTP status
   * @param {string} [opts.code]    machine code from the error envelope
   * @param {unknown} [opts.raw]    parsed response body (for diagnostics; no secrets)
   */
  constructor(message, { status, code, raw } = {}) {
    super(message);
    this.name = 'CollectionApiError';
    this.status = status;
    this.code = code;
    this.raw = raw;
  }
}

/** Error for a local/transport failure before a response was parsed. */
export class CollectionTransportError extends Error {
  constructor(message, { cause, configError = false } = {}) {
    super(message);
    this.name = 'CollectionTransportError';
    this.cause = cause;
    this.configError = configError;
  }
}

/**
 * Percent-decode a query component, never throwing on malformed input.
 * @param {string} value
 * @returns {string}
 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Build the canonical query string: percent-decoded then re-encoded with
 * `encodeURIComponent`, sorted by key then value, `&`-joined.
 *
 * A literal `+` is preserved (NOT treated as a space) — callers MUST send
 * spaces as `%20`. This matches `novr-collection/src/auth/hmac.js` exactly.
 *
 * @param {string} [rawQuery] the raw query string (with or without leading '?')
 * @returns {string}
 */
export function canonicalQuery(rawQuery) {
  if (!rawQuery) return '';
  const query = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (query === '') return '';

  const params = [];
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const idx = pair.indexOf('=');
    const rawKey = idx === -1 ? pair : pair.slice(0, idx);
    const rawValue = idx === -1 ? '' : pair.slice(idx + 1);
    params.push([encodeURIComponent(safeDecode(rawKey)), encodeURIComponent(safeDecode(rawValue))]);
  }

  params.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return params.map(([k, v]) => `${k}=${v}`).join('&');
}

/**
 * Build the canonical string that is signed. Order and separators are frozen.
 *
 * @param {object} parts
 * @param {string} parts.method
 * @param {string} parts.path       pathname only, e.g. '/v1/runs/abc'
 * @param {string} [parts.query]    raw query string
 * @param {string} parts.consumerId
 * @param {string} parts.keyId
 * @param {string} parts.date
 * @param {string} parts.nonce
 * @param {string} parts.contentSha256
 * @returns {string}
 */
export function buildCanonicalString({ method, path, query = '', consumerId, keyId, date, nonce, contentSha256 }) {
  return [
    String(method).toUpperCase(),
    path,
    canonicalQuery(query),
    consumerId,
    keyId,
    date,
    nonce,
    contentSha256,
  ].join('\n');
}

/**
 * base64url(SHA-256(body)). Accepts a Buffer or string.
 * @param {Buffer|string} body
 * @returns {string}
 */
export function contentHash(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '', 'utf8');
  return crypto.createHash('sha256').update(buf).digest('base64url');
}

/**
 * base64url HMAC-SHA256 over the canonical string.
 * @param {string} secret
 * @param {string} canonicalString
 * @returns {string}
 */
export function computeSignature(secret, canonicalString) {
  return crypto.createHmac('sha256', secret).update(canonicalString, 'utf8').digest('base64url');
}

/**
 * Build the signed headers for one request.
 *
 * @param {object} params
 * @param {string} params.method
 * @param {string} params.path
 * @param {string} [params.query]
 * @param {Buffer|string} [params.body]   raw body (empty for GET)
 * @param {object} params.credentials     `{ consumerId, keyId, secret }`
 * @param {number} [params.nowMs]         signing clock (tests inject a fixed one)
 * @returns {Record<string,string>} the six contract headers
 */
export function signRequest({ method, path, query = '', body = '', credentials, nowMs = Date.now() }) {
  const { consumerId, keyId, secret } = credentials;
  if (!secret) throw new CollectionTransportError('collection secret is not configured', { configError: true });

  const date = new Date(nowMs).toISOString();
  const nonce = crypto.randomBytes(16).toString('base64url');
  const bodyHash = contentHash(body);
  const canonical = buildCanonicalString({ method, path, query, consumerId, keyId, date, nonce, contentSha256: bodyHash });
  const signature = computeSignature(secret, canonical);

  return {
    'X-Consumer-Id': consumerId,
    'X-Key-Id': keyId,
    'X-Date': date,
    'X-Nonce': nonce,
    'X-Content-SHA256': bodyHash,
    'X-Signature': signature,
  };


}

/** Translate application-owned source configuration into Pulse's storage contract. */
export function mapCollectionSource(source) {
  if (!source || typeof source.sourceCode !== 'string' || source.id !== source.sourceCode ||
      (typeof source.endpointUrl !== 'string' && !(source.enabled === false && source.endpointUrl === null)) || typeof source.name !== 'string')
    throw new CollectionApiError('Invalid collector source', { code: 'INVALID_RESPONSE' });
  const metadata = source.metadata ?? {};
  const types = { 'rss-v1': 'rss', 'wordpress-v1': 'wp-rest', 'json-api-v1': 'json' };
  return {
    id: source.sourceCode, name: source.name, enabled: source.enabled === true,
    feedUrl: source.endpointUrl, url: metadata.url || source.endpointUrl,
    type: types[source.adapterKey] || 'unsupported', parser: types[source.adapterKey] || 'unsupported',
    adapterKey: source.adapterKey, config: source.config ?? {}, metadata,
    credentialId: source.credentialId ?? null, request: source.request ?? { method: 'GET', query: {} },
    region: metadata.region ?? 'GLOBAL', tier: metadata.tier,
    functions: Array.isArray(metadata.functions) ? metadata.functions : [],
    licence: metadata.licence ?? 'unknown', paywall: metadata.paywall === true,
    hasRss: source.adapterKey === 'rss-v1', status: metadata.status,
  };
}

/** True only for a strictly loopback host — the scoped opt-in for a local collector. */
function isLoopbackUrl(url) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1') return true;
  const v = net.isIP(host);
  if (v === 4) return host.split('.')[0] === '127';
  if (v === 6) return host.startsWith('::ffff:') && host.slice(7).split('.')[0] === '127';
  return false;
}

/**
 * Resolve the collector credentials from env by NAME. The secret value is never
 * logged, returned in errors or exposed outside this module.
 *
 * @param {object} [cfg] config override (defaults to `config.novrpulse.collection`)
 * @returns {{ consumerId:string, keyId:string, secret:string }}
 */
export function resolveCredentials(cfg = config.novrpulse?.collection) {
  if (!cfg) throw new CollectionTransportError('novrpulse.collection is not configured', { configError: true });
  const mode = cfg.authMode ?? 'hmac';
  if (!['hmac', 'api_key'].includes(mode)) throw new CollectionTransportError('Invalid collector authentication mode', { configError: true });
  const secret = process.env[mode === 'api_key' ? (cfg.apiKeyEnv ?? 'NP_COLLECTION_API_KEY') : cfg.apiKey] ?? '';
  return { consumerId: cfg.consumerId, keyId: cfg.keyId, secret };
}

/**
 * Create the collector client bound to a config block.
 *
 * @param {object} [cfg] `config.novrpulse.collection`
 * @param {object} [deps]
 * @param {typeof fetch} [deps.fetchImpl]  HTTP layer (tests inject a stub)
 * @param {() => number} [deps.now]        signing clock (tests inject a fixed one)
 * @param {object} [deps.logger]
 * @returns {{ startRun:Function, getRun:Function, getRunItems:Function }}
 */
export function createCollectionClient(cfg = config.novrpulse?.collection, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger;
  // Worker-only knobs. Defaults preserve the existing client exactly: GETs may
  // retry twice and Retry-After is capped at 30 seconds. A worker sets
  // `retry:false` and a tick AbortSignal so it owns the retry/cooldown policy.
  const retryEnabled = deps.retry !== false;
  const maxRetries = Number.isInteger(deps.maxRetries) ? Math.max(0, deps.maxRetries) : 2;
  const budgetMs = Number.isFinite(deps.budgetMs) && deps.budgetMs > 0 ? deps.budgetMs : null;
  // Legacy default caps Retry-After at 30s. A worker (retry:false) owns the
  // cooldown, so the server's absolute Retry-After is preserved verbatim and the
  // worker defers rather than retrying early.
  const retryAfterMaxMs = deps.retry === false
    ? Infinity
    : (Number.isFinite(deps.retryAfterMaxMs) ? deps.retryAfterMaxMs : 30_000);
  const clientSignal = deps.signal;

  if (!cfg) throw new CollectionTransportError('novrpulse.collection is not configured', { configError: true });
  // Trust boundary: the base URL is operator-configured but is still validated
  // (scheme + SSRF guard) because it decides where the signing headers go. The
  // collector is normally a private service, so loopback is permitted here.
  const base = cfg.baseUrl;
  let parsedBase;
  try {
    parsedBase = new URL(base);
  } catch {
    throw new CollectionTransportError(`Invalid collection baseUrl`, { configError: true });
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new CollectionTransportError('collection baseUrl must be http(s)', { configError: true });
  }
  // A non-loopback base must also not resolve to a private/metadata address.
  // That check is async (DNS), so it is performed per request in `send` — a
  // loopback base (the common local/private-service case) is exempted there.

  /**
   * One signed request. Resolves the path against the configured base, signs it,
   * sends it, and translates the error envelope into a typed error.
   *
   * @param {string} method
   * @param {string} pathname   e.g. '/v1/collections'
   * @param {object} [opts]
   * @param {Record<string,string|number|undefined>} [opts.query]
   * @param {unknown} [opts.body]
   * @returns {Promise<object>} the parsed JSON body
   */
  async function send(method, pathname, options = {}) {
    const startedAt = Date.now();
    const signal = options.signal ?? clientSignal;
    const attemptsAllowed = retryEnabled ? maxRetries : 0;
    for (let attempt = 0; ; attempt += 1) {
      try { return await sendOnce(method, pathname, options); }
      catch (error) {
        if (signal?.aborted) {
          error.aborted = true;
          throw error;
        }
        const retryable = (error instanceof CollectionTransportError && !error.configError) || error.status === 429 || error.status >= 500;
        if (method !== 'GET' || !retryable || attempt >= attemptsAllowed) throw error;
        const delay = error.retryAfterMs ?? 500 * (2 ** attempt);
        if (budgetMs !== null && Date.now() - startedAt + delay >= budgetMs) throw error;
        try {
          await sleepWithSignal(delay, signal);
        } catch (sleepError) {
          sleepError.aborted = true;
          throw sleepError;
        }
      }
    }
  }
  async function sendOnce(method, pathname, { query, body, signal: callSignal } = {}) {
    const startedAt = Date.now();
    const url = new URL(pathname, base);
    const bodyText = body === undefined ? '' : JSON.stringify(body);
    // Sign the query exactly as it is sent on the wire: `rawQuery` is set as the
    // URL's search AND passed to the signer, so the two can never disagree.
    const rawQuery = buildRawQuery(query);
    url.search = rawQuery;
    const path = url.pathname;

    const credentials = resolveCredentials(cfg);
    if (!credentials.secret) {
      throw new CollectionTransportError(`collection secret env ${cfg.apiKey} is not set`, { configError: true });
    }

    const headers = (cfg.authMode ?? 'hmac') === 'api_key' ? {
      'X-Entity-Code': credentials.consumerId, 'X-Key-Id': credentials.keyId, 'X-Api-Key': credentials.secret,
    } : signRequest({
      method,
      path,
      query: rawQuery,
      body: method === 'GET' ? '' : bodyText,
      credentials,
      nowMs: now(),
    });

    try {
      // The base URL is OPERATOR-configured (NP_COLLECTION_BASE_URL), not user
      // input. Loopback is always allowed. A private/internal address (e.g. a
      // sibling Docker container) is allowed ONLY when the operator explicitly
      // opts in via NP_COLLECTION_ALLOW_INTERNAL_BASE_URL=true; otherwise the
      // SSRF guard applies. This never relaxes guards for request-derived URLs.
      const allowInternal = cfg.allowInternalBaseUrl === true;
      if (!isLoopbackUrl(base) && !allowInternal) await assertFetchable(base);
    } catch (err) {
      throw new CollectionTransportError(`Unsafe collection baseUrl: ${err.message}`, { cause: err, configError: true });
    }

    const externalSignal = callSignal ?? clientSignal;
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
    // Cancelled before anything was sent: fail without calling fetch at all.
    if (externalSignal?.aborted) {
      logger?.warn?.({ method, path, status: 'aborted' }, 'collection request aborted');
      const error = new CollectionTransportError(`collection ${method} ${path} aborted`);
      error.aborted = true;
      throw error;
    }
    const remainingBudget = budgetMs === null ? null : Math.max(0, budgetMs - (Date.now() - startedAt));
    const timeoutMs = remainingBudget === null ? cfg.timeoutMs : Math.min(cfg.timeoutMs, remainingBudget);
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    let res;
    try {
      res = await fetchImpl(url.toString(), {
        method,
        headers: { ...headers, ...(bodyText ? { 'Content-Type': 'application/json' } : {}) },
        body: bodyText || undefined,
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (err) {
      if (externalSignal?.aborted) {
        logger?.warn?.({ method, path, status: 'aborted' }, 'collection request aborted');
        const error = new CollectionTransportError(`collection ${method} ${path} aborted`, { cause: err });
        error.aborted = true;
        throw error;
      }
      const aborted = err?.name === 'AbortError';
      logger?.warn?.({ method, path, status: aborted ? 'timeout' : 'error' }, 'collection request failed');
      throw new CollectionTransportError(
        aborted ? `collection ${method} ${path} timed out after ${timeoutMs}ms` : `collection ${method} ${path} failed: ${err.message}`,
        { cause: err },
      );
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.('abort', forwardAbort);
    }

    const parsed = await safeJson(res);
    if (!res.ok) {
      const code = parsed?.error?.code ?? `HTTP_${res.status}`;
      const sensitiveOperation = pathname.startsWith('/v1/provider-credentials');
      const message = sensitiveOperation ? 'Collector provider credential request failed' :
        parsed?.error?.message ?? `collection ${method} ${path} → ${res.status}`;
      // Never surface a secret/signature: `parsed` is the server's error envelope.
      const error = new CollectionApiError(message, { status: res.status, code });
      const retryAfter = res.headers?.get?.('retry-after');
      if (retryAfter) {
        const milliseconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(milliseconds)) error.retryAfterMs = Math.max(0, Math.min(milliseconds, retryAfterMaxMs));
      }
      throw error;
    }
    if (res.status !== 204 && !parsed) throw new CollectionApiError('Invalid collector JSON response', { code: 'INVALID_RESPONSE' });
    return parsed ?? {};
  }

  return {
    async listProviderCredentials() {
      return (await listPages('/v1/provider-credentials', 'credentials')).map(providerCredentialMetadata);
    },
    async getProviderCredential(id) {
      const out = await send('GET', `/v1/provider-credentials/${encodeURIComponent(id)}`);
      return { credential: providerCredentialMetadata(out.credential) };
    },
    async createProviderCredential(credential) {
      const out = await send('POST', '/v1/provider-credentials', { body: credential });
      return { credential: providerCredentialMetadata(out.credential) };
    },
    async updateProviderCredential(id, changes) {
      const out = await send('PATCH', `/v1/provider-credentials/${encodeURIComponent(id)}`, { body: changes });
      return { credential: providerCredentialMetadata(out.credential) };
    },
    async listSources(options = {}) {
      return listPages('/v1/sources', 'sources', options);
    },
    async listLicences() {
      return listPages('/v1/licences', 'licences');
    },
    async getAdapters() { return send('GET', '/v1/adapters'); },
    /**
     * POST /v1/sources/probe - source auto-detect (scope sources:write).
     * The probe never saves anything; it returns the verdict, a ready-to-save
     * draft (when saveable), draftValid/draftError, and a per-attempt trace.
     * The response is passed through as-is by the Pulse proxy route.
     * @param {object} probe
     * @param {string} probe.url         pasted URL (scheme optional)
     * @param {string} [probe.name]      caller-supplied name hint for the draft
     * @param {string} [probe.sourceCode] caller-supplied sourceCode hint
     * @returns {Promise<object>} the collector probe envelope
     */
    async probeSource(probe) { return send('POST', '/v1/sources/probe', { body: probe }); },
    async getSource(id) { return send('GET', `/v1/sources/${encodeURIComponent(id)}`); },
    async createSource(source) { return send('POST', '/v1/sources', { body: source }); },
    async updateSource(id, changes) { return send('PATCH', `/v1/sources/${encodeURIComponent(id)}`, { body: changes }); },
    async deleteSource(id) { return send('DELETE', '/v1/sources/'+encodeURIComponent(id)); },
    async deleteRun(id) { return send('DELETE', `/v1/runs/${encodeURIComponent(id)}`); },
    /**
     * POST /v1/collections — start a collection run (scope runs:create).
     * @param {object} [params]
     * @param {string[]} [params.sourceIds]
     * @param {number} [params.maxAgeDays]
     * @returns {Promise<{ runId:string, status:string }>}
     */
    async startRun({ sourceIds, maxAgeDays } = {}) {
      const body = { fullText: true };
      if (sourceIds !== undefined) body.sourceIds = sourceIds;
      if (maxAgeDays !== undefined) body.maxAgeDays = maxAgeDays;
      const out = await send('POST', '/v1/collections', { body });
      if (typeof out.runId !== 'string' || !out.runId)
        throw new CollectionApiError('Collector start response has no run ID; reconcile before starting again', { code: 'AMBIGUOUS_START' });
      return { runId: out.runId, status: out.status };
    },

    /**
     * GET /v1/runs/:runId — run status envelope (scope runs:read).
     * @param {string} runId
     * @returns {Promise<object>}
     */
    async getRun(runId) {
      return send('GET', `/v1/runs/${encodeURIComponent(runId)}`);
    },

    /**
     * GET /v1/runs/:runId/items — one page of items (scope runs:read).
     * @param {string} runId
     * @param {string|null} [cursor]
     * @param {number} [limit]
     * @returns {Promise<{ items:Array<object>, nextCursor:string|null, complete:boolean }>}
     */
    async getRunItems(runId, cursor = null, limit) {
      const query = {};
      if (cursor) query.cursor = cursor;
      if (limit !== undefined) query.limit = limit;
      return send('GET', `/v1/runs/${encodeURIComponent(runId)}/items`, { query });
    },

    /**
     * GET /v1/items — one durable page after a decimal cursor (scope runs:read).
     * The response is explicitly validated and projected before it leaves this
     * client; arbitrary collector/raw fields are never returned.
     *
     * @param {string|number} [after='0']
     * @param {number} [limit=100]
     * @returns {Promise<{ items:Array<object>, nextCursor:string, complete:boolean }>}
     */
    async getItems(after = '0', limit = 100, options = {}) {
      const cursor = normalizeItemCursor(after);
      const pageSize = normalizeItemLimit(limit);
      const out = await send('GET', '/v1/items', { query: { after: cursor, limit: pageSize }, signal: options.signal });
      return validateItemsPage(out, { after: cursor, limit: pageSize });
    },
  };
  async function listPages(path, key, options = {}) {
    const rows = [];
    let offset = 0;
    for (let page = 0; page < 1000; page += 1) {
      const result = await send('GET', path, { query: { limit: 100, offset }, signal: options.signal });
      if (!Array.isArray(result[key])) throw new CollectionApiError('Invalid collector source listing', { code: 'INVALID_RESPONSE' });
      rows.push(...result[key]);
      if (result.nextOffset === null) return rows;
      if (!Number.isInteger(result.nextOffset) || result.nextOffset <= offset)
        throw new CollectionApiError('Invalid collector source pagination', { code: 'INVALID_RESPONSE' });
      offset = result.nextOffset;
    }
    throw new CollectionApiError('Collector source pagination limit exceeded', { code: 'PAGE_LIMIT' });
  }
}

/** Explicit projection prevents stored secrets or ciphertext reaching callers. */
export function providerCredentialMetadata(credential) {
  if (!credential || typeof credential.id !== 'string')
    throw new CollectionApiError('Invalid provider credential response', { code: 'INVALID_RESPONSE' });
  const fields = ['id', 'name', 'authType', 'headerName', 'allowedOrigin', 'enabled', 'version', 'secretConfigured', 'createdAt', 'updatedAt'];
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(credential, key)).map((key) => [key, credential[key]]));
}

/**
 * Turn a query object into the raw query string that will be sent AND signed.
 * Values are stringified; spaces are encoded as `%20` (never `+`) so the
 * canonical form (percent-decode then encodeURIComponent) round-trips.
 *
 * @param {Record<string,string|number|undefined>} [query]
 * @returns {string}
 */
function buildRawQuery(query) {
  if (!query) return '';
  const parts = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join('&');
}

/**
 * Abortable sleep used between bounded retries. Always clears its timer and
 * removes its abort listener, so no timer or listener is leaked.
 *
 * @param {number} delayMs
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepWithSignal(delayMs, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      const error = new Error('sleep aborted');
      error.name = 'AbortError';
      error.aborted = true;
      reject(error);
    };
    if (signal?.aborted) {
      const error = new Error('sleep aborted');
      error.name = 'AbortError';
      error.aborted = true;
      reject(error);
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, delayMs));
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/** Parse a response body as JSON without throwing on an empty/invalid body. */
async function safeJson(res) {
  try {
    const text = await res.text();
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export default { createCollectionClient, signRequest, buildCanonicalString, canonicalQuery, contentHash, computeSignature, resolveCredentials, EMPTY_BODY_SHA256, CollectionApiError, CollectionTransportError };
