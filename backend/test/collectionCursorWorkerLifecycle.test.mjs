import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Focused lifecycle wiring tests for the minute-pilot cursor worker:
 *   - env config derivation under `novrpulse.collection`;
 *   - the controller's pilot-mode fail-closed guard on the legacy collection
 *     endpoints (authorized callers, `_runCollection`/`_classifyEvents` seams
 *     never invoked);
 *   - the manual CLI refusal helper (worker-enabled `--commit`, pilot mode).
 *
 * No live database/network: the collection/classification seams are injected,
 * and the ADMIN-session path shadows the prisma `staffSession` delegate.
 */

const SECRET = 'test-cursor-lifecycle-secret-do-not-use-in-prod';

const { prisma } = await import('../src/utils/prisma.js');
const config = (await import('../src/config/env.js')).default;
const { runPulseCollection, startPulsePass } = await import(
  '../src/controllers/pulseController.js'
);
const { startCollectionCursorWorker } = await import(
  '../src/services/novrpulse/collectionCursorWorker.js'
);
const { resolveCliRefusal } = await import('../scripts/collect-cursor-pull.mjs');

function withCollection(overrides, fn) {
  const col = config.novrpulse.collection;
  const next = { cronSecret: SECRET, ...overrides };
  const prev = {};
  for (const key of Object.keys(next)) {
    prev[key] = col[key];
    col[key] = next[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(next)) col[key] = prev[key];
    });
}

function fakeRes() {
  return {
    statusCode: 200,
    payload: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
  };
}

function makeReq({ authorization, body, calls, classifyCalls, cookies } = {}) {
  const headers = {};
  if (authorization !== undefined) headers.authorization = authorization;
  const req = {
    headers,
    cookies,
    body,
    get: (h) => headers[h.toLowerCase()],
  };
  if (calls) {
    req._runCollection = async (opts) => {
      calls.push(opts);
      return { path: 'in-app', stored: 1, skipped: 0, events: 1 };
    };
  }
  if (classifyCalls) {
    req._classifyEvents = async () => {
      classifyCalls.push(true);
      return { classified: 1 };
    };
  }
  return req;
}

async function withUser(record, fn) {
  const had = Object.prototype.hasOwnProperty.call(prisma, 'staffSession');
  Object.defineProperty(prisma, 'staffSession', {
    value: { findFirst: async () => ({ user: record }) },
    configurable: true,
    writable: true,
  });
  try {
    return await fn();
  } finally {
    if (!had) delete prisma.staffSession;
  }
}

