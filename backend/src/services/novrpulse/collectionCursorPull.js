import crypto from 'node:crypto';

import config from '../../config/env.js';
import logger from '../../utils/logger.js';
import { prisma } from '../../utils/prisma.js';
import {
  createCollectionClient,
  mapCollectionSource,
  normalizeItemCursor,
  validateItemsPage,
} from './collectionClient.js';
import { createNovrPulseAdapter } from './adapter.js';

/**
 * Manual durable cursor consumer for the collector's `/v1/items` API.
 *
 * Safe by construction:
 *   - OFF unless `NP_COLLECTION_CURSOR_ENABLED=true`.
 *   - DRY RUN unless the caller explicitly passes `commit: true`.
 *   - READ-only collector traffic (`/v1/sources`, `/v1/items`); it never starts
 *     a collector run, classifies, drafts, or uses a timer/cron/route.
 *   - A page's storage and its checkpoint advance share ONE Prisma transaction,
 *     guarded by the same writer lock as the legacy adapter path.
 *
 * The stream key is derived from an explicit deployment id + the authenticated
 * entity code + a fixed stream version. It never contains a key id or secret,
 * so credential rotation cannot reset the cursor.
 */

export const CURSOR_STREAM_VERSION = 'collection-items-v1';
export const SCOPED_SOURCE_VERSION = 'npsrc.v1';
export const DEFAULT_CURSOR_MAX_PAGES = 100;
export const MAX_CURSOR_PAGE_SIZE = 200;
const DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENTITY_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function cursorError(message, code, props = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, props);
  return error;
}

/**
 * Validate the explicit deployment identity and authenticated entity code.
 * @param {{ deploymentId?:unknown, entityCode?:unknown }} identity
 * @returns {{ deploymentId:string, entityCode:string }}
 */
export function validateCursorIdentity({ deploymentId, entityCode }) {
  if (typeof deploymentId !== 'string' || !DEPLOYMENT_ID_PATTERN.test(deploymentId)) {
    throw cursorError(
      'NP_COLLECTION_DEPLOYMENT_ID must be an explicit deployment identity (letters, numbers, dot, underscore or hyphen)',
      'MISSING_DEPLOYMENT_ID',
    );
  }
  if (typeof entityCode !== 'string' || !ENTITY_CODE_PATTERN.test(entityCode)) {
    throw cursorError('NP_COLLECTION_CONSUMER_ID must identify the authenticated entity', 'MISSING_ENTITY_CODE');
  }
  return { deploymentId, entityCode };
}

/**
 * Deterministic checkpoint identity. The key id is deliberately absent.
 *
 * @param {{ deploymentId:string, entityCode:string, version?:string }} params
 * @returns {string}
 */
export function deriveStreamKey({ deploymentId, entityCode, version = CURSOR_STREAM_VERSION }) {
  const identity = validateCursorIdentity({ deploymentId, entityCode });
  if (typeof version !== 'string' || !version) throw cursorError('Invalid cursor stream version', 'INVALID_STREAM_VERSION');
  return `novrpulse:${version}:${identity.deploymentId}:${identity.entityCode}`;
}

/**
 * Collision-resistant source ID for the cursor path. It hashes an unambiguous
 * JSON tuple of the fixed version, deployment identity, authenticated entity
 * and collector source code. Credential/key rotation does not change it, and
 * the same collector code in another stream cannot collide with this ID.
 *
 * @param {{ deploymentId:string, entityCode:string, sourceCode:string }} params
 * @returns {string}
 */
export function deriveScopedSourceId({ deploymentId, entityCode, sourceCode }) {
  const identity = validateCursorIdentity({ deploymentId, entityCode });
  if (typeof sourceCode !== 'string' || !sourceCode) throw cursorError('Invalid collector source code', 'INVALID_SOURCE');
  const tuple = JSON.stringify([SCOPED_SOURCE_VERSION, identity.deploymentId, identity.entityCode, sourceCode]);
  return `${SCOPED_SOURCE_VERSION}.${crypto.createHash('sha256').update(tuple, 'utf8').digest('hex')}`;
}

function resolvePageSize(value, fallback = config.novrpulse?.collection?.pageSize ?? 100) {
  const size = value ?? fallback;
  if (!Number.isInteger(size) || size <= 0 || size > MAX_CURSOR_PAGE_SIZE) {
    throw cursorError(`Cursor page size must be an integer between 1 and ${MAX_CURSOR_PAGE_SIZE}`, 'INVALID_PAGE_SIZE');
  }
  return size;
}

