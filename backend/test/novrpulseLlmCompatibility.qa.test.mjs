import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { APIError } from 'openai';

/**
 * QA — provider REQUEST-COMPATIBILITY for the shared LLM client
 * (packages/ingest/src/llm/index.js -> openai@4.104.0 chat.completions.create).
 *
 * SCOPE / LIMITS (read before trusting a result)
 * ----------------------------------------------
 * This mocks the SDK MODULE (its default export) at the client's construction
 * seam. That seam is the CONSTRUCTOR plus create(), NOT the SDK's real request
 * serialisation: the real OpenAI client builds the HTTP request from its own
 * option envelopes (and can rewrite/validate fields this mock never sees). So a
 * green here proves the WRAPPER passes the intended fields, tier, retry and
 * fallback decisions -- it does NOT prove the provider accepts the request.
 * Live provider compatibility remains UNVERIFIED.
 *
 * Non-2xx is expressed as a REAL openai APIError (thrown), exactly the class
 * the SDK raises on a 4xx/5xx. There is deliberately NO plain-Error fallback:
 * a plain Error{status} is NOT the SDK contract and asserting on it would
 * prove nothing about the real client.
 *
 * Mock module, not a real constructor: `mock.module('openai', ...)` swaps the
 * whole imported MODULE for the test double below. The SDK class it replaces is
 * never constructed (no real OpenAI client, no real HTTP stack). A throwing
 * global `fetch` guard is also installed so any accidental real network use
 * fails loudly; create() is the mock, so none should ever occur (D* proves it).
 *
 * DISCOVERY SAFETY: `mock.module` needs `--experimental-test-module-mocks`. Under
 * a plain `node --test` discovery it is absent, so this file registers a single
 * EXPLICIT SKIP (clear reason) instead of crashing the run. To actually EXECUTE
 * these tests use the flagged command:
 *   node --experimental-test-module-mocks --test test/novrpulseLlmCompatibility.qa.test.mjs
 *
 * Synthetic config: the dotenv config file is disabled by the caller
 * (DOTENV_CONFIG_PATH -> a missing path) and the preload fixture sets
 * test-only values BEFORE any app module is imported here.
 */

const MockModuleUnavailable = typeof mock.module !== 'function';

if (MockModuleUnavailable) {
  // Do NOT weaken assertions: the real assertions below simply cannot run
  // without the module-mock loader. Skip the whole file with an explicit reason
  // (matching the ingest convention) so a plain discovery stays green-but-skipped.
  test('QA llm request compatibility — SKIPPED: requires --experimental-test-module-mocks', { skip: 'run with --experimental-test-module-mocks (mock.module unavailable under plain node --test)' }, () => {});
}

const transport = { queue: [], fetchAttempts: 0, createCalls: 0, seen: [] };
const OK_BODY = { choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: 'stop' }] };

function nextCall() {
  transport.createCalls += 1;
  if (!transport.queue.length) return [200, OK_BODY];
  return transport.queue.shift();
}

// Fail-closed network guard. Replaced on every process launch; any call throws.
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => { transport.fetchAttempts += 1; throw new Error('QA_GUARD: network disabled (attempted ' + (args[0] && args[0].url ? args[0].url : String(args[0])) + ')'); };
void realFetch;

if (!MockModuleUnavailable) {
  mock.module('openai', {
    defaultExport: class TransportOpenAI {
      constructor(opts) {
        this.opts = opts;
        const url = opts.baseURL;
        this.chat = {
          completions: {
            create: async (payload) => {
              transport.seen.push({ baseURL: url, payload });
              const [status, body] = nextCall();
              if (status >= 200 && status < 300) return { choices: body.choices, usage: body.usage };
              throw makeApiError(status, body);
            },
          },
        };
      }
    },
  });
}

// A REAL openai APIError (status is what the wrapper inspects). body.message is
// what the SDK surfaces; APIError(status, error, message, headers, err).
function makeApiError(status, body = { message: 'unsupported value' }) {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (typeof APIError !== 'function') throw new Error('APIError import is required (no plain-error fallback)');
  return new APIError(status, body, body.message ?? 'provider error', headers, undefined);
}

// Only load the app client and register the real suites when the module mock is
// available; otherwise the explicit skip above is the ONLY test in this file.
if (!MockModuleUnavailable) {
const { createLlm, LlmError } = await import('../../packages/ingest/src/llm/index.js');

beforeEach(() => {
  transport.queue = [];
  transport.createCalls = 0;
  transport.seen = [];
});

const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };
const ask = (llm, over = {}) => llm.complete({ tier: 'bulk', system: 'sys', prompt: 'pro', schema, ...over });
const client = (over = {}) => createLlm({ apiKey: 'k', baseUrl: 'https://8.8.8.8/v1', bulkModel: 'bulk-m', frontierModel: 'front-m', maxAttempts: 1, ...over });

