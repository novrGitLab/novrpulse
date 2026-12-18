import { prisma as defaultPrisma } from '../../utils/prisma.js';
import { detectLanguage } from '@novr/ingest';
import { pretagEvent } from './eventKeywords.js';
import { getSource } from './sources.js';

/**
 * NovrPulse store adapter for the @novr/ingest engine.
 *
 * The engine never imports Prisma; it calls this adapter, which maps the neutral
 * {@link import('@novr/ingest').NormalisedItem} contract onto the NovrPulse
 * `np_*` tables. Keeps the reusable engine decoupled from this schema.
 *
 * Writes that must be atomic are wrapped in a transaction here, because
 * atomicity depends on the storage, not on the engine.
 *
 * All `np_*` writers take a transaction-scoped PostgreSQL advisory lock BEFORE
 * any hash/URL prefetch. A cursor consumer reuses the same lock and the
 * transaction-bound helpers (`upsertSourcesWithin`, `storeBatchWithin`) so a
 * page and its checkpoint advance commit atomically without a nested
 * transaction.
 */

/** Serialises participating NovrPulse storage writers (distinct from 4100002). */
export const NOVRPULSE_WRITER_LOCK = 4100102;
/** Bound lock waits so a deadlock can never hold a pooled connection forever. */
export const NOVRPULSE_LOCK_TIMEOUT = '5s';

/**
 * Take the transaction-scoped writer lock. FAIL-CLOSED: a missing Prisma raw
 * SQL method is an error, never a silent production no-op. Tests must supply
 * the supported interface explicitly.
 *
 * @param {object} db transaction-bound Prisma client
 */
