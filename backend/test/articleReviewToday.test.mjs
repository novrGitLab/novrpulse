import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/utils/prisma.js';
import { articleQueue } from '../src/services/articleReview.js';
import { findUnclassified } from '../src/services/novrpulse/classify.js';

test('Article Review uses the Lagos publication day and retains all three cybersecurity regions', async (t) => {
  const id = randomUUID();
  const url = 'https://publisher.example/' + id;
  const now = new Date('2026-12-27T01:00:00+01:00');
  const midnight = '2026-12-26T23:00:00.000Z';
  await prisma.npSource.create({ data: { id, name: 'Feed', url, region: 'GLOBAL', type: 'rss', functions: [] } });
  const raw = await prisma.npRawDocument.create({
    data: { sourceId: id, url, contentHash: id, publisherName: 'Publisher', sourceSummary: '<p>Security advisory</p>' },
  });
  const eventIds = [];
  t.after(async () => {
    await prisma.npEvent.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.npRawDocument.delete({ where: { id: raw.id } });
    await prisma.npSource.delete({ where: { id } });
    await prisma.$disconnect();
  });
  async function story(label, extra = {}) {
    const item = await prisma.npEvent.create({
      data: {
        title: `${id} ${label}`, publishedAt: new Date(midnight), functions: [],
        isCybersecurity: true, isThreatIntel: false, screeningDecision: 'kept',
        sources: { create: { rawDocumentId: raw.id } },
        ...extra,
      },
    });
    eventIds.push(item.id);
    return item.id;
  }
  const nigeria = await story('Nigeria', { cyberRegion: 'NG' });
  const africa = await story('Africa', { cyberRegion: 'AF' });
  const global = await story('Global', { cyberRegion: 'GLOBAL' });
  await story('previous day', { publishedAt: new Date('2026-12-26T22:59:59.999Z') });
  await story('undated', { publishedAt: null });
  await story('future', { publishedAt: new Date('2026-12-27T00:00:00.001Z') });
  await story('outside scope', { isCybersecurity: false, screeningDecision: 'outside_scope' });
  const provisional = await story('keyword candidate', { screeningDecision: null, isThreatIntel: true });
  await story('general tech', { screeningDecision: null, isCybersecurity: null, isThreatIntel: null });
  const draft = await story('draft', { cyberRegion: 'AF', articleDraft: { headline: 'Draft headline' } });
  const published = await story('published', { cyberRegion: 'GLOBAL', articleApprovedAt: now });

  const queue = await articleQueue(undefined, id, { now });
  assert.deepEqual(new Set(queue.items.map((item) => item.id)), new Set([nigeria, africa, global]));
  assert.ok(queue.items.every((item) => item.summary === 'Security advisory' && item.source === 'Publisher'));
  assert.ok(queue.total >= 5);
  for (const [region, expected] of [['NG', nigeria], ['AF', africa], ['GLOBAL', global]]) {
    assert.deepEqual((await articleQueue(undefined, id, { now, region })).items.map((item) => item.id), [expected]);
  }
  assert.deepEqual((await articleQueue(undefined, id, { now, status: 'draft' })).items.map((item) => item.id), [draft]);
  assert.deepEqual((await articleQueue(undefined, id, { now, status: 'published' })).items.map((item) => item.id), [published]);

  const candidates = await findUnclassified({ cyberCandidatesOnly: true });
  assert.deepEqual(candidates.filter((item) => eventIds.includes(item.id)).map((item) => item.id), [provisional]);
});
