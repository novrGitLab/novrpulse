import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/utils/prisma.js';
import { findNews, listNews } from '../src/services/publicNews.js';
import { rejectedStories, restoreStory } from '../src/services/rejectedStories.js';
import {
  generateArticle,
  saveArticle,
  articleInstructions,
  normalizeGeneratedDraft,
  reviewArticle,
} from '../src/services/articleReview.js';
import { validateSchema } from '@novr/ingest';

// ─────────────────────────────────────────────────────────────────────────────
// FIX 2 (2026-12-03): the article prompt must ALWAYS require every schema field,
// even when `sufficient` is false. Without the explicit contract the model omits
// headline/standfirst/sections for an insufficient source and `complete()` fails
// schema validation with an LlmError instead of the clean Unprocessable.
// ─────────────────────────────────────────────────────────────────────────────

test('an empty LLM rewrite is normalized into a saveable two-section draft', () => {
  const draft = normalizeGeneratedDraft(
    { sufficient: false, headline: '', standfirst: '', sections: [] },
    { title: 'Records audit at two libraries', summary: null },
    'The libraries published an update to staff accounts. Access remains available to readers.',
  );
  assert.ok(draft.headline.length >= 8);
  assert.ok(draft.standfirst.length >= 28);
  assert.equal(draft.sections.length, 2);
  assert.ok(draft.sections.every((section) => section.paragraphs.length > 0));
});

test('publisher overlap is a warning, not a blocking error', () => {
  const evidence = 'The bank said it contained the incident and notified the regulator on Monday morning.';
  const article = {
    headline: 'Bank confirms security incident',
    standfirst: 'The lender says it has contained the incident and notified its regulator.',
    sections: [
      { heading: 'What happened', paragraphs: [evidence] },
      { heading: 'What it means', paragraphs: ['Customers should monitor their accounts for unusual activity and report it.'] },
    ],
  };
  const { warnings } = reviewArticle(article, evidence);
  assert.ok(warnings.some((warning) => /closely match/i.test(warning)));
});

test('the article prompt always requires all schema fields (even when sufficient is false)', () => {
  // The prompt must state the all-fields contract for sufficient=false …
  assert.match(articleInstructions, /sufficient=false/i, 'names the insufficient case');
  assert.match(
    articleInstructions,
    /ALWAYS be present|always return all/i,
    'requires every field whatever the value of sufficient',
  );
  assert.match(articleInstructions, /empty array for sections|empty sections/i, 'specifies empty sections');
});

test('an insufficient source still saves a draft and reports a warning', async () => {
  // Shadow reviewRecord's query so the test needs no database. The row is a clean,
  // eligible, non-arrest record with no draft yet.
  const row = {
    id: 'ev-insufficient',
    title: 'Records audit at two libraries',
    publishedAt: new Date(),
    articleVersion: 0,
    cyberRegion: 'AF',
    articleRegion: null,
    articleApprovedAt: null,
    articleDraft: null,
    articlePublished: null,
    articleEvidence: null,
    photos: [],
    canonicalUrl: null,
    body: null,
    eventType: null,
    summary: null,
    whatItMeans: null,
    sources: [],
  };
  const realFindFirst = prisma.npEvent?.findFirst;
  const realUpdateMany = prisma.npEvent?.updateMany;
  prisma.npEvent = {
    ...(prisma.npEvent ?? {}),
    findFirst: async () => row,
    updateMany: async () => ({ count: 1 }),
  };
  try {
    // The stub LLM's output MATCHES the JSON schema (all required keys present,
    // empty values) with sufficient=false. It must NOT block: a best-effort draft
    // is saved and the insufficiency is surfaced as a warning.
    const output = { sufficient: false, headline: '', standfirst: '', sections: [] };
    assert.equal(validateSchema(output, {
      type: 'object',
      properties: {
        sufficient: { type: 'boolean' },
        headline: { type: 'string' },
        standfirst: { type: 'string' },
        sections: { type: 'array', items: { type: 'object', properties: { heading: { type: 'string' }, paragraphs: { type: 'array', items: { type: 'string' } } }, required: ['heading', 'paragraphs'], additionalProperties: false } },
      },
      required: ['sufficient', 'headline', 'standfirst', 'sections'],
      additionalProperties: false,
    }).ok, true, 'the insufficient output satisfies the schema');

    const result = await generateArticle('ev-insufficient', 0, {
      evidence: async () => ({ text: 'x'.repeat(700), source: 'Fixture', url: 'https://example.org/a' }),
      llm: () => ({ complete: async () => output }),
    });
    assert.equal(result.version, 1);
    assert.ok(
      result.warnings.some((warning) => /source is thin/i.test(warning)),
      `warns instead of blocking: ${JSON.stringify(result.warnings)}`,
    );
  } finally {
    if (realFindFirst === undefined) delete prisma.npEvent;
    else prisma.npEvent = { ...prisma.npEvent, findFirst: realFindFirst, updateMany: realUpdateMany };
  }
});