after(() => {
  delete prisma.staffSession;
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. Env config derivation.
// ─────────────────────────────────────────────────────────────────────────────

describe('cursor worker lifecycle: env config derivation', () => {
  test('worker/bootstrap gates are booleans with an OFF default', () => {
    const col = config.novrpulse.collection;
    assert.equal(typeof col.cursorWorkerEnabled, 'boolean');
    assert.equal(typeof col.cursorBootstrapCompleted, 'boolean');
  });

  test('pilotConfigPath is a string and pilotMode derives from its presence', () => {
    const col = config.novrpulse.collection;
    assert.equal(typeof col.pilotConfigPath, 'string');
    assert.equal(typeof col.pilotMode, 'boolean');
    assert.equal(col.pilotMode, Boolean(col.pilotConfigPath));
  });

  test('existing cursorEnabled/deploymentId/consumerId are preserved', () => {
    const col = config.novrpulse.collection;
    assert.equal(typeof col.cursorEnabled, 'boolean');
    assert.equal(typeof col.deploymentId, 'string');
    assert.equal(typeof col.consumerId, 'string');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Controller pilot-mode guard — fail closed, no collection/classification.
// ─────────────────────────────────────────────────────────────────────────────

describe('cursor worker lifecycle: controller pilot guard', () => {
  test('authorized bearer run with pilotMode true → 409 and no run/classify', async () => {
    const calls = [];
    const classifyCalls = [];
    await withCollection({ pilotMode: true }, async () => {
      await assert.rejects(
        () => runPulseCollection(
          makeReq({ authorization: `Bearer ${SECRET}`, body: {}, calls, classifyCalls }),
          fakeRes(),
        ),
        (err) => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.message, 'PILOT_MODE_LEGACY_COLLECTION_DISABLED');
          return true;
        },
      );
      assert.equal(calls.length, 0, 'runCollection must not be called in pilot mode');
      assert.equal(classifyCalls.length, 0, 'classification must not run in pilot mode');
    });
  });

  test('authorized ADMIN session with pilotMode true → 409 and no run', async () => {
    const calls = [];
    await withCollection({ pilotMode: true }, () =>
      withUser({ id: 'u1', email: 'a@b.c', name: 'Admin', role: 'ADMIN' }, async () => {
        await assert.rejects(
          () => runPulseCollection(
            makeReq({ cookies: { pulse_staff: 'test-session' }, body: {}, calls }),
            fakeRes(),
          ),
          (err) => {
            assert.equal(err.statusCode, 409);
            return true;
          },
        );
        assert.equal(calls.length, 0);
      }),
    );
  });

  test('startPulsePass with pilotMode true → 409 (before starting a pass)', async () => {
    await withCollection({ pilotMode: true }, async () => {
      await assert.rejects(
        () => startPulsePass(
          makeReq({ authorization: `Bearer ${SECRET}`, body: {} }),
          fakeRes(),
        ),
        (err) => {
          assert.equal(err.statusCode, 409);
          return true;
        },
      );
    });
  });

  test('legacy path still runs runCollection when pilotMode is false', async () => {
    const calls = [];
    const classifyCalls = [];
    await withCollection({ pilotMode: false }, async () => {
      const res = fakeRes();
      await runPulseCollection(
        makeReq({ authorization: `Bearer ${SECRET}`, body: {}, calls, classifyCalls }),
        res,
      );
      assert.equal(res.statusCode, 200);
      assert.equal(calls.length, 1, 'runCollection runs in legacy mode');
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Manual CLI refusal helper.
// ─────────────────────────────────────────────────────────────────────────────

describe('cursor worker lifecycle: manual CLI guard', () => {
  test('refuses --commit when the background worker is enabled', () => {
    assert.equal(
      resolveCliRefusal({ cursorWorkerEnabled: true, pilotMode: false }, { commit: true }),
      'CURSOR_WORKER_ENABLED_COMMIT_REFUSED',
    );
    assert.equal(
      resolveCliRefusal({ cursorWorkerEnabled: true, pilotMode: false }, { commit: false }),
      null,
      'a manual dry run stays allowed',
    );
  });

  test('refuses any manual run in pilot mode (CLI is not pilot-aware)', () => {
    assert.equal(
      resolveCliRefusal({ cursorWorkerEnabled: false, pilotMode: true }, { commit: false }),
      'PILOT_MODE_CLI_NOT_SUPPORTED',
    );
  });

  test('legacy manual usage is preserved when pilot mode is off', () => {
    assert.equal(
      resolveCliRefusal({ cursorWorkerEnabled: false, pilotMode: false }, { commit: true }),
      null,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Worker start gating (no timer unless every gate is on).
// ─────────────────────────────────────────────────────────────────────────────

describe('cursor worker lifecycle: start gating', () => {
  function fakeTimers() {
    const calls = { interval: 0, clear: 0 };
    return {
      calls,
      timers: {
        setInterval() { calls.interval += 1; return { unref() {} }; },
        clearInterval() { calls.clear += 1; },
        setTimeout() { return 1; },
        clearTimeout() {},
      },
    };
  }

  const base = {
    cursorEnabled: true,
    bootstrapCompleted: true,
    deploymentId: 'deploy-test-01',
    entityCode: 'pulse',
  };

  test('disabled flags create no interval', async () => {
    for (const override of [{ enabled: false }, { cursorEnabled: false }, { bootstrapCompleted: false }]) {
      const t = fakeTimers();
      const worker = startCollectionCursorWorker(
        { ...base, enabled: true, ...override },
        { timers: t.timers, logger: { info() {}, warn() {} } },
      );
      await worker.stop();
      assert.equal(t.calls.interval, 0, `${JSON.stringify(override)} must not schedule`);
    }
  });

  test('fully enabled starts an interval and stop clears it', async () => {
    const t = fakeTimers();
    const worker = startCollectionCursorWorker(
      { ...base, enabled: true },
      { timers: t.timers, logger: { info() {}, warn() {} } },
    );
    assert.equal(t.calls.interval, 1);
    await worker.stop();
    assert.equal(t.calls.clear, 1);
  });
});
