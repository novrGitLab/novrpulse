import { fileURLToPath } from 'node:url';
import { resolve as resolvePath } from 'node:path';
import config from '../src/config/env.js';
import { prisma } from '../src/utils/prisma.js';
import { pullCursorItems } from '../src/services/novrpulse/collectionCursorPull.js';

/**
 * Manual durable `/v1/items` cursor pull.
 *
 * Safe by default: DRY RUN (no storage or checkpoint writes). `--commit` is
 * required for database writes. The consumer is additionally OFF unless
 * `NP_COLLECTION_CURSOR_ENABLED=true`.
 *
 * Usage:
 *   node scripts/collect-cursor-pull.mjs
 *   node scripts/collect-cursor-pull.mjs --commit
 *   node scripts/collect-cursor-pull.mjs --commit --page-size 100 --max-pages 20
 */

/**
 * Pure guard for the manual CLI. Returns a sanitized refusal code, or null when
 * the manual pull may proceed.
 *
 *  - Pilot mode: this CLI is NOT pilot-aware, so it fails safe rather than
 *    bypassing pilot policy (a manual run would advance a cursor outside the
 *    worker's manifest/window/inventory checks).
 *  - Worker enabled: a manual `--commit` would race the background worker for
 *    the same cursor, so it is refused. A read-only dry run stays allowed.
 */
export function resolveCliRefusal(collection, { commit = false, pilotAware = false } = {}) {
  if (collection?.pilotMode === true && !pilotAware) {
    return 'PILOT_MODE_CLI_NOT_SUPPORTED';
  }
  if (commit === true && collection?.cursorWorkerEnabled === true) {
    return 'CURSOR_WORKER_ENABLED_COMMIT_REFUSED';
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const commit = args.includes('--commit');
  const pageIdx = args.indexOf('--page-size');
  const maxPagesIdx = args.indexOf('--max-pages');
  const pageSize = pageIdx !== -1 ? Number(args[pageIdx + 1]) : undefined;
  const maxPages = maxPagesIdx !== -1 ? Number(args[maxPagesIdx + 1]) : undefined;

  try {
    const refusal = resolveCliRefusal(config.novrpulse.collection, { commit });
    if (refusal) {
      console.error(`[collect-cursor-pull] ${refusal}`);
      process.exitCode = 1;
    } else if (!config.novrpulse.collection.cursorEnabled) {
      console.error(
        '[collect-cursor-pull] disabled. Set NP_COLLECTION_CURSOR_ENABLED=true to allow cursor access.',
      );
      process.exitCode = 1;
    } else {
      const summary = await pullCursorItems({ commit, pageSize, maxPages });
      console.log(`\nNovrPulse durable cursor pull (${summary.mode})`);
      console.log('─'.repeat(72));
      console.log(`Status: ${summary.status}; pages: ${summary.pages}; items: ${summary.items}.`);
      console.log(`Cursor: ${summary.cursor}; complete: ${summary.complete}; stale retries: ${summary.staleRetries}.`);
      if (commit) {
        console.log(`Stored ${summary.stored} new, skipped ${summary.skipped} duplicate/attached.`);
        console.log(`Distinct events touched: ${summary.events}.\n`);
      } else {
        console.log('DRY RUN — nothing written. Re-run with --commit to persist.\n');
      }
    }
  } catch (error) {
    // Operational category only. Collector/API messages are deliberately not
    // echoed by default; they can contain arbitrary response text.
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code
      : 'CURSOR_PULL_FAILED';
    console.error(`[collect-cursor-pull] ${code}`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  await main();
}
