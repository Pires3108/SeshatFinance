-- US-063 / ADR-045: a reschedule replaced by a later resolution of the same
-- occurrence (a confirmation, a discard or another reschedule) keeps the id
-- of its replacement. Undoing the replacement reactivates the reschedule in
-- the same transaction, so the occurrence goes back to its rescheduled date
-- instead of losing the holder's decision. Nothing here touches a balance.

ALTER TABLE "forecast_occurrence_resolutions"
  ADD COLUMN "replaced_by_id" UUID;

ALTER TABLE "forecast_occurrence_resolutions"
  ADD CONSTRAINT "forecast_occurrence_resolutions_replaced_by_fkey"
    FOREIGN KEY ("replaced_by_id", "owner_id")
    REFERENCES "forecast_occurrence_resolutions"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  -- Only an undone reschedule is replaced.
  ADD CONSTRAINT "forecast_occurrence_resolutions_replaced_by_check"
    CHECK ("replaced_by_id" IS NULL
      OR ("state" = 'rescheduled' AND "undone_at" IS NOT NULL));

-- A resolution replaces at most one reschedule.
CREATE UNIQUE INDEX "forecast_occurrence_resolutions_replaced_by_id_key"
  ON "forecast_occurrence_resolutions"("replaced_by_id");
CREATE UNIQUE INDEX "forecast_occurrence_resolutions_replaced_by_id_owner_id_key"
  ON "forecast_occurrence_resolutions"("replaced_by_id", "owner_id");
