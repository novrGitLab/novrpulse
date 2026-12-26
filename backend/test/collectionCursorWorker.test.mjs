import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CollectionCursorWorker,
  startCollectionCursorWorker,
} from '../src/services/novrpulse/collectionCursorWorker.js';

const START = '2026-01-01T00:00:00.000Z';
const EXPIRY = '2026-01-02T00:00:00.000Z';
const NOW = Date.parse('2026-01-01T00:05:00.000Z');
const PUBLISHED = '2026-01-01T00:04:00.000Z';

const SOURCES = [
  ['therecord', 'https://therecord.media/feed'],
  ['cyberscoop', 'https://cyberscoop.com/feed/'],
  ['techcabal', 'https://techcabal.com/feed/'],
  ['bleepingcomputer', 'https://www.bleepingcomputer.com/feed/'],
  ['google-news-ng-cyber', 'https://news.google.com/rss/search?q=Nigeria+cybersecurity+when:1d&hl=en-NG&gl=NG&ceid=NG:en'],
];

function manifest(overrides = {}) {
  return {
    schemaVersion: 1,
    pilotId: 'worker-test-01',
    collectorDeploymentId: 'deploy-test-01',
    entityCodes: ['pulse'],
    startsAt: START,
    expiresAt: EXPIRY,
    publishedNotBefore: START,
    schedulerTickSeconds: 60,
    cursorPollSeconds: 60,
    sources: SOURCES.map(([sourceCode, endpointUrl]) => ({
      entityCode: 'pulse',
      sourceCode,
      endpointUrl,
      intervalSeconds: 900,
      dailyAttemptCap: 96,
    })),
    ...overrides,
  };
}

function inventory(codes = SOURCES.map(([code]) => code)) {
  return codes.map((sourceCode) => {
    const found = SOURCES.find(([code]) => code === sourceCode);
    return {
      id: sourceCode,
      sourceCode,
      name: sourceCode,
      endpointUrl: found[1],
      adapterKey: 'rss-v1',
      enabled: true,
      credentialId: null,
      request: { method: 'GET' },
    };
  });
}

function config(overrides = {}) {
  return {
    enabled: true,
    cursorEnabled: true,
    bootstrapCompleted: true,
    deploymentId: 'deploy-test-01',
    entityCode: 'pulse',
    manifest: manifest(),
    inventory: inventory(),
    ...overrides,
  };
}

function fakeTimers() {
  const calls = { interval: 0, set: 0, clear: 0 };
  return {
    calls,
    timers: {
      setInterval() { calls.interval += 1; return { unref() {} }; },
      clearInterval() { calls.clear += 1; },
      setTimeout() { calls.set += 1; return 1; },
      clearTimeout() { calls.clear += 1; },
    },
  };
}

function logger() {
  return { info() {}, warn() {} };
}

function workerFor(cfg, t, pullImpl) {
  const clock = { now: NOW };
  const pullCalls = [];
  const pull = async (args) => {
    pullCalls.push(args);
    return pullImpl ? pullImpl(args, clock) : { status: 'complete', pages: 1, items: 1 };
  };
  const worker = new CollectionCursorWorker(cfg, {
    now: () => clock.now,
    clock,
    timers: t.timers,
    logger: logger(),
    client: {},
    pull,
  });
  return { worker, clock, pullCalls };
}

test('start is a true no-op unless every activation gate is on', () => {
  const t = fakeTimers();
  startCollectionCursorWorker(config({ enabled: false }), { timers: t.timers, logger: logger() }).stop();
  startCollectionCursorWorker(config({ cursorEnabled: false }), { timers: t.timers, logger: logger() }).stop();
  startCollectionCursorWorker(config({ bootstrapCompleted: false }), { timers: t.timers, logger: logger() }).stop();
  assert.equal(t.calls.interval, 0);
});

test('a disabled worker does not pull', async () => {
  const t = fakeTimers();
  const { worker, pullCalls } = workerFor(config({ enabled: false }), t);
  await worker.runTick();
  assert.equal(pullCalls.length, 0);
});

test('an invalid manifest or mismatched identity halts without pulling', async () => {
  const t = fakeTimers();
  const bad = workerFor(config({ manifest: {} }), t);
  await bad.worker.runTick();
  assert.equal(bad.worker.halt?.code, 'HALT_CONFIG');
  assert.equal(bad.pullCalls.length, 0);

  const mismatch = workerFor(config({ deploymentId: 'other-deploy' }), t);
  await mismatch.worker.runTick();
  assert.equal(mismatch.worker.halt?.code, 'HALT_CONFIG');
  assert.equal(mismatch.pullCalls.length, 0);
});

test('a fully-enabled worker without a manifest path halts as config', async () => {
  const t = fakeTimers();
  const { worker, pullCalls } = workerFor(config({ manifest: undefined, manifestPath: '' }), t);
  await worker.runTick();
  assert.equal(worker.halt?.code, 'HALT_CONFIG');
  assert.equal(pullCalls.length, 0);
});

