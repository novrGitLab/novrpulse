import fs from 'node:fs';

/**
 * FROZEN shared contract for the 48h OFF-BY-DEFAULT minute-pilot.
 *
 * This module is deliberately PURE (no timers, network, database or provider
 * imports). It validates one operator-supplied JSON manifest and the collector's
 * authenticated source inventory. The worker, the manual CLI and the legacy
 * collection guard all consume the same contract from here.
 */

export const PILOT_SCHEMA_VERSION = 1;

/** The pilot is a 60-second scheduler; missed ticks are skipped, not replayed. */
export const PILOT_TICK_SECONDS = 60;
export const PILOT_CURSOR_POLL_SECONDS = 60;

/** Exactly five pinned RSS sources participate. Missing one blocks start. */
export const PILOT_SOURCE_COUNT = 5;
export const PILOT_PAGE_SIZE = 100;
/** One tick may commit at most two whole pages. */
export const PILOT_MAX_PAGES = 2;
export const PILOT_MAX_STALE_RETRIES = 1;
export const PILOT_MAX_DURATION_MS = 48 * 60 * 60 * 1000;

/** Allowed polling interval -> exact daily attempt cap. */
export const PILOT_INTERVAL_CAPS = Object.freeze({ 600: 144, 900: 96 });

export const PILOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const PILOT_ENTITY_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

const ROOT_KEYS = Object.freeze([
  'schemaVersion',
  'pilotId',
  'collectorDeploymentId',
  'entityCodes',
  'startsAt',
  'expiresAt',
  'publishedNotBefore',
  'schedulerTickSeconds',
  'cursorPollSeconds',
  'sources',
]);
const SOURCE_KEYS = Object.freeze([
  'entityCode',
  'sourceCode',
  'endpointUrl',
  'intervalSeconds',
  'dailyAttemptCap',
]);
const STRICT_UTC_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;

/** A sanitized policy error. Callers may expose `code`, never the raw message. */
export function pilotPolicyError(message, code = 'PILOT_MANIFEST_INVALID', props = {}) {
  const error = new Error(message);
  error.name = 'CollectionPilotPolicyError';
  error.code = code;
  Object.assign(error, props);
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertPlainObject(value, context) {
  if (!isPlainObject(value)) {
    throw pilotPolicyError(`${context} must be a JSON object`, 'PILOT_MANIFEST_INVALID');
  }
}

function assertKnownKeys(object, allowed, context) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      throw pilotPolicyError(`${context} contains an unknown field: ${key}`, 'PILOT_UNKNOWN_FIELD', { field: key });
    }
  }
}

/**
 * Parse a STRICT UTC ISO timestamp that ends in `Z`. Offsets (`+00:00`),
 * lowercase `z`, epoch numbers and impossible dates are rejected.
 *
 * @param {unknown} value
 * @param {string} field
 * @returns {number} epoch milliseconds
 */
export function parseStrictUtcIso(value, field = 'timestamp') {
  if (typeof value !== 'string') {
    throw pilotPolicyError(`${field} must be a UTC ISO string ending in Z`, 'PILOT_TIMESTAMP_INVALID', { field });
  }
  const match = STRICT_UTC_ISO.exec(value);
  if (!match) {
    throw pilotPolicyError(`${field} must be a UTC ISO string ending in Z`, 'PILOT_TIMESTAMP_INVALID', { field });
  }
  const [, y, mo, d, h, mi, s, fraction] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  const millis = fraction ? Number(fraction) : 0;
  const epoch = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const date = new Date(epoch);
  if (
    !Number.isFinite(epoch) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millis
  ) {
    throw pilotPolicyError(`${field} is not a valid UTC timestamp`, 'PILOT_TIMESTAMP_INVALID', { field });
  }
  return epoch;
}

function parseHttpsEndpoint(value, field) {
  if (typeof value !== 'string' || !value) {
    throw pilotPolicyError(`${field} must be an https URL`, 'PILOT_URL_INVALID', { field });
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw pilotPolicyError(`${field} must be a valid https URL`, 'PILOT_URL_INVALID', { field });
  }
  if (url.protocol !== 'https:') {
    throw pilotPolicyError(`${field} must use https`, 'PILOT_URL_NOT_HTTPS', { field });
  }
  if (url.username || url.password) {
    throw pilotPolicyError(`${field} must not contain userinfo`, 'PILOT_URL_USERINFO', { field });
  }
  if (url.hash) {
    throw pilotPolicyError(`${field} must not contain a fragment`, 'PILOT_URL_FRAGMENT', { field });
  }
  if (!url.hostname) {
    throw pilotPolicyError(`${field} must have a host`, 'PILOT_URL_INVALID', { field });
  }
  return url;
}

