import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';

// Focused config-defaults test. dotenv.config is locally mocked so NO real .env
// is ever read; synthetic env is set BEFORE the config module import so the
// frozen `config` snapshot reflects only the values below. No network, provider,
// or database is touched.
const DEFAULT_MODEL = 'openai/gpt-oss-20b';
const DEFAULT_CLASSIFY_MODEL = 'openai/gpt-oss-20b';

const MANAGED = [
  'NODE_ENV', 'DATABASE_URL', 'JWT_SECRET', 'LOG_LEVEL', 'NP_BULK_MODEL', 'NP_FRONTIER_MODEL',
  'NP_CLASSIFY_MODEL', 'NP_EDITION_NIM_API_KEY', 'NVIDIA_API_KEY',
  'NP_LLM_BASE_URL', 'NP_LLM_API_KEY', 'NIM_BASE_URL',
  'NP_LLM_FALLBACK_BASE_URL', 'NP_LLM_FALLBACK_API_KEY',
];
const saved = new Map(MANAGED.map((k) => [k, process.env[k]]));
after(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function setEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

// dotenv must stay mocked for every dynamic import graph, so mock it once and
// restore after the whole file.
const dotenvConfig = mock.method(dotenv, 'config', () => ({ parsed: {} }));
after(() => dotenvConfig.mock.restore());

// A module-graph-unique specifier guarantees env.js is re-evaluated with the
// current process.env, proving override semantics rather than reusing a cached
// frozen snapshot. dotenv stays mocked, so no .env is read.
let importCounter = 0;
async function loadConfig(bulkModel, frontierModel, classifyModel) {
  setEnv('NODE_ENV', 'test');
  setEnv('DATABASE_URL', 'file:./qa-noop.db');
  setEnv('JWT_SECRET', 'qa-only-' + 'a1b2c3d4'.repeat(8));
  setEnv('LOG_LEVEL', 'silent');
  setEnv('NP_BULK_MODEL', bulkModel);
  setEnv('NP_FRONTIER_MODEL', frontierModel);
  setEnv('NP_CLASSIFY_MODEL', classifyModel);
  const specifier = `../src/config/env.js?defaults-test=${++importCounter}`;
  const mod = await import(specifier);
  return mod.config;
}

describe('NovrPulse LLM config defaults', () => {
  test('both tiers default to the Groq model slug when env is unset', async () => {
    const config = await loadConfig(undefined, undefined);
    assert.equal(config.novrpulse.llm.bulkModel, DEFAULT_MODEL);
    assert.equal(config.novrpulse.llm.frontierModel, DEFAULT_MODEL);
    assert.equal(config.novrpulse.llm.classifyModel, DEFAULT_CLASSIFY_MODEL);
  });

  test('bulk and frontier env overrides are independent and win over defaults', async () => {
    const config = await loadConfig('synthetic-bulk-model', 'synthetic-frontier-model');
    assert.equal(config.novrpulse.llm.bulkModel, 'synthetic-bulk-model');
    assert.equal(config.novrpulse.llm.frontierModel, 'synthetic-frontier-model');
  });

  test('an override on one tier does not leak into the other', async () => {
    const config = await loadConfig('synthetic-bulk-only', undefined);
    assert.equal(config.novrpulse.llm.bulkModel, 'synthetic-bulk-only');
    assert.equal(config.novrpulse.llm.frontierModel, DEFAULT_MODEL);
  });

  test('classification override does not change edition models', async () => {
    const config = await loadConfig(undefined, undefined, 'synthetic-classifier');
    assert.equal(config.novrpulse.llm.classifyModel, 'synthetic-classifier');
    assert.equal(config.novrpulse.llm.bulkModel, DEFAULT_MODEL);
    assert.equal(config.novrpulse.llm.frontierModel, DEFAULT_MODEL);
  });

  test('the edition-only NVIDIA credential leaves the configured classifier alone', async () => {
    setEnv('NP_EDITION_NIM_API_KEY', 'fixture-edition-key');
    const config = await loadConfig(undefined, undefined, 'synthetic-classifier');
    assert.equal(config.novrpulse.llm.editionNimApiKey, 'fixture-edition-key');
    assert.equal(config.novrpulse.llm.classifyModel, 'synthetic-classifier');
  });

  test('edition routing reuses a fallback key only when its endpoint is official NVIDIA NIM', async () => {
    setEnv('NP_EDITION_NIM_API_KEY', undefined);
    setEnv('NVIDIA_API_KEY', undefined);
    setEnv('NP_LLM_BASE_URL', 'https://api.groq.com/openai/v1');
    setEnv('NP_LLM_API_KEY', 'fixture-groq-key');
    setEnv('NP_LLM_FALLBACK_API_KEY', 'fixture-fallback-key');

    setEnv('NP_LLM_FALLBACK_BASE_URL', 'https://integrate.api.nvidia.com.example.org/v1');
    const wrongProvider = await loadConfig(undefined, undefined);
    assert.equal(wrongProvider.novrpulse.llm.editionNimApiKey, '');

    setEnv('NP_LLM_FALLBACK_BASE_URL', 'https://integrate.api.nvidia.com/v1/');
    const nim = await loadConfig(undefined, undefined);
    assert.equal(nim.novrpulse.llm.editionNimApiKey, 'fixture-fallback-key');
    assert.equal(nim.novrpulse.llm.apiKey, 'fixture-groq-key');
    assert.equal(nim.novrpulse.llm.classifyModel, DEFAULT_CLASSIFY_MODEL);
  });
});