test('before start does nothing; at expiry it halts', async () => {
  const t = fakeTimers();
  const before = workerFor(config(), t);
  before.clock.now = Date.parse(START) - 1000;
  await before.worker.runTick();
  assert.equal(before.pullCalls.length, 0);
  assert.equal(before.worker.halt, null);

  const expired = workerFor(config(), t);
  expired.clock.now = Date.parse(EXPIRY);
  await expired.worker.runTick();
  assert.equal(expired.worker.halt?.code, 'HALT_WINDOW');
  assert.equal(expired.pullCalls.length, 0);
});

test('missing fifth source or unproven credential halts as inventory', async () => {
  const t = fakeTimers();
  const missing = workerFor(config({ inventory: inventory().slice(0, 4) }), t);
  await missing.worker.runTick();
  assert.equal(missing.worker.halt?.code, 'HALT_INVENTORY');
  assert.equal(missing.pullCalls.length, 0);

  const unknown = inventory();
  delete unknown[0].credentialId;
  const unproven = workerFor(config({ inventory: unknown }), t);
  await unproven.worker.runTick();
  assert.equal(unproven.worker.halt?.code, 'HALT_INVENTORY');
  assert.equal(unproven.pullCalls.length, 0);
});

test('a successful tick calls the bounded commit pull with guards', async () => {
  const t = fakeTimers();
  const { worker, pullCalls } = workerFor(config(), t);
  await worker.runTick();
  assert.equal(pullCalls.length, 1);
  const args = pullCalls[0];
  assert.equal(args.commit, true);
  assert.equal(args.pageSize, 100);
  assert.equal(args.maxPages, 2);
  assert.equal(args.maxStaleRetries, 1);
  assert.equal(args.providedSources.length, 5, 'the validated inventory is reused, not refetched');
  assert.equal(typeof args.signal?.aborted, 'boolean');
  assert.equal(typeof args.assertActive, 'function');
  assert.equal(typeof args.pageGuard, 'function');
  assert.equal(worker.lastResult.status, 'complete');
});

test('overlapping runTick calls do not start a second pull', async () => {
  const t = fakeTimers();
  let release;
  let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const began = new Promise((resolve) => { started = resolve; });
  const { worker, pullCalls } = workerFor(config(), t, async () => {
    started();
    await gate;
    return { status: 'complete', pages: 1, items: 1 };
  });
  const first = worker.runTick();
  await began;
  const second = worker.runTick();
  assert.equal(pullCalls.length, 1, 'the second call must join the in-flight tick');
  release();
  await Promise.all([first, second]);
  assert.equal(pullCalls.length, 1);
});

test('stop aborts the in-flight tick and drains it', async () => {
  const t = fakeTimers();
  let started;
  const began = new Promise((resolve) => { started = resolve; });
  const { worker, pullCalls } = workerFor(config(), t, async (args) => {
    started();
    await new Promise((resolve) => args.signal.addEventListener('abort', resolve, { once: true }));
    throw Object.assign(new Error('aborted'), { aborted: true });
  });
  const running = worker.runTick();
  await began;
  await worker.stop();
  await running;
  assert.equal(pullCalls.length, 1);
  assert.equal(worker.stopped, true);
});

test('expiry during a page prevents a commit result', async () => {
  const t = fakeTimers();
  const { worker, clock, pullCalls } = workerFor(config(), t, async (args) => {
    args.pageGuard([{ sourceCode: 'techcabal', publishedAt: PUBLISHED }]);
    clock.now = Date.parse(EXPIRY);
    await args.assertActive();
    return { status: 'complete', pages: 1, items: 1 };
  });
  await worker.runTick();
  assert.equal(pullCalls.length, 1);
  assert.equal(worker.halt?.code, 'HALT_WINDOW');
  assert.equal(worker.lastResult, null);
});

test('transient retryAt defers without a spin, long deadline beyond expiry does no work', async () => {
  const t = fakeTimers();
  const retryAt = NOW + 120000;
  const { worker, clock, pullCalls } = workerFor(config(), t, async () => {
    throw Object.assign(new Error('slow down'), { retryAt });
  });
  await worker.runTick();
  assert.equal(pullCalls.length, 1);
  clock.now = NOW + 60000;
  await worker.runTick();
  assert.equal(pullCalls.length, 1);
  clock.now = retryAt;
  await worker.runTick();
  assert.equal(pullCalls.length, 2);

  const beyond = workerFor(config(), t, async () => {
    throw Object.assign(new Error('slow down'), { retryAt: Date.parse(EXPIRY) + 1000 });
  });
  await beyond.worker.runTick();
  beyond.clock.now = Date.parse(EXPIRY);
  await beyond.worker.runTick();
  assert.equal(beyond.worker.halt?.code, 'HALT_WINDOW');
});

test('auth, provenance and hash errors latch a halt and stop future pulls', async () => {
  for (const code of ['CONTENT_HASH_SOURCE_CONFLICT', 'PILOT_UNKNOWN_SOURCE', 'AUTH']) {
    const t = fakeTimers();
    const { worker, pullCalls } = workerFor(config(), t, async () => {
      throw Object.assign(new Error('failure'), { code });
    });
    await worker.runTick();
    assert.ok(worker.halt, `${code} must halt`);
    await worker.runTick();
    assert.equal(pullCalls.length, 1, `${code} must not retry after halt`);
  }
});
