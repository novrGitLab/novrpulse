import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { pillarLabel } from '../src/services/novrpulse/pillars.js';
import { publicOrigin } from '../src/services/publicNews.js';

import { prisma } from '../src/utils/prisma.js';
import { previewBriefing } from '../src/controllers/briefingController.js';
import {
  escapeHtml,
  parseComposedBody,
  buildStory,
  buildTeaser,
  isManualProvenance,
  manualBodyText,
  manualTextHtml,
  groupStories,
  buildTokenMap,
  renderBriefingPreview,
  formatBriefingDate,
  CURATED_PLACEHOLDER,

} from '../src/services/novrpulse/briefingPreview.js';

// Controller + renderer tests for the Briefing Desk rendered-email preview.
//
// The renderer is pure, so most of it is exercised directly. The endpoint is
// exercised through the controller with the shared Prisma singleton's `briefing`
// delegate shadowed by an in-memory fake (the same pattern used by
// novrpulseBriefing.test.mjs). This covers per-pillar token mapping, escaping,
// curated placeholders, the empty-briefing path, and the 404.

// ─────────────────────────────────────────────────────────────────────────────
// In-memory stand-in for the briefing preview query.
// ─────────────────────────────────────────────────────────────────────────────

function makeStore(seed = {}) {
  const briefings = (seed.briefings ?? []).map((b) => ({ ...b }));
  const sections = (seed.sections ?? []).map((s) => ({ ...s }));
  const sectionItems = (seed.sectionItems ?? []).map((s) => ({ ...s }));
  const publishItems = (seed.publishItems ?? []).map((p) => ({ ...p }));

  function withItems(section) {
    const items = sectionItems
      .filter((i) => i.sectionId === section.id)
      .sort((a, b) => a.position - b.position)
      .map((link) => ({
        ...link,
        publishItem: publishItems.find((p) => p.id === link.publishItemId) ?? null,
      }));
    return { ...section, items };
  }

  const briefing = {
    async findUnique({ where }) {
      const row = briefings.find((b) => b.id === where.id);
      if (!row) return null;
      const secs = sections
        .filter((s) => s.briefingId === row.id)
        .sort((a, b) => a.position - b.position)
        .map(withItems);
      return { ...row, sections: secs };
    },
  };

  return { briefings, sections, sectionItems, publishItems, briefing };
}

const DELEGATES = ['briefing'];

async function withPrisma(store, fn) {
  const saved = new Map();
  for (const key of DELEGATES) {
    saved.set(key, {
      had: Object.prototype.hasOwnProperty.call(prisma, key),
      value: prisma[key],
    });
    Object.defineProperty(prisma, key, { value: store[key], configurable: true, writable: true });
  }
  try {
    return await fn();
  } finally {
    for (const key of DELEGATES) {
      const { had, value } = saved.get(key);
      if (had) Object.defineProperty(prisma, key, { value, configurable: true, writable: true });
      else delete prisma[key];
    }
  }
}

function fakeRes() {
  return {
    statusCode: 200,
    payload: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.payload = body;
      return this;
    },
  };
}

async function callPreview(req, store) {
  const res = fakeRes();
  try {
    await withPrisma(store, () => previewBriefing(req, res));
    return { statusCode: res.statusCode, payload: res.payload };
  } catch (error) {
    return { error };
  }
}

/** A section row with one publish item (+ optional event) at position 0. */
function sectionWithItem({ functionId, body, event }) {
  return {
    section: { id: `sec-${functionId}`, briefingId: 'br-1', functionId, position: functionId, state: 'ready', note: null },
    item: { id: `si-${functionId}`, sectionId: `sec-${functionId}`, publishItemId: `pi-${functionId}`, position: 0 },
    publish: { id: `pi-${functionId}`, functionId, contentType: 'briefing', body, tier: 'public', event: event ?? null },
  };
}

/** A composed fn 8 body with real depth in every slot. */
const LEAD_BODY = [
  'Banks face automated threat containment gap',
  '',
  'SUMMARY',
  'About four in five banks cannot contain threats automatically. Only about one in five detect and quarantine in real time. The rest rely on manual intervention. The survey covered hundreds of security professionals.',
  '',
  'IMPACT',
  'Network reliability is a pressure point for most respondents. Disruptions affect customer transactions and digital banking. Operational cost is rising too. Manual compliance work is significant.',
  '',
  'AFFECTED',
  'Banks, insurers, payment firms and fintechs across the sector. Third-party access is weakly segmented at most firms. Nigerian payment operators face the same exposure.',
  '',
  'MITIGATION',
  'Institutions should modernise legacy architecture carefully. Adopt automation where the effort can be reduced. Consider managed network services. Establish dual connectivity for payment routes.',
  '',
  'WHY IT MATTERS',
  'Network maturity varies widely across the surveyed firms. Digital-payment fraud remains a serious risk. Regulators have flagged financial services as exposed. Phishing and ransomware persist.',
  '',
  'SOURCE',
  'According to Punch.',
].join('\n');