test('a new article is private until approval and later changes cannot overwrite a newer draft', async (t) => {
  const id = randomUUID(),
    url = 'https://example.org/' + id;
  await prisma.npSource.create({
    data: { id, name: 'Fixture', url, region: 'AF', type: 'rss', functions: [] },
  });
  const raw = await prisma.npRawDocument.create({ data: { sourceId: id, contentHash: id, url } });
  await prisma.npEvent.create({
    data: {
      id,
      title: 'Records audit at two libraries',
      functions: [],
      publishedAt: new Date(),
      isCybersecurity: true,
      cyberRegion: 'AF',
      canonicalUrl: url,
      sources: { create: { rawDocumentId: raw.id } },
    },
  });
  t.after(async () => {
    await prisma.npEvent.delete({ where: { id } });
    await prisma.npRawDocument.delete({ where: { id: raw.id } });
    await prisma.npSource.delete({ where: { id } });
    await prisma.$disconnect();
  });
  const source = {
    source: 'Fixture',
    url,
    text: 'The libraries published an update to the use of staff accounts.',
  };
  const article = {
    headline: 'Libraries complete staff access review',
    standfirst: 'Two libraries have finished examining staff permissions across their archives.',
    sections: [
      {
        heading: 'Scope of the review',
        paragraphs: ['The two institutions reviewed which staff could consult the archive.'],
      },
      {
        heading: 'Changes for readers',
        paragraphs: ['Readers retain the existing catalogue access arrangements.'],
      },
    ],
  };
  assert.equal(await findNews(id), null);
  await generateArticle(id, 0, {
    evidence: async () => source,
    llm: () => ({ complete: async () => ({ ...article, sufficient: true }) }),
  });
  assert.equal(await findNews(id), null);
  const lead = {
    url: 'https://images.pexels.com/photos/1/one.jpeg',
    alt: 'Library archive shelves',
    credit: 'News desk',
  };
  const detail = {
    url: 'https://images.pexels.com/photos/2/two.jpeg',
    alt: 'A public reading room',
    credit: 'Photo desk',
  };
  await saveArticle(id, 1, article, { publishBy: 'fixture-editor', region: 'NG', photos: [lead, detail] });
  const publicCopy = await findNews(id);
  assert.deepEqual(publicCopy.images, [lead, detail]);
  assert.deepEqual(publicCopy.image, lead);
  assert.equal(publicCopy.title, article.headline);
  assert.equal(publicCopy.region, 'NG');
  assert.ok((await listNews({ region: 'NG' })).items.some((item) => item.id === id));
  assert.ok(!(await listNews({ region: 'AF' })).items.some((item) => item.id === id));
  assert.deepEqual(publicCopy.sections, article.sections);
  assert.equal(publicCopy.articleEvidence, undefined);
  await saveArticle(
    id,
    2,
    { ...article, headline: 'Another draft headline' },
    { region: 'GLOBAL', photos: [detail, lead] },
  );
  assert.deepEqual((await findNews(id)).images, [lead, detail]);
  assert.equal((await findNews(id)).region, 'NG');
  assert.equal((await findNews(id)).title, article.headline);
  await assert.rejects(saveArticle(id, 2, article, { publishBy: 'fixture-editor' }), { statusCode: 409 });

  await prisma.npEvent.update({ where: { id }, data: { reviewStatus: 'dismissed' } });
  assert.equal(await findNews(id), null);
  const rejected = await rejectedStories(null, 'Records audit at two libraries');
  assert.ok(rejected.items.some((row) => row.id === id && row.dismissed));
  await assert.rejects(restoreStory(id, 3, 'unknown', 'fixture-admin'), { statusCode: 400 });
  const attempts = await Promise.allSettled([
    restoreStory(id, 3, 'AF', 'fixture-admin'), restoreStory(id, 3, 'AF', 'fixture-admin'),
  ]);
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(attempts.find((r) => r.status === 'rejected').reason.statusCode, 409);
  assert.equal(await findNews(id), null);
  const row = await prisma.npEvent.findUnique({ where: { id } });
  assert.equal(row.articleDraft.region, 'AF');
  assert.equal(row.cyberRegion, 'AF');
  assert.equal(row.restoredBy, 'fixture-admin');
  assert.ok(row.restoredAt);
  assert.ok(!(await rejectedStories(null, 'Records audit at two libraries')).items.some((item) => item.id === id));
  await saveArticle(id, 4, article, { publishBy: 'fixture-editor' });
  assert.equal((await findNews(id)).region, 'AF');
  assert.deepEqual((await findNews(id)).images, [detail, lead]);
  await saveArticle(id, 5, article, { publishBy: 'fixture-editor', photos: [] });
  assert.deepEqual((await findNews(id)).images, []);
  assert.equal((await findNews(id)).image, null);
});
