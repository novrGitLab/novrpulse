import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { recommendSchema } from '../src/controllers/aiDraftController.js';

// ADVERSARIAL QA — the `restrictToEventIds` bound on `recommendSchema`
// (feat/wizard-newsroom-first).
//
// `recommendSchema` is exported by the controller, so the schema is validated
// DIRECTLY (no HTTP, no service stub). The concern is the boundary the reviewer
// flagged: the `Joi.array().items(Joi.string().uuid()).max(200)` cap in
// aiDraftController.js. Written independently of the author.

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

/** `n` distinct, well-formed uuids. */
function uuids(n) {
  return Array.from({ length: n }, (_, i) =>
    `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`);
}

const isJoi = (err) => {
  assert.equal(err.isJoi, true);
  return true;
};

describe('QA recommendSchema — restrictToEventIds', () => {
  test('a valid uuid array passes', async () => {
    const v = await recommendSchema.validateAsync({ restrictToEventIds: [UUID_A, UUID_B] });
    assert.deepEqual(v.restrictToEventIds, [UUID_A, UUID_B]);
  });

  test('a single-item uuid array passes', async () => {
    const v = await recommendSchema.validateAsync({ restrictToEventIds: [UUID_A] });
    assert.deepEqual(v.restrictToEventIds, [UUID_A]);
  });

  test('accepts the full 200-item array (the cap boundary)', async () => {
    const ids = uuids(200);
    const v = await recommendSchema.validateAsync({ restrictToEventIds: ids });
    assert.equal(v.restrictToEventIds.length, 200);
  });

  test('a non-uuid item is REJECTED', async () => {
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: ['not-a-uuid'] }),
      isJoi,
    );
  });

  test('an array mixing a valid uuid with a non-uuid is REJECTED', async () => {
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: [UUID_A, 'nope'] }),
      isJoi,
    );
  });

  test('201 items is REJECTED (over the max(200) cap)', async () => {
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: uuids(201) }),
      isJoi,
    );
  });

  test('an omitted restrictToEventIds is OK (optional)', async () => {
    const v = await recommendSchema.validateAsync({ limit: 2 });
    assert.equal(v.restrictToEventIds, undefined);
  });

  test('a non-array value is REJECTED', async () => {
    await assert.rejects(
      recommendSchema.validateAsync({ restrictToEventIds: UUID_A }),
      isJoi,
    );
  });
});