function normalizeHostname(url) {
  return url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

/**
 * Validate and normalize one pilot manifest. Unknown fields are refused at every
 * level, so the operator cannot smuggle provider/editorial knobs into the frozen
 * contract.
 *
 * @param {unknown} input
 * @returns {object} a normalized, frozen manifest
 */
export function validatePilotManifest(input) {
  assertPlainObject(input, 'pilot manifest');
  assertKnownKeys(input, ROOT_KEYS, 'pilot manifest');

  if (input.schemaVersion !== PILOT_SCHEMA_VERSION) {
    throw pilotPolicyError('schemaVersion must be 1', 'PILOT_SCHEMA_VERSION_INVALID');
  }
  if (typeof input.pilotId !== 'string' || !PILOT_ID_PATTERN.test(input.pilotId)) {
    throw pilotPolicyError('pilotId is invalid', 'PILOT_ID_INVALID', { field: 'pilotId' });
  }
  if (typeof input.collectorDeploymentId !== 'string' || !PILOT_ID_PATTERN.test(input.collectorDeploymentId)) {
    throw pilotPolicyError('collectorDeploymentId is invalid', 'PILOT_ID_INVALID', { field: 'collectorDeploymentId' });
  }

  if (!Array.isArray(input.entityCodes) || input.entityCodes.length !== 1) {
    throw pilotPolicyError('entityCodes must contain exactly one authenticated entity code', 'PILOT_ENTITY_CODES_INVALID');
  }
  const entityCode = input.entityCodes[0];
  if (typeof entityCode !== 'string' || !PILOT_ENTITY_CODE_PATTERN.test(entityCode)) {
    throw pilotPolicyError('entityCodes[0] is invalid', 'PILOT_ENTITY_CODE_INVALID');
  }

  const startsAtMs = parseStrictUtcIso(input.startsAt, 'startsAt');
  const expiresAtMs = parseStrictUtcIso(input.expiresAt, 'expiresAt');
  const publishedNotBeforeMs = parseStrictUtcIso(input.publishedNotBefore, 'publishedNotBefore');
  if (publishedNotBeforeMs !== startsAtMs) {
    throw pilotPolicyError('publishedNotBefore must equal startsAt', 'PILOT_PUBLISHED_NOT_BEFORE_INVALID');
  }
  const duration = expiresAtMs - startsAtMs;
  if (!(duration > 0) || duration > PILOT_MAX_DURATION_MS) {
    throw pilotPolicyError('pilot duration must be positive and at most 48 hours', 'PILOT_DURATION_INVALID');
  }

  if (input.schedulerTickSeconds !== PILOT_TICK_SECONDS) {
    throw pilotPolicyError('schedulerTickSeconds must be 60', 'PILOT_SCHEDULER_TICK_INVALID');
  }
  if (input.cursorPollSeconds !== PILOT_CURSOR_POLL_SECONDS) {
    throw pilotPolicyError('cursorPollSeconds must be 60', 'PILOT_CURSOR_POLL_INVALID');
  }

  if (!Array.isArray(input.sources) || input.sources.length !== PILOT_SOURCE_COUNT) {
    throw pilotPolicyError(`sources must contain exactly ${PILOT_SOURCE_COUNT} entries`, 'PILOT_SOURCES_COUNT_INVALID');
  }

  const seenPairs = new Set();
  const seenHosts = new Set();
  const sources = input.sources.map((source, index) => {
    assertPlainObject(source, `sources[${index}]`);
    assertKnownKeys(source, SOURCE_KEYS, `sources[${index}]`);

    if (typeof source.entityCode !== 'string' || source.entityCode !== entityCode) {
      throw pilotPolicyError(`sources[${index}].entityCode must match entityCodes[0]`, 'PILOT_SOURCE_ENTITY_INVALID');
    }
    if (typeof source.sourceCode !== 'string' || !PILOT_ID_PATTERN.test(source.sourceCode)) {
      throw pilotPolicyError(`sources[${index}].sourceCode is invalid`, 'PILOT_SOURCE_CODE_INVALID');
    }
    if (!Number.isInteger(source.intervalSeconds) || !Object.hasOwn(PILOT_INTERVAL_CAPS, source.intervalSeconds)) {
      throw pilotPolicyError(`sources[${index}].intervalSeconds must be 600 or 900`, 'PILOT_INTERVAL_INVALID');
    }
    const expectedCap = PILOT_INTERVAL_CAPS[source.intervalSeconds];
    if (source.dailyAttemptCap !== expectedCap) {
      throw pilotPolicyError(
        `sources[${index}].dailyAttemptCap must be ${expectedCap} for ${source.intervalSeconds}s`,
        'PILOT_ATTEMPT_CAP_INVALID',
      );
    }

    const endpoint = parseHttpsEndpoint(source.endpointUrl, `sources[${index}].endpointUrl`);
    const host = normalizeHostname(endpoint);
    if (seenHosts.has(host)) {
      throw pilotPolicyError('pilot sources must not share a normalized host', 'PILOT_DUPLICATE_HOST', { host });
    }
    seenHosts.add(host);

    const pair = `${source.entityCode}\u0000${source.sourceCode}`;
    if (seenPairs.has(pair)) {
      throw pilotPolicyError('pilot sources must not contain duplicate entity/source pairs', 'PILOT_DUPLICATE_SOURCE');
    }
    seenPairs.add(pair);

    return Object.freeze({
      entityCode: source.entityCode,
      sourceCode: source.sourceCode,
      endpointUrl: source.endpointUrl,
      intervalSeconds: source.intervalSeconds,
      dailyAttemptCap: source.dailyAttemptCap,
    });
  });

  return Object.freeze({
    schemaVersion: PILOT_SCHEMA_VERSION,
    pilotId: input.pilotId,
    collectorDeploymentId: input.collectorDeploymentId,
    entityCodes: Object.freeze([entityCode]),
    startsAt: input.startsAt,
    expiresAt: input.expiresAt,
    publishedNotBefore: input.publishedNotBefore,
    schedulerTickSeconds: PILOT_TICK_SECONDS,
    cursorPollSeconds: PILOT_CURSOR_POLL_SECONDS,
    sources: Object.freeze(sources),
    // Derived, non-serialized conveniences used by the runtime.
    startsAtMs,
    expiresAtMs,
    publishedNotBeforeMs,
  });
}

/** Parse manifest JSON without accepting comments/trailing text. */
export function parsePilotManifestJson(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw pilotPolicyError('pilot manifest is empty', 'PILOT_MANIFEST_EMPTY');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw pilotPolicyError('pilot manifest is not valid JSON', 'PILOT_MANIFEST_JSON_INVALID');
  }
  return validatePilotManifest(parsed);
}

