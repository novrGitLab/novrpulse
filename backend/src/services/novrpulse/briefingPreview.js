import { displayPhotos, mediaUrl } from '../newsroomPhoto.js';
import { publicOrigin, safeUrl } from '../publicNews.js';
import { pillarLabel } from './pillars.js';
/**
 * Briefing preview renderer.
 *
 * Renders an assembled Daily Briefing through the `pulse-daily-brief.html`
 * email template and returns the full HTML, for a server-side preview shown in a
 * sandboxed iframe on the Briefing Desk.
 *
 * Design:
 *  - PURE and deterministic. No I/O except reading the template file once (cached)
 *    and no clock: the caller supplies the briefing row. Trivially unit-testable.
 *  - The template is OWNED by the backend (a copy lives under
 *    `backend/src/templates/pulse-daily-brief.html`, read relative to THIS module,
 *    not the cwd, so it is stable regardless of where Node is launched). The
 *    frontend copy under `frontend/src/templates/` is the design source the rest
 *    of the app renders from; the two must be kept in sync deliberately (see the
 *    header comment in `backend/src/templates/pulse-daily-brief.html`).
 *  - SECURITY: article/event text is UNTRUSTED. Every injected value is
 *    HTML-escaped here before it touches the template, so a body containing
 *    `<script>` cannot break out. Rendering is server-side; the client only
 *    displays the returned string in a `sandbox=""` iframe.
 *
 * MAPPING (briefing section functionId → template block):
 *   fn 8 → 🧠 CyberIntel (the lead; parses Summary/Impact/Affected/Mitigation/
 *          Why it matters)
 *   fn 7 → 📰 Breaking News of the Day (ALL fn 7 pieces, pre-rendered)
 *   fn 4 → 🛡️ Cybersecurity Awareness / Cyber Hygiene (case study: Incident/
 *          Entry point/What the attacker did/Final impact/Key lesson)
 *   fn 1 → 🏛️ Regulatory Impact
 *   fn 5 → 📅 Events (Nigeria vs International by event region, else Nigeria)
 *   fn 6 → 🤝 Outreach Initiatives
 *   fn 3 → 🎓 Public Education & Advocacy
 *   fn 2 → 💬 Forum Topic of the Day
 *
 * SECTION HEADERS use the F1–F8 PILLAR NAMES (the emoji-prefixed strings in
 * `PILLAR_HEADERS`), not editorial copy.
 *
 * EMPTY-SECTION OMISSION: a section with no content renders NOTHING at all —
 * the whole block (header included) is dropped. A section WITH content renders
 * ONLY its filled slots (no empty source links, no repeated placeholder rows).
 * The pre-rendered section blocks are injected as RAW HTML via `RAWSECTIONS`;
 * every untrusted value inside them is escaped here at build time.
 *
 * MANUAL vs GENERATED COPY: a piece whose provenance tag is `manual@…` (the
 * free-write path) is rendered IN FULL in the edition body — every typed
 * paragraph, heading line and line break, escaped. Generated/news pieces keep
 * the short email teaser. The 📅 Events block (fn 5) is unchanged for both.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { pillarSlots } from './pillarShapes.js';

/** Path to the backend-owned template, resolved relative to this module. */
const TEMPLATE_PATH = fileURLToPath(
  new URL('../../templates/pulse-daily-brief.html', import.meta.url),
);

/** The maximum number of events per region group the template supports. */
export const MAX_EVENTS_PER_REGION = 2;

/**
 * The F1–F8 pillar section headers (emoji + pillar name). These are the ONLY
 * headers rendered in the preview — no editorial copy is carried anywhere.
 */
export const PILLAR_HEADERS = {
  1: '🏛️ Regulatory Impact',
  2: '💬 Forum Topic of the Day',
  3: '🎓 Public Education & Advocacy',
  4: '🛡️ Cybersecurity Awareness / Cyber Hygiene',
  5: '📅 Events',
  6: '🤝 Outreach Initiatives',
  7: '📰 Breaking News of the Day',
  8: '🧠 CyberIntel',
};

/**
 * The RAW-HTML section tokens. Each is replaced by a pre-rendered `<tr>` block
 * (or '' when the section is empty, so the block is OMITTED entirely). They are
 * substituted WITHOUT escaping — the builder escapes every value it interpolates.
 */
export const RAWSECTIONS = [
  'leadSection', 'newsSection', 'attackSection', 'regulatorySection',
  'eventsSection', 'careerSection', 'toolSection', 'productSection',
  'glossarySection', 'quizSection', 'editionSections',
];

/** Characters escaped for HTML-text/attribute contexts. */
const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/**
 * RETAINED FOR COMPATIBILITY ONLY — no longer rendered. Unfilled curated blocks
 * (Career / Tool / Assessment) are now OMITTED entirely instead of showing this
 * placeholder, so an unfilled edition has no repeated placeholder rows.
 */
