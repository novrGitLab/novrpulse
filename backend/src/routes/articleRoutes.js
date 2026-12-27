import { Router } from 'express';
import Joi from 'joi';
import rateLimit from 'express-rate-limit';
import { asyncHandler } from '../utils/asyncHandler.js';
import { BadRequest, Forbidden } from '../utils/AppError.js';
import {
  articleQueue,
  articleIntakeQueue,
  triageArticle,
  requestBreakingSuggestion,
  reviewRecord,
  generateArticle,
  saveArticle,
  saveArticlePhotos,
} from '../services/articleReview.js';

import { rejectedStories, restoreStory } from '../services/rejectedStories.js';

const router = Router();
const queueQuery = Joi.object({ after: Joi.string().uuid(), search: Joi.string().trim().max(120) });
const intakeQuery = queueQuery.keys({ fastLane: Joi.string().valid('priority', 'unclear') });
const articleQuery = queueQuery.keys({
  status: Joi.string().valid('review', 'draft', 'published'),
  region: Joi.string().valid('NG', 'AF', 'GLOBAL'),
});
function admin(req, res, next) {
  return next(req.user.role === 'ADMIN' ? undefined : Forbidden('Administrator access required.'));
}
function readQueue(list, query = queueQuery) {
  return asyncHandler(async (req, res) => {
    const { value, error } = query.validate(req.query);
    if (error) throw BadRequest('Invalid search or page.');
    res.json(await list(value.after, value.search, value.fastLane));
  });
}
const uuid = Joi.string().uuid().required();
const limited = rateLimit({
  windowMs: 60000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => req.user.id,
});
router.param('id', (req, res, next, id) =>
  next(uuid.validate(id).error ? BadRequest('Invalid story ID.') : undefined),
);
router.get('/', asyncHandler(async (req, res) => {
  const { value, error } = articleQuery.validate(req.query);
  if (error) throw BadRequest('Invalid review filter, search or page.');
  const { after, search, status, region } = value;
  res.json(await articleQueue(after, search, { status, region }));
}));
router.get('/incoming', readQueue(articleIntakeQueue, intakeQuery));
router.post(
  '/incoming/:id/breaking-suggestion',
  asyncHandler(async (req, res) => {
    if (!['ADMIN', 'SENDER'].includes(req.user.role)) throw Forbidden('Editorial access required.');
    res.json(await requestBreakingSuggestion(req.params.id));
  }),
);
router.patch(
  '/incoming/:id',
  asyncHandler(async (req, res) => {
    if (!['ADMIN', 'SENDER'].includes(req.user.role)) throw Forbidden('Editorial access required.');
    const { value, error } = Joi.object({
      decision: Joi.string().valid('cyber', 'dismiss').required(),
      region: Joi.string().valid('NG', 'AF', 'GLOBAL').when('decision', { is: 'cyber', then: Joi.required(), otherwise: Joi.forbidden() }),
      isThreatIntel: Joi.boolean().default(false),
      isBreaking: Joi.boolean().when('decision', { is: 'cyber', then: Joi.optional(), otherwise: Joi.forbidden() }),
    }).validate(req.body);
    if (error) throw BadRequest('Invalid review decision.');
    res.json(await triageArticle(req.params.id, value));
  }),
);
router.get('/rejected', admin, readQueue(rejectedStories));
router.post(
  '/:id/restore', admin,
  asyncHandler(async (req, res) => {
    res.json(await restoreStory(req.params.id, version(req.body), req.body.region, req.user.id));
  }),
);
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const row = await reviewRecord(req.params.id);
    const { sourceUrl, sourceName, region, warnings, ...draft } = row.articleDraft || {};
    res.json({
      id: row.id,
      title: row.title,
      version: row.articleVersion,
      photos: row.photos ?? [],
      draft: row.articleDraft ? draft : null,
      warnings: Array.isArray(warnings) ? warnings : [],
      approvedAt: row.articleApprovedAt,
      region: region ?? row.articleRegion ?? row.cyberRegion,
      evidence: row.articleEvidence,
      sourceUrl: sourceUrl || row.sources[0]?.rawDocument.url,
      source: sourceName || row.sources[0]?.rawDocument.publisherName || row.sources[0]?.rawDocument.source.name,
    });
  }),
);
function version(body) {
  if (!Number.isSafeInteger(body?.version) || body.version < 0) throw BadRequest('Invalid draft version.');
  return body.version;
}
router.post(
  '/:id/generate',
  limited,
  asyncHandler(async (req, res) => res.json(await generateArticle(req.params.id, version(req.body)))),
);
router.put(
  '/:id/photos',
  asyncHandler(async (req, res) =>
    res.json(await saveArticlePhotos(req.params.id, version(req.body), req.body.photos)),
  ),
);
router.put(
  '/:id',
  asyncHandler(async (req, res) =>
    res.json(
      await saveArticle(req.params.id, version(req.body), req.body.article, {
        region: req.body.region,
        photos: req.body.photos,
      }),
    ),
  ),
);
router.post(
  '/:id/publish',
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'ADMIN') throw Forbidden('Administrator approval required.');
    res.json(
      await saveArticle(req.params.id, version(req.body), req.body.article, {
        publishBy: req.user.id,
        region: req.body.region,
        photos: req.body.photos,
      }),
    );
  }),
);
export default router;
