import { displayPhotos, normalizePhotos, leadColumns, syncEditionPhotos } from '../services/newsroomPhoto.js';
import { completeEdition } from '../services/editionReview.js';
import Joi from 'joi';
import { prisma } from '../utils/prisma.js';
import { BadRequest, BadGateway, Conflict, Gone, NotFound } from '../utils/AppError.js';
import { deriveStatus } from './publishController.js';
import { PILLARS, pillarLabel } from '../services/novrpulse/pillars.js';
import {
  renderBriefingPreview,
  groupStories,
  formatBriefingDate,
} from '../services/novrpulse/briefingPreview.js';
import * as plunk from '../services/plunkService.js';
import { config } from '../config/env.js';
import { eligibility } from '../services/publicNews.js';
import { generateArticle, reviewRecord, saveArticle } from '../services/articleReview.js';
import logger from '../utils/logger.js';

/**
 * Daily Briefing Desk.
 *
 * A `briefing` is one day's briefing, composed of eight ordered `briefing_section`
 * rows — exactly one per pillar (functionId 1..8). Each section references ordered
 * `briefing_section_item` rows, the publish items that make up that section.
 *
 * Editorial model / authorization:
 *  - Identity always comes from the session (`req.user.id`, set by `requireAuth`).
 *    The body is never trusted for identity or status.
 *  - Any authenticated user may compose a briefing (the desk is internal), matching
 *    the relaxed publish-item policy. Routes sit behind `requireAuth` in `index.js`.
 *
 * Two invariants enforced here:
 *  1. Attaching/detaching NEVER deletes a `publish_item` — only the link row.
 *  2. Every section lookup is scoped to the briefing id, so a section id from a
 *     different briefing is a 404, never a cross-briefing write.
 */

// The seven briefing lifecycle states.
const BRIEFING_STATUSES = [
  'not_started',
  'draft',
  'in_review',
  'approved',
  'scheduled',
  'published',
  'archived',
];
// The four per-section states.
const SECTION_STATES = ['empty', 'no_updates', 'ready', 'awaiting'];
// The two publish-item content types.
const CONTENT_TYPES = ['briefing', 'urgent_alert'];
// Delete is only permitted while the briefing is still being composed.
const DELETABLE_STATUSES = ['not_started', 'draft'];

// §02/§05/§06 are the sections fed by standalone supporting records.
const EVENTS_FUNCTION_ID = 5;
const OUTREACH_FUNCTION_ID = 6;
const FORUM_TOPIC_FUNCTION_ID = 2;

const createBriefingSchema = Joi.object({
  briefingDate: Joi.string().isoDate().required(),
  title: Joi.string().trim().max(300).allow('', null),
});

const updateBriefingSchema = Joi.object({
  title: Joi.string().trim().max(300).allow('', null),
  status: Joi.string().valid(...BRIEFING_STATUSES),
  scheduledFor: Joi.string().isoDate().allow(null),
}).min(1);

const listBriefingSchema = Joi.object({
  from: Joi.string().isoDate(),
  to: Joi.string().isoDate(),
  status: Joi.string().valid(...BRIEFING_STATUSES),
});

// Publish → Preview → Send (owner requirement 2026-11-25). A test send needs an
// address (defaulted to the caller's own when omitted); a production send needs
// at least one segment (defaulted from config). `email` is validated as an email
// address — the client sends a real address, not a URI.
const publishBriefingSchema = Joi.object({
  test: Joi.boolean().default(false),
  email: Joi.string()
    .trim()
    .email({ tlds: { allow: false } })
    .when('test', {
      is: true,
      then: Joi.optional(),
      otherwise: Joi.forbidden(),
    }),
  segments: Joi.array().items(Joi.string().trim().min(1)).max(50),
});

const updateSectionSchema = Joi.object({
  state: Joi.string().valid(...SECTION_STATES),
  note: Joi.string().allow('', null),
  position: Joi.number().integer().min(0),
}).min(1);

const attachItemSchema = Joi.object({
  publishItemId: Joi.string().trim().min(1).required(),
  position: Joi.number().integer().min(0),
});

const reorderSchema = Joi.object({
  itemIds: Joi.array().items(Joi.string().trim().min(1)).min(1).required(),
});

const authorSchema = Joi.object({
  body: Joi.string().trim().min(1).required(),
  contentType: Joi.string()
    .valid(...CONTENT_TYPES)
    .default('briefing'),
});

const supportingEventSchema = Joi.object({
  title: Joi.string().trim().min(1).max(300).required(),
  description: Joi.string().trim().min(1).max(5000).required(),
  organiser: Joi.string().trim().min(1).max(300).required(),
  startsAt: Joi.string().isoDate().required(),
  venue: Joi.string().trim().max(300).allow('', null),
  onlineUrl: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .max(2000)
    .allow('', null),
  registrationUrl: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .max(2000)
    .allow('', null),
  verified: Joi.boolean(),
});

const supportingEventUpdateSchema = supportingEventSchema.fork(
  ['title', 'description', 'organiser', 'startsAt'],
  (s) => s.optional(),
);

const opportunitySchema = Joi.object({
  title: Joi.string().trim().min(1).max(300).required(),
  description: Joi.string().trim().min(1).max(5000).required(),
  kind: Joi.string().valid('scholarship', 'course', 'programme', 'other').required(),
  provider: Joi.string().trim().max(300).allow('', null),
  deadline: Joi.string().isoDate().allow(null),
  url: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .max(2000)
    .allow('', null),
  verified: Joi.boolean(),
});

const opportunityUpdateSchema = opportunitySchema.fork(['title', 'description', 'kind'], (s) => s.optional());

const forumTopicSchema = Joi.object({
  title: Joi.string().trim().min(1).max(300).required(),
  prompt: Joi.string().trim().min(1).max(5000).required(),
  scheduledFor: Joi.string().isoDate().allow(null),
  publishItemId: Joi.string().trim().min(1).allow(null),
  forumUrl: Joi.string()
    .trim()
    .uri({ scheme: ['http', 'https'] })
    .max(2000)
    .allow('', null),
});

const forumTopicUpdateSchema = forumTopicSchema.fork(['title', 'prompt'], (s) => s.optional());

// ── validation helpers ────────────────────────────────────────────────────────

/**
 * Validate with a Joi schema, converting a Joi failure into the repo's
 * `BadRequest` (400). A raw Joi error carries no status and the shared error
 * handler would otherwise turn it into a 500.
 */
async function validate(schema, value, options = { convert: true, stripUnknown: true }) {
  try {
    return await schema.validateAsync(value, options);
  } catch (err) {
    if (err.isJoi) throw BadRequest(err.message);
    throw err;
  }
}

// ── serializers ───────────────────────────────────────────────────────────────

function isoOrNull(value) {
  if (value instanceof Date) return value.toISOString();
  return value ?? null;
}

/** The ≤200-char preview of a publish item body used in the briefing detail. */
function bodyPreview(body) {
  if (typeof body !== 'string') return '';
  return body.length > 200 ? body.slice(0, 200) : body;
}