export const CURATED_PLACEHOLDER = '— This week the team takes a break from this section —';

/**
 * Escape a value for safe injection into the template. Coerces to string, then
 * replaces every HTML-significant character. This is the ONLY path by which
 * untrusted text reaches the output.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/** Collapse all runs of whitespace to a single space and trim. */
function collapseWhitespace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** Format a Date (or ISO string) as "D Month YYYY", e.g. "19 November 2026". */
export function formatBriefingDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Parse a composed publish-item body into a headline + slot map.
 *
 * The composed body is `"<headline>\n\nUPPER_LABEL\n<text>"...` (see
 * `composeRewriteBody` / the frontend `composeBody`). A slot's text runs until
 * the next recognised UPPER_LABEL heading, so multi-line paragraphs are joined.
 *
 * @param {string} body
 * @param {number} functionId
 * @returns {{headline:string, slots:Record<string,string>}}
 */
export function parseComposedBody(body, functionId) {
  const raw = String(body ?? '');
  const lines = raw.split(/\r?\n/);
  const headline = collapseWhitespace(lines.find((l) => l.trim().length > 0) ?? '');

  // Slot labels for THIS pillar, uppercased, plus a general fallback so an
  // unknown-shape body still splits on any ALL-CAPS heading line.
  const labels = new Set(pillarSlots(functionId).map((s) => s.toUpperCase()));
  const isLabel = (line) => {
    const t = line.trim();
    if (!t) return false;
    if (labels.has(t)) return true;
    return /^[A-Z][A-Z0-9 &/()'-]{2,}$/.test(t);
  };

  const slots = {};
  let current = null;
  const buf = [];
  const flush = () => {
    if (current) slots[current] = collapseWhitespace(buf.join(' '));
    buf.length = 0;
  };

  for (const line of lines) {
    if (isLabel(line)) {
      flush();
      current = line.trim();
      continue;
    }
    if (current) buf.push(line.trim());
  }
  flush();

  return { headline, slots };
}

/** Case-insensitive slot lookup from a parsed slot map. */
function slotValue(slots, label) {
  const target = String(label).toUpperCase();
  for (const [k, v] of Object.entries(slots ?? {})) {
    if (k.toUpperCase() === target) return collapseWhitespace(v);
  }
  return '';
}

/**
 * A SHORT teaser for the email body: the first one or two sentences of the
 * composed item copy, trimmed to a readable length. The email leads with this
 * and links to the full story on our own site — the full slot prose stays on
 * the web article, not in the inbox.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function buildTeaser(text, maxChars = 240) {
  const flat = collapseWhitespace(text);
  if (!flat) return '';
  // Take the first one or two complete sentences, keeping their spacing.
  const sentences = flat.split(/(?<=[.!?])\s+/).filter(Boolean);
  let teaser = sentences[0] ?? flat;
  if (sentences[1] && (teaser + ' ' + sentences[1]).length <= maxChars) {
    teaser = teaser + ' ' + sentences[1];
  }
  if (teaser.length > maxChars) {
    const cut = teaser.slice(0, maxChars);
    const lastSpace = cut.lastIndexOf(' ');
    teaser = (lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd() + '…';
  }
  return teaser;
}

/**
 * Whether a publish item's `templateVersion` marks it as MANUALLY authored.
 * The publish controller writes `manual@2.0.0` for the free-write path; the
 * generated/from-event paths write `canvas@…`, so the tag is a stable, explicit
 * provenance signal. A manual piece may still have a backing event, so this is
 * the ONLY correct manual test.
 *
 * @param {unknown} templateVersion
 * @returns {boolean}
 */
export function isManualProvenance(templateVersion) {
  return typeof templateVersion === 'string' && templateVersion.trim().toLowerCase().startsWith('manual@');
}

/**
 * The editor's FULL typed text for a manually authored piece, WITH structure.
 *
 * The composed body is `"<headline>\n\n<text>"` — the composer ALWAYS prepends
 * the headline (an optional trailing `Reference:` line has already been stripped
 * by the caller). This removes the first non-empty line ONCE when it matches the
 * (whitespace-normalised) headline and returns everything after it unchanged:
 * paragraph breaks, line breaks and any uppercase heading lines the editor typed
 * are preserved. Whitespace-only edge lines are trimmed; interior content is
 * never collapsed. The headline is still shown once by the caller's display
 * heading.
 *
 * @param {string} copy  The composed body with any reference line removed.
 * @param {string} headline  The headline derived from that body.
 * @returns {string}
 */
export function manualBodyText(copy, headline) {
  const text = String(copy ?? '');
  // Compare with the SAME normalisation `parseComposedBody` uses to derive the
  // headline (collapse all whitespace + trim), so repeated spaces, tabs or a
  // padded line still match and the headline is removed instead of duplicated.
  const head = collapseWhitespace(headline);
  // Nothing to strip when the headline came from elsewhere (e.g. the event title).
  if (!head) return text.trim();

  // `composeManualBody` ALWAYS prepends the headline, so the first non-empty line
  // is the prepended headline. When it matches (whitespace-normalised) remove
  // exactly that line ONCE, unconditionally, and return the remaining prose with
  // its structure preserved. Any later line that resembles the headline is the
  // editor's own copy and is kept.
  const lines = text.split(/\r?\n/);
  let idx = 0;
  while (idx < lines.length && lines[idx].trim() === '') idx += 1;
  if (idx >= lines.length || collapseWhitespace(lines[idx]) !== head) return text.trim();
  return lines.slice(idx + 1).join('\n').trim();
}

/**
 * Render the editor's typed text for a manually authored story as escaped
 * paragraphs. Line breaks inside a paragraph render as `<br>` so the typed
 * structure survives; a blank line starts a new paragraph. Every character is
 * escaped — this is the ONLY path manual prose takes into the email.
 *
 * @param {string} text
 * @returns {string}  Escaped inner HTML, or '' when there is no text.
 */
export function manualTextHtml(text) {
  const blocks = String(text ?? '')
    .split(/\n[ \t]*\n/)
    .map((block) => block.trim())
    .filter(Boolean);
  return blocks
    .map((block) => escapeHtml(block).replace(/\r?\n/g, '<br>'))
    .join('<br><br>');
}

/**
 * Derive a story's display fields from a briefing section item (any pillar).
 *
 *  - Headline uses the edited copy, with the linked title as a fallback.
 *  - When the item has a LINKED EVENT, the story can link to OUR full article on
 *    the public site (`{publicOrigin}/news/{eventId}`), labelled "Read the full
 *    story on NovrPulse" — the email prefers our article over the publisher URL.
 *    `opts.publishedEventIds` tells the renderer which events actually have a live
 *    article on the site (from the auto-publish pass): a `Set` means only ids in
 *    the set qualify; `undefined` (the preview endpoint / direct unit calls) means
 *    no publish information is available and the site link is shown whenever the
 *    event id exists (the pre-fix behaviour, kept for back-compat and preview
 *    byte-parity).
 *  - The PUBLISHER link is ALWAYS derived independently (`publisherUrl` /
 *    `publisherSource`), so the email can show BOTH the NovrPulse article link and
 *    the original source. When our article is not live, the primary `sourceUrl`
 *    falls back to the publisher so no dead `/news/` link is emitted.
 *  - Otherwise a `Reference:`/`Full story:` URL in the body is used; failing that
 *    the linked event's canonical URL, else ''.
 *  - `source` is the linked event's source name, else 'NovrPulse'.
 *  - `teaser` is the short first one-to-two sentences for the email body; the
 *    full `body` is retained for the web article render.
 *  - `manual` / `manualText`: a MANUALLY authored piece is identified by its
 *    explicit provenance tag (`templateVersion` beginning `manual@`, written by
 *    `createManualItem`) — NOT by the absence of an event, because a manual piece
 *    MAY be backed by an event. For such a piece the editor's typed text is
 *    carried verbatim in `manualText` (headline removed once, reference line
 *    stripped, original line breaks and paragraph structure preserved) so the
 *    email renders EVERYTHING that was typed. Generated/news pieces keep the
 *    short teaser.
 *
 * @param {object} link  A briefing section item with an included `publishItem`.
 * @param {{publishedEventIds?: Set<string>}} [opts]
 * @returns {{functionId:number, headline:string,source:string,sourceUrl:string,siteUrl:string,sitePublished:(boolean|undefined),publisherUrl:string,publisherSource:string,teaser:string,manual:boolean,manualText:string,slots:Record<string,string>,body:string}|null}
 */
export function buildStory(link, opts = {}) {
  const item = link?.publishItem;
  const body = typeof item?.body === 'string' ? item.body : '';
  if (!body.trim()) return null;

  const functionId = item?.functionId ?? link?.functionId ?? null;
  const event = item?.event ?? null;
  // Prefer the real publisher (e.g. Brave `profile.name`), then the hostname of
  // the source URL — never the collector registry's config name (e.g.
  // "Brave Search — …"). This removes "Unknown source"/config names in the UI.
  const rawDoc = event?.sources?.[0]?.rawDocument ?? null;
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./i, '') || null; } catch { return null; } };
  const sourceName =
    (typeof rawDoc?.publisherName === 'string' && rawDoc.publisherName.trim()) ||
    hostOf(rawDoc?.url || event?.canonicalUrl) ||
    null;

  const referenceLine = /(?:^|\n)\s*(?:Reference|Full story):\s*(https?:\/\/\S+)\s*$/i.exec(body);
  const reference = safeUrl(referenceLine?.[1]);
  const copy = reference ? body.slice(0, referenceLine.index).trimEnd() : body;
  const parsed = parseComposedBody(copy, functionId);
  const headline = parsed.headline || collapseWhitespace(event?.title) || 'Untitled';

  // Manually authored pieces are marked by explicit provenance (never inferred
  // from "no event"): the editor typed the copy and it must not be truncated.
  const manual = isManualProvenance(item?.templateVersion);
  const manualText = manual ? manualBodyText(copy, headline) : '';

  // OUR article URL, only meaningful when the item links to a real event.
  const siteUrl = event?.id ? publicOrigin + '/news/' + encodeURIComponent(event.id) : '';
  // The original publisher/source URL: an explicit Reference/Full story line wins,
  // else the event's canonical URL.
  const publisherUrl = reference || safeUrl(event?.canonicalUrl) || '';
  const publisherSource = sourceName || (reference ? new URL(reference).hostname : 'NovrPulse');

  // Is OUR article live on the site? `publishedEventIds === undefined` means the
  // caller has no publish info (preview / direct calls) → show the site link when
  // the event id exists, preserving the pre-fix behaviour.
  const sitePublished =
    opts.publishedEventIds === undefined
      ? undefined
      : Boolean(event?.id && opts.publishedEventIds.has(event.id));
  const showSiteLink = Boolean(siteUrl) && sitePublished !== false;

  const sourceUrl = showSiteLink ? siteUrl : publisherUrl;

  return {
    functionId,
    headline,
    source: showSiteLink ? 'Read the full story on NovrPulse' : publisherSource,
    sourceUrl: safeUrl(sourceUrl) || '',
    // Both links, explicitly, so the renderer can show our article AND the source.
    siteUrl: safeUrl(siteUrl) || '',
    sitePublished,
    publisherUrl: safeUrl(publisherUrl) || '',
    publisherSource,
    teaser: buildTeaser(parsed.slots.SUMMARY || parsed.slots['WHAT HAPPENED'] || copy),
    manual,
    manualText,
    photos: displayPhotos(link),
    imageUrl: mediaUrl(link.imageUrl),
    imageAlt: link.imageAlt || '',
    imageCredit: link.imageCredit || '',
    slots: parsed.slots,
    body: copy,
    // Carry the linked event so the 📅 Events mapping can read its region/venue.
    event,
  };
}