function resolveMaxPages(value, fallback = DEFAULT_CURSOR_MAX_PAGES) {
  const pages = value ?? fallback;
  if (!Number.isInteger(pages) || pages <= 0) throw cursorError('Cursor max pages must be a positive integer', 'INVALID_MAX_PAGES');
  return pages;
}

async function readCheckpoint(db, streamKey) {
  const row = await db.npCollectionCursor.findUnique({ where: { streamKey } });
  return normalizeItemCursor(row?.cursor ?? '0');
}

function resolveSources(rows) {
  if (!Array.isArray(rows)) throw cursorError('Collector source inventory was not an array', 'INVALID_SOURCE_INVENTORY');
  const byId = new Map();
  for (const row of rows) {
    const source = mapCollectionSource(row);
    if (byId.has(source.id)) throw cursorError(`Duplicate collector source ${source.id}`, 'INVALID_SOURCE_INVENTORY');
    byId.set(source.id, source);
  }
  return byId;
}

function mapPageItems(items, sourcesByCode, { deploymentId, entityCode }) {
  const sources = new Map();
  const mapped = items.map((item) => {
    const source = sourcesByCode.get(item.sourceCode);
    if (!source) throw cursorError(`Unknown collector source ${item.sourceCode}`, 'INVALID_SOURCE');
    if (typeof source.url !== 'string' || !source.url) {
      throw cursorError(`Collector source ${source.id} has no storable URL`, 'INVALID_SOURCE');
    }
    const sourceId = deriveScopedSourceId({
      deploymentId,
      entityCode,
      sourceCode: item.sourceCode,
    });
    if (!sources.has(sourceId)) {
      sources.set(sourceId, { ...source, id: sourceId, collectorSourceCode: source.id });
    }
    return {
      // Explicit projection: collector sourceCode -> deployment-scoped sourceId,
      // canonicalUrl ?? url -> link, body ?? summary ?? '' -> content. A valid
      // contentHash is preserved exactly; no hash is regenerated and no evidence
      // is invented here.
      sourceId,
      sourceRegion: source.region,
      title: item.title,
      // Pulse-authored summary stays empty; the upstream summary is evidence
      // pending an approved nullable sourceSummary column.
      summary: '',
      sourceSummary: item.summary,
      link: item.canonicalUrl ?? item.url,
      eventCanonicalUrl: item.canonicalUrl ?? item.url,
      rawUrl: item.url,
      // No summary fallback: a null collector body stays a null raw body.
      content: item.body,
      contentHash: item.contentHash,
      publisherName: item.publisherName,
      publishedAt: item.publishedAt,
      contentStatus: item.contentStatus,
      externalId: item.externalId,
      observedAt: item.observedAt,
      seq: item.seq,
    };
  });
  return { mapped, sources: [...sources.values()] };
}

async function commitPage({ db, adapter, streamKey, expectedCursor, nextCursor, items, sources, assertActive }) {
  return db.$transaction(
    async (tx) => {
      // Serialise every participating storage writer BEFORE any hash/URL
      // prefetch, then recheck the checkpoint while holding the lock.
      await adapter.acquireWriterLock(tx);
      if (typeof assertActive === 'function') await assertActive();
      const current = await readCheckpoint(tx, streamKey);
      if (current !== expectedCursor) {
        throw cursorError('Checkpoint advanced while this page was fetched', 'STALE_CURSOR', { current });
      }

      await adapter.upsertScopedSourcesWithin(tx, sources);
      const summary = await adapter.storeBatchWithin(tx, items);
      if (typeof assertActive === 'function') await assertActive();
      await tx.npCollectionCursor.upsert({
        where: { streamKey },
        update: { cursor: nextCursor },
        create: { streamKey, cursor: nextCursor },
      });
      return summary;
    },
    { timeout: 60_000 },
  );
}

/**
 * Pull durable items from the collector, optionally storing each page and its
 * checkpoint atomically.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.commit=false]  write pages/checkpoint; default dry run
 * @param {boolean} [opts.enabled]       feature flag override (tests)
 * @param {string}  [opts.deploymentId]
 * @param {string}  [opts.entityCode]
 * @param {number}  [opts.pageSize]
 * @param {number}  [opts.maxPages]
 * @param {number}  [opts.maxStaleRetries=3]
 * @param {object}  [opts.client]
 * @param {object}  [opts.db]
 * @param {Function} [opts.adapterFactory] receives the same db and must return
 *   the transaction-bound adapter interface (tests only; production default)
 * @param {object}  [opts.logger]
 * @param {AbortSignal} [opts.signal] caller-owned tick abort signal
 * @param {Function} [opts.assertActive] called before each page fetch
 * @param {Function} [opts.pageGuard] called with every raw page before storage
 * @returns {Promise<object>} safe operational summary (counts/cursor/status)
 */
