-- US-059 / ADR-045: recurrence rules and their append-only versions. A rule
-- only describes expected events: occurrences are computed on read by the
-- domain, nothing is materialized, and no transaction or balance changes
-- (INV-020). Editing, pausing or resuming from a date appends version v+1.

CREATE TABLE "recurrence_rules" (
  "id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "start_on" DATE NOT NULL,
  "time_zone" VARCHAR(64) NOT NULL,
  "lifecycle" VARCHAR(16) NOT NULL,
  "ended_on" DATE,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  "version" INTEGER NOT NULL,
  CONSTRAINT "recurrence_rules_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "recurrence_rules_lifecycle_check"
    CHECK ("lifecycle" IN ('active', 'ended', 'trashed')),
  CONSTRAINT "recurrence_rules_ended_check" CHECK (
    ("lifecycle" = 'active' AND "ended_on" IS NULL)
    OR ("lifecycle" = 'ended' AND "ended_on" IS NOT NULL)
    OR "lifecycle" = 'trashed'
  ),
  CONSTRAINT "recurrence_rules_time_zone_check"
    CHECK (length(btrim("time_zone")) > 0 AND "time_zone" !~ '^[+-]'),
  CONSTRAINT "recurrence_rules_version_check" CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "recurrence_rules_id_owner_id_key"
  ON "recurrence_rules"("id", "owner_id");
CREATE INDEX "recurrence_rules_owner_id_created_at_idx"
  ON "recurrence_rules"("owner_id", "created_at");

CREATE TABLE "recurrence_rule_versions" (
  "rule_id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "rule_version" INTEGER NOT NULL,
  "effective_from" DATE NOT NULL,
  "status" VARCHAR(16) NOT NULL,
  "kind" VARCHAR(16) NOT NULL,
  "amount_minor_units" DECIMAL(1000,0) NOT NULL,
  "currency_code" CHAR(3) NOT NULL,
  "currency_minor_unit_scale" SMALLINT NOT NULL,
  "description" VARCHAR(255) NOT NULL,
  "account_id" UUID,
  "category_id" UUID,
  "subcategory_id" UUID,
  "cost_center_id" UUID,
  "counterparty_id" UUID,
  "counterparty_name" VARCHAR(120),
  "mandatory" BOOLEAN NOT NULL,
  "frequency" VARCHAR(16) NOT NULL,
  "interval_count" INTEGER NOT NULL,
  "custom_unit" VARCHAR(8),
  "end_on" DATE,
  "occurrence_count" INTEGER,
  "missing_day_policy" VARCHAR(16) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "recurrence_rule_versions_pkey" PRIMARY KEY ("rule_id", "rule_version"),
  CONSTRAINT "recurrence_rule_versions_rule_fkey"
    FOREIGN KEY ("rule_id", "owner_id")
    REFERENCES "recurrence_rules"("id", "owner_id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "recurrence_rule_versions_account_fkey"
    FOREIGN KEY ("account_id", "owner_id")
    REFERENCES "accounts"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "recurrence_rule_versions_category_fkey"
    FOREIGN KEY ("category_id", "owner_id")
    REFERENCES "categories"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "recurrence_rule_versions_subcategory_fkey"
    FOREIGN KEY ("subcategory_id", "owner_id")
    REFERENCES "categories"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "recurrence_rule_versions_cost_center_fkey"
    FOREIGN KEY ("cost_center_id", "owner_id")
    REFERENCES "cost_centers"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "recurrence_rule_versions_counterparty_fkey"
    FOREIGN KEY ("counterparty_id", "owner_id")
    REFERENCES "counterparties"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "recurrence_rule_versions_counterparty_check"
    CHECK ("counterparty_id" IS NULL OR "counterparty_name" IS NULL),
  CONSTRAINT "recurrence_rule_versions_number_check" CHECK ("rule_version" >= 1),
  CONSTRAINT "recurrence_rule_versions_status_check"
    CHECK ("status" IN ('active', 'paused')),
  CONSTRAINT "recurrence_rule_versions_kind_check"
    CHECK ("kind" IN ('income', 'expense')),
  CONSTRAINT "recurrence_rule_versions_amount_check"
    CHECK ("amount_minor_units" > 0),
  CONSTRAINT "recurrence_rule_versions_currency_scale_check"
    CHECK ("currency_minor_unit_scale" BETWEEN 0 AND 18),
  CONSTRAINT "recurrence_rule_versions_description_check"
    CHECK (length(btrim("description")) > 0),
  CONSTRAINT "recurrence_rule_versions_subcategory_check"
    CHECK ("subcategory_id" IS NULL OR "category_id" IS NOT NULL),
  CONSTRAINT "recurrence_rule_versions_frequency_check" CHECK (
    "frequency" IN ('daily', 'weekly', 'biweekly', 'monthly', 'yearly', 'custom')
  ),
  -- Personalizada = "a cada N dias, semanas, meses ou anos", N >= 1.
  CONSTRAINT "recurrence_rule_versions_interval_check" CHECK (
    ("frequency" = 'custom'
      AND "custom_unit" IN ('day', 'week', 'month', 'year')
      AND "interval_count" BETWEEN 1 AND 999)
    OR ("frequency" <> 'custom' AND "custom_unit" IS NULL AND "interval_count" = 1)
  ),
  -- At most one limit: an inclusive end date or an occurrence count >= 1.
  CONSTRAINT "recurrence_rule_versions_limit_check" CHECK (
    ("end_on" IS NULL OR "occurrence_count" IS NULL)
    AND ("occurrence_count" IS NULL OR "occurrence_count" BETWEEN 1 AND 9999)
  ),
  CONSTRAINT "recurrence_rule_versions_missing_day_check"
    CHECK ("missing_day_policy" IN ('last-valid-day', 'skip'))
);

CREATE INDEX "recurrence_rule_versions_owner_id_rule_id_idx"
  ON "recurrence_rule_versions"("owner_id", "rule_id");

-- The start date anchors every version: no version applies before it and no
-- end date precedes it (ADR-045). Versions are append-only (no UPDATE).
CREATE FUNCTION "recurrence_rule_versions_guard"() RETURNS trigger AS $$
DECLARE
  anchor DATE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'recurrence rule versions are append-only'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT "start_on" INTO anchor FROM "recurrence_rules"
    WHERE "id" = NEW."rule_id" AND "owner_id" = NEW."owner_id";
  IF NEW."effective_from" < anchor OR NEW."end_on" < anchor THEN
    RAISE EXCEPTION 'recurrence rule version precedes the start date'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "recurrence_rule_versions_guard_trigger"
  BEFORE INSERT OR UPDATE ON "recurrence_rule_versions"
  FOR EACH ROW EXECUTE FUNCTION "recurrence_rule_versions_guard"();