/**
 * Group a briefing's section items by functionId, each list ordered by position
 * and mapped through `buildStory` (empty bodies skipped).
 *
 * @param {Array<object>} sections
 * @param {{publishedEventIds?: Set<string>}} [opts]  Passed through to `buildStory`.
 * @returns {Map<number, Array<object>>}
 */
export function groupStories(sections, opts = {}) {
  const byFunction = new Map();
  for (const s of sections ?? []) {
    const items = [...(s.items ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((link) => buildStory(link, opts))
      .filter(Boolean);
    if (items.length) byFunction.set(s.functionId, items);
  }
  return byFunction;
}

/**
 * Flatten a briefing's sections into stories, in section-priority order, taking
 * the first items with non-empty bodies. Retained for compatibility; the new
 * token map uses `groupStories`.
 *
 * @param {Array<object>} sections
 * @param {number} [max]
 * @returns {Array<object>}
 */
export function selectStories(sections, max = Number.MAX_SAFE_INTEGER) {
  const byFunction = groupStories(sections);
  const stories = [];
  for (const items of byFunction.values()) {
    for (const story of items) {
      stories.push(story);
      if (stories.length >= max) return stories;
    }
  }
  return stories;
}

/**
 * Pre-render the 🧠 CyberIntel lead block from the fn 8 story. Only FILLED
 * slots render — an empty Impact/Affected/Mitigation line is dropped, and the
 * 📌 Key Details box is omitted entirely when none of the three is present.
 */
function leadSectionHtml(story) {
  if (!story) return '';
  const parts = [
    sectionHeader(8),
    `<p style="margin:16px 0 6px;font-size:18px;font-weight:bold;color:#ffffff;">${escapeHtml(story.headline)}</p>`,
  ];
  // A manually authored piece must render EVERY typed paragraph here too — the
  // per-section blocks are a separate path from `editionSections`.
  if (story.manual && story.manualText) {
    parts.push(`<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;">${manualTextHtml(story.manualText)}</p>`);
    parts.push(storyLinksHtml(story));
    return sectionShell(parts.join(''));
  }
  const s = story.slots;
  const summary = slotValue(s, 'Summary');
  const impact = slotValue(s, 'Impact');
  const affected = slotValue(s, 'Affected');
  const mitigation = slotValue(s, 'Mitigation');
  const whyItMatters = slotValue(s, 'Why it matters');

  parts.push(storyLinksHtml(story));
  if (summary) {
    parts.push(`<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;"><strong style="color:#ffffff;">Summary:</strong> ${escapeHtml(summary)}</p>`);
  }

  const details = [];
  if (impact) details.push(`<p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#C4CBE4;"><strong style="color:#ffffff;">Impact:</strong> ${escapeHtml(impact)}</p>`);
  if (affected) details.push(`<p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#C4CBE4;"><strong style="color:#ffffff;">Affected:</strong> ${escapeHtml(affected)}</p>`);
  if (mitigation) details.push(`<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;"><strong style="color:#ffffff;">Mitigation:</strong> ${escapeHtml(mitigation)}</p>`);
  if (details.length) {
    parts.push(
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0A0F1C;border-radius:14px;margin:16px 0;">'
      + '<tr><td style="padding:12px 16px;">'
      + '<p style="margin:0 0 8px;font-size:14px;color:#ffffff;"><strong>📌 Key Details:</strong></p>'
      + details.join('')
      + '</td></tr></table>',
    );
  }

  if (whyItMatters) {
    parts.push(
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-left:3px solid #f97316;background-color:#0F172A;border-radius:12px;">'
      + '<tr><td style="padding:10px 16px;">'
      + `<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;"><strong style="color:#ffffff;">⚠️ Why It Matters:</strong> ${escapeHtml(whyItMatters)}</p>`
      + storyLinksHtml(story)
      + '</td></tr></table>',
    );
  }

  return sectionShell(parts.join(''));
}

// ─────────────────────────────────────────────────────────────────────────────
// Pre-rendered section blocks (raw HTML)
//
// Each section renders its OWN `<tr>` block so an EMPTY section can be dropped
// entirely. Values are escaped HERE at build time; the blocks are injected raw.
// ─────────────────────────────────────────────────────────────────────────────

/** The shared section wrapper: a padded row with a top divider. */
function sectionShell(inner) {
  return `<tr><td class="m-px" style="padding:24px;border-top:1px solid #1E2A45;">${inner}</td></tr>`;
}

/** The section header line — the pillar name with a purple left rule. */
function sectionHeader(functionId) {
  return `<p style="margin:0 0 4px;font-size:20px;font-weight:bold;color:#ffffff;border-left:4px solid #662F8E;padding-left:12px;">${escapeHtml(PILLAR_HEADERS[functionId] ?? '')}</p>`;
}

/** A muted attribution line, or '' when there is no source URL/name. */
function sourceLine(url, name, prefix = '🔗 Source:') {
  if (!url && !name) return '';
  const label = escapeHtml(name || 'source');
  const link = url
    ? `<a href="${escapeHtml(url)}" style="color:#8E9AD3;text-decoration:none;">${label}</a>`
    : label;
  // A prefix is optional (the publisher slot passes ''): avoid a stray leading
  // space when there is no prefix.
  const lead = prefix ? `${prefix} ` : '';
  return `<p style="margin:8px 0 0;font-size:12px;color:#6B76A3;">${lead}${link}</p>`;
}

/**
 * The per-story link block for the email: BOTH link slots.
 *  1. Our NovrPulse article (`/news/{id}`) — shown ONLY when the article is live
 *     on the site (`sitePublished`). A dead `/news/` link is never emitted.
 *  2. The source/publisher link — ALWAYS shown when a publisher URL exists, so the
 *     reader can always reach the original.
 * When the story has no event (a manually-authored piece) but has a Reference/
 * Full story URL, the publisher slot still renders. Escaping is handled here.
 *
 * @param {object} story
 * @returns {string}
 */
function storyLinksHtml(story) {
  const parts = [];
  const siteUrl = safeUrl(story.siteUrl);
  const publisherUrl = safeUrl(story.publisherUrl);

  // Slot 1: our article, only when it is live. The pre-fix preview (no publish
  // info, `sitePublished === undefined`) still shows it when an event id exists.
  if (siteUrl && story.sitePublished !== false && siteUrl !== publisherUrl) {
    parts.push(
      `<p style="margin:8px 0 0;font-size:13px;color:#4353a3;"><a href="${escapeHtml(siteUrl)}" style="color:#4353a3;text-decoration:none;">Read the full story on NovrPulse</a></p>`,
    );
  }
  // Slot 2: the publisher/source link, always when we have one (and not identical
  // to the site link, to avoid a duplicated row).
  if (publisherUrl && publisherUrl !== siteUrl) {
    parts.push(sourceLine(publisherUrl, 'Source: ' + (story.publisherSource || 'source'), ''));
  }
  return parts.join('');
}

/**
 * Pre-render ALL fn 7 news pieces into one HTML block (no cap): one compact
 * block per story with its own filled summary + source. Renders '' when there
 * are no fn 7 stories, so the whole section is omitted.
 */
function newsSectionHtml(stories) {
  if (!stories.length) return '';
  const blocks = stories.map((story, i) => {
    const summary = slotValue(story.slots, 'What happened') || story.body;
    const divider = i === 0 ? '' : '<hr style="border:0;border-top:1px solid #1E2A45;margin:16px 0;">';
    // Manual pieces render everything typed; generated pieces stay a teaser.
    const summaryHtml = story.manual && story.manualText
      ? `<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;">${manualTextHtml(story.manualText)}</p>`
      : summary
        ? `<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;">${escapeHtml(summary)}</p>`
        : '';
    const src = storyLinksHtml(story);
    return `${divider}<p style="margin:16px 0 4px;font-size:16px;font-weight:bold;color:#ffffff;">${escapeHtml(story.headline)}</p>${summaryHtml}${src}`;
  });
  return sectionShell(sectionHeader(7) + blocks.join(''));
}

/**
 * Pre-render the 🛡️ Cybersecurity Awareness / Cyber Hygiene case-study block
 * from the fn 4 story. Only FILLED slots render; the 🔑 Key lesson callout is
 * omitted when the slot is empty.
 */
function attackSectionHtml(story) {
  if (!story) return '';
  const s = story.slots;
  const lines = [
    ['Incident', 'Incident'],
    ['Entry point', 'Entry Point'],
    ['What the attacker did', 'What the attacker did'],
    ['Final impact', 'Final Impact'],
  ];
  const parts = [
    sectionHeader(4),
    `<p style="margin:16px 0 8px;font-size:16px;font-weight:bold;color:#ffffff;">${escapeHtml(story.headline)}</p>`,
  ];
  if (story.manual && story.manualText) {
    parts.push(`<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;">${manualTextHtml(story.manualText)}</p>`);
    parts.push(storyLinksHtml(story));
    return sectionShell(parts.join(''));
  }
  for (const [label, display] of lines) {
    const value = slotValue(s, label);
    if (value) {
      parts.push(`<p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#C4CBE4;"><strong style="color:#ffffff;">${display}:</strong> ${escapeHtml(value)}</p>`);
    }
  }
  const lesson = slotValue(s, 'Key lesson');
  if (lesson) {
    parts.push(
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-left:4px solid #ef4444;background-color:#1A1F2E;border-radius:12px;margin-top:12px;">'
      + '<tr><td style="padding:10px 14px;">'
      + `<p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;"><strong style="color:#ffffff;">🔑 Key Lesson:</strong> ${escapeHtml(lesson)}</p>`
      + '</td></tr></table>',
    );
  }
  parts.push(storyLinksHtml(story));
  return sectionShell(parts.join(''));
}

/** Pre-render the 🏛️ Regulatory Impact block from the fn 1 story. */
function regulatorySectionHtml(story) {
  if (!story) return '';
  const body = story.manual && story.manualText
    ? manualTextHtml(story.manualText)
    : escapeHtml(slotValue(story.slots, 'What it means for organisations') || story.body || '');
  const parts = [
    sectionHeader(1),
    `<p style="margin:16px 0 8px;font-size:16px;font-weight:bold;color:#ffffff;">${escapeHtml(story.headline)}</p>`,
  ];
  if (body) {
    parts.push(
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0A0F1C;border-radius:14px;">'
      + `<tr><td style="padding:12px 16px;"><p style="margin:0;font-size:14px;line-height:1.6;color:#C4CBE4;">${body}</p></td></tr></table>`,
    );
  }
  return sectionShell(parts.join(''));
}

/**
 * Pre-render the 🤝 Outreach Initiatives block from the fn 6 story. Renders
 * nothing when the body is empty.
 */
function productSectionHtml(story) {
  if (!story || !story.body) return '';
  const prose = story.manual && story.manualText
    ? manualTextHtml(story.manualText)
    : escapeHtml(story.body);
  const parts = [
    sectionHeader(6),
    `<p style="margin:16px 0 6px;font-size:16px;font-weight:bold;color:#ffffff;">${escapeHtml(story.headline)}</p>`,
    `<p style="margin:0 0 8px;font-size:14px;line-height:1.6;color:#C4CBE4;">${prose}</p>`,
  ];
  parts.push(storyLinksHtml(story));
  return sectionShell(parts.join(''));
}

/** Pre-render the 📅 Events block from the fn 5 stories (Nigeria / International). */
function eventsSectionHtml(stories) {
  if (!stories.length) return '';
  const groups = { ng: [], intl: [] };
  for (const story of stories) {
    const event = story.event ?? {};
    (isNigeria(event) ? groups.ng : groups.intl).push(story);
  }

  const groupHtml = (title, list) => {
    const filled = list.slice(0, MAX_EVENTS_PER_REGION);
    if (!filled.length) return '';
    const items = filled.map((story) => {
      const event = story.event ?? {};
      const meta = [event.venue, event.startsAt ? formatBriefingDate(event.startsAt) : '']
        .filter(Boolean)
        .map(escapeHtml)
        .join(' — ');
      const focus = story.body
        ? `<p style="margin:0 0 4px;font-size:13px;line-height:1.6;color:#9AA3C7;">Focus: ${escapeHtml(story.body)}</p>`
        : '';
      return `<p style="margin:0 0 4px;font-size:14px;color:#C4CBE4;"><strong style="color:#ffffff;">${escapeHtml(story.headline)}</strong>${meta ? ` — ${meta}` : ''}</p>${focus}${storyLinksHtml(story)}`;
    });
    return `<p style="margin:12px 0 6px;font-size:15px;font-weight:bold;color:#ffffff;">${title}</p>${items.join('')}`;
  };

  const inner = sectionHeader(5)
    + groupHtml('🇳🇬 Nigeria', groups.ng)
    + groupHtml('🌍 International', groups.intl);
  return sectionShell(inner);
}

/** Pre-render the 🎓 Public Education & Advocacy block from the fn 3 story. */
function glossarySectionHtml(story) {
  if (!story) return '';
  const manualDefinition = story.manual && story.manualText;
  const definition = manualDefinition
    ? manualTextHtml(story.manualText)
    : escapeHtml(slotValue(story.slots, 'Explain in plain terms') || story.body || '');
  const term = !manualDefinition && slotValue(story.slots, 'Explain in plain terms') ? story.headline : '';
  if (!definition) return '';
  const head = term ? `<strong style="color:#ffffff;">${escapeHtml(term)}:</strong> ` : '';
  return sectionShell(
    sectionHeader(3)
    + `<p style="margin:16px 0 0;font-size:14px;line-height:1.6;color:#C4CBE4;">${head}${definition}</p>`,
  );
}

/** Whether an event's region string denotes Nigeria (default group). */
function isNigeria(event) {
  const region = String(event?.region ?? '').toLowerCase();
  return region === '' || region.includes('nigeria') || region === 'ng' || region === '🇳🇬';
}

/**
 * Build the complete token→value map for the template from a briefing view
 * model. Text tokens are RAW (unescaped); escaping happens at substitution time.
 * The section blocks are PRE-RENDERED HTML (escaped as they are built) and are
 * injected raw; an empty section maps to '' so the block is omitted entirely.
 *
 * @param {object} vm
 * @returns {Map<string,string>}
 */
export function buildTokenMap(vm) {
  const tokens = new Map();
  tokens.set('date', vm.date);
  tokens.set('preheader', vm.preheader ?? '');

  const groups = vm.groups ?? new Map();
  const lead = groups.get(8)?.[0] ?? null;
  const news = groups.get(7) ?? [];
  const attack = groups.get(4)?.[0] ?? null;
  const regulatory = groups.get(1)?.[0] ?? null;
  const events = groups.get(5) ?? [];
  const outreach = groups.get(6)?.[0] ?? null;
  const glossary = groups.get(3)?.[0] ?? null;

  // Pre-rendered section blocks ('' → omitted).
  const sections = {
    leadSection: leadSectionHtml(lead),
    newsSection: newsSectionHtml(news),
    attackSection: attackSectionHtml(attack),
    regulatorySection: regulatorySectionHtml(regulatory),
    eventsSection: eventsSectionHtml(events),
    productSection: productSectionHtml(outreach),
    glossarySection: glossarySectionHtml(glossary),
    // Curated blocks (manual in v1) have no source data yet → always omitted.
    careerSection: '',
    toolSection: '',
    quizSection: '',
  };
  for (const key of RAWSECTIONS) tokens.set(key, sections[key] ?? '');

  const edition = [];
  for (const id of [8,7,1,4,2,3,5,6,9,10]) {
    const stories=groups.get(id) || [];
    if (!stories.length) continue;
    const heading=escapeHtml(pillarLabel(id));
    const blocks=stories.map(story=>{
      // SHORT teaser for the email: the full slot prose lives on the web article
      // (auto-published at send time). Fall back to the first paragraph of the
      // body when a teaser could not be derived.
      // MANUAL pieces render everything the editor typed (escaped, paragraph and
      // line structure preserved). Generated/news pieces keep the short teaser:
      // their full slot prose lives on the web article. The 📅 Events pillar
      // (fn 5) is EXCLUDED: its rendering is unchanged for every origin.
      const prose = story.manual && story.functionId !== 5
        ? manualTextHtml(story.manualText)
        : escapeHtml(
            story.teaser || String(story.body || '').trim().split(/\n\s*\n/)[0] || '',
          );
      const paragraphs = prose
        ? '<p style="font:16px/1.6 Georgia,serif;margin:12px 0">'+prose+'</p>'
        : '';
      const photo = (story.photos || [])
        .map((image) => {
          const credit = image.page
            ? '<a href="' + escapeHtml(image.page) + '">' + escapeHtml(image.credit || 'Pexels') + '</a>'
            : escapeHtml(image.credit || '');
          return (
            '<p style="margin:16px 0 4px"><img width="540" style="display:block;width:100%;height:auto" src="' +
            escapeHtml(image.url) +
            '" alt="' +
            escapeHtml(image.alt) +
            '"></p>' +
            (credit ? '<p style="margin:4px 0 14px;font:12px Arial;color:#59546b">' + credit + '</p>' : '')
          );
        })
        .join('');
      // Both links per story: our NovrPulse article (only when live on the site)
      // and the original publisher/source link. See `storyLinksHtml`.
      const readMore = storyLinksHtml(story);
      return '<h3 style="font: bold 25px/1.15 Georgia,serif;margin:12px 0">'+escapeHtml(story.headline)+'</h3>'+photo+paragraphs+readMore;
    });
    edition.push('<tr><td style="padding:22px;border-top:1px solid #cfcac1"><h2 style="font: bold 13px Arial;color:#632d8a;margin:0">'+heading+'</h2>'+blocks.join('')+'</td></tr>');
  }
  tokens.set('editionSections',edition.join(''));
  // {{newsItems}} is retained as an alias for the pre-rendered news roll body.
  tokens.set('newsItems', sections.newsSection);

  tokens.set('unsubscribeUrl', vm.unsubscribeUrl);
  return tokens;
}

/**
 * Fill the template: RAW-HTML section tokens are injected verbatim, text tokens
 * are escaped. Section tokens are processed FIRST so a section body that happens
 * to contain a literal looked-like token cannot be re-escaped.
 *
 * @param {string} html
 * @param {Map<string,string>} tokens
 * @param {Set<string>} [rawKeys]  keys whose values are pre-rendered HTML.
 * @returns {string}
 */
export function fillTemplate(html, tokens, rawKeys = new Set(RAWSECTIONS.concat('newsItems'))) {
  let out = html;
  for (const [key, raw] of tokens) {
    const needle = `{{${key}}}`;
    if (!out.includes(needle)) continue;
    out = out.split(needle).join(rawKeys.has(key) ? raw : escapeHtml(raw));
  }
  return out;
}

/** Read the template from disk (cached per process). */
let cachedTemplate = null;
function loadTemplate() {
  if (cachedTemplate === null) cachedTemplate = readFileSync(TEMPLATE_PATH, 'utf8');
  return cachedTemplate;
}

/**
 * Render the full preview HTML for a briefing view model.
 *
 * @param {object} vm
 * @param {string} vm.date
 * @param {string} [vm.preheader]
 * @param {Map<number,Array<object>>} [vm.groups]  stories keyed by functionId.
 * @param {Array<object>} [vm.stories]  legacy flat list (grouped by functionId).
 * @param {string} vm.unsubscribeUrl
 * @param {string} [template]  Template override (tests).
 * @returns {string}
 */
export function renderBriefingPreview(vm, template = loadTemplate()) {
  const groups = vm.groups ?? groupStories(vm.sections ?? []);
  const tokens = buildTokenMap({ ...vm, groups });
  const filled = fillTemplate(template, tokens);
  // Defensive: any token we did not supply is blanked so a literal `{{` can
  // never reach the client. The deliberate `{{unsubscribeUrl}}` pass-through
  // (Plunk fills it at send) is preserved.
  return filled
    .replace(/\{\{unsubscribeUrl\}\}/g, '\u0000UNSUB\u0000')
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace('\u0000UNSUB\u0000', '{{unsubscribeUrl}}');
}

export default {
  escapeHtml,
  formatBriefingDate,
  parseComposedBody,
  buildStory,
  buildTeaser,
  isManualProvenance,
  manualBodyText,
  manualTextHtml,
  groupStories,
  selectStories,
  buildTokenMap,
  fillTemplate,
  renderBriefingPreview,
  CURATED_PLACEHOLDER,
  PILLAR_HEADERS,
  RAWSECTIONS,
  MAX_EVENTS_PER_REGION,
};