/**
 * Compact summary of a publish item as it appears inside a section: identity,
 * pillar, derived status, a short body preview, and the sign-off timestamps.
 * Staff use the complete body to edit the attached item from the newsroom.
 */
function serializePublishItemSummary(item) {
  return {
    id: item.id,
    eventId: item.eventId,
    functionId: item.functionId,
    contentType: item.contentType,
    status: deriveStatus(item),
    bodyPreview: bodyPreview(item.body),
    body: item.body,
    approvedAt: isoOrNull(item.approvedAt),
    publishedAt: isoOrNull(item.publishedAt),
  };
}

/** A section with its ordered items (each item carrying its publish-item summary). */
function serializeSection(section) {
  const items = [...(section.items ?? [])]
    .sort((a, b) => a.position - b.position)
    .map((link) => ({
      id: link.id,
      position: link.position,
      publishItemId: link.publishItemId,
      photos: displayPhotos(link),
      imageUrl: link.imageUrl ?? null,
      imageAlt: link.imageAlt ?? null,
      imageCredit: link.imageCredit ?? null,
      publishItem: link.publishItem ? serializePublishItemSummary(link.publishItem) : null,
    }));

  return {
    id: section.id,
    briefingId: section.briefingId,
    functionId: section.functionId,
    label: pillarLabel(section.functionId),
    position: section.position,
    state: section.state,
    note: section.note ?? null,
    itemCount: items.length,
    items,
  };
}

/** Briefing header fields, without sections. */
function serializeBriefing(briefing) {
  return {
    id: briefing.id,
    briefingDate: isoOrNull(briefing.briefingDate),
    status: briefing.status,
    title: briefing.title ?? null,
    publishedAt: isoOrNull(briefing.publishedAt),
    scheduledFor: isoOrNull(briefing.scheduledFor),
    createdAt: isoOrNull(briefing.createdAt),
    updatedAt: isoOrNull(briefing.updatedAt),
  };
}

/** Fold a briefing's sections into counts keyed by section state. */
function sectionCountsByState(sections) {
  const counts = { empty: 0, no_updates: 0, ready: 0, awaiting: 0 };
  for (const s of sections ?? []) {
    if (counts[s.state] === undefined) counts[s.state] = 0;
    counts[s.state] += 1;
  }
  return counts;
}

// ── shared lookups ────────────────────────────────────────────────────────────

/** Prisma `include` for a section with its items and each item's publish item. */
const SECTION_INCLUDE = {
  items: {
    orderBy: { position: 'asc' },
    include: { publishItem: true },
  },
};

/**
 * Prisma include for the preview: each section item's publish item (body +
 * functionId) and its linked event, with the first provenance source for
 * attribution (source name) plus the event's canonical URL.
 */
const PREVIEW_ITEM_INCLUDE = {
  publishItem: {
    include: {
      event: {
        select: {
          id: true,
          title: true,
          publishedAt: true,
          canonicalUrl: true,
          region: true,
          // `cyberRegion` is the live classification region; the article pass uses
          // it as the fallback when the event has no article region / draft region.
          cyberRegion: true,
          eventType: true,
          sources: {
            orderBy: { extractedAt: 'asc' },
            take: 1,
            select: { rawDocument: { select: { publisherName: true, source: { select: { name: true } } } } },
          },
        },
      },
    },
  },
};

/** Load a briefing by id or throw 404. */
async function requireBriefing(id) {
  const briefing = await prisma.briefing.findUnique({ where: { id } });
  if (!briefing) throw NotFound('Briefing not found');
  if (briefing.publishedAt || briefing.sendingAt) throw Conflict('This edition is closed for editing.');
  return briefing;
}

/**
 * Load a section scoped to its briefing (404 when the section is not part of
 * that briefing) with its items, or throw 404.
 */
async function requireSection(briefingId, functionId) {
  await requireBriefing(briefingId);
  const fid = Number(functionId);
  if (!Number.isInteger(fid)) throw BadRequest('functionId must be an integer');

  const section = await prisma.briefingSection.findUnique({
    where: { briefingId_functionId: { briefingId, functionId: fid } },
    include: SECTION_INCLUDE,
  });
  if (!section) throw NotFound('Briefing section not found');
  return section;
}

/** Reload a section (by id) with its items — used to return the fresh shape. */
function reloadSection(sectionId) {
  return prisma.briefingSection.findUnique({ where: { id: sectionId }, include: SECTION_INCLUDE });
}

/**
 * Whether a thrown Prisma error is a unique-constraint violation (P2002), used
 * to convert a race on the briefing-date / section-item unique keys into a 409.
 */
function isUniqueViolation(err) {
  return err?.code === 'P2002';
}

// ── briefing CRUD ─────────────────────────────────────────────────────────────

/**
 * GET /api/briefings — list briefings, newest first, each with a state count
 * breakdown of its sections. Optional `from`/`to` (briefingDate) and `status`.
 */
export async function listBriefings(req, res) {
  const { from, to, status } = await validate(listBriefingSchema, req.query);

  const where = {};
  if (status) where.status = status;
  if (from || to) {
    where.briefingDate = {};
    if (from) where.briefingDate.gte = new Date(from);
    if (to) where.briefingDate.lte = new Date(to);
  }

  const briefings = await prisma.briefing.findMany({
    where,
    orderBy: { briefingDate: 'desc' },
    include: { sections: { select: { state: true } } },
  });

  return res.json({
    briefings: briefings.map((b) => ({
      ...serializeBriefing(b),
      sectionCounts: sectionCountsByState(b.sections),
      sectionTotal: b.sections?.length ?? 0,
    })),
  });
}

/**
 * GET /api/briefings/:id — the full briefing: the eight sections in pillar
 * order, each with its ordered items (publish-item summaries) and — for the
 * pillars fed by standalone records — the supporting-record counts.
 */
export async function getBriefing(req, res) {
  const briefing = await prisma.briefing.findUnique({
    where: { id: req.params.id },
    include: { sections: { orderBy: { position: 'asc' }, include: SECTION_INCLUDE } },
  });
  if (!briefing) throw NotFound('Briefing not found');

  const [supportingEvents, opportunities, forumTopics] = await Promise.all([
    prisma.supportingEvent.count(),
    prisma.opportunity.count(),
    prisma.forumTopic.count(),
  ]);

  // Supporting counts are keyed by the pillar that renders them (§02/§05/§06).
  const supportingCounts = {
    [FORUM_TOPIC_FUNCTION_ID]: forumTopics,
    [EVENTS_FUNCTION_ID]: supportingEvents,
    [OUTREACH_FUNCTION_ID]: opportunities,
  };

  return res.json({
    briefing: {
      ...serializeBriefing(briefing),
      sections: briefing.sections.map((s) => ({
        ...serializeSection(s),
        supportingCount: supportingCounts[s.functionId] ?? 0,
      })),
      // Publish affordances for the client: whether a default segment is
      // configured (drives the "Send to segment" disabled state) and whether the
      // briefing has any items to send at all (drives the Send button state).
      reviewComplete: completeEdition(briefing.sections),
      publishSegmentConfigured: Boolean(config.novrpulse.pulseSegment),
      itemCount: briefing.sections.reduce((n, s) => n + (s.items?.length ?? 0), 0),
    },
  });
}