after(() => {
  for (const key of DELEGATES) delete prisma[key];
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. Escaping.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing preview: escaping', () => {
  test('escapeHtml neutralises HTML-significant characters', () => {
    assert.equal(
      escapeHtml('<script>alert(1)</script>'),
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    );
    assert.equal(escapeHtml(`a & b "c" 'd'`), 'a &amp; b &quot;c&quot; &#39;d&#39;');
    assert.equal(escapeHtml(null), '');
  });

  test('a script tag in an item body is escaped in the rendered html', () => {
    const sections = [
      {
        functionId: 8,
        position: 8,
        items: [
          {
            position: 0,
            publishItem: {
              functionId: 8,
              body: '<script>alert(1)</script> headline\n\nSUMMARY\nSummary text here.',
              event: null,
            },
          },
        ],
      },
    ];
    const html = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: groupStories(sections),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    assert.ok(!html.includes('<script>alert(1)</script>'), 'no raw script tag');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'script is escaped');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Composed-body parsing + grouping.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing preview: parsing', () => {
  test('parseComposedBody splits headline and slots on pillar labels', () => {
    const { headline, slots } = parseComposedBody(LEAD_BODY, 8);
    assert.equal(headline, 'Banks face automated threat containment gap');
    assert.ok(slots.SUMMARY.startsWith('About four in five banks'));
    assert.equal(slots.IMPACT, 'Network reliability is a pressure point for most respondents. Disruptions affect customer transactions and digital banking. Operational cost is rising too. Manual compliance work is significant.');
    assert.equal(slots.SOURCE, 'According to Punch.');
  });

  test('a multi-line slot paragraph is joined into one value', () => {
    const body = 'H\n\nSUMMARY\nFirst line\nsecond line\n\nIMPACT\nImpact line';
    const { slots } = parseComposedBody(body, 8);
    assert.equal(slots.SUMMARY, 'First line second line');
    assert.equal(slots.IMPACT, 'Impact line');
  });

  test('groupStories groups items by functionId, ordered by position', () => {
    const sections = [
      { functionId: 7, items: [
        { position: 1, publishItem: { functionId: 7, body: 'B\n', event: null } },
        { position: 0, publishItem: { functionId: 7, body: 'A\n', event: null } },
      ] },
      { functionId: 8, items: [{ position: 0, publishItem: { functionId: 8, body: 'Lead\n', event: null } }] },
    ];
    const groups = groupStories(sections);
    assert.equal(groups.get(7).length, 2);
    assert.equal(groups.get(7)[0].headline, 'A');
    assert.equal(groups.get(8).length, 1);
  });

  test('a story with a linked event links to OUR site article and a short teaser', () => {
    // buildStory: the site link + "Read the full story on NovrPulse" label win.
    const withEvent = buildStory({
      position: 0,
      publishItem: {
        functionId: 7,
        body: 'Site headline\n\nWHAT HAPPENED\nFirst sentence. Second sentence. Third sentence that must not appear.',
        event: {
          id: 'evt-123',
          title: 'Event headline',
          canonicalUrl: 'https://publisher.example/story',
          sources: [{ rawDocument: { source: { name: 'Reuters' } } }],
        },
      },
    });
    assert.equal(withEvent.sourceUrl, publicOrigin + '/news/evt-123', 'the link is OUR article, not the publisher');
    assert.equal(withEvent.source, 'Read the full story on NovrPulse');
    assert.ok(withEvent.teaser.startsWith('First sentence.'), 'the teaser leads the email');
    assert.ok(withEvent.teaser.length <= 241, 'the teaser is short');

    // The rendered email carries the site link + the read-more label, and the
    // short teaser rather than the whole composed body.
    const html = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: groupStories([
        { functionId: 7, items: [{ position: 0, publishItem: { functionId: 7, body: withEvent.body, event: withEvent.event } }] },
      ]),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    assert.ok(html.includes(publicOrigin + '/news/evt-123'), 'the email links to the site article');
    assert.ok(html.includes('Read the full story on NovrPulse'), 'the read-more label is present');
    assert.ok(html.includes('First sentence.'), 'the teaser is rendered');
    assert.ok(!html.includes('Third sentence that must not appear'), 'the full body is not in the email');
  });

  test('publishedEventIds drives both link slots: our article AND the publisher source', () => {
    const linkWithEvent = (id) => ({
      position: 0,
      publishItem: {
        functionId: 7,
        body: `Site headline\n\nWHAT HAPPENED\nFirst sentence. Second sentence.`,
        event: {
          id,
          title: 'Event headline',
          canonicalUrl: `https://publisher.example/${id}`,
          sources: [{ rawDocument: { publisherName: 'Techpoint', source: { name: 'Techpoint' } } }],
        },
      },
    });

    // Published: site link AND publisher link; label the source.
    const published = buildStory(linkWithEvent('evt-1'), { publishedEventIds: new Set(['evt-1']) });
    assert.equal(published.sitePublished, true);
    assert.equal(published.siteUrl, publicOrigin + '/news/evt-1');
    assert.equal(published.publisherUrl, 'https://publisher.example/evt-1');
    assert.equal(published.publisherSource, 'Techpoint');
    const publishedHtml = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: groupStories([{ functionId: 7, items: [linkWithEvent('evt-1')] }], { publishedEventIds: new Set(['evt-1']) }),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    assert.ok(publishedHtml.includes(publicOrigin + '/news/evt-1'), 'our article link is rendered');
    assert.ok(publishedHtml.includes('Read the full story on NovrPulse'), 'our link is labelled');
    assert.ok(publishedHtml.includes('https://publisher.example/evt-1'), 'the source link is rendered');
    assert.ok(publishedHtml.includes('Techpoint'), 'the source link is labelled with the publisher');

    // NOT published: no /news/ link — the publisher link is used instead.
    const unpublishedHtml = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: groupStories([{ functionId: 7, items: [linkWithEvent('evt-1')] }], { publishedEventIds: new Set() }),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    assert.ok(!unpublishedHtml.includes(publicOrigin + '/news/evt-1'), 'no dead /news/ link when un-published');
    assert.ok(unpublishedHtml.includes('https://publisher.example/evt-1'), 'the publisher link is shown');
  });

  test('derives source/sourceUrl from the linked event, else NovrPulse', () => {
    const withEvent = buildStory({
      position: 0,
      publishItem: {
        functionId: 8,
        body: 'Body text',
        event: {
          title: 'Event headline',
          publishedAt: new Date('2026-11-18T00:00:00Z'),
          canonicalUrl: 'https://example.gov/notice',
          sources: [{ rawDocument: { publisherName: 'EFCC', source: { name: 'EFCC' } } }],
        },
      },
    });
    assert.equal(withEvent.headline, 'Body text');
    assert.equal(withEvent.source, 'EFCC');
    assert.equal(withEvent.sourceUrl, 'https://example.gov/notice');

    const manual = buildStory({ position: 0, publishItem: { functionId: 8, body: 'Just a body\nwith a line', event: null } });
    assert.equal(manual.source, 'NovrPulse');
    assert.equal(manual.sourceUrl, '');
    assert.equal(manual.headline, 'Just a body');
    const url = 'https://pulse.cybernovr.com/news/test-article';
    for (const label of ['Reference', 'Full story']) {
      const linked = buildStory({ publishItem: { functionId: 8, body: 'Brief\n\nEdited copy.\n\n' + label + ': ' + url } });
      assert.equal(linked.sourceUrl, url);
      assert.equal(linked.body, 'Brief\n\nEdited copy.');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2b. REGRESSION (2026-12-14): manually typed pieces are NOT truncated.
//
// A manual piece is identified by its explicit provenance tag
// (`templateVersion: 'manual@2.0.0'`) — never by the absence of an event — and
// the edition body renders the editor's FULL text (all paragraphs, uppercase
// headings and line breaks), escaped. Generated pieces keep the short teaser.
// ─────────────────────────────────────────────────────────────────────────────

const MANUAL = 'manual@2.0.0';

/** Render one story through the real edition path and return the HTML. */
function renderOne(story) {
  return renderBriefingPreview({
    date: '19 November 2026',
    preheader: '',
    groups: new Map([[story.functionId, [story]]]),
    unsubscribeUrl: '{{unsubscribeUrl}}',
  });
}

/** The edition body for one pillar, built from a real composed-body publish item. */
function renderComposedOne({ functionId, body, templateVersion, event = null }) {
  return renderBriefingPreview({
    date: '19 November 2026',
    preheader: '',
    groups: groupStories([
      { functionId, items: [{ position: 0, publishItem: { functionId, body, templateVersion, event } }] },
    ]),
    unsubscribeUrl: '{{unsubscribeUrl}}',
  });
}

describe('briefing preview: manual pieces are never truncated', () => {
  test('isManualProvenance keys on the explicit manual@ tag only', () => {
    assert.equal(isManualProvenance(MANUAL), true);
    assert.equal(isManualProvenance('manual@1.0.0'), true);
    assert.equal(isManualProvenance(' canvas@1.0.0 '), false);
    assert.equal(isManualProvenance(undefined), false);
    assert.equal(isManualProvenance(''), false);
  });

  test('manualBodyText removes the headline once and preserves paragraphs and line breaks', () => {
    const copy = 'Our headline\n\nFIRST HEADING\nLine one\nLine two\n\nSecond paragraph.';
    const text = manualBodyText(copy, 'Our headline');
    assert.equal(text, 'FIRST HEADING\nLine one\nLine two\n\nSecond paragraph.');
    // A headline that came from the event (not the text) strips nothing.
    assert.equal(manualBodyText('body only\n\nmore', 'Event title'), 'body only\n\nmore');
  });

  test('manualBodyText matches a whitespace-normalised headline (repeated spaces/tabs)', () => {
    // The headline line carries repeated spaces and a tab; parseComposedBody
    // collapses it to "Our headline", so the removal must match that form.
    assert.equal(
      manualBodyText('Our    headline\t\n\nFirst paragraph.\n\nSecond paragraph.', 'Our headline'),
      'First paragraph.\n\nSecond paragraph.',
    );
    // Leading blank lines are skipped before the headline match.
    assert.equal(
      manualBodyText('\n\n  \nOur headline\n\nOnly paragraph.', 'Our headline'),
      'Only paragraph.',
    );
  });

  test('manualBodyText removes the prepended headline ONCE, unconditionally', () => {
    // The composer always prepends the headline, so the first matching line is
    // ALWAYS the prepended one and is removed — the display heading shows it.
    assert.equal(manualBodyText('H\n\nH\nline', 'H'), 'H\nline');
    assert.equal(manualBodyText('H x\n\nH x\n\nMore prose.', 'H x'), 'H x\n\nMore prose.');
    // A headline-and-nothing-else piece leaves no body.
    assert.equal(manualBodyText('Only line', 'Only line'), '');
    // Headline repeated AFTER the prose is the editor's own copy (removed once).
    assert.equal(manualBodyText('Headline\n\nBody line.\n\nHeadline', 'Headline'), 'Body line.\n\nHeadline');
  });

  test('manualTextHtml escapes every character and keeps paragraphs + <br> breaks', () => {
    const html = manualTextHtml('Para one\nline two\n\n  \nPara <script> & "two"');
    assert.equal(
      html,
      'Para one<br>line two<br><br>Para &lt;script&gt; &amp; &quot;two&quot;',
    );
    assert.ok(!html.includes('<script>'), 'no raw markup survives');
    assert.equal(manualTextHtml(''), '');
  });

  test('a LONG final sentence is rendered in full (regression: the truncation report)', () => {
    const longFinal =
      'This final sentence is deliberately far longer than the two-hundred-and-forty character teaser budget so that any teaser-based render would cut it off mid-word without any ellipsis telling the reader that something is missing from the edition body they are about to receive in this email.';
    assert.ok(longFinal.length > 240, 'the sentence exceeds the teaser budget');
    const body = `Manual headline\n\nFIRST\nA short opener.\n\n${longFinal}`;
    const html = renderComposedOne({ functionId: 6, body, templateVersion: MANUAL });
    assert.ok(html.includes(escapeHtml(longFinal)), 'the entire final sentence is present');
    assert.ok(!html.includes(longFinal.slice(0, 240).trimEnd() + '…'), 'no teaser ellipsis truncation');
    assert.ok(html.includes('A short opener.'), 'the earlier paragraph is present');
  });

  test('MULTIPLE paragraphs all render, in order', () => {
    const body = [
      'Manual headline',
      '',
      'FIRST HEADING',
      'First paragraph text.',
      '',
      'SECOND HEADING',
      'Second paragraph text.',
      '',
      'Third closing paragraph.',
    ].join('\n');
    const html = renderComposedOne({ functionId: 6, body, templateVersion: MANUAL });
    const i1 = html.indexOf('First paragraph text.');
    const i2 = html.indexOf('Second paragraph text.');
    const i3 = html.indexOf('Third closing paragraph.');
    assert.ok(i1 >= 0 && i2 >= 0 && i3 >= 0, 'every paragraph is rendered');
    assert.ok(i1 < i2 && i2 < i3, 'paragraphs keep their order');
  });

  test('UPPERCASE headings typed by the editor are preserved verbatim', () => {
    const body = 'Manual headline\n\nWHY IT MATTERS\nBecause it does.\n\nWHAT TO DO\nAct now.';
    const html = renderComposedOne({ functionId: 6, body, templateVersion: MANUAL });
    assert.ok(html.includes('WHY IT MATTERS'), 'the first uppercase heading is kept');
    assert.ok(html.includes('WHAT TO DO'), 'the second uppercase heading is kept');
    assert.ok(html.includes('Because it does.'));
    assert.ok(html.includes('Act now.'));
  });

  test('REAL RENDER: repeated spaces/tabs and leading blanks do not duplicate the headline', () => {
    const body = '\n\n  \nManual   spaced\theadline\n\nFirst paragraph.\n\nSecond paragraph.';
    const html = renderComposedOne({ functionId: 6, body, templateVersion: MANUAL });
    assert.equal(html.split('Manual spaced headline').length - 1, 1, 'the headline title appears exactly once');
    assert.ok(html.includes('First paragraph.'), 'the first paragraph survives');
    assert.ok(html.includes('Second paragraph.'), 'the second paragraph survives');
    assert.ok(!html.includes('Manual   spaced\theadline'), 'the raw headline line is not left in the body');
  });

  test('typed HTML is escaped (no injection) while the full text survives', () => {
    const body =
      'Manual headline\n\n<img src=x onerror=alert(1)>\nA & B <b>bold</b>.\n\n<script>alert(2)</script>';
    const html = renderComposedOne({ functionId: 6, body, templateVersion: MANUAL });
    assert.ok(!html.includes('<img src=x'), 'no raw image tag');
    assert.ok(!html.includes('<script>alert(2)</script>'), 'no raw script tag');
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the tag is shown escaped');
    assert.ok(html.includes('A &amp; B &lt;b&gt;bold&lt;/b&gt;.'), 'text is escaped');
    assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'), 'script is shown escaped');
  });

  test('headline is rendered ONCE and a trailing Reference line is not duplicated', () => {
    const url = 'https://pulse.cybernovr.com/news/manual-ref';
    const body = `Unique manual headline\n\nFirst paragraph.\n\nSecond paragraph.\n\nReference: ${url}`;
    const html = renderComposedOne({ functionId: 6, body, templateVersion: MANUAL });
    const occurrences = html.split('Unique manual headline').length - 1;
    assert.equal(occurrences, 1, 'the headline appears exactly once');
    assert.ok(!html.includes('Reference:'), 'the Reference label never reaches the body');
    assert.equal(html.split(url).length - 1, 1, 'the reference URL appears once (as the link)');
    const story = buildStory({ publishItem: { functionId: 6, body, templateVersion: MANUAL } });
    assert.equal(story.publisherUrl, url, 'the reference becomes the source link');
    assert.ok(!story.manualText.includes(url), 'the reference line is stripped from the text');
    assert.ok(!story.manualText.includes('Reference:'), 'no Reference label survives');
  });

  test('a manual piece WITH a backing event still renders in full and keeps both links', () => {
    const event = {
      id: 'evt-manual',
      title: 'Event headline',
      canonicalUrl: 'https://publisher.example/manual',
      sources: [{ rawDocument: { source: { name: 'Techpoint' } } }],
    };
    const body = 'Manual with event\n\nFIRST\nFull first paragraph.\n\n' + 'A long trailing paragraph. '.repeat(20).trim();
    const story = buildStory(
      { position: 0, publishItem: { functionId: 7, body, templateVersion: MANUAL, event } },
    );
    assert.equal(story.manual, true, 'provenance wins over a linked event (manual, not "no event")');
    const html = renderComposedOne({ functionId: 7, body, templateVersion: MANUAL, event });
    assert.ok(html.includes('Full first paragraph.'), 'the full copy is rendered');
    assert.ok(html.includes('A long trailing paragraph.'), 'the full trailing text is rendered');
    assert.ok(html.includes('FIRST'), 'the uppercase heading is rendered');
    assert.ok(html.includes('Read the full story on NovrPulse'), 'our article link is kept');
    assert.ok(html.includes('https://publisher.example/manual'), 'the publisher link is kept');
  });

  test('REAL TEMPLATE: one display headline + exactly the occurrences typed in the body', () => {
    // Headline typed once as the display heading and repeated once in the body:
    // the edition must show it exactly TWICE (1 display + 1 typed), not three.
    const body = 'Shared headline\n\nShared headline\n\nBody prose.';
    const html = renderComposedOne({ functionId: 6, body, templateVersion: MANUAL });
    assert.equal(html.split('Shared headline').length - 1, 2, 'display heading + the one typed occurrence');

    // Headline typed once, never repeated in the body: exactly ONE occurrence.
    const onceHtml = renderComposedOne({ functionId: 6, body: 'Unique headline\n\nProse.', templateVersion: MANUAL });
    assert.equal(onceHtml.split('Unique headline').length - 1, 1, 'the heading is not duplicated in the body');
  });

  test('a manual piece WITHOUT an event renders in full and is attributed to NovrPulse', () => {
    const story = buildStory({ publishItem: { functionId: 6, body: 'Manual only\n\nOne.\n\nTwo.', templateVersion: MANUAL } });
    assert.equal(story.manual, true);
    assert.equal(story.source, 'NovrPulse');
    assert.equal(story.sourceUrl, '');
    const html = renderOne(story);
    assert.ok(html.includes('One.') && html.includes('Two.'), 'both paragraphs render');
  });

  test('a GENERATED piece with no event keeps the short teaser (unchanged)', () => {
    const longThird = 'Third sentence that must never appear in the email body.';
    const body = `Generated headline\n\nWHAT HAPPENED\nFirst sentence. Second sentence. ${longThird}`;
    // No templateVersion at all — the pre-existing generated/no-event shape.
    const story = buildStory({ publishItem: { functionId: 7, body, event: null } });
    assert.equal(story.manual, false, 'absence of an event is NOT manual provenance');
    assert.equal(story.teaser, buildTeaser('First sentence. Second sentence. ' + longThird));
    const html = renderOne(story);
    assert.ok(html.includes('First sentence.'), 'the teaser is rendered');
    assert.ok(!html.includes('Third sentence that must never appear'), 'the full body is not in the email');
  });

  test('a canvas@ generated piece keeps the short teaser even when it IS event-backed', () => {
    const body = 'Canvas headline\n\nSUMMARY\nFirst sentence. Second sentence. Third sentence hidden.';
    const story = buildStory({
      publishItem: {
        functionId: 8,
        body,
        templateVersion: 'canvas@1.0.0',
        event: { id: 'evt-canvas', title: 'E', canonicalUrl: 'https://p.example/c' },
      },
    });
    assert.equal(story.manual, false);
    assert.equal(story.manualText, '');
    const html = renderOne(story);
    assert.ok(!html.includes('Third sentence hidden'), 'generated copy is still teasered');
  });

  test('per-section blocks also render the full manual text, not a teaser', () => {
    const long =
      'This trailing sentence is deliberately longer than the two-hundred-and-forty character teaser budget so any teaser-based section render would cut it and add an ellipsis.';
    const tokensByFunction = { 1: 'regulatorySection', 3: 'glossarySection', 4: 'attackSection', 7: 'newsSection', 8: 'leadSection' };
    for (const [id, token] of Object.entries(tokensByFunction)) {
      const functionId = Number(id);
      const body = `Manual ${functionId} headline\n\n${long}`;
      const groups = groupStories([
        { functionId, items: [{ position: 0, publishItem: { functionId, body, templateVersion: MANUAL } }] },
      ]);
      const html = buildTokenMap({ date: '19 November 2026', preheader: '', groups, unsubscribeUrl: '' }).get(token);
      assert.ok(html.includes(long), `fn ${functionId} section renders the full manual sentence`);
      assert.ok(!html.includes(long.slice(0, 240).trimEnd() + '…'), `fn ${functionId} has no teaser ellipsis`);
    }
  });

  test('REAL RENDER: a long multi-paragraph fn 5 Events item is identical for manual vs generated', () => {
    const event = { id: 'evt-5', title: 'Event title', venue: 'Lagos', startsAt: new Date('2026-11-20T00:00:00Z'), canonicalUrl: 'https://ev.example/5' };
    const body = [
      'Manual events headline',
      '',
      'WHY ATTEND',
      'A long multi-paragraph focus line for the Events pillar.',
      '',
      'SECOND HEADING',
      'Another paragraph that only a full-text render would surface here.',
      '',
      'A third trailing paragraph to make the tease truncation obvious.',
    ].join('\n');
    // Only the provenance differs: manual vs generated.
    const htmlManual = renderComposedOne({ functionId: 5, body, templateVersion: MANUAL, event });
    const htmlGenerated = renderComposedOne({ functionId: 5, body, templateVersion: 'canvas@1.0.0', event });
    // The real template renders ONLY {{editionSections}}, so this is the actual
    // email path: fn 5 must be byte-identical regardless of provenance.
    assert.equal(htmlManual, htmlGenerated, 'fn 5 output is identical for manual and generated');
    assert.ok(htmlManual.includes('Events'), 'the Events edition block renders');
    // The edition body uses the fn 5 TEASER (not the manual full text, not <br>).
    assert.ok(htmlManual.includes('A long multi-paragraph focus line for the Events pillar.'), 'the teaser lead renders');
    assert.ok(!htmlManual.includes('A third trailing paragraph to make the tease truncation obvious.'),
      'the tail beyond the teaser is not rendered (teaser path)');
    assert.ok(!htmlManual.includes('<br>'), 'Events never takes the manual <br> paragraph path');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Token mapping + no leftover tokens.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing preview: token mapping', () => {
  test('fn 8 → the email shows a SHORT teaser under the fn 8 pillar header', () => {
    const sections = [
      { functionId: 8, position: 8, items: [{ position: 0, publishItem: { functionId: 8, body: LEAD_BODY, event: null } }] },
    ];
    const html = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: groupStories(sections),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    assert.ok(
      !html.replace(/\{\{unsubscribeUrl\}\}/g, '').includes('{{'),
      'no raw tokens remain (except the unsubscribe passthrough)',
    );
    assert.ok(html.includes(pillarLabel(8)), 'the fn 8 pillar header is used');
    assert.ok(html.includes('Banks face automated threat containment gap'), 'the headline is present');
    assert.ok(html.includes('About four in five banks'), 'the lead summary teaser is present');
    // The email is a SHORT teaser: the full deep-slot prose lives on the web article.
    assert.ok(!html.includes('Who is affected'), 'no full AFFECTED slot label in the email');
    assert.ok(!html.includes('Network reliability is a pressure point'), 'no full IMPACT prose in the email');
    assert.ok(!html.includes('Cybersecurity News of the Day'), 'no editorial lead header');
  });

  test('fn 7 → EVERY news piece renders, with the fn 7 pillar header', () => {
    const count = 5; // more than the old 3-piece cap
    const items = Array.from({ length: count }, (_, i) => ({
      position: i,
      publishItem: {
        functionId: 7,
        body: `Roll headline ${i + 1}\n\nWHAT HAPPENED\nRoll summary ${i + 1}.`,
        event: null,
      },
    }));
    const html = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: groupStories([{ functionId: 7, items }]),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    assert.ok(html.includes(pillarLabel(7)), 'the fn 7 pillar header is used');
    assert.ok(!html.includes('More news today'), 'the old editorial roll header is gone');
    assert.ok(html.includes('Roll headline 1'));
    assert.ok(html.includes(`Roll headline ${count}`), 'all news pieces render (no cap)');
  });

  test('empty sections render NOTHING — no headers, no placeholder rows', () => {
    const html = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: new Map(),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    // No section headers at all when every section is empty.
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      assert.ok(!html.includes(pillarLabel(id)), `no fn ${id} header when empty`);
    }
    assert.ok(!html.includes(CURATED_PLACEHOLDER), 'no placeholder text is rendered');
    assert.ok(!html.includes('takes a break'), 'no "takes a break" placeholder rows');
    assert.ok(
      !html.replace(/\{\{unsubscribeUrl\}\}/g, '').includes('{{'),
      'no raw tokens (except unsubscribe)',
    );
  });

  test('an empty section slot does not render an empty source link', () => {
    // A fn 7 piece with a body but NO event/source: no bare 🔗 link is emitted.
    const html = renderBriefingPreview({
      date: '19 November 2026',
      preheader: '',
      groups: groupStories([{
        functionId: 7,
        items: [{ position: 0, publishItem: { functionId: 7, body: 'Roll headline\n\nWHAT HAPPENED\nSummary.', event: null } }],
      }]),
      unsubscribeUrl: '{{unsubscribeUrl}}',
    });
    assert.ok(html.includes('Roll headline'));
    assert.ok(!html.includes('🔗 <a href=""'), 'no empty source link is rendered');
    assert.ok(!/🔗\s*<a href=""/.test(html), 'no empty href in the roll');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Endpoint: happy path, empty briefing, 404.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing preview: endpoint', () => {
  test('builds a preview mapping each section to its block', async () => {
    const s8 = sectionWithItem({ functionId: 8, body: LEAD_BODY, event: null });
    const s7 = sectionWithItem({
      functionId: 7,
      body: 'Breaking item body\n\nWHAT HAPPENED\nSomething happened fast.',
      event: {
        title: 'Breaking headline',
        publishedAt: new Date('2026-11-18T00:00:00Z'),
        canonicalUrl: 'https://news.example/1',
        sources: [{ rawDocument: { source: { name: 'Reuters' } } }],
      },
    });
    const store = makeStore({
      briefings: [{ id: 'br-1', briefingDate: new Date('2026-11-19T00:00:00Z'), title: null }],
      sections: [s7.section, s8.section],
      sectionItems: [s7.item, s8.item],
      publishItems: [s7.publish, s8.publish],
    });

    const { statusCode, payload } = await callPreview({ params: { id: 'br-1' } }, store);
    assert.equal(statusCode, 200);
    assert.equal(typeof payload.html, 'string');
    assert.ok(payload.html.includes('19 November 2026'), 'briefing date is rendered');
    assert.ok(payload.html.includes('Breaking item body'), 'the roll story is rendered');
    assert.ok(payload.html.includes('Banks face automated threat containment gap'), 'the lead is rendered');
    assert.ok(payload.html.includes('{{unsubscribeUrl}}'), 'unsubscribe passthrough survives');
    // No raw tokens other than the deliberate unsubscribe passthrough.
    assert.equal(payload.html.replace(/\{\{unsubscribeUrl\}\}/g, '').includes('{{'), false);
  });

  test('an empty briefing renders valid html and no {{ tokens (but the passthrough)', async () => {
    const store = makeStore({
      briefings: [{ id: 'br-1', briefingDate: new Date('2026-11-19T00:00:00Z'), title: null }],
      sections: [{ id: 'sec-1', briefingId: 'br-1', functionId: 1, position: 1, state: 'empty', note: null }],
      sectionItems: [],
      publishItems: [],
    });

    const { statusCode, payload } = await callPreview({ params: { id: 'br-1' } }, store);
    assert.equal(statusCode, 200);
    assert.ok(/^<!doctype html>/i.test(payload.html));
    assert.ok(!/\{\{date\}\}/.test(payload.html), 'tokens are filled');
    assert.equal(payload.html.replace(/\{\{unsubscribeUrl\}\}/g, '').includes('{{'), false);
  });

  test('unknown briefing is a 404', async () => {
    const store = makeStore();
    const { error } = await callPreview({ params: { id: 'ghost' } }, store);
    assert.ok(error);
    assert.equal(error.statusCode, 404);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Date formatting.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing preview: date', () => {
  test('formats "D Month YYYY"', () => {
    assert.equal(formatBriefingDate(new Date('2026-11-19T00:00:00Z')), '19 November 2026');
    assert.equal(formatBriefingDate(new Date('2026-01-02T00:00:00Z')), '2 January 2026');
    assert.equal(formatBriefingDate('nonsense'), '');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Route guard: the preview route exists and /briefings is behind requireAuth.
// ─────────────────────────────────────────────────────────────────────────────

describe('briefing preview: route guard', () => {
  test('the briefings router is mounted behind requireAuth', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const path = fileURLToPath(new URL('../src/routes/index.js', import.meta.url));
    const text = await readFile(path, 'utf8');
    assert.match(
      text,
      /router\.use\('\/briefings',\s*requireAuth,\s*briefingRoutes\);/,
      'briefings must be mounted with requireAuth',
    );
  });

  test('the briefing router registers the preview POST route', async () => {
    const { readFile } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    const path = fileURLToPath(new URL('../src/routes/briefingRoutes.js', import.meta.url));
    const text = await readFile(path, 'utf8');
    assert.match(
      text,
      /router\.post\('\/:id\/preview',\s*asyncHandler\(briefingController\.previewBriefing\)\);/,
      'preview route must be registered',
    );
  });
});
