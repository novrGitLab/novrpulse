import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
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
  loadSelectedPilotManifest,
} from '../src/services/novrpulse/collectionPilotPolicy.js';

/**
 * Pure contract tests for the frozen minute-pilot manifest and the collector
 * inventory/page guards. No network, filesystem or database is touched: the
 * manifest is a synthetic fixture and every I/O seam is injected.
 *
 * Publisher/source names appear ONLY in fixtures, never in the core policy.
 */

const ENTITY = 'pulse-demo';

const SOURCE_FIXTURES = Object.freeze([
  { sourceCode: 'cbn', endpointUrl: 'https://www.cbn.example/rss', intervalSeconds: 600, dailyAttemptCap: 144 },
  { sourceCode: 'google-news', endpointUrl: 'https://news.google.example/rss?hl=en', intervalSeconds: 600, dailyAttemptCap: 144 },
  { sourceCode: 'techcabal', endpointUrl: 'https://techcabal.example/feed/', intervalSeconds: 900, dailyAttemptCap: 96 },
  { sourceCode: 'premium-times', endpointUrl: 'https://premiumtimes.example/rss', intervalSeconds: 900, dailyAttemptCap: 96 },
  { sourceCode: 'businessday', endpointUrl: 'https://businessday.example/rss', intervalSeconds: 600, dailyAttemptCap: 144 },
]);

function baseManifest(over = {}) {
  return {
    schemaVersion: 1,
    pilotId: 'minute-pilot-1',
    collectorDeploymentId: 'deploy-1',
    entityCodes: [ENTITY],
    startsAt: '2026-01-15T00:00:00.000Z',
    expiresAt: '2026-01-16T00:00:00.000Z',
    publishedNotBefore: '2026-01-15T00:00:00.000Z',
    schedulerTickSeconds: 60,
    cursorPollSeconds: 60,
    sources: SOURCE_FIXTURES.map((s) => ({ entityCode: ENTITY, ...s })),
    ...over,
  };
}

function sourceRows(over = {}) {
  return SOURCE_FIXTURES.map((s) => ({
    id: s.sourceCode,
    sourceCode: s.sourceCode,
    enabled: true,
    adapterKey: 'rss-v1',
    endpointUrl: s.endpointUrl,
    credentialId: null,
    request: { method: 'GET', query: {} },
    ...over,
  }));
}

/** Assert an error with the given machine code (and optional extra predicate). */
function throwsCode(fn, code, extra = () => true) {
  assert.throws(fn, (err) => err instanceof Error && err.code === code && extra(err));
}

function item(sourceCode, publishedAt) {
  return { sourceCode, publishedAt };
}

describe('pilot manifest: happy path and normalisation', () => {
  test('a valid manifest is frozen and carries derived epoch milliseconds', () => {
    const manifest = validatePilotManifest(baseManifest());
    assert.equal(manifest.pilotId, 'minute-pilot-1');
    assert.equal(manifest.schemaVersion, 1);
    assert.deepEqual(manifest.entityCodes, [ENTITY]);
    assert.equal(manifest.sources.length, 5);
    assert.equal(manifest.startsAtMs, Date.parse('2026-01-15T00:00:00.000Z'));
    assert.equal(manifest.expiresAtMs, Date.parse('2026-01-16T00:00:00.000Z'));
    assert.equal(manifest.publishedNotBeforeMs, manifest.startsAtMs);
    assert.equal(Object.isFrozen(manifest), true);
    assert.equal(Object.isFrozen(manifest.sources), true);
    assert.equal(Object.isFrozen(manifest.sources[0]), true);
  });

  test('empty object input is rejected as a manifest, not accepted by defaults', () => {
    throwsCode(() => validatePilotManifest({}), 'PILOT_SCHEMA_VERSION_INVALID');
    throwsCode(() => validatePilotManifest(null), 'PILOT_MANIFEST_INVALID');
    throwsCode(() => validatePilotManifest([]), 'PILOT_MANIFEST_INVALID');
  });

  test('source interval/cap table is exactly 600->144 and 900->96', () => {
    assert.deepEqual(PILOT_INTERVAL_CAPS, { 600: 144, 900: 96 });
  });
});

