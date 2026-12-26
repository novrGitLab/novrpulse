import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/utils/prisma.js';
import { articleIntakeQueue, requestBreakingSuggestion, triageArticle } from '../src/services/articleReview.js';
import { findNews } from '../src/services/publicNews.js';

test('breaking rules, AI reservations, and editorial decisions stay separate', async (t) => {
  const id = randomUUID();
  const namespace = 'Breaking fixture ' + id;
  const url = 'https://publisher.example/' + id;
  const now = Date.now();
  const day = new Date(now + 60 * 60 * 1000).toISOString().slice(0, 10);
  const budgetDay = new Date(day);
  await prisma.npSource.create({ data: { id, name: 'Fixture', url, region: 'NG', type: 'rss', functions: [] } });
  const raw = await prisma.npRawDocument.create({ data: { sourceId: id, contentHash: id, url } });
  const events = [];
  const previousBudget = await prisma.npBreakingAiBudget.findUnique({ where: { day: budgetDay } });
  const lastCall = (previousBudget?.calls ?? 0) + 1;
  t.after(async () => {
    await prisma.npEvent.deleteMany({ where: { id: { in: events } } });
    await prisma.npRawDocument.delete({ where: { id: raw.id } });
    await prisma.npSource.delete({ where: { id } });
    if (previousBudget) {
      await prisma.npBreakingAiBudget.update({ where: { day: budgetDay }, data: { calls: previousBudget.calls } });
    } else {
      await prisma.npBreakingAiBudget.deleteMany({ where: { day: budgetDay } });
    }
    await prisma.$disconnect();
  });

  async function story(title, { hoursAgo = 1, functions = [] } = {}) {
    const storyId = randomUUID();
    await prisma.npEvent.create({
      data: {
        id: storyId,
        title: namespace + ' ' + title,
        publishedAt: new Date(now - hoursAgo * 60 * 60 * 1000),
        functions,
        sources: { create: { rawDocumentId: raw.id } },
      },
    });
    events.push(storyId);
    return storyId;
  }
  const priority = await story('Vendor reports vulnerability actively exploited', { functions: [8, 7] });
  const unclear = await story('Vendor updates its phishing guidance');
  const editorial = await story('How to detect actively exploited vulnerabilities');
  await story('Last week a vulnerability was actively exploited', { hoursAgo: 7 });
  await story('New camera goes on sale');

  const priorityQueue = await articleIntakeQueue(null, namespace, 'priority');
  assert.deepEqual(priorityQueue.items.map((item) => item.id), [priority]);
  assert.equal(priorityQueue.items[0].breakingReason, 'Reports active exploitation');
  const unclearQueue = await articleIntakeQueue(null, namespace, 'unclear');
  assert.deepEqual(new Set(unclearQueue.items.map((item) => item.id)), new Set([unclear, editorial]));

  let calls = 0;
  const classifier = { complete: async () => { calls += 1; return { assessment: 'cybersecurity' }; } };
  const options = { classifier, dailyLimit: lastCall };
  await assert.rejects(requestBreakingSuggestion(priority, options), { statusCode: 409 });
  const requests = await Promise.allSettled([
    requestBreakingSuggestion(unclear, options),
    requestBreakingSuggestion(editorial, options),
    requestBreakingSuggestion(unclear, options),
  ]);
  assert.equal(calls, 1);
  assert.ok(requests.some((request) => request.status === 'rejected' && request.reason.statusCode === 429));
  assert.equal((await prisma.npBreakingAiBudget.findUnique({ where: { day: budgetDay } })).calls, lastCall);
  const reviewed = await prisma.npEvent.findMany({ where: { id: { in: [unclear, editorial] } } });
  const suggested = reviewed.find((row) => row.breakingAiSuggestion === 'cybersecurity');
  assert.equal(suggested.reviewStatus, 'new');
  assert.equal(suggested.isCybersecurity, null);
  assert.equal(suggested.breakingConfirmedAt, null);
  assert.deepEqual(await requestBreakingSuggestion(suggested.id, options), { suggestion: 'cybersecurity' });
  assert.equal(calls, 1);

  await triageArticle(priority, { decision: 'cyber', region: 'NG', isThreatIntel: true, isBreaking: true });
  const confirmed = await prisma.npEvent.findUnique({ where: { id: priority } });
  assert.equal(confirmed.reviewStatus, 'accepted');
  assert.equal(confirmed.isCybersecurity, true);
  assert.equal(confirmed.isThreatIntel, true);
  assert.equal(confirmed.cyberRegion, 'NG');
  assert.deepEqual(confirmed.functions, [8, 7]);
  assert.ok(confirmed.breakingConfirmedAt instanceof Date);
  assert.equal(await findNews(priority), null);
  await assert.rejects(triageArticle(priority, { decision: 'cyber', region: 'AF' }), { statusCode: 409 });
});