/**
 * Read and validate the operator manifest. This is the only I/O in this module;
 * validation itself stays pure and deterministic.
 *
 * @param {object} opts
 * @param {string} opts.path
 * @param {Function} [opts.readFile] injectable fs.readFileSync-compatible
 * @returns {object}
 */
export function readPilotManifest({ path, readFile = fs.readFileSync } = {}) {
  if (typeof path !== 'string' || !path.trim()) {
    throw pilotPolicyError('NP_COLLECTION_PILOT_CONFIG_PATH is not set', 'PILOT_CONFIG_PATH_MISSING');
  }
  let text;
  try {
    text = readFile(path, 'utf8');
  } catch {
    throw pilotPolicyError('pilot manifest could not be read', 'PILOT_CONFIG_UNREADABLE');
  }
  return parsePilotManifestJson(text);
}

/** True when the manifest selects the runtime's entity/deployment identity. */
export function assertPilotRuntimeIdentity(manifest, { entityCode, deploymentId } = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw pilotPolicyError('pilot manifest is not loaded', 'PILOT_MANIFEST_INVALID');
  }
  if (typeof deploymentId !== 'string' || deploymentId !== manifest.collectorDeploymentId) {
    throw pilotPolicyError('Runtime deployment id does not match the pilot manifest', 'PILOT_IDENTITY_MISMATCH', {
      field: 'collectorDeploymentId',
    });
  }
  if (typeof entityCode !== 'string' || !manifest.entityCodes.includes(entityCode)) {
    throw pilotPolicyError('Runtime entity code is not selected by the pilot manifest', 'PILOT_IDENTITY_MISMATCH', {
      field: 'entityCodes',
    });
  }
  return { entityCode, deploymentId };
}

/**
 * Check the pilot window. `startsAt` is inclusive; `expiresAt` is exclusive, so
 * after expiry there is no legacy fallback.
 *
 * @param {object} manifest
 * @param {number} [nowMs]
 * @returns {{ startsAtMs:number, expiresAtMs:number, remainingMs:number }}
 */