describe('pilot manifest: additionalProperties false and required scalars', () => {
  test('unknown keys are refused at the root and inside a source', () => {
    throwsCode(() => validatePilotManifest(baseManifest({ extra: true })), 'PILOT_UNKNOWN_FIELD');
    const withSourceExtra = baseManifest();
    withSourceExtra.sources[0].publisherName = 'CBN';
    throwsCode(() => validatePilotManifest(withSourceExtra), 'PILOT_UNKNOWN_FIELD');
  });

  test('schemaVersion must be exactly 1', () => {
    throwsCode(() => validatePilotManifest(baseManifest({ schemaVersion: 2 })), 'PILOT_SCHEMA_VERSION_INVALID');
    throwsCode(() => validatePilotManifest(baseManifest({ schemaVersion: '1' })), 'PILOT_SCHEMA_VERSION_INVALID');
  });

  test('pilotId and collectorDeploymentId enforce their patterns and length', () => {
    throwsCode(() => validatePilotManifest(baseManifest({ pilotId: '' })), 'PILOT_ID_INVALID');
    throwsCode(() => validatePilotManifest(baseManifest({ pilotId: '-leading' })), 'PILOT_ID_INVALID');
    throwsCode(() => validatePilotManifest(baseManifest({ pilotId: 'a'.repeat(129) })), 'PILOT_ID_INVALID');
    assert.doesNotThrow(() => validatePilotManifest(baseManifest({ pilotId: 'a'.repeat(128) })));
    throwsCode(() => validatePilotManifest(baseManifest({ collectorDeploymentId: 'bad space' })), 'PILOT_ID_INVALID');
  });

  test('entityCodes must be exactly one valid code and sources must match it', () => {
    throwsCode(() => validatePilotManifest(baseManifest({ entityCodes: [] })), 'PILOT_ENTITY_CODES_INVALID');
    throwsCode(() => validatePilotManifest(baseManifest({ entityCodes: [ENTITY, 'other'] })), 'PILOT_ENTITY_CODES_INVALID');
    throwsCode(() => validatePilotManifest(baseManifest({ entityCodes: ['bad code'] })), 'PILOT_ENTITY_CODE_INVALID');
    const mismatch = baseManifest();
    mismatch.sources[0].entityCode = 'someone-else';
    throwsCode(() => validatePilotManifest(mismatch), 'PILOT_SOURCE_ENTITY_INVALID');
  });
});

describe('pilot manifest: strict UTC window and timing', () => {
  test('strict UTC Z parsing accepts only canonical Z timestamps', () => {
    assert.equal(parseStrictUtcIso('2026-01-15T00:00:00Z', 't'), Date.UTC(2026, 0, 15));
    assert.equal(parseStrictUtcIso('2026-01-15T00:00:00.123Z', 't'), Date.UTC(2026, 0, 15, 0, 0, 0, 123));
    for (const bad of [
      '2026-01-15T00:00:00+00:00',
      '2026-01-15T00:00:00z',
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-15',
      1700000000000,
    ]) {
      throwsCode(() => parseStrictUtcIso(bad, 't'), 'PILOT_TIMESTAMP_INVALID');
    }
  });

  test('duration must be positive and at most 48h; 48h exactly is allowed', () => {
    throwsCode(() => validatePilotManifest(baseManifest({ expiresAt: '2026-01-15T00:00:00.000Z' })), 'PILOT_DURATION_INVALID');
    throwsCode(() => validatePilotManifest(baseManifest({ expiresAt: '2026-01-17T00:00:00.001Z' })), 'PILOT_DURATION_INVALID');
    assert.doesNotThrow(() => validatePilotManifest(baseManifest({ expiresAt: '2026-01-17T00:00:00.000Z' })));
  });

  test('publishedNotBefore must equal startsAt', () => {
    throwsCode(
      () => validatePilotManifest(baseManifest({ publishedNotBefore: '2026-01-14T23:59:59.000Z' })),
      'PILOT_PUBLISHED_NOT_BEFORE_INVALID',
    );
  });

  test('scheduler tick and cursor poll must be exactly 60 seconds', () => {
    throwsCode(() => validatePilotManifest(baseManifest({ schedulerTickSeconds: 30 })), 'PILOT_SCHEDULER_TICK_INVALID');
    throwsCode(() => validatePilotManifest(baseManifest({ cursorPollSeconds: 120 })), 'PILOT_CURSOR_POLL_INVALID');
  });
});