export async function acquireWriterLock(db) {
  if (typeof db?.$executeRawUnsafe !== 'function') {
    const error = new Error('Prisma transaction client does not support required SQL locking method');
    error.code = 'NOVRPULSE_DB_INTERFACE_UNSUPPORTED';
    throw error;
  }
  await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '${NOVRPULSE_LOCK_TIMEOUT}'`);
  // The advisory-lock function returns void; execute it instead of selecting a
  // value Prisma cannot deserialize. The parameter is bound, never interpolated.
  await db.$executeRawUnsafe('SELECT pg_advisory_xact_lock($1)', NOVRPULSE_WRITER_LOCK);
}

function sourceProvenanceConflict(source) {
  const error = new Error(`Scoped source ${source.id} already exists with incompatible provenance`);
  error.code = 'SOURCE_PROVENANCE_CONFLICT';
  error.sourceId = source.id;
  return error;
}

function contentHashSourceConflict(contentHash) {
  const error = new Error('Content hash already exists under a different source');
  error.code = 'CONTENT_HASH_SOURCE_CONFLICT';
  error.contentHash = contentHash;
  return error;
}

function evidenceDate(value) {
  return value ? new Date(value) : null;
}

function sourceData(source) {
  return {
    name: source.name,
    url: source.url,
    region: source.region,
    functions: source.functions ?? [],
    type: source.type,
    licence: source.licence ?? 'unknown',
    licenceStatus: source.licence ?? 'unknown',
    paywall: Boolean(source.paywall),
    hasRss: Boolean(source.hasRss),
    feedUrl: source.feedUrl ?? null,
    enabled: Boolean(source.enabled),
  };
}

/** Ensure a registry source exists. Idempotent upsert. */
async function upsertSourceWith(db, source) {
  const data = sourceData(source);
  return db.npSource.upsert({ where: { id: source.id }, update: data, create: { id: source.id, ...data } });
}

/**
 * The publisher label for a document: the source-provided publisher name when
 * present (Brave's `profile.name`, RSS channel, â€¦), otherwise the link's
 * hostname without `www.` â€” never the collector registry's config name (e.g.
 * "Brave Search â€” â€¦"). This keeps "Unknown source" and config names out of the
 * newsroom; the actual site is always shown.
 */
export function derivePublisher(publisherName, url) {
  const given = typeof publisherName === 'string' ? publisherName.trim() : '';
  if (given) return given;
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || null;
  } catch {
    return null;
  }
}

/**
 * Build the Prisma `data` fragment for the deterministic pre-tag: include a
 * classification column ONLY when its keyword flag is true. A false flag is
 * omitted so the column stays NULL (unclassified) and the batched AI pass can
 * still fill it. Region is read from the source registry.
 *
 * `cyberRegion` is the exception: it is ALWAYS written â€” the region string when
 * the item looks cyber, otherwise explicitly null. That makes "not cyber" a
 * stored, non-null-ambiguous null the way the owner's filter model expects (the
 * AI pass then overwrites it authoritatively).
 *
 * NOTE: `isNigeriaRelated` is DEPRECATED and no longer written (the `cyberRegion`
 * tier supersedes it). The column is retained for historical data.
 *
 * @param {import('@novr/ingest').NormalisedItem & { sourceId:string }} item
 * @returns {{ isCybersecurity?:boolean, isThreatIntel?:boolean, cyberRegion:'NG'|'AF'|'GLOBAL'|null }}
 */
function pretagFlags(item) {
  const region = item.sourceRegion ?? getSource(item.sourceId)?.region;
  const tag = pretagEvent({ title: item.title, summary: item.sourceSummary ?? item.summary, region });
  const flags = { cyberRegion: tag.cyberRegion ?? null };
  if (tag.isCybersecurity) flags.isCybersecurity = true;
  if (tag.isThreatIntel) flags.isThreatIntel = true;
  return flags;
}

/**
 * Fast batched store, already inside a transaction and after the writer lock.
 *
 * At daily volume (hundreds of items) per-item round-trips are far too slow, so
 * this pre-fetches existing hashes and URLs in two queries, then bulk-inserts
 * the new ones. Idempotency is preserved: duplicates are filtered before insert
 * (by content hash), and items whose canonical URL already has an event attach
 * to it instead of creating a duplicate.
 *
 * `strict` turns a malformed item into a whole-batch failure (the cursor path
 * requires this). The legacy batch path keeps the historical skip behaviour.
 */
async function writeBatch(tx, items, { strict = false } = {}) {
  const list = items ?? [];
  if (!list.length) return { stored: 0, skipped: 0, events: 0 };

  const hashes = list.map((i) => i.contentHash).filter(Boolean);
  const urls = list.map((i) => i.eventCanonicalUrl ?? i.link).filter(Boolean);

  const [existingRaw, existingEvents] = await Promise.all([
    tx.npRawDocument.findMany({ where: { contentHash: { in: hashes } }, select: { id: true, sourceId: true, contentHash: true, publisherName: true, contentStatus: true, externalId: true, sourceSummary: true, observedAt: true } }),
    tx.npEvent.findMany({ where: { canonicalUrl: { in: urls } }, select: { id: true, canonicalUrl: true } }),
  ]);

  const seenHashes = new Set(existingRaw.map((r) => r.contentHash));
  const rawByHash = new Map(existingRaw.map((r) => [r.contentHash, r]));
  const refreshed = new Set();
  const eventByUrl = new Map(existingEvents.map((e) => [e.canonicalUrl, e.id]));

  let stored = 0;
  let skipped = 0;
  const touched = new Set();

  for (const item of list) {
    const rawUrl = item.rawUrl ?? item.link;
    const canonicalUrl = item.eventCanonicalUrl ?? item.link;

    if (item.contentHash && seenHashes.has(item.contentHash)) {
      const old = rawByHash.get(item.contentHash);
      // The manual cursor trial refuses to advance past a hash already owned by
      // a different source: attaching it would silently lose provenance. Legacy
      // paths keep their historical skip behaviour.
      if (strict && old && old.sourceId !== item.sourceId) throw contentHashSourceConflict(item.contentHash);
      if (old && !refreshed.has(item.contentHash)) {
        const data = {};
        if (item.publisherName && item.publisherName !== old.publisherName) data.publisherName = item.publisherName;
        if (item.contentStatus === 'full_text' && old.contentStatus !== 'full_text') {
          data.body = item.content;
          data.contentStatus = 'full_text';
        }
        // Fill missing approved evidence only; never overwrite existing evidence
        // with a weaker replay value.
        if (item.externalId && !old.externalId) data.externalId = item.externalId;
        if (item.sourceSummary && !old.sourceSummary) data.sourceSummary = item.sourceSummary;
        if (item.observedAt && !old.observedAt) data.observedAt = evidenceDate(item.observedAt);
        if (Object.keys(data).length) await tx.npRawDocument.update({ where: { id: old.id }, data });
        refreshed.add(item.contentHash);
      }
      // Same-source replay: ensure a valid event link exists for the raw row.
      if (old && old.sourceId === item.sourceId) {
        const existingEventId = old.eventId ?? eventByUrl.get(canonicalUrl);
        if (existingEventId) {
          await tx.npEventSource.upsert({
            where: { eventId_rawDocumentId: { eventId: existingEventId, rawDocumentId: old.id } },
            update: {},
            create: { eventId: existingEventId, rawDocumentId: old.id },
          });
        }
      }
      skipped += 1;
      continue;
    }
    if (!item.contentHash || !item.link) {
      if (strict) throw new Error('Malformed collection item: contentHash and link are required');
      skipped += 1;
      continue;
    }
    seenHashes.add(item.contentHash);

    const raw = await tx.npRawDocument.create({
      data: {
        sourceId: item.sourceId,
        contentHash: item.contentHash,
        url: rawUrl,
        contentType: 'text/html',
        body: item.content ?? null,
        // Cursor path preserves the publisher exactly, including null. It does
        // not apply the legacy single-item hostname fallback (createRaw).
        publisherName: item.publisherName ?? null,
        contentStatus: item.contentStatus ?? null,
        externalId: item.externalId ?? null,
        sourceSummary: item.sourceSummary ?? null,
        observedAt: evidenceDate(item.observedAt),
      },
    });

    // Register this newly created row for same-page duplicate checks. Without
    // this, a later item with the same hash would see `seenHashes` but no
    // persisted owner and could bypass the strict source-conflict guard.
    const persistedRaw = {
      id: raw.id,
      sourceId: item.sourceId,
      contentHash: item.contentHash,
      publisherName: item.publisherName ?? null,
      contentStatus: item.contentStatus ?? null,
      externalId: item.externalId ?? null,
      sourceSummary: item.sourceSummary ?? null,
      observedAt: evidenceDate(item.observedAt),
    };
    rawByHash.set(item.contentHash, persistedRaw);

    const existingEventId = eventByUrl.get(canonicalUrl);
    if (existingEventId) {
      await tx.npEventSource.create({ data: { eventId: existingEventId, rawDocumentId: raw.id } });
      persistedRaw.eventId = existingEventId;
      touched.add(existingEventId);
      skipped += 1;
      continue;
    }

    const event = await tx.npEvent.create({
      data: {
        title: item.title || '(untitled)',
        // NpEvent.summary is Pulse-authored text. Upstream sourceSummary is
        // read-only keyword evidence for pretagFlags and is stored in the raw
        // evidence columns, never here and never as article body.
        summary: '',
        whatItMeans: '',
        publishedAt: item.publishedAt ? new Date(item.publishedAt) : null,
        canonicalUrl,
        // Detection is script-based on the collected title. The understanding
        // layer may later fill `summary`; the backfill script recomputes
        // `language` from both. `pretagFlags` may also read sourceSummary as
        // read-only keyword evidence; that does not make it an authored summary.
        // NOTE: a source that becomes PREDOMINANTLY non-English is a case
        // the owner may later want to auto-disable per source; this change
        // only FLAGS non-English events and never disables a source.
        language: detectLanguage(`${item.title || ''} `),
        functions: [],
        // Deterministic AI-filtering pre-tag (free layer): set ONLY the flags
        // that hit; a miss stays NULL (unclassified) so the accurate batched
        // LLM classification pass can still fill it. Region comes from the
        // source registry (the event's own `region` is unpopulated).
        ...pretagFlags(item),
        sources: { create: { rawDocumentId: raw.id } },
      },
    });
    persistedRaw.eventId = event.id;
    eventByUrl.set(canonicalUrl, event.id);
    touched.add(event.id);
    stored += 1;
  }

  return { stored, skipped, events: touched.size };
}

/**
 * Build an adapter bound to a Prisma client (or transaction client).
 *
 * @param {object} [db] Prisma client; defaults to the shared singleton
 */
export function createNovrPulseAdapter(db = defaultPrisma) {
  async function upsertSource(source) {
    return upsertSourceWith(db, source);
  }

  async function recordSourceHealth(sources, ranAt) {
    const timestamp = ranAt && !Number.isNaN(Date.parse(ranAt)) ? new Date(ranAt) : new Date();
    for (const source of sources) {
      await db.npSource.updateMany({ where: { id: source.sourceId }, data: {
        canaryOk: source.ok === true,
        ...(source.ok === true && { lastSuccessAt: timestamp }),
      } });
    }
  }

  async function findRawByHash(contentHash) {
    return db.npRawDocument.findUnique({ where: { contentHash } });
  }

  async function createRaw(sourceId, item) {
    const rawUrl = item.rawUrl ?? item.link;
    return db.npRawDocument.create({
      data: { sourceId, contentHash: item.contentHash, url: rawUrl, contentType: 'text/html', body: item.content ?? null,
        publisherName: derivePublisher(item.publisherName, rawUrl), contentStatus: item.contentStatus ?? null,
        externalId: item.externalId ?? null, sourceSummary: item.sourceSummary ?? null, observedAt: evidenceDate(item.observedAt) },
    });
  }

  async function findEventByUrl(canonicalUrl) {
    return db.npEvent.findFirst({ where: { canonicalUrl } });
  }

  async function createEvent(sourceId, item, raw) {
    // Created in a transaction so a raw document never exists without its event.
    return db.$transaction(async (tx) => {
      return tx.npEvent.create({
        data: {
          title: item.title || '(untitled)',
          // Pulse-authored field: upstream source summary is not stored here.
          summary: '',
          whatItMeans: '',
          publishedAt: item.publishedAt ? new Date(item.publishedAt) : null,
          canonicalUrl: item.eventCanonicalUrl ?? item.link,
          language: detectLanguage(`${item.title || ''} `),
          functions: [],
          ...pretagFlags({ ...item, sourceId }),
          sources: { create: { rawDocumentId: raw.id } },
        },
      });
    });
  }

  async function attachEventSource(eventId, rawDocumentId) {
    return db.npEventSource.upsert({
      where: { eventId_rawDocumentId: { eventId, rawDocumentId } },
      update: {},
      create: { eventId, rawDocumentId },
    });
  }

  async function storeBatch(items) {
    const list = items ?? [];
    if (!list.length) return { stored: 0, skipped: 0, events: 0 };
    return db.$transaction(
      async (tx) => {
        await acquireWriterLock(tx);
        return writeBatch(tx, list);
      },
      { timeout: 60_000 },
    );
  }

  /** Upsert sources using a transaction-bound client (no nested transaction). */
  async function upsertSourcesWithin(tx, sources) {
    for (const source of sources ?? []) await upsertSourceWith(tx, source);
  }

  /**
   * Upsert CURSOR-PATH sources under their deployment-scoped IDs. If a row
   * already exists at the scoped ID but its URL differs, refuse rather than
   * seizing ownership. Legacy plain-id upserts keep their existing semantics.
   */
  async function upsertScopedSourcesWithin(tx, sources) {
    for (const source of sources ?? []) {
      const existing = await tx.npSource.findUnique({ where: { id: source.id }, select: { id: true, url: true } });
      if (existing && existing.url !== source.url) throw sourceProvenanceConflict(source);
      await upsertSourceWith(tx, source);
    }
  }

  /**
   * Store a page using a transaction-bound client that already holds the writer
   * lock. Never opens its own transaction; malformed items fail the whole page.
   */
  async function storeBatchWithin(tx, items) {
    return writeBatch(tx, items, { strict: true });
  }

  return {
    upsertSource,
    findRawByHash,
    createRaw,
    findEventByUrl,
    createEvent,
    attachEventSource,
    storeBatch,
    recordSourceHealth,
    upsertSourcesWithin,
    upsertScopedSourcesWithin,
    storeBatchWithin,
    acquireWriterLock,
  };
}

export const novrPulseAdapter = createNovrPulseAdapter(defaultPrisma);

export default novrPulseAdapter;
