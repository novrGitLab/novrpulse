import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/utils/prisma.js';
import { articleIntakeQueue, articleQueue, triageArticle } from '../src/services/articleReview.js';

test('the article review list only queries eligible cybersecurity stories and shows publisher attribution', async (t) => {
  const original = prisma.npEvent;
  t.after(() => { prisma.npEvent = original; });
  let query;
  prisma.npEvent = {
    findMany: async (args) => {
      query = args;
      return [{
        id: 'story-1', title: 'Security advisory', articleDraft: null,
        sources: [{ rawDocument: { publisherName: 'Original publisher', source: { name: 'Collector feed' } } }],
      }];
    },
  };
  const result = await articleQueue(undefined, 'advisory');
  assert.equal(query.where.isCybersecurity, true);
  assert.deepEqual(query.where.reviewStatus, { not: 'dismissed' });
  assert.ok(query.where.publishedAt.lte instanceof Date);
  assert.deepEqual(query.orderBy, [{ publishedAt: 'desc' }, { id: 'desc' }]);
  assert.equal(result.items[0].source, 'Original publisher');
  assert.equal(result.items[0].hasDraft, false);
  assert.equal(result.items[0].sources, undefined);
});

test('incoming article queue includes unclassified arrivals and puts the latest published stories first', async () => {
  const original = prisma.npEvent;
  let query;
  prisma.npEvent = {
    findMany: async (args) => {
      query = args;
      return [{
        id: 'story-1', title: 'Security advisory', createdAt: new Date(), publishedAt: null,
        isCybersecurity: null, isThreatIntel: null, cyberRegion: null,
        sources: [{ rawDocument: { url: 'https://publisher.example/story', publisherName: 'Publisher', source: { name: 'Feed' } } }],
      }];
    },
  };
  try {
    const result = await articleIntakeQueue();
    assert.equal(result.items[0].source, 'Publisher');
    assert.equal(result.items[0].sourceUrl, 'https://publisher.example/story');
    assert.equal(query.where.reviewStatus, 'new');
    assert.equal(query.where.isCybersecurity, undefined);
    assert.equal(query.where.publishedAt, undefined);
    assert.deepEqual(query.orderBy, [
      { publishedAt: { sort: 'desc', nulls: 'last' } },
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
  } finally {
    prisma.npEvent = original;
  }
});

test('staff cyber decision completes classification and makes the story reviewable', async () => {
  const original = prisma.npEvent;
  let write;
  prisma.npEvent = {
    findFirst: async () => ({ title: 'Security advisory', body: null, eventType: null }),
    updateMany: async (args) => { write = args; return { count: 1 }; },
  };
  try {
    await triageArticle('story-1', { decision: 'cyber', region: 'AF', isThreatIntel: true });
    assert.equal(write.where.reviewStatus, 'new');
    assert.ok(write.where.publishedAt.lte instanceof Date);
    assert.equal(write.where.isCybersecurity, undefined);
    assert.equal(write.data.reviewStatus, 'accepted');
    assert.equal(write.data.isCybersecurity, true);
    assert.equal(write.data.isThreatIntel, true);
    assert.equal(write.data.cyberRegion, 'AF');
    assert.equal(write.data.screeningDecision, 'STAFF_CYBER');
    await assert.rejects(triageArticle('story-2', { decision: 'cyber' }), { statusCode: 400 });
  } finally {
    prisma.npEvent = original;
  }
});

test('staff dismissal stays out of article review and cannot publish', async () => {
  const original = prisma.npEvent;
  let write;
  prisma.npEvent = { updateMany: async (args) => { write = args; return { count: 1 }; } };
  try {
    await triageArticle('story-1', { decision: 'dismiss' });
    assert.equal(write.data.reviewStatus, 'dismissed');
    assert.equal(write.data.isCybersecurity, false);
    assert.equal(write.data.isThreatIntel, false);
    assert.equal(write.data.cyberRegion, null);
    assert.deepEqual(write.data.articleVersion, { increment: 1 });
  } finally {
    prisma.npEvent = original;
  }
});