describe('pilot manifest: source pinning and rejections', () => {
  test('exactly five sources are required', () => {
    throwsCode(() => validatePilotManifest(baseManifest({ sources: SOURCE_FIXTURES.slice(0, 4).map((s) => ({ entityCode: ENTITY, ...s })) })), 'PILOT_SOURCES_COUNT_INVALID');
  });

  test('endpoint must be HTTPS with no userinfo and no fragment', () => {
    const one = (endpointUrl) => {
      const m = baseManifest();
      m.sources[0].endpointUrl = endpointUrl;
      return m;
    };
    throwsCode(() => validatePilotManifest(one('http://www.cbn.example/rss')), 'PILOT_URL_NOT_HTTPS');
    throwsCode(() => validatePilotManifest(one('https://user:pass@www.cbn.example/rss')), 'PILOT_URL_USERINFO');
    throwsCode(() => validatePilotManifest(one('https://www.cbn.example/rss#frag')), 'PILOT_URL_FRAGMENT');
    throwsCode(() => validatePilotManifest(one('not a url')), 'PILOT_URL_INVALID');
    // A query and a trailing slash are part of the pinned URL and are allowed.
    assert.doesNotThrow(() => validatePilotManifest(baseManifest()));
  });

  test('intervalSeconds must pair with the exact dailyAttemptCap', () => {
    const wrong = (intervalSeconds, dailyAttemptCap) => {
      const m = baseManifest();
      m.sources[0] = { ...m.sources[0], intervalSeconds, dailyAttemptCap };
      return m;
    };
    throwsCode(() => validatePilotManifest(wrong(600, 96)), 'PILOT_ATTEMPT_CAP_INVALID');
    throwsCode(() => validatePilotManifest(wrong(900, 144)), 'PILOT_ATTEMPT_CAP_INVALID');
    throwsCode(() => validatePilotManifest(wrong(450, 192)), 'PILOT_INTERVAL_INVALID');
  });

  test('duplicate entity/source pairs are rejected', () => {
    const m = baseManifest();
    m.sources[1].sourceCode = m.sources[0].sourceCode;
    throwsCode(() => validatePilotManifest(m), 'PILOT_DUPLICATE_SOURCE');
  });

  test('duplicate normalized hosts are rejected (case and trailing dot)', () => {
    const m = baseManifest();
    m.sources[1].endpointUrl = 'https://WWW.CBN.EXAMPLE./other';
    m.sources[1].intervalSeconds = 600;
    m.sources[1].dailyAttemptCap = 144;
    throwsCode(() => validatePilotManifest(m), 'PILOT_DUPLICATE_HOST');
  });

  test('source codes are exact, never prefix matched', () => {
    const manifest = validatePilotManifest(baseManifest());
    const codes = pilotSourceCodes(manifest);
    assert.equal(codes.has('techcabal'), true);
    assert.equal(codes.has('techcabal-cyber'), false);
  });
});

