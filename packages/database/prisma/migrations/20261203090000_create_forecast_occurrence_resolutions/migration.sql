-- US-062 / ADR-045: resolutions of projected occurrences. A confirmation
-- only records the holder's declaration that the expected fact happened
-- outside Seshat Finance; it links the ordinary income or expense written
-- in the same transaction. The rule or the event is never rewritten.
--
-- At most one active (not undone) resolution per occurrence and at most one
-- resolution per transaction (INV-021). A recurrence occurrence is resolved
-- by rule + civil date, whatever version owns the date: a revise, pause or
-- resume from today moves the date to a new version without making it
-- pending again. "rule_version" only records the version that was confirmed.
-- An undone resolution keeps its link so the trashed transaction cannot be
-- restored on its own; it may still be eliminated.

CREATE TABLE "forecast_occurrence_resolutions" (
  "id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "source" VARCHAR(16) NOT NULL,
  "rule_id" UUID,
  "rule_version" INTEGER,
  "scheduled_on" DATE,
  "forecast_event_id" UUID,
  "state" VARCHAR(16) NOT NULL,
  "rescheduled_on" DATE,
  "transaction_id" UUID,
  "projected_snapshot" JSONB NOT NULL,
  "undone_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "version" INTEGER NOT NULL,
  CONSTRAINT "forecast_occurrence_resolutions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "forecast_occurrence_resolutions_rule_fkey"
    FOREIGN KEY ("rule_id", "owner_id")
    REFERENCES "recurrence_rules"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "forecast_occurrence_resolutions_event_fkey"
    FOREIGN KEY ("forecast_event_id", "owner_id")
    REFERENCES "forecast_events"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "forecast_occurrence_resolutions_transaction_fkey"
    FOREIGN KEY ("transaction_id", "owner_id")
    REFERENCES "transactions"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  -- A recurrence occurrence is rule + civil date (the version is kept for
  -- the audit); an event occurrence is the event alone.
  CONSTRAINT "forecast_occurrence_resolutions_source_check" CHECK (
    ("source" = 'recurrence' AND "rule_id" IS NOT NULL
      AND "rule_version" >= 1 AND "scheduled_on" IS NOT NULL
      AND "forecast_event_id" IS NULL)
    OR ("source" = 'event' AND "forecast_event_id" IS NOT NULL
      AND "rule_id" IS NULL AND "rule_version" IS NULL
      AND "scheduled_on" IS NULL)
  ),
  CONSTRAINT "forecast_occurrence_resolutions_state_check"
    CHECK ("state" IN ('confirmed', 'discarded', 'rescheduled')),
  -- Only a confirmation links a transaction, and it always does.
  CONSTRAINT "forecast_occurrence_resolutions_transaction_check"
    CHECK (("state" = 'confirmed') = ("transaction_id" IS NOT NULL)),
  CONSTRAINT "forecast_occurrence_resolutions_rescheduled_check"
    CHECK (("state" = 'rescheduled') = ("rescheduled_on" IS NOT NULL)),
  CONSTRAINT "forecast_occurrence_resolutions_snapshot_check"
    CHECK (jsonb_typeof("projected_snapshot") = 'object'),
  CONSTRAINT "forecast_occurrence_resolutions_version_check"
    CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "forecast_occurrence_resolutions_id_owner_id_key"
  ON "forecast_occurrence_resolutions"("id", "owner_id");
-- One active resolution per rule date, across versions (INV-021).
CREATE UNIQUE INDEX "forecast_occurrence_resolutions_active_rule_key"
  ON "forecast_occurrence_resolutions"
    ("owner_id", "rule_id", "scheduled_on")
  WHERE "undone_at" IS NULL AND "source" = 'recurrence';
-- One active resolution per future event.
CREATE UNIQUE INDEX "forecast_occurrence_resolutions_active_event_key"
  ON "forecast_occurrence_resolutions"("forecast_event_id")
  WHERE "undone_at" IS NULL AND "source" = 'event';
-- A transaction declares at most one occurrence, active or undone.
CREATE UNIQUE INDEX "forecast_occurrence_resolutions_transaction_id_key"
  ON "forecast_occurrence_resolutions"("transaction_id");
CREATE UNIQUE INDEX "forecast_occurrence_resolutions_transaction_id_owner_id_key"
  ON "forecast_occurrence_resolutions"("transaction_id", "owner_id");
CREATE INDEX "forecast_occurrence_resolutions_owner_id_scheduled_on_idx"
  ON "forecast_occurrence_resolutions"("owner_id", "scheduled_on");
CREATE INDEX "forecast_occurrence_resolutions_owner_id_event_idx"
  ON "forecast_occurrence_resolutions"("owner_id", "forecast_event_id");
