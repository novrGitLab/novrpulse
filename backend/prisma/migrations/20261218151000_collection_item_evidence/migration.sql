-- NovrPulse: evidence fields on a collected raw document.
--
-- The manual collector ingests `/v1/items` pages and stores each item as a
-- row in the existing `np_raw_document` table. Three pieces of source-side
-- evidence travel with each item and previously had nowhere to live:
--
--   * "external_id"     — the source's own stable identifier for the item
--                         (TEXT, opaque; no uniqueness is asserted here).
--   * "source_summary"  — the source-supplied summary/title text as received,
--                         distinct from the extracted `body`.
--   * "observed_at"     — when the source says the item was observed /
--                         published, TIMESTAMPTZ(3) (Prisma
--                         `@db.Timestamptz(3)`), separate from `fetchedAt`.
--
-- All three are NULLABLE with NO default and NO backfill: existing rows keep
-- NULL, which the application reads as "this item carried no such evidence".
-- That makes the change metadata-only on PostgreSQL (ADD COLUMN without a
-- default does not rewrite the table) and fully backward compatible with
-- every reader that predates it.
--
-- Deliberately out of scope: no index, no unique constraint, no change to the
-- `contentHash` identity model, and no alteration to any existing column. If a
-- lookup on "external_id" is later shown to be needed, add a separate
-- migration with the query evidence.
--
-- Hand-written and additive: three ALTER TABLE ... ADD COLUMN statements; no
-- existing object is dropped or redefined. There is intentionally no down
-- migration — see rollback note at the foot of this file.

-- AlterTable
ALTER TABLE "np_raw_document" ADD COLUMN "external_id" TEXT;

-- AlterTable
ALTER TABLE "np_raw_document" ADD COLUMN "source_summary" TEXT;

-- AlterTable
ALTER TABLE "np_raw_document" ADD COLUMN "observed_at" TIMESTAMPTZ(3);

-- Rollback (manual, NOT applied automatically; never run casually):
--   ALTER TABLE "np_raw_document" DROP COLUMN "external_id";
--   ALTER TABLE "np_raw_document" DROP COLUMN "source_summary";
--   ALTER TABLE "np_raw_document" DROP COLUMN "observed_at";
-- Dropping these columns discards any evidence written after this migration
-- was applied; there is no backfill to restore it from. The columns are
-- nullable, so a reader/writer that still references them breaks only after
-- the drop, not before. Roll back in code first, then apply the drop.
