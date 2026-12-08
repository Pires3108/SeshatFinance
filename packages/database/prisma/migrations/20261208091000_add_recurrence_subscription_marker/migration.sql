-- US-069 / ADR-049: a recurrence version may mark its series as a
-- subscription. Versions are append-only, so the marker changes only through
-- a new version from a date on, like the other terms (ADR-045).
ALTER TABLE "recurrence_rule_versions"
  ADD COLUMN "is_subscription" BOOLEAN NOT NULL DEFAULT false;

-- Backfill: a realization keeps the marker of the version it confirmed.
-- Every version created before this migration is unmarked, so this only
-- documents the rule and is a no-op on existing data.
UPDATE "transactions" AS t
SET "is_subscription" = true
FROM "forecast_occurrence_resolutions" AS r
JOIN "recurrence_rule_versions" AS v
  ON v."rule_id" = r."rule_id"
  AND v."rule_version" = r."rule_version"
  AND v."owner_id" = r."owner_id"
WHERE r."transaction_id" = t."id"
  AND r."owner_id" = t."owner_id"
  AND r."source" = 'recurrence'
  AND v."is_subscription" = true
  AND t."is_subscription" = false;