/**
 * Load a briefing with the sections/items/events needed to render its email,
 * or throw 404. Used by BOTH the preview endpoint and the publish endpoint so
 * the preview and the sent email are built from the same query and the same
 * renderer.
 *
 * NOTE (2026-12-03): the preview and the sent email are NOT byte-identical for
 * event-bearing briefings. The preview endpoint has no publish information, so it
 * renders the site link (`/news/{id}`) OPTIMISTICALLY; the production send runs
 * the article pass first and renders the site link only for events the pass
 * actually published, falling back to the publisher link otherwise. For
 * manual-only briefings (no linked events) no site link exists either way, so
 * preview and send remain identical.
 */
async function loadBriefingForRender(id) {
  const briefing = await prisma.briefing.findUnique({
    where: { id },
    include: {
      sections: {
        orderBy: { position: 'asc' },
        include: { items: { orderBy: { position: 'asc' }, include: PREVIEW_ITEM_INCLUDE } },
      },
    },
  });
  if (!briefing) throw NotFound('Briefing not found');
  return briefing;
}

/**
 * Render a loaded briefing through the email template. THE single render path —
 * the preview endpoint and the publish send both call this. They are NOT
 * byte-identical for event-bearing briefings: the preview has no publish
 * information and shows the site link optimistically, while the send passes the
 * set of events the article pass actually published (see `loadBriefingForRender`).
 */
function renderBriefingHtml(briefing, { publishedEventIds } = {}) {
  return renderBriefingPreview({
    date: formatBriefingDate(briefing.briefingDate),
    preheader: briefing.title ?? '',
    groups: groupStories(briefing.sections, { publishedEventIds }),
    unsubscribeUrl: '{{unsubscribeUrl}}',
  });
}

/** Count of publish items attached anywhere in the briefing. */
function briefingItemCount(briefing) {
  return (briefing.sections ?? []).reduce((n, s) => n + (s.items?.length ?? 0), 0);
}

/**
 * The distinct npEvent ids referenced by a briefing's section items, in
 * attachment order. Skipped items are those with no linked event (manually
 * authored pieces) — those can never be articles.
 *
 * @param {object} briefing  A briefing loaded by `loadBriefingForRender`.
 * @returns {string[]}
 */
function briefingEventIds(briefing) {
  const seen = new Set();
  for (const section of briefing.sections ?? []) {
    for (const link of section.items ?? []) {
      const id = link?.publishItem?.event?.id;
      if (id) seen.add(id);
    }
  }
  return [...seen];
}

export { autoPublishBriefingArticles, publishedEventIdsFrom };

/**
 * Option A auto-publish pass (owner decision 2026-12-01).
 *
 * After a briefing is emailed, expand each linked story into a FULL web article
 * and put it on the public site — WITHOUT a separate long-form review. This
 * REUSES the article system end to end: `generateArticle` (source-backed draft,
 * copyright-overlap guard + `validateArticle`) and `saveArticle` (sets the
 * public `articlePublished`/`articleApprovedBy`/`articleRegion`/
 * `articleApprovedAt` fields the site requires). `eligibility()` (via
 * `reviewRecord`) remains the gate for which events may be articles at all; it
 * is never bypassed.
 *
 * Ordering (owner fix 2026-12-03): this pass runs BEFORE the email is rendered
 * and sent, AWAITED, so every `{publicOrigin}/news/{id}` link in the email
 * resolves. A failure for ONE story must never fail the send: every story is
 * isolated in its own try/catch and the walk always continues. The returned
 * per-story results are honest (`published` | `skipped` | `failed`) so the desk
 * can see what happened, and the caller derives which links are live from them.
 *
 * @param {object} briefing  The loaded briefing (sections → items → publishItem → event).
 * @param {string} actorId   The authenticated user id (`req.user.id`), recorded as publisher.
 * @param {object} [deps]    Injection seam (tests only): `{ reviewRecord, generateArticle, saveArticle, isEligible }`.
 * @returns {Promise<{articles: Array<{eventId:string,status:string,reason?:string}>, summary:{published:number,skipped:number,failed:number}}>}
 */
async function autoPublishBriefingArticles(briefing, actorId, deps = {}) {
  const {
    reviewRecord: readRecord = reviewRecord,
    generateArticle: generate = generateArticle,
    saveArticle: save = saveArticle,
    isEligible = async (id) =>
      Boolean(await prisma.npEvent.findFirst({ where: { ...eligibility(), id }, select: { id: true } })),
  } = deps;

  const articles = [];
  for (const eventId of briefingEventIds(briefing)) {
    try {
      // 1. Gate: only events that can be articles at all (cyber, not dismissed,
      //    published, has an un-denied source). A failure here is a skip.
      if (!(await isEligible(eventId))) {
        articles.push({ eventId, status: 'skipped', reason: 'not eligible for an article' });
        continue;
      }

      // 2. Already on the public site? Leave it exactly as is.
      const rec = await readRecord(eventId);
      if (rec.articleApprovedAt && rec.articlePublished) {
        articles.push({ eventId, status: 'skipped', reason: 'already published' });
        continue;
      }

      // 3. Prepare a source-backed draft: reuse an existing draft, else generate.
      let version = rec.articleVersion;
      let draft = rec.articleDraft;
      if (!draft) {
        const generated = await generate(eventId, version);
        version = generated.version;
        draft = (await readRecord(eventId)).articleDraft;
      }
      if (!draft) {
        articles.push({ eventId, status: 'failed', reason: 'no draft produced' });
        continue;
      }

      // 4. Publish: sets articlePublished/articleApprovedBy/articleRegion/
      //    articleApprovedAt so the site (`visible()`) shows it. `region` is the
      //    draft's chosen edition, else the event's live cyber region, else World.
      //    `saveArticle` re-runs `validateArticle` on the manuscript, so pass only
      //    the manuscript fields (the service re-attaches `sourceUrl`/`sourceName`
      //    from the stored draft and the chosen `region`) — the same shape the
      //    article-review UI round-trips.
      const article = { headline: draft.headline, standfirst: draft.standfirst, sections: draft.sections };
      const region = draft.region ?? rec.cyberRegion ?? 'GLOBAL';
      await save(eventId, version, article, { publishBy: actorId, region });
      articles.push({ eventId, status: 'published' });
    } catch (error) {
      articles.push({ eventId, status: 'failed', reason: error?.message || 'article publish failed' });
    }
  }
  const summary = { published: 0, skipped: 0, failed: 0 };
  for (const a of articles) summary[a.status] += 1;
  return { articles, summary };
}

