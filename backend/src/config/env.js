import dotenv from 'dotenv';

dotenv.config();

function required(key, fallback) {
  const value = process.env[key] ?? fallback;
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

/**
 * Known placeholder/example secrets that must never be accepted as real in
 * production. Compared case-insensitively after trimming.
 */
const INSECURE_SECRETS = new Set([
  'dev_secret_change_me',
  'replace_with_a_long_random_string',
  'changeme',
  'secret',
  'your_secret_here',
]);

/**
 * Validate a secret and fail closed in production.
 *
 * Rejects (in production) a secret that is missing, whitespace-padded, too
 * short, low-entropy, or a known placeholder. The value is **never** included
 * in the thrown message or logs — only the variable name and the requirement.
 *
 * Exported so it can be unit-tested in isolation (the frozen `config` object
 * makes the module hard to re-import with different env values).
 *
 * @param {string} key
 * @param {object} [opts]
 * @param {number} [opts.minLength=32]
 * @param {string} [opts.fallback]   dev-only fallback used when not in production
 * @param {boolean} [opts.allowInsecure]  when true (non-production), the
 *   fallback is permitted and a warning is logged
 * @param {boolean} [opts.warn]      set false to suppress the dev warning (tests)
 * @returns {string}
 */
export function validatedSecret(key, { minLength = 32, fallback = '', allowInsecure = false, warn = true } = {}) {
  const raw = process.env[key];
  const present = typeof raw === 'string' && raw.trim() !== '';

  if (!present) {
    if (allowInsecure) {
      if (warn) {
        console.error(
          `[config] ${key} is not set; using an insecure development fallback. This is refused in production.`,
        );
      }
      return fallback;
    }
    throw new Error(`Missing required environment variable: ${key} (must be set in production)`);
  }

  // Reject whitespace padding: a padded value is a misconfiguration and would
  // otherwise pass the length/entropy checks with a guessable core.
  const value = raw;
  if (value !== value.trim()) {
    throw new Error(`${key} must not contain leading or trailing whitespace`);
  }

  const distinct = new Set(value).size;
  const placeholder = INSECURE_SECRETS.has(value.toLowerCase());

  if (placeholder || value.length < minLength || distinct < 5) {
    if (allowInsecure) {
      if (warn) {
        console.error(
          `[config] ${key} is weak (placeholder, shorter than ${minLength} chars, or low entropy). Allowed only outside production.`,
        );
      }
      return value;
    }
    // Deliberately does not echo the offending value.
    throw new Error(
      `${key} is insecure: it must be at least ${minLength} characters, avoid known placeholders, and not be repeated characters`,
    );
  }

  return value;
}

function asInt(key, fallback) {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : fallback;
}

function asExpiry(key, fallback) {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) return raw;

  const days = Number(raw);
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error(`${key} must be a positive whole number of days (e.g. 7 or 7d), got "${raw}"`);
  }
  return `${days}d`;
}

// The LLM provider is an informational label, but an EXPLICIT OpenAI-compatible
// choice (Groq/Cerebras) must not be silently overridden by the optional
// Cloudflare Workers AI transport left in an older deployment's environment.
// Cloudflare stays available when the provider is `cloudflare`, or for the
// legacy NVIDIA default that historically paired with it.
const llmProvider = process.env.NP_LLM_PROVIDER || 'groq';
const useCloudflareTransport = !['groq', 'cerebras', 'openai-compatible'].includes(llmProvider);
const nvidiaNimBaseUrl = 'https://integrate.api.nvidia.com/v1';

function nimKeyFor(baseUrl, key) {
  return baseUrl?.trim().replace(/\/+$/, '') === nvidiaNimBaseUrl ? key : undefined;
}