describe('QA llm request compatibility — what the wrapper sends', () => {
  test('A1 bulk tier: model + temperature + max_tokens + response_format json_object', async () => {
    await ask(client({ bulkModel: 'nvidia/nemotron-3.5-bolt-e4b', temperature: 0.2, maxTokens: 1024 }));
    const p = transport.seen[0].payload;
    assert.equal(p.model, 'nvidia/nemotron-3.5-bolt-e4b');
    assert.equal(p.temperature, 0.2);
    assert.equal(p.max_tokens, 1024);
    assert.deepEqual(p.response_format, { type: 'json_object' });
    assert.equal(p.messages[0].role, 'system');
    assert.equal(p.messages[1].role, 'user');
  });

  test('A2 frontier tier selects frontierModel (tier propagation)', async () => {
    await ask(client(), { tier: 'frontier' });
    assert.equal(transport.seen[0].payload.model, 'front-m');
  });

  test('A3 an unknown tier resolves to the bulk model and never throws', async () => {
    await ask(client(), { tier: 'nonexistent' });
    assert.equal(transport.seen[0].payload.model, 'bulk-m');
  });

  test('A4 with NO models configured -> LlmError and no request; a missing frontier alone falls back to bulk', async () => {
    // tierModel[tier] ?? tierModel.bulk: a missing frontier model alone silently
    // falls back to bulk, so only an entirely unconfigured client can fail here.
    const bare = createLlm({ apiKey: 'k', baseUrl: 'https://8.8.8.8/v1', maxAttempts: 1 });
    await assert.rejects(() => ask(bare), (e) => e instanceof LlmError && /No model configured/.test(e.message));
    assert.equal(transport.createCalls, 0);
    await ask(client({ bulkModel: 'only-bulk', frontierModel: undefined }), { tier: 'frontier' });
    assert.equal(transport.seen.at(-1).payload.model, 'only-bulk');
  });

  test('A5 per-call maxTokens overrides the config default (rewrite budget)', async () => {
    await ask(client({ maxTokens: 1024 }), { tier: 'frontier', maxTokens: 4096 });
    assert.equal(transport.seen[0].payload.max_tokens, 4096);
  });

  test('A6 jsonMode=false omits response_format', async () => {
    await ask(client({ jsonMode: false }));
    assert.equal('response_format' in transport.seen[0].payload, false);
  });
});

describe('QA llm request compatibility — HTTP status handling', () => {
  test('B1 a real APIError 400 -> LlmError(status 400), exactly 1 call, no fallback', async () => {
    transport.queue.push([400, { type: 'invalid_request_error', message: 'unsupported value' }]);
    let err;
    await assert.rejects(() => ask(client({ maxAttempts: 3, fallbackModel: 'backup' })), (e) => { err = e; return e instanceof LlmError; });
    assert.equal(err.status, 400);
    assert.equal(transport.createCalls, 1, '400 is definitive: no retry, no fallback');
  });

  test('B2 a 400 body mentioning "39 strategies" is still a definitive 400', async () => {
    transport.queue.push([400, { type: 'invalid_request_error', message: 'Input rejected: 39 strategies detected' }]);
    let err;
    await assert.rejects(() => ask(client({ maxAttempts: 3, fallbackModel: 'backup' })), (e) => { err = e; return e instanceof LlmError; });
    assert.equal(err.status, 400);
    assert.equal(transport.createCalls, 1);
  });

  test('B3 a 429 (RateLimitError-shaped APIError) IS retryable -> every attempt + the fallback', async () => {
    transport.queue.push([429, { message: 'rate limited' }], [429, { message: 'rate limited' }], [429, { message: 'rate limited' }], [200, OK_BODY]);
    await ask(client({ maxAttempts: 3, fallbackModel: 'backup' }));
    assert.equal(transport.createCalls, 4, '3 primary attempts then 1 fallback');
    assert.deepEqual(transport.seen.map((s) => s.payload.model), ['bulk-m', 'bulk-m', 'bulk-m', 'backup']);
  });

  test('B4 a 5xx APIError is retryable and surfaces LlmError(status 5xx)', async () => {
    transport.queue.push([502, { message: 'bad gateway' }]);
    let err;
    await assert.rejects(() => ask(client({ maxAttempts: 1 })), (e) => { err = e; return e instanceof LlmError; });
    assert.equal(err.status, 502);
    assert.equal(transport.createCalls, 1);
  });
});

describe('QA llm request compatibility — propagation', () => {
  test('C1 a retryable 5xx retries the SAME tier model (frontier)', async () => {
    transport.queue.push([503, { message: 'busy' }], [503, { message: 'busy' }], [200, OK_BODY]);
    await ask(client({ maxAttempts: 5 }), { tier: 'frontier' });
    assert.equal(transport.createCalls, 3);
    assert.ok(transport.seen.every((s) => s.payload.model === 'front-m'));
  });

  test('C2 after exhaustion the fallback swaps ONLY the model name (same prompt, tier label kept)', async () => {
    transport.queue.push([500, { message: 'down' }], [200, OK_BODY]);
    const logs = [];
    const llm = client({ maxAttempts: 1, fallbackModel: 'backup-m', logger: { info: (r) => logs.push(r), warn: () => {} } });
    await ask(llm, { tier: 'frontier' });
    assert.deepEqual(transport.seen.map((s) => s.payload.model), ['front-m', 'backup-m']);
    assert.equal(transport.seen[1].payload.messages[0].content, transport.seen[0].payload.messages[0].content, 'system prompt unchanged on fallback');
    assert.equal(logs.at(-1).fallback, true);
    assert.equal(logs.at(-1).tier, 'frontier', 'fallback logged under the ORIGINAL tier label');
  });
});

describe('QA llm request compatibility — network backstop', () => {
  test('D1 create() is used and the throwing fetch guard records ZERO attempts', async () => {
    await ask(client());
    assert.equal(transport.fetchAttempts, 0, 'the real fetch guard must never be reached');
    assert.equal(transport.createCalls, 1);
  });

  test('D2 the guard throws if a real fetch is somehow attempted (fail-closed proof)', () => {
    assert.throws(() => globalThis.fetch('https://integrate.api.nvidia.com/v1/chat/completions'), /QA_GUARD/);
    assert.equal(transport.fetchAttempts, 1);
    transport.fetchAttempts = 0; // reset the deliberate probe
  });
});
} // end if (!MockModuleUnavailable)
