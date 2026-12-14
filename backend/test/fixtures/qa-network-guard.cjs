// QA fail-closed network guard, preloaded with --require BEFORE the tests.
// Replaces global fetch with a throwing stub that records attempts, so any
// accidental real network call fails loudly instead of reaching a provider or a
// DB-over-HTTP endpoint. Tests that intentionally stub fetch install their own.
'use strict';
const guard = { attempts: 0 };
const real = globalThis.fetch;
guard.install = () => {
  globalThis.fetch = (...args) => {
    guard.attempts += 1;
    const url = (args[0] && (args[0].url || String(args[0]))) || 'unknown';
    throw new Error('QA_NETWORK_GUARD: blocked real fetch to ' + url);
  };
};
globalThis.fetch = (...args) => {
  guard.attempts += 1;
  const url = (args[0] && (args[0].url || String(args[0]))) || 'unknown';
  throw new Error('QA_NETWORK_GUARD: blocked real fetch to ' + url);
};
void real;
module.exports = guard;
