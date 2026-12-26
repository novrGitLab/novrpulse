import OpenAI from 'openai';
import net from 'node:net';

import { assertFetchable, FetchError } from '../fetch/index.js';

/**
 * Provider-agnostic LLM client for the ingestion engine.
 *
 * OpenAI-compatible by design (NVIDIA NIM, OpenAI, Mistral, OpenRouter all
 * expose this shape), so the provider is a config choice:
 *   { apiKey, baseUrl, bulkModel, frontierModel, ... }
 *
 * Two tiers: a cheap `bulk` model for tagging/extraction, a `frontier` model for
 * summaries/analysis. Structured output only: every call passes a JSON schema and
 * the result is validated before it is returned.
 *
 * No app dependencies — config is injected at construction.
 */

export class LlmError extends Error {
  constructor(message, { status, raw, retryableOutput = false } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.raw = raw;
    this.retryableOutput = retryableOutput;
  }
}

/** Validate a value against a minimal schema descriptor (type/required/enum/items). */
export function validateSchema(value, schema) {
  const errors = [];
  check(value, schema, '$', errors);
  return { ok: errors.length === 0, errors };
}

function check(value, schema, path, errors) {
  if (!schema) return;
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${path}: expected object`);
      return;
    }
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${path}.${key}: missing required`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in value) check(value[key], sub, `${path}.${key}`, errors);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array`);
      return;
    }
    if (schema.items) value.forEach((v, i) => check(v, schema.items, `${path}[${i}]`, errors));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string`);
  } else if (schema.type === 'number') {
    if (typeof value !== 'number') errors.push(`${path}: expected number`);
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} not one of ${JSON.stringify(schema.enum)}`);
  }
}

/** Strip a ```json ... ``` fence if the model wrapped its output. */
export function extractJson(text) {
  if (typeof text !== 'string') return text;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return body.trim();
  return body.slice(start, end + 1);
}

/**
 * True only for a strictly loopback base URL. Used to scope the
 * `allowLocalBaseUrl` opt-in to loopback, so it can never permit a
 * link-local/metadata/private address (which the guard also reports as EBADIP).
 */
export function isLoopbackUrl(url) {
  let host;
  try {
    // IPv6 hosts keep their brackets in URL.hostname; strip them before matching.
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
 * Create an LLM client bound to a config object.
 *
 * @param {object} config
 * @param {string} config.apiKey
 * @param {string} [config.baseUrl]
 * @param {boolean} [config.allowLocalBaseUrl=false] opt in to a loopback base URL
 * @param {string} config.bulkModel
 * @param {string} config.frontierModel
 * @param {string} [config.provider] informational label only (never used to branch)
 * @param {object} [config.cloudflare] Cloudflare Workers AI transport. When
 *   BOTH `accountId` and `apiToken` are set, every call is dispatched to the
 *   Workers AI REST endpoint (`/client/v4/accounts/{id}/ai/run/{model}`)
 *   instead of the OpenAI SDK — the same model string is used verbatim (e.g.
 *   `@cf/meta/llama-3.3-70b-instruct-fp8-fast`). All retry, fallback, JSON
 *   extraction and schema validation below are shared by both transports, so a
 *   provider swap is a config change, never a per-feature change.
 * @param {string} [config.cloudflare.accountId]
 * @param {string} [config.cloudflare.apiToken]
 * @param {string} [config.cloudflare.baseUrl] override the API origin (testing)
 * @param {string} [config.fallbackModel] one model-string swap attempted after primary exhaustion
 * @param {string} [config.fallbackBaseUrl] optional baseUrl for the fallback attempt
 * @param {string} [config.fallbackApiKey] optional apiKey for the fallback attempt
 * @param {boolean} [config.jsonMode=true] when false, do not send `response_format`
 * @param {boolean} [config.reasoningContentAsText=false] read `reasoning_content` ONLY when content is empty
 * @param {number} [config.maxAttempts=3]
 * @param {number} [config.sdkMaxRetries] override the OpenAI client's transport retries
 * @param {number} [config.timeoutMs=60000]
 * @param {number} [config.maxTokens=1024]
 * @param {number} [config.temperature=0.2]
 * @param {object} [config.logger]
 */
export function createLlm(config) {
  if (!config?.apiKey) throw new Error('createLlm: apiKey is required');
  const tierModel = { bulk: config.bulkModel, frontier: config.frontierModel };
  const provider = config.provider || 'openai-compatible';
  const jsonMode = config.jsonMode !== false; // default true

  // Per-tier provider overrides (optional). Each tier may route to its own
  // provider/quota, e.g. bulk → Cloudflare and frontier → NVIDIA, so a busy
  // bulk workload never exhausts the drafting quota (and vice-versa). An
  // override is a partial `{ provider, baseUrl, apiKey, model, cloudflare }`;
  // any field it omits falls back to the top-level config. No override = the
  // single-provider behaviour is unchanged.
  const tierOverrides = config.tiers && typeof config.tiers === 'object' ? config.tiers : {};

  /**
   * Resolve the effective transport for a tier: its override merged over the
   * top-level defaults. Returns the model, baseUrl, apiKey, a Cloudflare config
   * (only when that tier/provider is genuinely Cloudflare) and a stable key.
   */
  function resolveTier(tier) {
    const o = (tierOverrides[tier] && typeof tierOverrides[tier] === 'object') ? tierOverrides[tier] : {};
    const hasTopCf = Boolean(config.cloudflare?.accountId && config.cloudflare?.apiToken);
    // The tier may name its own Cloudflare config explicitly, or inherit the
    // top-level one. Top-level Cloudflare is used whenever credentials exist and
    // the tier did not explicitly choose a different provider (preserves the
    // original single-provider behaviour where top-level Cloudflare "just works").
    const explicitProvider = o.provider; // undefined = inherit
    const useInheritedCf = explicitProvider === undefined
      ? hasTopCf
      : explicitProvider === 'cloudflare' && hasTopCf;
    const cfForTier = Object.prototype.hasOwnProperty.call(o, 'cloudflare')
      ? (o.cloudflare?.accountId && o.cloudflare?.apiToken ? o.cloudflare : null)
      : (useInheritedCf ? config.cloudflare : null);
    const effProvider = explicitProvider || (cfForTier ? 'cloudflare' : provider);
    // Optional per-tier PROVIDER fallback (e.g. bulk Cloudflare → Groq when the
    // Workers AI neuron quota is exhausted). A full provider descriptor; only a
    // complete one is used.
    const fb = o.fallback && typeof o.fallback === 'object' ? o.fallback : null;
    const fallback = fb && fb.model
      ? {
          model: fb.model,
          baseUrl: fb.baseUrl ?? config.baseUrl,
          apiKey: fb.apiKey ?? config.apiKey,
          cloudflare: fb.cloudflare?.accountId && fb.cloudflare?.apiToken ? fb.cloudflare : null,
        }
      : null;
    return {
      tier,
      provider: effProvider,
      model: o.model || tierModel[tier] || tierModel.bulk,
      baseUrl: o.baseUrl ?? config.baseUrl,
      apiKey: o.apiKey ?? config.apiKey,
      cloudflare: cfForTier,
      fallback,
    };
  }

  // Cloudflare Workers AI transport (optional), plus per-tier Cloudflare
  // selection in `resolveTier`. When a tier resolves to Cloudflare, its calls
  // go to `/ai/run/{model}`; otherwise the OpenAI SDK path is unchanged.

  /**
   * One Cloudflare Workers AI call for a single model. Returns the assistant
   * text (same contract as the OpenAI path) so the shared parse/schema logic
   * below is identical for both transports.
   */
  async function cloudflareOnce({ cf, model, system, prompt, maxTokens, signal }) {
    const base = (cf.baseUrl || 'https://api.cloudflare.com').replace(/\/$/, '');
    const url = `${base}/client/v4/accounts/${cf.accountId}/ai/run/${model}`;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cf.apiToken}`,
        },
        body: JSON.stringify({
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
          temperature: config.temperature ?? 0.2,
          max_tokens: maxTokens ?? config.maxTokens ?? 1024,
        }),
      });
    } catch (err) {
      throw new LlmError(`Cloudflare request failed: ${err.message}`, { status: err?.status });
    }
    let payload;
    try {
      payload = await res.json();
    } catch {
      throw new LlmError(`Cloudflare returned non-JSON envelope (HTTP ${res.status})`, { status: res.status });
    }
    if (!res.ok || payload?.success === false) {
      const message = Array.isArray(payload?.errors) && payload.errors.length
        ? payload.errors.map((e) => e?.message || JSON.stringify(e)).join('; ')
        : `HTTP ${res.status}`;
      throw new LlmError(`Cloudflare request failed: ${message}`, { status: res.status });
    }
    // Workers AI returns an OpenAI-shaped object nested under `result`; some
    // models answer in `response` instead. Reasoning text is NEVER read unless
    // the caller explicitly opted in (same rule as the OpenAI path). Cloudflare
    // names that field `reasoning`; the OpenAI path uses `reasoning_content`.
    const message = payload?.result?.choices?.[0]?.message ?? {};
    if (config.reasoningContentAsText === true && !message.content) {
      const reasoning = message.reasoning_content ?? message.reasoning;
      if (reasoning) return reasoning;
    }
    return message.content ?? payload?.result?.response ?? '';
  }

  // Clients are memoised per credential/baseUrl pair so the primary and an
  // optionally-different fallback target each keep a single SDK client.
  const clients = new Map();
  function clientKey({ baseUrl, apiKey }) {
    return `${baseUrl ?? ''}\u0000${apiKey ?? ''}`;
  }

  // Trust boundary: the base URL decides where the API key AND the full text of
  // crawled articles are POSTed. It is operator-configurable, so it is treated as
  // untrusted and re-validated with the same SSRF guard used for crawled feeds.
  // Loopback (e.g. a self-hosted Ollama at http://localhost:11434/v1) is allowed
  // ONLY when explicitly opted in via `allowLocalBaseUrl` — never by default.
  async function assertSafeBaseUrl(baseUrl) {
    if (!baseUrl) return; // no override: the SDK default (public OpenAI) is used
    try {
      await assertFetchable(baseUrl);
      return;
    } catch (err) {
      // Opt-in escape hatch: permit loopback ONLY. The guard collapses every
      // blocked address to EBADIP/EBADHOST, so narrow it here with an explicit
      // loopback check — never let a link-local/metadata/private IP through.
      if (config.allowLocalBaseUrl === true && err instanceof FetchError && isLoopbackUrl(baseUrl)) {
        return;
      }
      const error = new LlmError(`Invalid LLM baseUrl "${baseUrl}": ${err.message}`, { status: err.status });
      error.configError = true; // permanent: do not retry a bad configuration
      throw error;
    }
  }

  async function getClient({ baseUrl, apiKey }) {
    const key = clientKey({ baseUrl, apiKey });
    let client = clients.get(key);
    if (!client) {
      await assertSafeBaseUrl(baseUrl);
      client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: config.timeoutMs, maxRetries: config.sdkMaxRetries });
      clients.set(key, client);
    }
    return client;
  }

  /**
   * Shape one structured `complete()` call's per-call log record.
   * Usage is omitted (never fabricated) when the provider does not report it.
   */
  function logRecord({ model, tier, attempt, startedAt, fallback, finishReason, usage, targetProvider }) {
    const record = {
      // Report the ACTUAL transport/provider that served this call, not the
      // static configured label: a Cloudflare tier logs "cloudflare", a
      // per-tier fallback logs its own provider, etc.
      provider: targetProvider || provider,
      model,
      tier,
      attempt,
      latencyMs: Date.now() - startedAt,
      finishReason: finishReason ?? null,
      fallback,
    };
    if (usage) record.usage = usage;
    config.logger?.info?.(record, 'LLM call');
  }

  /** Extract prompt/completion token counts only when the provider supplied them. */
  function usageOf(res) {
    const promptTokens = res?.usage?.prompt_tokens;
    const completionTokens = res?.usage?.completion_tokens;
    if (typeof promptTokens !== 'number' && typeof completionTokens !== 'number') return undefined;
    return { promptTokens, completionTokens };
  }

  /** The assistant text, reading `reasoning_content` ONLY when explicitly opted in. */
  function assistantText(res) {
    const message = res?.choices?.[0]?.message ?? {};
    if (config.reasoningContentAsText === true && !message.content && message.reasoning_content) {
      return message.reasoning_content;
    }
    return message.content ?? '';
  }

  /** One request attempt against a specific model/credential target. */
  async function requestOnce({ model, tier, target, system, prompt, schema, maxTokens, attempt, signal }) {
    const startedAt = Date.now();

    // Cloudflare transport (when this tier resolves to Cloudflare) short-circuits
    // the OpenAI path. The SAME model string and the SAME parse/schema/retry
    // logic below apply, so classification, drafting and the rewriter all share
    // one code path — only the transport differs per tier.
    if (target.cf) {
      const text = await cloudflareOnce({ cf: target.cf, model, system, prompt, maxTokens, signal });
      let parsed;
      try {
        parsed = JSON.parse(extractJson(text));
      } catch {
        throw new LlmError('LLM returned non-JSON output', { raw: text, retryableOutput: true });
      }
      const { ok, errors } = validateSchema(parsed, schema);
      if (!ok) throw new LlmError(`LLM output failed schema: ${errors.join('; ')}`, { raw: text, retryableOutput: true });
      logRecord({ model, tier, attempt, startedAt, fallback: Boolean(target.fallback), finishReason: null, usage: undefined, targetProvider: target.provider || 'cloudflare' });
      return parsed;
    }

    const client = await getClient(target);
    let res;
    try {
      const payload = {
        model,
        temperature: config.temperature ?? 0.2,
        max_tokens: maxTokens ?? config.maxTokens ?? 1024,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
      };
      // `response_format` is sent only when the model is known to honour it; a
      // reasoning model that ignores it is opted out via `jsonMode: false`.
      if (jsonMode) payload.response_format = { type: 'json_object' };
      if (config.disableThinking) payload.chat_template_kwargs = { enable_thinking: false };
      res = await client.chat.completions.create(payload, signal ? { signal } : undefined);
    } catch (err) {
      throw new LlmError(`LLM request failed: ${err.message}`, { status: err.status ?? err.response?.status });
    }

    const text = assistantText(res);
    let parsed;
    try {
      parsed = JSON.parse(extractJson(text));
    } catch {
      throw new LlmError('LLM returned non-JSON output', { raw: text, retryableOutput: true });
    }
    const { ok, errors } = validateSchema(parsed, schema);
    if (!ok) throw new LlmError(`LLM output failed schema: ${errors.join('; ')}`, { raw: text, retryableOutput: true });
    logRecord({
      model,
      tier,
      attempt,
      startedAt,
      fallback: Boolean(target.fallback),
      finishReason: res.choices?.[0]?.finish_reason,
      usage: usageOf(res),
      targetProvider: target.provider,
    });
    return parsed;
  }

  /**
   * Run a structured completion.
   * @returns {Promise<object>} validated parsed object
   */
  async function complete({ tier = 'bulk', system, prompt, schema, maxTokens, signal }) {
    // Resolve the EFFECTIVE provider for this tier: a per-tier override (e.g.
    // frontier → NVIDIA) merged over the top-level default (e.g. bulk →
    // Cloudflare). Model/credentials/transport are all tier-scoped.
    const r = resolveTier(tier);
    const model = r.model;
    if (!model) throw new LlmError(`No model configured for tier "${tier}"`);

    // Validate and construct (or reuse) the client before the retry loop, so a
    // bad baseUrl fails fast with its own error instead of being re-wrapped as a
    // transient request failure and retried. A Cloudflare tier has no OpenAI
    // client to construct, so it is skipped here.
    const primary = { baseUrl: r.baseUrl, apiKey: r.apiKey, cf: r.cloudflare, fallback: false, provider: r.provider };
    if (!r.cloudflare) await getClient(primary);

    const maxAttempts = config.maxAttempts ?? 3;
    let lastErr;
    let exhaustedRetryable = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await requestOnce({ model, tier, target: primary, system, prompt, schema, maxTokens, attempt, signal });
      } catch (err) {
        signal?.throwIfAborted();
        lastErr = err;
        const retryable =
          err instanceof LlmError &&
          !err.configError &&
          (err.retryableOutput || err.status === undefined || err.status === 429 || err.status >= 500);
        if (!retryable) break; // definitive provider failures (such as 400) do not retry
        if (attempt >= maxAttempts) {
          exhaustedRetryable = true;
          break;
        }
        await new Promise((r) => setTimeout(r, Math.min(2000, 300 * 2 ** (attempt - 1))));
      }
    }

    // PER-TIER PROVIDER FALLBACK — when the tier names a fallback provider (e.g.
    // bulk Cloudflare → Groq), try it once after ANY non-config primary failure.
    // This is what makes the pipeline resilient to one provider's quota running
    // out (Cloudflare's 10k neurons/day) without changing the primary. It runs
    // before the same-transport model swap below.
    if (r.fallback && lastErr && !lastErr.configError) {
      const fb = r.fallback;
      config.logger?.warn?.(
        { tier, fromProvider: r.provider, toModel: fb.model, reason: lastErr?.message },
        'LLM tier exhausted; trying per-tier provider fallback',
      );
      const fbTarget = { baseUrl: fb.baseUrl, apiKey: fb.apiKey, cf: fb.cloudflare, fallback: true, provider: fb.provider || 'fallback' };
      try {
        if (!fb.cloudflare) await getClient(fbTarget);
        return await requestOnce({
          model: fb.model,
          tier,
          target: fbTarget,
          system,
          prompt,
          schema,
          maxTokens,
          attempt: maxAttempts + 1,
          signal,
        });
      } catch (err) {
        signal?.throwIfAborted();
        lastErr = err;
      }
    }

    // Fallback is a single model-string swap, not a provider abstraction: one
    // attempt against another model (same credentials/baseUrl unless the operator
    // supplied an override). Only after the primary is *exhausted* on a retryable
    // failure — never after a definitive error. No chain, no circuit breaker.
    if (exhaustedRetryable && config.fallbackModel && config.fallbackModel !== model) {
      config.logger?.warn?.(
        { fromModel: model, toModel: config.fallbackModel, reason: lastErr?.message },
        'LLM primary exhausted; trying fallback model',
      );
      try {
        return await requestOnce({
          model: config.fallbackModel,
          tier,
          target: {
            // `||` (not `??`): an empty-string override means "use the primary".
            baseUrl: config.fallbackBaseUrl || r.baseUrl,
            apiKey: config.fallbackApiKey || r.apiKey,
            // A fallback keeps the tier's transport (Cloudflare stays Cloudflare)
            // unless the operator points it at a different base URL, in which
            // case the OpenAI path is used (no cross-provider Cf→OpenAI hop).
            cf: config.fallbackBaseUrl ? null : r.cloudflare,
            fallback: true,
            provider: config.fallbackBaseUrl ? 'fallback' : r.provider,
          },
          system,
          prompt,
          schema,
          maxTokens,
          attempt: maxAttempts + 1,
          signal,
        });
      } catch (err) {
        signal?.throwIfAborted();
        lastErr = err;
      }
    }

    config.logger?.warn?.({ tier, model, message: lastErr?.message }, 'LLM call failed');
    throw lastErr;
  }

  return { complete, isConfigured: () => Boolean(config.apiKey), model: (tier) => resolveTier(tier).model };
}

export default { createLlm, validateSchema, extractJson, LlmError, isLoopbackUrl };
