-- US-061 / ADR-045: explicit future events declared by the holder. An event
-- is a hypothesis: registering, editing or rescheduling it never creates a
-- transaction nor changes a balance (INV-020). The due date is a civil date,
-- optionally with the exact instant, or absent (undated). The IANA zone is
-- copied from the profile at registration and decides the due instant.

CREATE TABLE "forecast_events" (
  "id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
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
  "due_on" DATE,
  "due_at" TIMESTAMPTZ(6),
  "time_zone" VARCHAR(64) NOT NULL,
  "lifecycle" VARCHAR(16) NOT NULL,
  "archived_at" TIMESTAMPTZ(6),
  "trashed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  "version" INTEGER NOT NULL,
  CONSTRAINT "forecast_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "forecast_events_account_fkey"
    FOREIGN KEY ("account_id", "owner_id")
    REFERENCES "accounts"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "forecast_events_category_fkey"
    FOREIGN KEY ("category_id", "owner_id")
    REFERENCES "categories"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "forecast_events_subcategory_fkey"
    FOREIGN KEY ("subcategory_id", "owner_id")
    REFERENCES "categories"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "forecast_events_cost_center_fkey"
    FOREIGN KEY ("cost_center_id", "owner_id")
    REFERENCES "cost_centers"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "forecast_events_counterparty_fkey"
    FOREIGN KEY ("counterparty_id", "owner_id")
    REFERENCES "counterparties"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "forecast_events_kind_check"
    CHECK ("kind" IN ('income', 'expense')),
  CONSTRAINT "forecast_events_amount_check" CHECK ("amount_minor_units" > 0),
  CONSTRAINT "forecast_events_currency_scale_check"
    CHECK ("currency_minor_unit_scale" BETWEEN 0 AND 18),
  CONSTRAINT "forecast_events_description_check"
    CHECK (length(btrim("description")) > 0),
  CONSTRAINT "forecast_events_subcategory_check"
    CHECK ("subcategory_id" IS NULL OR "category_id" IS NOT NULL),
  -- A registered counterparty or a free-text name, never both.
  CONSTRAINT "forecast_events_counterparty_check"
    CHECK ("counterparty_id" IS NULL OR "counterparty_name" IS NULL),
  -- An instant needs its civil date, and falls on it in the event zone.
  CONSTRAINT "forecast_events_due_check" CHECK (
    "due_at" IS NULL
    OR ("due_on" IS NOT NULL
      AND ("due_at" AT TIME ZONE "time_zone")::date = "due_on")
  ),
  CONSTRAINT "forecast_events_time_zone_check"
    CHECK (length(btrim("time_zone")) > 0 AND "time_zone" !~ '^[+-]'),
  CONSTRAINT "forecast_events_lifecycle_check" CHECK (
    ("lifecycle" = 'active' AND "archived_at" IS NULL AND "trashed_at" IS NULL)
    OR ("lifecycle" = 'archived' AND "archived_at" IS NOT NULL
      AND "trashed_at" IS NULL)
    OR ("lifecycle" = 'trashed' AND "trashed_at" IS NOT NULL)
  ),
  CONSTRAINT "forecast_events_version_check" CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "forecast_events_id_owner_id_key"
  ON "forecast_events"("id", "owner_id");
CREATE INDEX "forecast_events_owner_id_lifecycle_due_on_idx"
  ON "forecast_events"("owner_id", "lifecycle", "due_on");