/**
 * Build the per-tier provider routing map (see `config.novrpulse.llm.tiers`).
 * Each tier gets a full partial override ONLY when the provider it names is
 * actually configured; otherwise the tier is omitted and the top-level provider
 * (all-Groq default) is used for it. This is deliberately fail-soft: a missing
 * NVIDIA key or Cloudflare account must never break the working default.
 *
 *   bulk    → Cloudflare Workers AI (classification/dedup/tagging)
 *   frontier → NVIDIA integrate API (drafts/rewrites/summaries)
 *
 * Provider selection per tier is via NP_BULK_PROVIDER / NP_FRONTIER_PROVIDER
 * (`cloudflare` | `nvidia` | anything else = inherit top-level).
 */
function buildTierRouting({ frontierModel, cloudflare, nvidia, bulkFallback }) {
  const tiers = {};

  const bulkProvider = (process.env.NP_BULK_PROVIDER || 'cloudflare').toLowerCase();
  if (bulkProvider === 'cloudflare' && cloudflare.accountId && cloudflare.apiToken) {
    tiers.bulk = {
      provider: 'cloudflare',
      cloudflare,
      model: process.env.NP_BULK_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    };
    // When Cloudflare's 10k-neuron/day free quota is exhausted (or it errors),
    // the tier-client falls back to an OpenAI-compatible provider so dedup and
    // classification still complete. Only attached when a fallback key exists.
    if (bulkFallback && bulkFallback.apiKey && bulkFallback.model) {
      tiers.bulk.fallback = {
        provider: bulkFallback.provider,
        baseUrl: bulkFallback.baseUrl,
        apiKey: bulkFallback.apiKey,
        model: bulkFallback.model,
      };
    }
    // Classification shares the bulk tier (CLASSIFY_TIER === 'bulk').
  }

  const frontierProvider = (process.env.NP_FRONTIER_PROVIDER || 'nvidia').toLowerCase();
  if (frontierProvider === 'nvidia' && nvidia.apiKey) {
    // Pick the NVIDIA model: explicit NP_NVIDIA_MODEL wins; otherwise inherit
    // NP_FRONTIER_MODEL ONLY if it is a plausible NVIDIA slug (never a Cloudflare
    // `@cf/...` id, which would 404 against the NVIDIA API); else the default.
    const inheritedOk = frontierModel && !frontierModel.startsWith('@cf/');
    tiers.frontier = {
      provider: 'nvidia',
      baseUrl: nvidia.baseUrl,
      apiKey: nvidia.apiKey,
      model: nvidia.model || (inheritedOk ? frontierModel : '') || 'qwen/qwen4-35b-a3b',
    };
  }

  return tiers;
}