describe('pilot inventory: exact five, enabled rss-v1, pinned URL, no credential', () => {
  test('a matching inventory is accepted', () => {
    const manifest = validatePilotManifest(baseManifest());
    const result = validatePilotInventory(manifest, sourceRows());
    assert.equal(result.sources.length, 5);
    assert.equal(result.byCode.get('cbn').sourceCode, 'cbn');
  });

  test('extra non-pilot sources such as techcabal-cyber are ignored, not selected', () => {
    const manifest = validatePilotManifest(baseManifest());
    const rows = sourceRows().concat({
      id: 'techcabal-cyber',
      sourceCode: 'techcabal-cyber',
      enabled: true,
      adapterKey: 'rss-v1',
      endpointUrl: 'https://cyber.techcabal.example/feed',
      credentialId: null,
      request: { method: 'GET', query: {} },
    });
    const result = validatePilotInventory(manifest, rows);
    assert.equal(result.byCode.has('techcabal-cyber'), true);
    assert.equal(result.sources.some((s) => s.sourceCode === 'techcabal-cyber'), false);
  });

  test('a missing pinned source (e.g. Google) blocks activation', () => {
    const manifest = validatePilotManifest(baseManifest());
    const rows = sourceRows().filter((r) => r.sourceCode !== 'google-news');
    throwsCode(
      () => validatePilotInventory(manifest, rows),
      'PILOT_SOURCE_MISSING',
      (err) => err.sourceCode === 'google-news',
    );
  });

  test('disabled, non-rss-v1 and re-pointed sources are rejected', () => {
    const manifest = validatePilotManifest(baseManifest());
    const disabled = sourceRows().map((r) => (r.sourceCode === 'cbn' ? { ...r, enabled: false } : r));
    throwsCode(() => validatePilotInventory(manifest, disabled), 'PILOT_SOURCE_DISABLED');

    const wrongAdapter = sourceRows().map((r) => (r.sourceCode === 'cbn' ? { ...r, adapterKey: 'json-api-v1' } : r));
    throwsCode(() => validatePilotInventory(manifest, wrongAdapter), 'PILOT_SOURCE_ADAPTER_INVALID');

    const moved = sourceRows().map((r) => (r.sourceCode === 'google-news' ? { ...r, endpointUrl: 'https://news.google.example/rss' } : r));
    throwsCode(() => validatePilotInventory(manifest, moved), 'PILOT_SOURCE_URL_MISMATCH');
  });

  test('inventory must not compose an additional query', () => {
    const manifest = validatePilotManifest(baseManifest());
    const rows = sourceRows().map((r) => (r.sourceCode === 'cbn' ? { ...r, request: { method: 'GET', query: { extra: '1' } } } : r));
    throwsCode(() => validatePilotInventory(manifest, rows), 'PILOT_SOURCE_REQUEST_QUERY');
  });

  test('credentialId absence is an explicit contract gap; non-null is rejected', () => {
    const manifest = validatePilotManifest(baseManifest());
    const missing = sourceRows().map((r) => {
      if (r.sourceCode !== 'cbn') return r;
      const copy = { ...r };
      delete copy.credentialId;
      return copy;
    });
    throwsCode(
      () => validatePilotInventory(manifest, missing),
      'PILOT_SOURCE_CREDENTIAL_STATE_UNKNOWN',
      (err) => err.contractGap === true && err.sourceCode === 'cbn',
    );

    const attached = sourceRows().map((r) => (r.sourceCode === 'cbn' ? { ...r, credentialId: 'cred-1' } : r));
    throwsCode(() => validatePilotInventory(manifest, attached), 'PILOT_SOURCE_PROVIDER_CREDENTIAL');
  });

  test('duplicate inventory codes are rejected', () => {
    const manifest = validatePilotManifest(baseManifest());
    const rows = sourceRows().concat(sourceRows()[0]);
    throwsCode(() => validatePilotInventory(manifest, rows), 'INVALID_SOURCE_INVENTORY');
  });
});

