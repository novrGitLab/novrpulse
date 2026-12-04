import { AppError } from '../../utils/AppError.js';

/**
 * Per-pillar, region-bound RULES — the SINGLE source of truth for the rules that
 * constrain which events may back a pillar item, independent of the write path.
 *
 * Today there is exactly one such rule: PILLAR 01 (Regulatory Impact) covers
 * ONLY Nigerian regulators, so any item written/created/approved for functionId 1
 * must be backed by an event classified NG. It is enforced on EVERY path that can
 * persist or sign off an fn1 item:
 *   - `createItemFromEvent` (from-event)   — publishController.js
 *   - `createManualItem`    (manual)        — publishController.js
 *   - `rewriteEventToDraft` (AI draft)      — aiDraft.js
 *   - `assertSectionRequirements` (approve) — publishController.js
 *
 * Keeping the rule HERE (rather than inlining a string in each call site) is the
 * point of this module: one definition, one error code, one message, applied
 * everywhere. A future second rule (another region-bound pillar) belongs here too.
 */

/** The machine-readable code for the 01 Nigeria-only rule (422). */
export const REGULATORY_IMPACT_NIGERIA_ONLY = 'REGULATORY_IMPACT_NIGERIA_ONLY';

/**
 * Assert that the event backing an item is allowed for the pillar.
 *
 * RULE: `functionId === 1` (Regulatory Impact) may only be backed by an event
 * whose `cyberRegion === 'NG'`. FAIL-CLOSED: a foreign region (GLOBAL/AF/etc.) OR
 * a null/undefined region (UNCLASSIFIED — never assumed Nigerian) is refused.
 * Every other functionId is a no-op: the rule is 01-specific.
 *
 * Status is 422 everywhere (matching the approve gate), so the same failure is
 * reported consistently no matter which write/approve path raised it.
 *
 * @param {number|string|null|undefined} functionId  the pillar (may be null).
 * @param {string|null|undefined} cyberRegion  the backing event's classification.
 * @throws {AppError} 422 REGULATORY_IMPACT_NIGERIA_ONLY when fn1 is not NG-backed.
 */
export function assertPillarRegion(functionId, cyberRegion) {
  if (functionId !== 1) return;
  if (cyberRegion === 'NG') return;
  throw new AppError(
    422,
    'Regulatory Impact covers only Nigerian regulators.',
    { functionId: 1, cyberRegion: cyberRegion ?? null },
    REGULATORY_IMPACT_NIGERIA_ONLY,
  );
}

export default { assertPillarRegion, REGULATORY_IMPACT_NIGERIA_ONLY };