export function assertPilotWindow(manifest, nowMs = Date.now()) {
  if (!manifest || typeof manifest !== 'object') {
    throw pilotPolicyError('pilot manifest is not loaded', 'PILOT_MANIFEST_INVALID');
  }
  if (!Number.isFinite(nowMs)) {
    throw pilotPolicyError('pilot clock is invalid', 'PILOT_CLOCK_INVALID');
  }
  if (!Number.isFinite(manifest.startsAtMs) || !Number.isFinite(manifest.expiresAtMs)) {
    throw pilotPolicyError('pilot manifest window is not normalized', 'PILOT_MANIFEST_INVALID');
  }
  if (nowMs < manifest.startsAtMs) {
    throw pilotPolicyError('Pilot has not started', 'PILOT_NOT_STARTED');
  }
  if (nowMs >= manifest.expiresAtMs) {
    throw pilotPolicyError('Pilot has expired', 'PILOT_EXPIRED');
  }
  return {
    startsAtMs: manifest.startsAtMs,
    expiresAtMs: manifest.expiresAtMs,
    remainingMs: manifest.expiresAtMs - nowMs,
  };
}

export function isPilotWindowActive(manifest, nowMs = Date.now()) {
  if (!manifest || !Number.isFinite(nowMs)) return false;
  return nowMs >= manifest.startsAtMs && nowMs < manifest.expiresAtMs;
}

/** Exact source codes selected by the manifest (never prefix-matched). */
export function pilotSourceCodes(manifest) {
  if (!manifest || !Array.isArray(manifest.sources)) {
    throw pilotPolicyError('pilot manifest is not loaded', 'PILOT_MANIFEST_INVALID');
  }
  return new Set(manifest.sources.map((source) => source.sourceCode));
}

function sourceCodeOf(row) {
  if (!row || typeof row !== 'object') return null;
  return typeof row.sourceCode === 'string' ? row.sourceCode : (typeof row.id === 'string' ? row.id : null);
}

function assertEmptyRequestQuery(request, index) {
  if (request === undefined || request === null) return;
  assertPlainObject(request, `inventory request[${index}]`);
  if (request.method !== undefined && request.method !== 'GET') {
    throw pilotPolicyError(
      `sources[${index}] inventory request must be GET`,
      'PILOT_SOURCE_REQUEST_INVALID',
    );
  }
  const query = request.query;
  if (query === undefined || query === null) return;
  if (!isPlainObject(query) || Object.keys(query).length !== 0) {
    throw pilotPolicyError(
      `sources[${index}] inventory request must not compose a query`,
      'PILOT_SOURCE_REQUEST_QUERY',
    );
  }
}

/**
 * Validate the collector inventory against the frozen manifest: all five exact
 * sources, enabled, RSS v1, pinned URL (including query), GET with no extra query
 * composition and no provider credential.
 *
 * A missing `credentialId` is reported as a CONTRACT GAP and blocks start; its
 * absence must never be treated as proof that no credential is attached.
 *
 * Extra non-pilot sources may remain in the collector inventory (for example the
 * excluded techcabal-cyber feed); they are simply not selected by the manifest.
 *
 * @param {object} manifest
 * @param {Array<object>} inventory
 * @returns {{ sources:Array<object>, byCode:Map<string,object> }}
 */
export function validatePilotInventory(manifest, inventory) {
  const policy = manifest && typeof manifest === 'object' && Array.isArray(manifest.sources)
    ? manifest
    : validatePilotManifest(manifest);
  if (!Array.isArray(inventory)) {
    throw pilotPolicyError('collector inventory must be an array', 'INVALID_SOURCE_INVENTORY');
  }

  const byCode = new Map();
  for (const row of inventory) {
    const code = sourceCodeOf(row);
    if (!code) throw pilotPolicyError('collector inventory contains a source without a code', 'INVALID_SOURCE_INVENTORY');
    if (byCode.has(code)) {
      throw pilotPolicyError(`collector inventory contains a duplicate source: ${code}`, 'INVALID_SOURCE_INVENTORY');
    }
    byCode.set(code, row);
  }

  policy.sources.forEach((expected, index) => {
    const row = byCode.get(expected.sourceCode);
    if (!row) {
      throw pilotPolicyError(
        `Pilot source is missing from the collector inventory: ${expected.sourceCode}`,
        'PILOT_SOURCE_MISSING',
        { sourceCode: expected.sourceCode },
      );
    }
    if (row.enabled !== true) {
      throw pilotPolicyError(`Pilot source is disabled: ${expected.sourceCode}`, 'PILOT_SOURCE_DISABLED', {
        sourceCode: expected.sourceCode,
      });
    }
    if (row.adapterKey !== 'rss-v1') {
      throw pilotPolicyError(`Pilot source is not rss-v1: ${expected.sourceCode}`, 'PILOT_SOURCE_ADAPTER_INVALID', {
        sourceCode: expected.sourceCode,
      });
    }
    if (row.endpointUrl !== expected.endpointUrl) {
      throw pilotPolicyError(`Pilot source URL is not the pinned URL: ${expected.sourceCode}`, 'PILOT_SOURCE_URL_MISMATCH', {
        sourceCode: expected.sourceCode,
      });
    }
    assertEmptyRequestQuery(row.request, index);

    if (!Object.hasOwn(row, 'credentialId')) {
      throw pilotPolicyError(
        `Collector source projection for ${expected.sourceCode} does not expose credentialId; the contract cannot prove no credential is attached`,
        'PILOT_SOURCE_CREDENTIAL_STATE_UNKNOWN',
        { sourceCode: expected.sourceCode, contractGap: true },
      );
    }
    if (row.credentialId !== null) {
      throw pilotPolicyError(`Pilot source has a provider credential: ${expected.sourceCode}`, 'PILOT_SOURCE_PROVIDER_CREDENTIAL', {
        sourceCode: expected.sourceCode,
      });
    }
  });

  return { sources: policy.sources, byCode };
}

