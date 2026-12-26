ALTER TABLE "np_event"
  ADD COLUMN "breakingConfirmedAt" TIMESTAMPTZ(3),
  ADD COLUMN "breakingAiAttemptedAt" TIMESTAMPTZ(3),
  ADD COLUMN "breakingAiSuggestion" TEXT;

CREATE TABLE "np_breaking_ai_budget" (
  "day" DATE PRIMARY KEY,
  "calls" INTEGER NOT NULL CHECK ("calls" > 0)
);