export const config = {
  env: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: asInt('PORT', 4000),

  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',

  // SQLite keeps the internal deployment dependency-free (a single file)
  databaseUrl: required('DATABASE_URL', 'file:./dev.db'),

  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',

  jwt: {
    secret: validatedSecret('JWT_SECRET', {
      minLength: 32,
      fallback: 'dev_secret_change_me',
      allowInsecure: process.env.NODE_ENV !== 'production',
    }),
    expiresIn: asExpiry('JWT_EXPIRES_IN', '7d'),
  },

  // ── Plunk (email provider) ─────────────────────────────────────────────────
  // Plunk Cloud uses https://next-api.useplunk.com; a self-hosted deployment
  // points this at its own domain instead.
  plunk: {
    apiKey: process.env.PLUNK_API_KEY || '',
    baseUrl: process.env.PLUNK_BASE_URL || 'https://next-api.useplunk.com',
    // Secret expected in the `x-plunk-webhook-secret` header on
    // /api/webhooks/plunk (Plunk webhooks come from a Workflow Webhook step)
    webhookSecret: process.env.PLUNK_WEBHOOK_SECRET || '',
    rateLimit: {
      max: asInt('PLUNK_RATE_LIMIT_MAX', 480),
      windowMs: asInt('PLUNK_RATE_LIMIT_WINDOW_MS', 5 * 60 * 1000),
    },
  },

  logLevel: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),

  // Contact sync batching (Plunk bulk-subscribe accepts up to 1,000 IDs)
  syncBatchSize: asInt('SYNC_BATCH_SIZE', 500),

  // ── NovrPulse understanding layer (LLM) ──────────────────────────────────────
  // Any OpenAI-compatible endpoint works (Groq, Cerebras, NVIDIA NIM, OpenAI,
  // Mistral, OpenRouter, a self-hosted Ollama). `NP_LLM_*` are the current names;
  // the legacy NVIDIA/NIM vars and the lowercase `groq` key are kept as fallbacks
  // so existing deployments keep working. Groq is the default: it is fast,
  // generous and speaks the same OpenAI-compatible protocol, so no call site
  // branches on the provider. Configure Cerebras as the fallback target with
  // `NP_LLM_FALLBACK_*` (see backend/.env.example).
  novrpulse: {
    // The Plunk segment (by id or name) a Daily Briefing is sent to when the
    // caller does not pass `segments` explicitly. Empty means no segment is
    // configured, and a production publish then fails closed with
    // NO_SEGMENT_CONFIGURED (owner requirement 2026-11-25).
    pulseSegment: process.env.NP_PULSE_SEGMENT || '',
    breakingAiDailyLimit: Math.max(0, Math.min(100, asInt('NP_BREAKING_AI_DAILY_LIMIT', 20))),

    // Dedup auto-merge: when on (default), a `same_story` verdict at or above
    // `NP_DEDUP_AUTO_MERGE_CONFIDENCE` is ACCEPTED and grouped immediately —
    // the AI dedupes freely, with no human review queue. Set
    // NP_DEDUP_AUTO_MERGE=false to fall back to recording `pending` for review.
    dedup: {
      autoMerge: (process.env.NP_DEDUP_AUTO_MERGE ?? 'true').toLowerCase() !== 'false',
      autoMergeConfidence: Number(process.env.NP_DEDUP_AUTO_MERGE_CONFIDENCE ?? 0.75),
    },

    llm: {
      // When no API key is set the client runs in an inert state so non-LLM code
      // and tests still work; a real call throws a clear error.
      apiKey:
        process.env.NP_LLM_API_KEY ||
        process.env.GROQ_API_KEY ||
        process.env.groq ||
        process.env.NVIDIA_API_KEY ||
        '',
      baseUrl:
        process.env.NP_LLM_BASE_URL ||
        process.env.NIM_BASE_URL ||
        'https://api.groq.com/openai/v1',
      provider: llmProvider,

      // Cloudflare Workers AI transport (optional). When configured AND the
      // provider is not an explicit OpenAI-compatible choice, EVERY LLM tier is
      // dispatched to Cloudflare `/ai/run/{model}` instead of the OpenAI SDK.
      // Set `NP_LLM_PROVIDER=cloudflare` to keep using it. Unset = the
      // OpenAI-compatible path is used unchanged.
      cloudflare: useCloudflareTransport
        ? {
            accountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
            apiToken: process.env.CLOUDFLARE_AI_API_KEY || '',
            baseUrl: process.env.CLOUDFLARE_AI_BASE_URL || '',
          }
        : { accountId: '', apiToken: '', baseUrl: '' },

      // Cheap/fast tier: bulk tagging, entity extraction, classification.
      // Groq's gpt-oss-20b is the proven fast classifier (≈0.5–0.9s/story).
      bulkModel: process.env.NP_BULK_MODEL || 'openai/gpt-oss-20b',
      // Classification has its own fast model; edition suggestions still use bulk.
      classifyModel: process.env.NP_CLASSIFY_MODEL || 'openai/gpt-oss-20b',
      editionNimBaseUrl: nvidiaNimBaseUrl,
      editionNimApiKey: process.env.NP_EDITION_NIM_API_KEY || process.env.NVIDIA_API_KEY ||
        nimKeyFor(process.env.NP_LLM_BASE_URL || process.env.NIM_BASE_URL, process.env.NP_LLM_API_KEY) ||
        nimKeyFor(process.env.NP_LLM_FALLBACK_BASE_URL, process.env.NP_LLM_FALLBACK_API_KEY) || '',
      // Frontier tier: summaries, rewrites and F8 CyberIntel analysis. The same
      // Groq model produces complete multi-paragraph rewrites with JSON mode.
      frontierModel: process.env.NP_FRONTIER_MODEL || 'openai/gpt-oss-20b',

      // Optional single fallback: on primary retry exhaustion the client makes
      // ONE attempt against this model (same credentials unless overridden).
      fallbackModel: process.env.NP_LLM_FALLBACK_MODEL || '',
      fallbackBaseUrl: process.env.NP_LLM_FALLBACK_BASE_URL || '',
      fallbackApiKey: process.env.NP_LLM_FALLBACK_API_KEY || '',

      // Some models ignore `response_format` (a reasoning model returns its text
      // in `reasoning_content`). Set false to stop sending it. Reading
      // `reasoning_content` as the answer is a SEPARATE explicit opt-in — never
      // silent — and the schema/JSON validation remains the correctness backstop.
      jsonMode: (process.env.NP_LLM_JSON_MODE ?? 'true').toLowerCase() !== 'false',
      reasoningContentAsText: (process.env.NP_LLM_REASONING_AS_TEXT ?? 'false').toLowerCase() === 'true',

      // Allow a loopback baseUrl (e.g. a self-hosted Ollama at
      // http://localhost:11434/v1). Off by default; loopback is the ONLY case the
      // opt-in permits (metadata/link-local/private addresses stay blocked).
      allowLocalBaseUrl: (process.env.NP_LLM_ALLOW_LOCAL_BASE_URL ?? 'false').toLowerCase() === 'true',

      maxAttempts: asInt('NP_LLM_MAX_ATTEMPTS', 3),
      timeoutMs: asInt('NP_LLM_TIMEOUT_MS', 60_000),
      maxTokens: asInt('NP_LLM_MAX_TOKENS', 1024),
      temperature: Number(process.env.NP_LLM_TEMPERATURE ?? 0.2),

      // ── Per-tier provider routing ─────────────────────────────────────────
      // Each tier can route to its own provider/quota so the high-volume bulk
      // workload never exhausts the drafting quota (and vice-versa):
      //   bulk    (classification, dedup, tagging) → Cloudflare Workers AI, which
      //           fits the 10k-neuron free allotment at ~10–15 neurons/call.
      //   frontier (drafts, rewrites, summaries)   → NVIDIA's free dev API, low
      //           volume / high tokens.
      // A tier override is applied only when it is fully configured; otherwise
      // that tier falls back to the top-level provider above (all-Groq default).
      tiers: buildTierRouting({
        frontierModel: process.env.NP_FRONTIER_MODEL || 'openai/gpt-oss-20b',
        cloudflare: {
          accountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
          apiToken: process.env.CLOUDFLARE_AI_API_KEY || '',
          baseUrl: process.env.CLOUDFLARE_AI_BASE_URL || '',
        },
        nvidia: {
          baseUrl: process.env.NP_NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1',
          apiKey: process.env.NP_NVIDIA_API_KEY || process.env.NVIDIA_API_KEY || '',
          model: process.env.NP_NVIDIA_MODEL || '',
        },
        // Bulk provider fallback: when Cloudflare's neuron quota is exhausted,
        // fall back to an OpenAI-compatible provider (default Groq). Only used
        // when a key is present.
        bulkFallback: {
          provider: (process.env.NP_BULK_FALLBACK_PROVIDER || 'groq').toLowerCase(),
          baseUrl: process.env.NP_BULK_FALLBACK_BASE_URL || process.env.NP_LLM_BASE_URL || 'https://api.groq.com/openai/v1',
          apiKey:
            process.env.NP_BULK_FALLBACK_API_KEY ||
            process.env.NP_LLM_API_KEY ||
            process.env.GROQ_API_KEY ||
            process.env.groq ||
            '',
          model: process.env.NP_BULK_FALLBACK_MODEL || 'openai/gpt-oss-20b',
        },
      }),
    },

    // ── NovrPulse collector client (stateless novr-collection service) ─────────
    // Pulse calls the collector over its frozen HMAC v1 API to trigger runs and
    // page results. The secret is referenced by env var NAME (`apiKey`) and
    // resolved at call time; it is never logged. An empty `baseUrl`/secret puts
    // the client in an inert state so tests and non-collector code still work.
    collection: {
      // ── Cutover switch (Phase 4) ──────────────────────────────────────────
      // Selects exactly ONE collection path per run:
      //   false (default) → in-app collector (`collectAndStore` in ingest.js)
      //   true            → pull from the standalone collector over HMAC v1
      //                     (`pullItemsAndCreateEvents` in collectionPull.js)
      // Off by default: with no config change the system behaves EXACTLY as
      // before the cutover. Flipping it to `true` is the only change needed to
      // switch the path. Tests may override the resolved value at the call site.
      enabled: (process.env.NP_COLLECTION_ENABLED ?? 'false').toLowerCase() === 'true',
      entitySources: (process.env.NP_COLLECTION_ENTITY_SOURCES ?? 'false').toLowerCase() === 'true',

      // Manual durable cursor consumer (`/v1/items`). OFF by default; there is
      // no route, timer or scheduler wiring. The deployment id is an explicit,
      // stable collector deployment identity (not a key id or secret) and is
      // required before any cursor access.
      cursorEnabled: (process.env.NP_COLLECTION_CURSOR_ENABLED ?? 'false').toLowerCase() === 'true',
      deploymentId: process.env.NP_COLLECTION_DEPLOYMENT_ID || '',
      cursorMaxPages: asInt('NP_COLLECTION_CURSOR_MAX_PAGES', 100),

      // Background cursor worker (minute pilot). OFF by default: no timer is
      // created unless every gate below is explicitly enabled. `pilotMode` is
      // selected purely by the presence of a pilot manifest path; while it is
      // set the legacy manual/cron collection path fails closed (see
      // pulseController) so policy is never bypassed.
      cursorWorkerEnabled: (process.env.NP_COLLECTION_CURSOR_WORKER_ENABLED ?? 'false').toLowerCase() === 'true',
      cursorBootstrapCompleted: (process.env.NP_COLLECTION_CURSOR_BOOTSTRAP_COMPLETED ?? 'false').toLowerCase() === 'true',
      pilotConfigPath: process.env.NP_COLLECTION_PILOT_CONFIG_PATH || '',
      pilotMode: Boolean(process.env.NP_COLLECTION_PILOT_CONFIG_PATH || ''),

      baseUrl: process.env.NP_COLLECTION_BASE_URL || 'http://localhost:4100',
      consumerId: process.env.NP_COLLECTION_CONSUMER_ID || '',
      keyId: process.env.NP_COLLECTION_KEY_ID || '',
      // NAME of the env var holding the shared HMAC secret (never the value).
      authMode: process.env.NP_COLLECTION_AUTH_MODE || 'hmac',
      apiKeyEnv: 'NP_COLLECTION_API_KEY',
      apiKey: 'NP_COLLECTION_SECRET',
      timeoutMs: asInt('NP_COLLECTION_TIMEOUT_MS', 15_000),

      // Opt-in: allow the OPERATOR-configured collection baseUrl to be a
      // private/internal address (e.g. a sibling Docker container on a private
      // network, `http://collector:4100` -> 172.x.x.x). Default false so the
      // SSRF guard still applies. This only relaxes the guard for the base URL
      // set via config — never for request-derived URLs (source links, etc.).
      allowInternalBaseUrl: (process.env.NP_COLLECTION_ALLOW_INTERNAL_BASE_URL ?? 'false').toLowerCase() === 'true',

      // Bearer secret Vercel sends to the collection cron endpoint
      // (/api/pulse/collect/run). When empty the secret path is closed and
      // only an ADMIN session may trigger a run — fail closed either way.
      cronSecret: process.env.NP_COLLECT_CRON_SECRET || '',

      // Paging/polling knobs for pullItemsAndCreateEvents.
      pageSize: asInt('NP_COLLECTION_PAGE_SIZE', 100),
      maxPolls: asInt('NP_COLLECTION_MAX_POLLS', 180),
      pollIntervalMs: asInt('NP_COLLECTION_POLL_INTERVAL_MS', 1000),
    },
  },
};

export default config;
