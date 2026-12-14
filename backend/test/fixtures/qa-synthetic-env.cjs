// QA preload fixture: deterministic, NETWORK-FREE synthetic config.
//
// Installed via node --require BEFORE the test file and therefore before any
// app module. It:
//   1) redirects the bare 'dotenv' specifier (ESM import AND CJS require) to the
//      sentinel qa-dotenv-sentinel.mjs, so config() never reads a real .env even
//      when DOTENV_CONFIG_PATH is unset;
//   2) sets only synthetic values for the keys the app requires.
// snapshotEnv() lets a test restore exactly the keys it mutates.
'use strict';
const Module = require('module');
const path = require('path');
const { pathToFileURL } = require('url');

const SENTINEL_URL = pathToFileURL(path.join(__dirname, 'qa-dotenv-sentinel.mjs')).href;
const { config: sentinelConfig } = require('./qa-dotenv-sentinel.mjs');
const cjsSentinel = { config: sentinelConfig, configDotenv: sentinelConfig, parse: () => ({}), populate: () => ({}), __qaStub: true };
cjsSentinel.default = cjsSentinel;

const originalLoad = Module._load;
Module._load = function qaLoad(request, parent, isMain) {
  if (request === 'dotenv' || request === 'dotenv/config') return cjsSentinel;
  return originalLoad.call(this, request, parent, isMain);
};

if (typeof Module.registerHooks === 'function') {
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'dotenv' || specifier === 'dotenv/config') {
        return { url: SENTINEL_URL, shortCircuit: true, format: 'module' };
      }
      return nextResolve(specifier, context);
    },
  });
}

const synthetic = {
  NODE_ENV: 'test',
  DATABASE_URL: 'file:./qa-noop.db',
  JWT_SECRET: 'qa-only-' + 'a1b2c3d4'.repeat(8),
  NP_LLM_API_KEY: '',
  NP_LLM_BASE_URL: 'https://8.8.8.8/v1',
  NP_BULK_MODEL: 'qa-bulk-model',
  NP_FRONTIER_MODEL: 'qa-frontier-model',
  NP_LLM_MAX_ATTEMPTS: '1',
  NP_LLM_MAX_TOKENS: '1024',
  NP_LLM_TEMPERATURE: '0.2',
  LOG_LEVEL: 'silent',
};
for (const [k, v] of Object.entries(synthetic)) process.env[k] = v;

function snapshotEnv() {
  const saved = new Map();
  return {
    set(key, value) {
      if (!saved.has(key)) saved.set(key, process.env[key]);
      process.env[key] = value;
    },
    restore() {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      saved.clear();
    },
  };
}

module.exports = { snapshotEnv, originalLoad };