/**
 * Guard EVERY item of a whole page before any storage or checkpoint advance.
 * There is no filtering: one unknown source or out-of-window publishedAt fails
 * the whole page.
 *
 * @param {object} manifest
 * @param {Array<object>} items
 * @returns {{ items:number }}
 */
export function assertPilotPageItems(manifest, items) {
  if (!manifest || !Array.isArray(manifest.sources)) {
    throw pilotPolicyError('pilot manifest is not loaded', 'PILOT_MANIFEST_INVALID');
  }
  if (!Array.isArray(items)) throw pilotPolicyError('pilot page items must be an array', 'PILOT_PAGE_INVALID');
  if (!Number.isFinite(manifest.publishedNotBeforeMs) || !Number.isFinite(manifest.expiresAtMs)) {
    throw pilotPolicyError('pilot manifest page window is not normalized', 'PILOT_MANIFEST_INVALID');
  }
  const allowed = pilotSourceCodes(manifest);
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      throw pilotPolicyError('pilot page contains an invalid item', 'PILOT_PAGE_INVALID');
    }
    if (typeof item.sourceCode !== 'string' || !allowed.has(item.sourceCode)) {
      throw pilotPolicyError('pilot page contains an item from an unknown source', 'PILOT_UNKNOWN_SOURCE', {
        sourceCode: typeof item.sourceCode === 'string' ? item.sourceCode : null,
      });
    }
    let publishedMs;
    try {
      publishedMs = parseStrictUtcIso(item.publishedAt, 'publishedAt');
    } catch {
      throw pilotPolicyError('pilot page item has no strict publishedAt', 'PILOT_PUBLISHED_AT_INVALID', {
        sourceCode: item.sourceCode,
      });
    }
    if (publishedMs < manifest.publishedNotBeforeMs || publishedMs >= manifest.expiresAtMs) {
      throw pilotPolicyError('pilot page item is outside the publishedAt window', 'PILOT_PUBLISHED_AT_OUT_OF_WINDOW', {
        sourceCode: item.sourceCode,
      });
    }
  }
  return { items: items.length };
}

/** Alias used by the cursor page guard. */
export const validatePilotPage = assertPilotPageItems;

/**
 * Resolve the selected manifest from config. Returns null when no pilot mode is
 * selected (the path is empty), so the legacy default path is untouched.
 */
export function loadSelectedPilotManifest({ configPath, readFile } = {}) {
  if (typeof configPath !== 'string' || !configPath.trim()) return null;
  return readPilotManifest({ path: configPath, readFile });
}

export default {
  PILOT_SCHEMA_VERSION,
  PILOT_TICK_SECONDS,
  PILOT_CURSOR_POLL_SECONDS,
  PILOT_SOURCE_COUNT,
  PILOT_PAGE_SIZE,
  PILOT_MAX_PAGES,
  PILOT_MAX_STALE_RETRIES,
  PILOT_MAX_DURATION_MS,
  PILOT_INTERVAL_CAPS,
  pilotPolicyError,
  parseStrictUtcIso,
  validatePilotManifest,
  parsePilotManifestJson,
  readPilotManifest,
  assertPilotRuntimeIdentity,
  assertPilotWindow,
  isPilotWindowActive,
  pilotSourceCodes,
  validatePilotInventory,
  assertPilotPageItems,
  validatePilotPage,
  loadSelectedPilotManifest,
};