/**
 * The set of event ids whose NovrPulse article IS live on the site, derived from
 * an `autoPublishBriefingArticles` result. A story qualifies when the pass
 * published it now, or found it already published ("already published"). A
 * story that was skipped (not eligible / no draft prep) or failed does NOT
 * qualify — its email link must fall back to the publisher.
 *
 * @param {{articles?: Array<{eventId:string,status:string,reason?:string}>}} result
 * @returns {Set<string>}
 */
function publishedEventIdsFrom(result) {
  const ids = new Set();
  for (const a of result?.articles ?? []) {
    if (!a?.eventId) continue;
    if (a.status === 'published' || (a.status === 'skipped' && a.reason === 'already published')) {
      ids.add(a.eventId);
    }
  }
  return ids;
}

/**
 * POST /api/briefings/:id/preview — render the assembled briefing through the
 * `pulse-daily-brief.html` email template and return the full HTML for the
 * Briefing Desk's sandboxed-iframe preview.
 *
 * The view model is built server-side from the briefing's sections (ordered by
 * position) and their ordered items. Items are grouped by their section's
 * functionId and the renderer maps each group into the matching template block
 * (§08 → the deep-dive lead, §07 → the news roll, §04 → the case study, §01 →
 * Regulatory Impact, §05 → Events, §06 → Product Corner, §03 → Glossary).
 *  - `source`/`sourceUrl` come from the item's linked event (source name, event
 *    canonical URL); a manually-authored item with no event is attributed to
 *    'NovrPulse'.
 * `unsubscribeUrl` is left as the literal `{{unsubscribeUrl}}` pass-through that
 * Plunk fills at send time.
 *
 * SECURITY: the template is rendered server-side and every injected value is
 * HTML-escaped by `.renderBriefingPreview` — article text is untrusted and must
 * never be able to inject markup. The client only displays the returned string in
 * a `sandbox=""` iframe.
 */
export async function previewBriefing(req, res) {
  const briefing = await loadBriefingForRender(req.params.id);
  return res.json({ html: renderBriefingHtml(briefing) });
}

/**
 * The subject line for a briefing send. The title when set, else a dated
 * fallback — mirrors the campaign desk's fixed-sender pattern.
 */
function briefingSubject(briefing) {
  return (
    (briefing.title && briefing.title.trim()) ||
    `NovrPulse Daily Briefing — ${formatBriefingDate(briefing.briefingDate)}`
  );
}

/**
 * Record a `briefing_publication` row. `kind` is 'production' | 'test'. A test
 * row is written for AUDIT but never snapshots the whole email and never counts
 * as a publication of the briefing. `version` is the next per-briefing sequence
 * number over ALL rows (so test and production rows never collide on the
 * `(briefingId, version)` unique key).
 */
