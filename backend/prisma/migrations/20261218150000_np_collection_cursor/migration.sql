-- NovrPulse: durable checkpoint for the manual collector's cursor consumer.
--
-- The ingest collector reads a paginated source with a numeric cursor (decimal
-- digits) and needs its progress persisted so a restart resumes instead of
-- re-fetching from zero. This adds ONE new table, `np_collection_cursor`:
--
--   * stream_key   — the PK. One row per checkpointed stream (deployment /
--                    entity / stream version, composed by application code).
--                    Deliberately unconstrained beyond NOT NULL / non-empty:
--                    the key is an opaque application identity, not a domain.
--   * cursor       — last consumed cursor, stored as TEXT so the full signed
--                    64-bit decimal range survives without precision loss.
--   * updated_at   — TIMESTAMPTZ(3) (Prisma `@db.Timestamptz(3)`).
--
-- The CHECK pins the stored value to a CANONICAL non-negative decimal integer:
--   * digits only, so empty, sign, exponent ("1e3"), "+5", whitespace, hex and
--     floating values are all rejected (no floating type is ever involved);
--   * no leading zeros ("007" rejected, "0" allowed) so "1" and "01" cannot
--     alias the same position;
--   * within the signed BIGINT range (<= 9223372036854775807) via NUMERIC,
--     compared against a TEXT literal so the bound is not truncated to a
--     double at parse time. The consumer canonicalizes (strips zeros) before
--     writing; this constraint is the backstop.
--
-- Server-only storage: the app accesses this through the backend's single
-- pool, exactly like the rest of the novrpulse store. The existing schema has
-- no RLS/roles on these tables, so none is introduced here; this table must
-- never be exposed to a client-accessible role.
--
-- Hand-written and additive: one CREATE TABLE; no existing object is altered
-- or dropped. There is intentionally no down migration — see rollback note at
-- the foot of this file.

-- CreateTable
CREATE TABLE "np_collection_cursor" (
    "stream_key" TEXT NOT NULL,
    "cursor" TEXT NOT NULL DEFAULT '0',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "np_collection_cursor_pkey" PRIMARY KEY ("stream_key")
);

-- AddConstraint
ALTER TABLE "np_collection_cursor"
  ADD CONSTRAINT "np_collection_cursor_stream_key_nonempty_check"
  CHECK ("stream_key" <> '');

-- AddConstraint
ALTER TABLE "np_collection_cursor"
  ADD CONSTRAINT "np_collection_cursor_cursor_canonical_check"
  CHECK (
    "cursor" ~ '^(0|[1-9][0-9]*)$'
    AND "cursor"::numeric <= 9223372036854775807::numeric
  );

-- Rollback (manual, NOT applied automatically; never run casually):
--   DROP TABLE "np_collection_cursor";
-- This discards every stored checkpoint. A restarted collector would re-read
-- each stream from the start, which may duplicate already-ingested items.
