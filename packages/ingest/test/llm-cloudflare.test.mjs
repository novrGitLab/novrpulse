import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Cloudflare Workers AI transport.
 *
 * The transport is selected by config (`cloudflare.accountId` + `apiToken`),
 * NOT by an OpenAI SDK client — so we stub the global `fetch` and assert the
 * request URL/shape and that the SAME parse+schema pipeline runs for both the
 * bulk (classification) and frontier (rewriter) tiers. No network is used.
 */

// The OpenAI SDK must never be constructed on the Cloudflare path; fail loudly
// if it is, so a regression that bypasses the transport is caught here.
class FailingOpenAI {
  constructor() {
    throw new Error('OpenAI SDK must not be constructed on the Cloudflare path');
  }
}
mock.module('openai', { defaultExport: FailingOpenAI });

const { createLlm, LlmError } = await import('../src/llm/index.js');

const realFetch = globalThis.fetch;
const calls = [];

function okCloudflare(content, { reasoning } = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      result: { choices: [{ index: 0, message: { role: 'assistant', content, reasoning } }] },
      errors: [],
    }),
  };
}

const cf = { accountId: 'acct123', apiToken: 'cf-token' };
const baseConfig = (over = {}) => ({
  apiKey: 'ignored',
  bulkModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  frontierModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  maxAttempts: 1,
  cloudflare: cf,
  ...over,
});

beforeEach(() => {
  calls.length = 0;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return okCloudflare(JSON.stringify({ stub: true }));
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('llm: Cloudflare Workers AI transport', () => {
  test('routes a BULK (classification) call to /ai/run/<model> with bearer auth', async () => {
    const llm = createLlm(baseConfig());
    const out = await llm.complete({ tier: 'bulk', system: 'sys', prompt: 'stories', schema: { type: 'object' } });

    assert.deepEqual(out, { stub: true });
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      'https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    );
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.authorization, 'Bearer cf-token');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.messages[0].role, 'system');
    assert.equal(body.messages[0].content, 'sys');
    assert.equal(body.messages[1].content, 'stories');
    assert.ok(Number.isInteger(body.max_tokens));
  });

  test('routes a FRONTIER (rewriter) call to the frontier model on the same transport', async () => {
    const llm = createLlm(
      baseConfig({ bulkModel: '@cf/bulk', frontierModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }),
    );
    await llm.complete({ tier: 'frontier', system: 'sys', prompt: 'rewrite', schema: { type: 'object' } });

    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/ai\/run\/@cf\/meta\/llama-3\.3-70b-instruct-fp8-fast$/);
    assert.equal(llm.model('frontier'), '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  });

  test('extracts fenced JSON and validates against the schema', async () => {
    globalThis.fetch = async () => okCloudflare('```json\n{"sufficient":true,"headline":"H"}\n```');
    const schema = {
      type: 'object',
      required: ['sufficient', 'headline'],
      properties: { sufficient: { type: 'boolean' }, headline: { type: 'string' } },
    };
    const llm = createLlm(baseConfig());
    const out = await llm.complete({ tier: 'frontier', system: 's', prompt: 'p', schema });
    assert.deepEqual(out, { sufficient: true, headline: 'H' });
  });

  test('rejects off-schema output with a retryable LlmError (shared validation)', async () => {
    globalThis.fetch = async () => okCloudflare(JSON.stringify({ wrong: true }));
    const llm = createLlm(baseConfig());
    await assert.rejects(
      () => llm.complete({ tier: 'bulk', system: 's', prompt: 'p', schema: { type: 'object', required: ['ok'] } }),
      (e) => e instanceof LlmError && e.retryableOutput === true && /schema/.test(e.message),
    );
  });

  test('surfaces a provider error (success:false) as a non-retryable LlmError', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: false, errors: [{ message: 'No such model' }] }),
    });
    const llm = createLlm(baseConfig());
    await assert.rejects(
      () => llm.complete({ tier: 'bulk', system: 's', prompt: 'p', schema: { type: 'object' } }),
      (e) => e instanceof LlmError && /No such model/.test(e.message),
    );
  });

  test('does NOT read reasoning text unless explicitly opted in', async () => {
    globalThis.fetch = async () =>
      okCloudflare('', { reasoning: JSON.stringify({ fromReasoning: true }) });
    const llm = createLlm(baseConfig());
    await assert.rejects(
      () => llm.complete({ tier: 'bulk', system: 's', prompt: 'p', schema: { type: 'object' } }),
      (e) => e instanceof LlmError && /non-JSON/.test(e.message),
    );
  });

  test('reads reasoning_content only when reasoningContentAsText is opted in', async () => {
    globalThis.fetch = async () =>
      okCloudflare('', { reasoning: JSON.stringify({ fromReasoning: true }) });
    const llm = createLlm(baseConfig({ reasoningContentAsText: true }));
    const out = await llm.complete({ tier: 'bulk', system: 's', prompt: 'p', schema: { type: 'object' } });
    assert.deepEqual(out, { fromReasoning: true });
  });

  test('falls back to the OpenAI path when Cloudflare is NOT configured', async () => {
    // With no cloudflare config the OpenAI SDK is constructed — which the mock
    // makes throw, proving the transport is not selected.
    const llm = createLlm({
      apiKey: 'k',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      bulkModel: 'bulk',
      frontierModel: 'f',
      maxAttempts: 1,
    });
    await assert.rejects(
      () => llm.complete({ tier: 'bulk', system: 's', prompt: 'p', schema: { type: 'object' } }),
      /OpenAI SDK must not be constructed/,
    );
  });
});