async function recordPublication(briefingId, { kind, html, segments, recipientSummary }) {
  const last = await prisma.briefingPublication.findFirst({
    where: { briefingId },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const nextVersion = (last?.version ?? 0) + 1;

  return prisma.briefingPublication.create({
    data: {
      briefingId,
      kind,
      version: nextVersion,
      html: html ?? null,
      segments: segments ?? [],
      recipientSummary: recipientSummary ?? null,
      sentAt: new Date(),
    },
  });
}

/**
 * POST /api/briefings/:id/publish — Publish → Preview → Send
 * (owner requirement 2026-11-25). Behind `requireAuth`.
 *
 * Body (Joi): `{ test?: boolean, email?: string, segments?: string[] }`.
 *
 * Flow:
 *  1. Load the briefing + ordered sections/items (+ linked events).
 *  2. Guard: 400 when the briefing has no items ("Nothing to publish"); 409 when
 *     it is already published.
 *  3. `test: true` → render via THE SAME renderer the preview endpoint uses, then
 *     send ONE email to `email` (defaults to the caller's own address) via
 *     transactional delivery; write a `kind: 'test'` publication row for audit;
 *     return `{ sent: true, test: true, to }`. The test path never runs the
 *     article pass (no site writes for a proof send).
 *  4. production → segments are `body.segments` or `[NP_PULSE_SEGMENT]`; when
 *     neither is configured, 400 `NO_SEGMENT_CONFIGURED`. Then:
 *       PASS → RENDER → SEND. The article auto-publish pass runs FIRST and is
 *       AWAITED, so every `{publicOrigin}/news/{id}` link in the email resolves.
 *       The renderer is told per event whether an article is live (`sitePublished`)
 *       so an un-published story links to the publisher instead of a dead
 *       `/news/` URL. Send via the campaign create+send primitives to each
 *       segment, then write the `production` publication row (html snapshot +
 *       version + sentAt + segments), set `briefing.status = 'published'` and
 *       stamp `publishedAt` on the briefing and every attached publish item.
 *  5. Failures are honest: a Plunk error becomes a 502 carrying the provider
 *     message, and the briefing is NOT marked published.
 *  6. Option A (owner 2026-12-01; ordering fixed 2026-12-03): the article pass now
 *     runs INLINE BEFORE the send (see 4) and never throws catastrophically — each
 *     story is isolated. A total failure is caught and logged; the send proceeds
 *     with every story falling back to its publisher link. Because the pass is
 *     synchronous with respect to the send, the response carries `articlePass:
 *     'completed'` (or `'failed'` on a total failure) plus `articles` /
 *     `articleSummary`. See `autoPublishBriefingArticles` for the per-story results.
 *  7. AUTHORIZATION (security fix 2026-12-03): the pass publishes FULL public
 *     articles, which is an ADMIN-only capability (`POST /articles/:id/publish`
 *     requires ADMIN). This handler runs behind `requireAuth` only, so a non-ADMIN
 *     caller (e.g. SENDER) could otherwise cause public articles by sending. The
 *     pass is therefore gated on `req.user.role === 'ADMIN'`:
 *       - ADMIN: the pass runs inline (PASS → RENDER → SEND) as above.
 *       - non-ADMIN: the pass is SKIPPED entirely (`articlePass: 'skipped'`),
 *         nothing is written to the public site, and the email is rendered with
 *         publisher fallback links (no `/news/` links are emitted).
 *     The role is read from the session, never the request body.
 *
 * TRADE-OFF (documented 2026-12-03): the order is PASS → RENDER → SEND. If the
 * send fails AFTER the pass has published one or more articles, those articles
 * are already live on the public site. They are NOT rolled back (they are valid
 * public articles) — instead the failure path logs a `send failed after article
 * publish — these articles are live without an email` reconcile marker naming
 * `publishedArticleEventIds`, so the desk can re-send or un-publish deliberately.
 *
 * TEST SEAM: tests inject `req.briefingArticleDeps` to drive the pass
 * deterministically; in production the default deps run the same pass inline.
 * Tests must set the acting user to an ADMIN (`req.user.role === 'ADMIN'`) for the
 * pass to run; a test that omits the role exercises the skip path.
 */
export async function publishBriefing(req, res) {
  const value = await validate(publishBriefingSchema, req.body);
  const briefing = await loadBriefingForRender(req.params.id);

  // Guard 1 — nothing to send.
  if (briefingItemCount(briefing) === 0) {
    throw BadRequest('Nothing to publish');
  }
  // Guard 2 — already published.
  if (briefing.status === 'published') {
    throw Conflict('Briefing is already published', { briefingId: briefing.id });
  }

  const subject = briefingSubject(briefing);

  // ── Test send ────────────────────────────────────────────────────────────
  // Rendered as-is (no article pass): the proof send never writes to the site.
  if (value.test) {
    const html = renderBriefingHtml(briefing);
    const to = value.email || req.user?.email;
    if (!to) throw BadRequest('No email to send the test to — pass `email` in the body');

    let providerId;
    try {
      providerId = await plunk.sendBriefingProof(to, subject, html);
    } catch (error) {
      throw BadGateway('Could not send the test email: ' + error.message, {
        provider: 'plunk',
        status: error.status ?? null,
      });
    }
    await recordPublication(briefing.id, {
      kind: 'test',
      segments: [],
      recipientSummary: { test: true, to, providerId },
    });

    return res.json({ sent: true, test: true, to });
  }

  // ── Production send ────────────────────────────────────────────────────────
  const configured =
    Array.isArray(value.segments) && value.segments.length
      ? [...new Set(value.segments)]
      : config.novrpulse.pulseSegment
        ? [config.novrpulse.pulseSegment]
        : [];

  if (configured.length === 0) {
    throw Object.assign(BadRequest('Set NP_PULSE_SEGMENT or pass segments'), {
      code: 'NO_SEGMENT_CONFIGURED',
    });
  }

  if (!completeEdition(briefing.sections)) throw BadRequest('Review all ten sections before sending.');
  const claim = await prisma.briefing.updateMany({
    where: { id: briefing.id, publishedAt: null, sendingAt: null },
    data: { sendingAt: new Date() },
  });
  if (claim.count !== 1) throw Conflict('Delivery is in progress or has already completed.');

  // ── ORDER: PASS → RENDER → SEND (owner fix 2026-12-03) ──────────────────────
  // Run the article auto-publish pass FIRST and AWAIT it, so by the time the email
  // is rendered every `{publicOrigin}/news/{id}` link points at a live article.
  // The pass never throws for a single story; a catastrophic failure is caught
  // here so the send can still proceed (stories fall back to publisher links).
  //
  // AUTHORIZATION (security fix 2026-12-03): publishing a FULL web article is
  // ADMIN-only (`/articles/:id/publish` requires ADMIN). Because this pass
  // publishes articles as a side effect of sending, it must NOT run for a
  // non-ADMIN caller. A SENDER may still send the briefing, but for them the pass
  // is SKIPPED entirely and the email is rendered with publisher fallback links
  // (no `/news/` links), so nothing is published to the public site. The decision
  // is made server-side from the session role, never from the request body.
  const actorId = req.user?.id ?? null;
  const isAdmin = req.user?.role === 'ADMIN';
  let articleResult;
  let articlePass = 'completed';
  if (!isAdmin) {
    articlePass = 'skipped';
    articleResult = { articles: [], summary: { published: 0, skipped: 0, failed: 0 } };
    logger.info(
      { briefingId: briefing.id, actorId, role: req.user?.role ?? null },
      'briefing article pass skipped — only ADMIN may publish to the public site',
    );
  } else {
    try {
      articleResult = await autoPublishBriefingArticles(briefing, actorId, req.briefingArticleDeps ?? {});
      logger.info({ briefingId: briefing.id, ...articleResult.summary }, 'briefing articles published');
    } catch (error) {
      articlePass = 'failed';
      articleResult = { articles: [], summary: { published: 0, skipped: 0, failed: 0 } };
      logger.error(
        { briefingId: briefing.id, err: error?.message },
        'briefing article pass failed — sending with publisher fallback links',
      );
    }
  }
  const publishedEventIds = publishedEventIdsFrom(articleResult);

  // RENDER after the pass so the per-story `sitePublished` flag is accurate.
  const html = renderBriefingHtml(briefing, { publishedEventIds });

  const sentCampaigns = [];
  let sendError;
  let dispatchAttempted = false;
  try {
    for (const segment of configured) {
      // Reuse the campaign primitives: create a MARKETING campaign targeted at
      // the segment, then send it now. `segment` is the Plunk segment id.
      const campaign = await plunk.createCampaign({
        name: `NovrPulse Daily Briefing · ${formatBriefingDate(briefing.briefingDate)}`,
        subject,
        body: html,
        type: 'MARKETING',
        audienceType: 'SEGMENT',
        segmentId: segment,
      });
      dispatchAttempted = true;
      await plunk.sendCampaign(campaign.id);
      sentCampaigns.push({ segment, campaignId: campaign.id });
    }
  } catch (err) {
    sendError = err;
  }

  if (sendError) {
    if (!dispatchAttempted)
      await prisma.briefing.updateMany({
        where: { id: briefing.id, publishedAt: null },
        data: { sendingAt: null },
      });
    // The article pass has ALREADY run and published articles to the public site
    // (PASS → RENDER → SEND). We deliberately do NOT roll those back: they are
    // valid public articles. But the send failed, so they are now live WITHOUT an
    // accompanying email. Log a reconcile marker naming exactly what went live so
    // the desk can follow up (re-send, or un-publish) — this trade-off is
    // documented on `publishBriefing`.
    const publishedArticleEventIds = (articleResult.articles ?? [])
      .filter((a) => a.status === 'published' || (a.status === 'skipped' && a.reason === 'already published'))
      .map((a) => a.eventId)
      .filter(Boolean);
    // Only alarm when something is actually live without an email. When the pass
    // published nothing (non-ADMIN skip, catastrophic failure, or zero published)
    // there is nothing to reconcile, so log a calm note instead.
    if (publishedArticleEventIds.length > 0) {
      logger.error(
        { briefingId: briefing.id, publishedArticleEventIds, err: sendError.message },
        'send failed after article publish — these articles are live without an email',
      );
    } else {
      logger.warn(
        { briefingId: briefing.id, err: sendError.message },
        'briefing send failed — no articles were published, nothing to reconcile',
      );
    }
    // Fail loudly and honestly: 502 with the provider message; the briefing is
    // NOT marked published.
    throw BadGateway(`Could not send the briefing: ${sendError.message}`, {
      provider: 'plunk',
      status: sendError.status ?? null,
      segments: configured,
    });
  }

  const publication = await recordPublication(briefing.id, {
    kind: 'production',
    html,
    segments: configured,
    recipientSummary: { segments: configured, campaigns: sentCampaigns },
  });

  // Mark the briefing and every attached publish item published. One write each,
  // in a transaction, so the record is consistent.
  const now = new Date();
  const publishItemIds = [
    ...new Set((briefing.sections ?? []).flatMap((s) => (s.items ?? []).map((i) => i.publishItemId))),
  ];
  await prisma.$transaction([
    prisma.briefing.update({
      where: { id: briefing.id },
      data: { status: 'published', publishedAt: now, sendingAt: null },
    }),
    ...publishItemIds.map((id) => prisma.publishItem.update({ where: { id }, data: { publishedAt: now } })),
  ]);

  // The email has gone out and the briefing is marked published. The article pass
  // already ran INLINE before the render/send (PASS → RENDER → SEND), so its
  // per-story results are returned synchronously to the caller.
  const base = {
    sent: true,
    segments: configured,
    publicationId: publication.id,
    publishedAt: now.toISOString(),
  };

  return res.json({
    ...base,
    articlePass,
    articles: articleResult.articles,
    articleSummary: articleResult.summary,
  });
}

/**
 * POST /api/briefings/:id — create a briefing and auto-seed its eight sections in
 * ONE transaction. `position` equals `functionId`; every section starts
 * `empty`. A duplicate date is a 409 (the `briefingDate` unique key).
 */
export async function createBriefing(req, res) {
  const { briefingDate, title } = await validate(createBriefingSchema, req.body);

  const existing = await prisma.briefing.findUnique({ where: { briefingDate: new Date(briefingDate) } });
  if (existing) throw Conflict('A briefing already exists for that date', { briefingId: existing.id });

  let briefing;
  try {
    briefing = await prisma.$transaction(async (tx) => {
      const created = await tx.briefing.create({
        data: { briefingDate: new Date(briefingDate), title: title || null },
      });
      await tx.briefingSection.createMany({
        data: PILLARS.map((p) => ({
          briefingId: created.id,
          functionId: p.functionId,
          position: p.functionId,
          state: 'empty',
        })),
      });
      return tx.briefing.findUnique({
        where: { id: created.id },
        include: { sections: { orderBy: { position: 'asc' }, include: SECTION_INCLUDE } },
      });
    });
  } catch (err) {
    // A concurrent create can still lose the race on the unique date key.
    if (isUniqueViolation(err)) throw Conflict('A briefing already exists for that date');
    throw err;
  }

  return res.status(201).json({
    briefing: { ...serializeBriefing(briefing), sections: briefing.sections.map(serializeSection) },
  });
}

/**
 * PATCH /api/briefings/:id — update title/status/scheduledFor.
 *
 * Transition policy (documented, intentionally minimal): any of the seven
 * statuses may be set from any other for now — the workflow is being bedded in
 * and the desk owns the sequence. Only the value is validated (Joi); no
 * transition graph is enforced yet.
 */
export async function updateBriefing(req, res) {
  const value = await validate(updateBriefingSchema, req.body);
  const current = await requireBriefing(req.params.id);

  const data = {};
  if (value.title !== undefined) data.title = value.title || null;
  if (value.status === 'published') throw BadRequest('Use Send to publish a briefing.');
  if (value.status !== undefined) data.status = value.status;
  if (value.scheduledFor !== undefined) {
    data.scheduledFor = value.scheduledFor === null ? null : new Date(value.scheduledFor);
  }

  const updated = await prisma.briefing.update({ where: { id: current.id }, data });
  return res.json({ briefing: serializeBriefing(updated) });
}

/**
 * DELETE /api/briefings/:id — only while `not_started` or `draft`. Once a
 * briefing is in review or later it is part of the record and may not be
 * removed. Sections and section items cascade on delete.
 */
export async function deleteBriefing(req, res) {
  const current = await requireBriefing(req.params.id);
  if (!DELETABLE_STATUSES.includes(current.status)) {
    throw Conflict('cannot delete a briefing in review or later');
  }
  await prisma.briefing.delete({ where: { id: current.id } });
  return res.status(204).send();
}

// ── section management ────────────────────────────────────────────────────────

/**
 * PATCH /api/briefings/:id/sections/:functionId — update a section's
 * state/note/position. The section is looked up within the briefing, so a
 * functionId that is not part of it is a 404.
 */
export async function updateSection(req, res) {
  const value = await validate(updateSectionSchema, req.body);
  const section = await requireSection(req.params.id, req.params.functionId);

  const data = {};
  if (value.state === 'ready' && !section.items.length)
    throw BadRequest('Confirm no updates for an empty section.');
  if (value.state === 'no_updates' && section.items.length)
    throw BadRequest('Review the stories in this section.');
  if (value.state !== undefined) data.state = value.state;
  if (value.note !== undefined) data.note = value.note || null;
  if (value.position !== undefined) data.position = value.position;

  await prisma.briefingSection.update({ where: { id: section.id }, data });
  const fresh = await reloadSection(section.id);
  return res.json({ section: serializeSection(fresh) });
}

/**
 * POST /api/briefings/:id/sections/:functionId/items — attach an existing
 * publish item to the section. Reorder-safe: the default position is
 * `max(existing)+1`. Attaching an item already in this section is a 409; an
 * unknown publish item is a 404. Only the LINK is created — the publish item
 * itself is never touched.
 */
export async function attachSectionItem(req, res) {
  const { publishItemId, position } = await validate(attachItemSchema, req.body);
  const section = await requireSection(req.params.id, req.params.functionId);

  const publishItem = await prisma.publishItem.findUnique({ where: { id: publishItemId } });
  if (!publishItem) throw NotFound('Publish item not found');

  const existing = await prisma.briefingSectionItem.findUnique({
    where: { sectionId_publishItemId: { sectionId: section.id, publishItemId } },
  });
  if (existing) throw Conflict('Publish item is already attached to this section');

  let targetPosition = position;
  if (targetPosition === undefined) {
    const last = await prisma.briefingSectionItem.findFirst({
      where: { sectionId: section.id },
      orderBy: { position: 'desc' },
      select: { position: true },
    });
    targetPosition = last ? last.position + 1 : 0;
  }

  try {
    await prisma.$transaction(async (tx) => {
      if (publishItem.eventId)
        await tx.$queryRaw`SELECT id FROM "np_event" WHERE id = ${publishItem.eventId} FOR SHARE`;
      else await tx.$queryRaw`SELECT id FROM "publish_item" WHERE id = ${publishItemId} FOR SHARE`;
      const open =
        await tx.$queryRaw`SELECT id FROM "briefing" WHERE id = ${section.briefingId} AND "publishedAt" IS NULL AND "sendingAt" IS NULL FOR UPDATE`;
      if (!open.length) throw Conflict('This edition is closed for editing.');
      const current = await tx.publishItem.findUnique({
        where: { id: publishItemId },
        include: { event: { select: { photos: true } } },
      });
      if (!current) throw NotFound('Publish item not found');
      const photos = displayPhotos({ photos: current.event?.photos ?? current.photos });
      await tx.briefingSectionItem.create({
        data: { sectionId: section.id, publishItemId, position: targetPosition, ...leadColumns(photos) },
      });
      await tx.briefingSection.update({ where: { id: section.id }, data: { state: 'awaiting' } });
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw Conflict('Publish item is already attached to this section');
    throw err;
  }

  const fresh = await reloadSection(section.id);
  return res.status(201).json({ section: serializeSection(fresh) });
}

/**
 * DELETE /api/briefings/:id/sections/:functionId/items/:itemId — detach a link.
 * Deletes the LINK ROW ONLY; the underlying `publish_item` is never deleted.
 */
export async function detachSectionItem(req, res) {
  const section = await requireSection(req.params.id, req.params.functionId);

  const link = await prisma.briefingSectionItem.findUnique({ where: { id: req.params.itemId } });
  // Scope the link to this section: a link id from another section is a 404.
  if (!link || link.sectionId !== section.id) throw NotFound('Section item not found');

  await prisma.$transaction([
    prisma.briefingSectionItem.delete({ where: { id: link.id } }),
    prisma.briefingSection.update({ where: { id: section.id }, data: { state: 'awaiting' } }),
  ]);

  const fresh = await reloadSection(section.id);
  return res.json({ section: serializeSection(fresh) });
}

/**
 * PATCH /api/briefings/:id/sections/:functionId/items/reorder — set positions
 * 0..n in the given order. The submitted id set must match the section's
 * current items exactly (same members), otherwise it is a 400.
 */
export async function reorderSectionItems(req, res) {
  const { itemIds } = await validate(reorderSchema, req.body);
  const section = await requireSection(req.params.id, req.params.functionId);

  const current = new Set(section.items.map((i) => i.id));
  if (itemIds.length !== current.size || new Set(itemIds).size !== itemIds.length) {
    throw BadRequest('itemIds must match the section items exactly');
  }
  if (!itemIds.every((id) => current.has(id))) {
    throw BadRequest('itemIds must match the section items exactly');
  }

  await prisma.$transaction(
    itemIds.map((id, index) =>
      prisma.briefingSectionItem.update({ where: { id }, data: { position: index } }),
    ),
  );

  const fresh = await reloadSection(section.id);
  return res.json({ section: serializeSection(fresh) });
}

/**
 * POST /api/briefings/:id/sections/:functionId/author — RETIRED.
 *
 * The Desk is an attach-only surface: editorial content is written in exactly one
 * place, the Editorial Canvas (Inbox → Write → pillar → item). Authoring here
 * duplicated that surface and made "needs write-up" meaningless, so the route is
 * permanently refused server-side — not merely hidden in the UI — with a 410 Gone
 * and a stable `AUTHOR_MOVED_TO_CANVAS` code the client can branch on.
 *
 * The original authoring implementation is retained (inert) in the comment below
 * so the historical create-and-attach transaction stays documented; the guard
 * short-circuits before any validation or database access.
 */
export async function authorSectionItem() {
  throw Gone(
    'Editorial content is created in the Editorial Canvas; the Desk only attaches existing items.',
    'AUTHOR_MOVED_TO_CANVAS',
  );
}

/*
 * Original implementation (retired alongside the rule above). It created a
 * `publish_item` — `tier: 'public'`, `templateVersion: 'manual@1.0.0'`,
 * `functionId` from the section, `editorId` from the session, `approvedAt: null`
 * (a draft, not a sign-off) — and attached it to the section in one transaction:
 *
 *   const { body, contentType } = await validate(authorSchema, req.body);
 *   const section = await requireSection(req.params.id, req.params.functionId);
 *
 *   const last = await prisma.briefingSectionItem.findFirst({
 *     where: { sectionId: section.id },
 *     orderBy: { position: 'desc' },
 *     select: { position: true },
 *   });
 *   const position = last ? last.position + 1 : 0;
 *
 *   await prisma.$transaction(async (tx) => {
 *     const item = await tx.publishItem.create({
 *       data: {
 *         functionId: section.functionId,
 *         tier: 'public',
 *         contentType,
 *         body,
 *         templateVersion: 'manual@1.0.0',
 *         editorId: req.user?.id ?? null,
 *         approvedAt: null,
 *       },
 *     });
 *     await tx.briefingSectionItem.create({
 *       data: { sectionId: section.id, publishItemId: item.id, position },
 *     });
 *   });
 *
 *   const fresh = await reloadSection(section.id);
 *   return res.status(201).json({ section: serializeSection(fresh) });
 */

// ── supporting records (§05 events / §06 opportunities / §02 forum topics) ─────

/**
 * GET /api/briefings/supporting/events — list supporting events, soonest first.
 */
export async function listSupportingEvents(_req, res) {
  const events = await prisma.supportingEvent.findMany({ orderBy: { startsAt: 'asc' } });
  return res.json({ events: events.map(serializeSupportingEvent) });
}

/**
 * POST /api/briefings/supporting/events — create a supporting event. When the
 * body carries `verified: true`, `verifiedAt` is stamped now.
 */
export async function createSupportingEvent(req, res) {
  const value = await validate(supportingEventSchema, req.body);
  const event = await prisma.supportingEvent.create({ data: supportingEventData(value) });
  return res.status(201).json({ event: serializeSupportingEvent(event) });
}

/**
 * PATCH /api/briefings/supporting/events/:id — update a supporting event.
 */
export async function updateSupportingEvent(req, res) {
  const value = await validate(supportingEventUpdateSchema, req.body);
  const current = await prisma.supportingEvent.findUnique({ where: { id: req.params.id } });
  if (!current) throw NotFound('Supporting event not found');

  const event = await prisma.supportingEvent.update({
    where: { id: current.id },
    data: supportingEventData(value),
  });
  return res.json({ event: serializeSupportingEvent(event) });
}

/**
 * DELETE /api/briefings/supporting/events/:id
 */
export async function deleteSupportingEvent(req, res) {
  const current = await prisma.supportingEvent.findUnique({ where: { id: req.params.id } });
  if (!current) throw NotFound('Supporting event not found');
  await prisma.supportingEvent.delete({ where: { id: current.id } });
  return res.status(204).send();
}

/**
 * Build the Prisma `data` for a supporting event, only including supplied
 * fields (so PATCH leaves untouched columns alone) and stamping `verifiedAt`
 * when `verified: true` is sent.
 */
function supportingEventData(value) {
  const data = {};
  if (value.title !== undefined) data.title = value.title;
  if (value.description !== undefined) data.description = value.description;
  if (value.organiser !== undefined) data.organiser = value.organiser;
  if (value.startsAt !== undefined) data.startsAt = new Date(value.startsAt);
  if (value.venue !== undefined) data.venue = value.venue || null;
  if (value.onlineUrl !== undefined) data.onlineUrl = value.onlineUrl || null;
  if (value.registrationUrl !== undefined) data.registrationUrl = value.registrationUrl || null;
  if (value.verified !== undefined) data.verifiedAt = value.verified ? new Date() : null;
  return data;
}

function serializeSupportingEvent(event) {
  return {
    id: event.id,
    title: event.title,
    description: event.description,
    organiser: event.organiser,
    startsAt: isoOrNull(event.startsAt),
    venue: event.venue ?? null,
    onlineUrl: event.onlineUrl ?? null,
    registrationUrl: event.registrationUrl ?? null,
    verifiedAt: isoOrNull(event.verifiedAt),
    publishedAt: isoOrNull(event.publishedAt),
    createdAt: isoOrNull(event.createdAt),
    updatedAt: isoOrNull(event.updatedAt),
  };
}

/**
 * GET /api/briefings/supporting/opportunities — list opportunities, newest first.
 */
export async function listOpportunities(_req, res) {
  const opportunities = await prisma.opportunity.findMany({ orderBy: { createdAt: 'desc' } });
  return res.json({ opportunities: opportunities.map(serializeOpportunity) });
}

/** POST /api/briefings/supporting/opportunities — create an opportunity. */
export async function createOpportunity(req, res) {
  const value = await validate(opportunitySchema, req.body);
  const opportunity = await prisma.opportunity.create({ data: opportunityData(value) });
  return res.status(201).json({ opportunity: serializeOpportunity(opportunity) });
}

/** PATCH /api/briefings/supporting/opportunities/:id — update an opportunity. */
export async function updateOpportunity(req, res) {
  const value = await validate(opportunityUpdateSchema, req.body);
  const current = await prisma.opportunity.findUnique({ where: { id: req.params.id } });
  if (!current) throw NotFound('Opportunity not found');

  const opportunity = await prisma.opportunity.update({
    where: { id: current.id },
    data: opportunityData(value),
  });
  return res.json({ opportunity: serializeOpportunity(opportunity) });
}

/** DELETE /api/briefings/supporting/opportunities/:id */
export async function deleteOpportunity(req, res) {
  const current = await prisma.opportunity.findUnique({ where: { id: req.params.id } });
  if (!current) throw NotFound('Opportunity not found');
  await prisma.opportunity.delete({ where: { id: current.id } });
  return res.status(204).send();
}

function opportunityData(value) {
  const data = {};
  if (value.title !== undefined) data.title = value.title;
  if (value.description !== undefined) data.description = value.description;
  if (value.kind !== undefined) data.kind = value.kind;
  if (value.provider !== undefined) data.provider = value.provider || null;
  if (value.deadline !== undefined) data.deadline = value.deadline === null ? null : new Date(value.deadline);
  if (value.url !== undefined) data.url = value.url || null;
  if (value.verified !== undefined) data.verifiedAt = value.verified ? new Date() : null;
  return data;
}

function serializeOpportunity(opportunity) {
  return {
    id: opportunity.id,
    title: opportunity.title,
    description: opportunity.description,
    kind: opportunity.kind,
    provider: opportunity.provider ?? null,
    deadline: isoOrNull(opportunity.deadline),
    url: opportunity.url ?? null,
    verifiedAt: isoOrNull(opportunity.verifiedAt),
    createdAt: isoOrNull(opportunity.createdAt),
    updatedAt: isoOrNull(opportunity.updatedAt),
  };
}

/** GET /api/briefings/supporting/forum-topics — list forum topics. */
export async function listForumTopics(_req, res) {
  const topics = await prisma.forumTopic.findMany({ orderBy: { createdAt: 'desc' } });
  return res.json({ forumTopics: topics.map(serializeForumTopic) });
}

/** POST /api/briefings/supporting/forum-topics — create a forum topic. */
export async function createForumTopic(req, res) {
  const value = await validate(forumTopicSchema, req.body);
  const topic = await prisma.forumTopic.create({ data: forumTopicData(value) });
  return res.status(201).json({ forumTopic: serializeForumTopic(topic) });
}

/** PATCH /api/briefings/supporting/forum-topics/:id — update a forum topic. */
export async function updateForumTopic(req, res) {
  const value = await validate(forumTopicUpdateSchema, req.body);
  const current = await prisma.forumTopic.findUnique({ where: { id: req.params.id } });
  if (!current) throw NotFound('Forum topic not found');

  const topic = await prisma.forumTopic.update({ where: { id: current.id }, data: forumTopicData(value) });
  return res.json({ forumTopic: serializeForumTopic(topic) });
}

/** DELETE /api/briefings/supporting/forum-topics/:id */
export async function deleteForumTopic(req, res) {
  const current = await prisma.forumTopic.findUnique({ where: { id: req.params.id } });
  if (!current) throw NotFound('Forum topic not found');
  await prisma.forumTopic.delete({ where: { id: current.id } });
  return res.status(204).send();
}

function forumTopicData(value) {
  const data = {};
  if (value.title !== undefined) data.title = value.title;
  if (value.prompt !== undefined) data.prompt = value.prompt;
  if (value.scheduledFor !== undefined) {
    data.scheduledFor = value.scheduledFor === null ? null : new Date(value.scheduledFor);
  }
  if (value.publishItemId !== undefined) data.publishItemId = value.publishItemId || null;
  if (value.forumUrl !== undefined) data.forumUrl = value.forumUrl || null;
  return data;
}

function serializeForumTopic(topic) {
  return {
    id: topic.id,
    title: topic.title,
    prompt: topic.prompt,
    scheduledFor: isoOrNull(topic.scheduledFor),
    publishItemId: topic.publishItemId ?? null,
    forumUrl: topic.forumUrl ?? null,
    createdAt: isoOrNull(topic.createdAt),
    updatedAt: isoOrNull(topic.updatedAt),
  };
}

export {
  BRIEFING_STATUSES,
  SECTION_STATES,
  createBriefingSchema,
  updateBriefingSchema,
  listBriefingSchema,
  updateSectionSchema,
  attachItemSchema,
  reorderSchema,
  authorSchema,
  publishBriefingSchema,
  supportingEventSchema,
  opportunitySchema,
  forumTopicSchema,
  serializeBriefing,
  serializeSection,
  serializePublishItemSummary,
};

export async function updatePhoto(req, res) {
  const { imageUrl, imageAlt, imageCredit } = req.body;
  if (req.body.photos === undefined && imageUrl === undefined) throw BadRequest('Choose a photograph.');
  const photos = normalizePhotos(
    req.body.photos ?? (imageUrl === null ? [] : [{ url: imageUrl, alt: imageAlt, credit: imageCredit }]),
  );
  const section = await requireSection(req.params.id, req.params.functionId);
  const link = section.items.find((item) => item.id === req.params.itemId);
  if (!link) throw NotFound('Story unavailable.');
  await prisma.$transaction(async (tx) => {
    const { eventId, id } = link.publishItem;
    if (eventId)
      await tx.npEvent.update({ where: { id: eventId }, data: { photos, articleVersion: { increment: 1 } } });
    else await tx.publishItem.update({ where: { id }, data: { photos } });
    const open =
      await tx.$queryRaw`SELECT id FROM "briefing" WHERE id = ${section.briefingId} AND "publishedAt" IS NULL AND "sendingAt" IS NULL FOR UPDATE`;
    if (!open.length) throw Conflict('This edition is closed for editing.');
    await syncEditionPhotos(tx, eventId ? { eventId } : { id }, photos);
  });
  return res.sendStatus(204);
}