export async function pullCursorItems({
  commit = false,
  enabled = config.novrpulse?.collection?.cursorEnabled,
  deploymentId = config.novrpulse?.collection?.deploymentId,
  entityCode = config.novrpulse?.collection?.consumerId,
  pageSize,
  maxPages = config.novrpulse?.collection?.cursorMaxPages ?? DEFAULT_CURSOR_MAX_PAGES,
  maxStaleRetries = 3,
  client,
  db = prisma,
  adapterFactory = createNovrPulseAdapter,
  logger: log = logger,
  signal,
  assertActive,
  pageGuard,
  providedSources,
} = {}) {
  if (enabled !== true) throw cursorError('Durable collection cursor consumer is disabled', 'CURSOR_DISABLED');

  const identity = validateCursorIdentity({ deploymentId, entityCode });
  const streamKey = deriveStreamKey({ ...identity, version: CURSOR_STREAM_VERSION });
  const size = resolvePageSize(pageSize);
  const pagesLimit = resolveMaxPages(maxPages);
  if (!Number.isInteger(maxStaleRetries) || maxStaleRetries < 0) {
    throw cursorError('maxStaleRetries must be a non-negative integer', 'INVALID_MAX_STALE_RETRIES');
  }

  const api = client ?? createCollectionClient(undefined, { logger: log });
  const store = adapterFactory(db);

  // COMPLETE owned inventory: every page from listSources, including disabled
  // sources so historical items remain resolvable. No static registry fallback
  // and no caller-supplied source filter.
  if (typeof assertActive === 'function') await assertActive();
  const sourcesByCode = resolveSources(
    providedSources !== undefined ? providedSources : await api.listSources({ signal }),
  );

  let cursor = await readCheckpoint(db, streamKey);
  let pages = 0;
  let itemsSeen = 0;
  let stored = 0;
  let skipped = 0;
  let events = 0;
  let staleRetries = 0;
  let complete = false;

  while (pages < pagesLimit) {
    // Network I/O is always outside the transaction.
    if (typeof assertActive === 'function') await assertActive();
    const page = validateItemsPage(await api.getItems(cursor, size, { signal }), { after: cursor, limit: size });
    if (typeof pageGuard === 'function') await pageGuard(page.items);
    const { mapped, sources } = mapPageItems(page.items, sourcesByCode, identity);

    if (commit) {
      let summary;
      try {
        summary = await commitPage({
          db,
          adapter: store,
          streamKey,
          expectedCursor: cursor,
          nextCursor: page.nextCursor,
          items: mapped,
          sources,
          assertActive,
        });
      } catch (error) {
        if (error.code !== 'STALE_CURSOR') throw error;
        const latest = await readCheckpoint(db, streamKey);
        // Never move a newer checkpoint backwards. A newer cursor means another
        // committed consumer already stored that page; restart from it.
        if (BigInt(latest) < BigInt(cursor)) {
          throw cursorError('Checkpoint regressed; refusing to rewind', 'CURSOR_REGRESSED', { cursor, latest });
        }
        if (staleRetries >= maxStaleRetries) {
          throw cursorError('Checkpoint changed too many times during this pull', 'CURSOR_CONTENTION', { cursor, latest });
        }
        staleRetries += 1;
        cursor = latest;
        continue;
      }
      stored += summary.stored;
      skipped += summary.skipped;
      events += summary.events;
    }

    pages += 1;
    itemsSeen += mapped.length;
    cursor = page.nextCursor;
    complete = page.complete;
    log.info?.(
      { streamKey, page: pages, items: mapped.length, cursor, complete, commit },
      'durable collection cursor page processed',
    );
    if (complete) break;
  }

  return {
    mode: commit ? 'commit' : 'dry-run',
    status: complete ? 'complete' : 'page_limit',
    streamKey,
    cursor,
    items: itemsSeen,
    pages,
    stored,
    skipped,
    events,
    complete,
    staleRetries,
  };
}

export default {
  pullCursorItems,
  deriveStreamKey,
  deriveScopedSourceId,
  validateCursorIdentity,
  CURSOR_STREAM_VERSION,
};