// -----------------------------------------------------------------------------
// Per-tier provider routing: bulk ? Cloudflare, frontier ? NVIDIA (OpenAI SDK).
// Proves the split that offloads drafting from the bulk quota.
// -----------------------------------------------------------------------------

describe('llm: per-tier provider routing', () => {
  test('bulk resolves to Cloudflare while frontier resolves to a different provider/model', async () => {
    const cfCalls = [];
    globalThis.fetch = async (url, init) => {
      cfCalls.push({ url, init });
      return okCloudflare(JSON.stringify({ via: 'cloudflare' }));
    };

    const llm = createLlm({
      apiKey: 'top',
      baseUrl: 'https://api.groq.com/openai/v1',
      bulkModel: 'openai/gpt-oss-20b',
      frontierModel: 'openai/gpt-oss-20b',
      maxAttempts: 1,
      cloudflare: { accountId: 'acct', apiToken: 'tok' },
      tiers: {
        bulk: { provider: 'cloudflare', cloudflare: { accountId: 'acct', apiToken: 'tok' }, model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
        frontier: { provider: 'nvidia', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: 'nv', model: 'qwen/qwen4-35b-a3b' },
      },
    });

    // Bulk ? Cloudflare REST endpoint (global fetch mock).
    const bulk = await llm.complete({ tier: 'bulk', system: 's', prompt: 'p', schema: { type: 'object' } });
    assert.deepEqual(bulk, { via: 'cloudflare' });
    assert.equal(cfCalls.length, 1);
    assert.match(cfCalls[0].url, /api\.cloudflare\.com\/client\/v4\/accounts\/acct\/ai\/run\/@cf\/meta\/llama-3\.3-70b-instruct-fp8-fast$/);

    // The accessor reflects per-tier models.
    assert.equal(llm.model('bulk'), '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    assert.equal(llm.model('frontier'), 'qwen/qwen4-35b-a3b');
  });

  test('a frontier tier WITHOUT a provider override still uses Cloudflare when top-level CF is set', async () => {
    globalThis.fetch = async () => okCloudflare(JSON.stringify({ ok: true }));
    const llm = createLlm(baseConfig({ frontierModel: 'openai/gpt-oss-20b' }));
    const out = await llm.complete({ tier: 'frontier', system: 's', prompt: 'p', schema: { type: 'object' } });
    assert.deepEqual(out, { ok: true });
  });
});

// -----------------------------------------------------------------------------
// Per-tier provider fallback: when the primary (Cloudflare) is exhausted, the
// tier's fallback provider (OpenAI-compatible, e.g. Groq) is tried once.
// -----------------------------------------------------------------------------

describe('llm: per-tier provider fallback', () => {
  test('a Cloudflare failure falls back to the tier fallback provider', async () => {
    // Primary Cloudflare call fails (quota exhaustion shape: success:false).
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: false, errors: [{ message: 'you have used up your daily free allocation of 10,000 neurons' }] }),
    });
    const llm = createLlm({
      apiKey: 'groqkey',
      baseUrl: 'https://api.groq.com/openai/v1',
      bulkModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      frontierModel: 'x',
      maxAttempts: 1,
      cloudflare: { accountId: 'a', apiToken: 't' },
      tiers: {
        bulk: {
          provider: 'cloudflare',
          cloudflare: { accountId: 'a', apiToken: 't' },
          model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
          fallback: { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'groqkey', model: 'openai/gpt-oss-20b' },
        },
      },
    });
    // The fallback uses the OpenAI SDK (mocked to throw in this suite), so a
    // fallback ATTEMPT is proven by the error coming from the OpenAI path rather
    // than the Cloudflare one.
    await assert.rejects(
      () => llm.complete({ tier: 'bulk', system: 's', prompt: 'p', schema: { type: 'object' } }),
      (e) => /OpenAI SDK must not be constructed/.test(e.message),
    );
  });

  test('the accessor/model still reflect the primary tier, not the fallback', () => {
    const llm = createLlm({
      apiKey: 'k', baseUrl: 'https://api.groq.com/openai/v1', bulkModel: 'bulk', frontierModel: 'f', maxAttempts: 1,
      cloudflare: { accountId: 'a', apiToken: 't' },
      tiers: { bulk: { provider: 'cloudflare', cloudflare: { accountId: 'a', apiToken: 't' }, model: '@cf/x', fallback: { model: 'openai/gpt-oss-20b', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'k' } } },
    });
    assert.equal(llm.model('bulk'), '@cf/x');
  });
});
