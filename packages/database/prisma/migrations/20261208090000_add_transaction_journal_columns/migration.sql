-- US-069 / ADR-049: combinable journal filters and keyset pages.
-- `is_subscription` marks a declared realization of a recurrence marked as a
-- subscription (RF-071). It is organizational: it never changes an amount, a
-- balance or a total. The backfill from recurrences lives in the next
-- migration, which depends on the forecast tables.
ALTER TABLE "transactions"
  ADD COLUMN "is_subscription" BOOLEAN NOT NULL DEFAULT false;

-- Owner-wide period scans ordered by instant with a stable id tie-break.
CREATE INDEX "transactions_owner_id_occurred_at_id_idx"
  ON "transactions"("owner_id", "occurred_at", "id");