describe('pilot page guard: whole page, no silent filtering', () => {
  const manifest = validatePilotManifest(baseManifest());

  test('items inside the window pass', () => {
    assert.deepEqual(
      assertPilotPageItems(manifest, [
        item('cbn', '2026-01-15T00:00:00.000Z'),
        item('techcabal', '2026-01-15T10:30:00.000Z'),
      ]),
      { items: 2 },
    );
  });

  test('one unknown source fails the whole page', () => {
    throwsCode(
      () => assertPilotPageItems(manifest, [item('cbn', '2026-01-15T10:00:00.000Z'), item('not-a-pilot', '2026-01-15T10:00:00.000Z')]),
      'PILOT_UNKNOWN_SOURCE',
    );
  });

  test('non-strict or out-of-window publishedAt fails the whole page', () => {
    throwsCode(() => assertPilotPageItems(manifest, [item('cbn', '2026-01-15T10:00:00+00:00')]), 'PILOT_PUBLISHED_AT_INVALID');
    throwsCode(() => assertPilotPageItems(manifest, [item('cbn', '2026-01-14T23:59:59.000Z')]), 'PILOT_PUBLISHED_AT_OUT_OF_WINDOW');
    throwsCode(() => assertPilotPageItems(manifest, [item('cbn', '2026-01-16T00:00:00.000Z')]), 'PILOT_PUBLISHED_AT_OUT_OF_WINDOW');
  });
});

describe('runtime identity and fail-closed window', () => {
  const manifest = validatePilotManifest(baseManifest());

  test('deployment and entity must match the manifest', () => {
    assert.deepEqual(
      assertPilotRuntimeIdentity(manifest, { entityCode: ENTITY, deploymentId: 'deploy-1' }),
      { entityCode: ENTITY, deploymentId: 'deploy-1' },
    );
    throwsCode(() => assertPilotRuntimeIdentity(manifest, { entityCode: ENTITY, deploymentId: 'other' }), 'PILOT_IDENTITY_MISMATCH');
    throwsCode(() => assertPilotRuntimeIdentity(manifest, { entityCode: 'other', deploymentId: 'deploy-1' }), 'PILOT_IDENTITY_MISMATCH');
  });

  test('before start and at/after expiry fail closed', () => {
    throwsCode(() => assertPilotWindow(manifest, manifest.startsAtMs - 1), 'PILOT_NOT_STARTED');
    throwsCode(() => assertPilotWindow(manifest, manifest.expiresAtMs), 'PILOT_EXPIRED');
    throwsCode(() => assertPilotWindow(manifest, manifest.expiresAtMs + 1), 'PILOT_EXPIRED');
    const inside = assertPilotWindow(manifest, manifest.startsAtMs);
    assert.equal(inside.remainingMs, manifest.expiresAtMs - manifest.startsAtMs);
    assert.equal(isPilotWindowActive(manifest, manifest.startsAtMs), true);
    assert.equal(isPilotWindowActive(manifest, manifest.expiresAtMs), false);
  });
});

describe('manifest I/O seams', () => {
  test('parse rejects empty and malformed JSON', () => {
    throwsCode(() => parsePilotManifestJson('   '), 'PILOT_MANIFEST_EMPTY');
    throwsCode(() => parsePilotManifestJson('{'), 'PILOT_MANIFEST_JSON_INVALID');
    assert.doesNotThrow(() => parsePilotManifestJson(JSON.stringify(baseManifest())));
  });

  test('readPilotManifest requires a path and reports unreadable files', () => {
    throwsCode(() => readPilotManifest({}), 'PILOT_CONFIG_PATH_MISSING');
    throwsCode(() => readPilotManifest({ path: 'x.json', readFile: () => { throw new Error('ENOENT'); } }), 'PILOT_CONFIG_UNREADABLE');
    const manifest = readPilotManifest({ path: 'x.json', readFile: () => JSON.stringify(baseManifest()) });
    assert.equal(manifest.pilotId, 'minute-pilot-1');
  });

  test('loadSelectedPilotManifest returns null for the empty legacy path', () => {
    assert.equal(loadSelectedPilotManifest({ configPath: '' }), null);
    assert.equal(loadSelectedPilotManifest({}), null);
    const manifest = loadSelectedPilotManifest({ configPath: 'p.json', readFile: () => JSON.stringify(baseManifest()) });
    assert.equal(manifest.collectorDeploymentId, 'deploy-1');
  });

  test('pilotPolicyError carries code and sanitized props', () => {
    const err = pilotPolicyError('nope', 'PILOT_TEST', { field: 'x' });
    assert.equal(err.name, 'CollectionPilotPolicyError');
    assert.equal(err.code, 'PILOT_TEST');
    assert.equal(err.field, 'x');
  });
});
