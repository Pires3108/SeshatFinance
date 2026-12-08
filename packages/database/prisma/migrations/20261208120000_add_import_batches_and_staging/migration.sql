-- US-071 / ADR-051: structured import batches and normalized staging. The
-- uploaded file is read only in memory and never stored (RF-079, RN-044);
-- content_sha256 exists only for idempotency. Staging never writes
-- transactions or balances before confirmation (RN-038, INV-030).

CREATE TABLE "import_batches" (
  "id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "account_id" UUID NOT NULL,
  "file_name" VARCHAR(120) NOT NULL,
  "format" VARCHAR(8) NOT NULL,
  "status" VARCHAR(16) NOT NULL,
  "failure_code" VARCHAR(32),
  "currency_code" CHAR(3) NOT NULL,
  "currency_minor_unit_scale" SMALLINT NOT NULL,
  "content_sha256" CHAR(64) NOT NULL,
  "total_rows" INTEGER NOT NULL,
  "valid_rows" INTEGER NOT NULL,
  "invalid_rows" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  "discarded_at" TIMESTAMPTZ(6),
  "version" INTEGER NOT NULL,
  CONSTRAINT "import_batches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_batches_file_name_check"
    CHECK (length(btrim("file_name")) > 0),
  CONSTRAINT "import_batches_format_check"
    CHECK ("format" IN ('ofx', 'csv', 'json', 'xlsx')),
  CONSTRAINT "import_batches_status_check"
    CHECK ("status" IN ('received', 'validating', 'preview', 'confirmed', 'failed', 'discarded')),
  CONSTRAINT "import_batches_failure_check"
    CHECK (("status" = 'failed') = ("failure_code" IS NOT NULL)),
  CONSTRAINT "import_batches_discarded_check"
    CHECK (("status" = 'discarded') = ("discarded_at" IS NOT NULL)),
  CONSTRAINT "import_batches_currency_scale_check"
    CHECK ("currency_minor_unit_scale" BETWEEN 0 AND 18),
  CONSTRAINT "import_batches_sha256_check"
    CHECK ("content_sha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "import_batches_totals_check"
    CHECK ("valid_rows" >= 0 AND "invalid_rows" >= 0
      AND "total_rows" = "valid_rows" + "invalid_rows"
      AND "total_rows" <= 10000),
  CONSTRAINT "import_batches_version_check" CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "import_batches_id_owner_id_key"
  ON "import_batches"("id", "owner_id");
CREATE INDEX "import_batches_owner_id_created_at_idx"
  ON "import_batches"("owner_id", "created_at");
CREATE INDEX "import_batches_status_updated_at_idx"
  ON "import_batches"("status", "updated_at");

ALTER TABLE "import_batches"
  ADD CONSTRAINT "import_batches_account_id_owner_id_fkey"
  FOREIGN KEY ("account_id", "owner_id")
  REFERENCES "accounts"("id", "owner_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "import_staged_rows" (
  "id" UUID NOT NULL,
  "batch_id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "row_number" INTEGER NOT NULL,
  "occurred_on" DATE,
  "kind" VARCHAR(8),
  "amount_minor_units" DECIMAL(1000,0),
  "description" VARCHAR(500),
  "external_id" VARCHAR(200),
  "counterparty_name" VARCHAR(200),
  "validation_errors" JSONB NOT NULL DEFAULT '[]',
  "edited_occurred_on" DATE,
  "edited_kind" VARCHAR(8),
  "edited_amount_minor_units" DECIMAL(1000,0),
  "edited_description" VARCHAR(500),
  "edited_counterparty_name" VARCHAR(200),
  "edited_at" TIMESTAMPTZ(6),
  "duplicate_status" VARCHAR(16),
  "duplicate_candidate_transaction_id" UUID,
  "duplicate_evidence" JSONB,
  "duplicate_decision" VARCHAR(16),
  CONSTRAINT "import_staged_rows_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_staged_rows_row_number_check"
    CHECK ("row_number" BETWEEN 1 AND 10000),
  CONSTRAINT "import_staged_rows_kind_check"
    CHECK ("kind" IS NULL OR "kind" IN ('income', 'expense')),
  CONSTRAINT "import_staged_rows_edited_kind_check"
    CHECK ("edited_kind" IS NULL OR "edited_kind" IN ('income', 'expense')),
  CONSTRAINT "import_staged_rows_amount_check"
    CHECK ("amount_minor_units" IS NULL OR "amount_minor_units" > 0),
  CONSTRAINT "import_staged_rows_edited_amount_check"
    CHECK ("edited_amount_minor_units" IS NULL OR "edited_amount_minor_units" > 0),
  CONSTRAINT "import_staged_rows_errors_check"
    CHECK (jsonb_typeof("validation_errors") = 'array')
);

CREATE UNIQUE INDEX "import_staged_rows_batch_id_row_number_key"
  ON "import_staged_rows"("batch_id", "row_number");

ALTER TABLE "import_staged_rows"
  ADD CONSTRAINT "import_staged_rows_batch_id_owner_id_fkey"
  FOREIGN KEY ("batch_id", "owner_id")
  REFERENCES "import_batches"("id", "owner_id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "import_mapping_templates" (
  "id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "format" VARCHAR(8) NOT NULL,
  "column_map" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  "version" INTEGER NOT NULL,
  CONSTRAINT "import_mapping_templates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "import_mapping_templates_name_check"
    CHECK (length(btrim("name")) > 0),
  CONSTRAINT "import_mapping_templates_format_check"
    CHECK ("format" IN ('ofx', 'csv', 'json', 'xlsx')),
  CONSTRAINT "import_mapping_templates_column_map_check"
    CHECK (jsonb_typeof("column_map") = 'object'),
  CONSTRAINT "import_mapping_templates_version_check" CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "import_mapping_templates_owner_id_name_key"
  ON "import_mapping_templates"("owner_id", "name");

-- INV-032: an imported transaction keeps its batch forever.
ALTER TABLE "transactions"
  ADD COLUMN "import_batch_id" UUID,
  ADD COLUMN "external_id" VARCHAR(200);

ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_import_batch_id_owner_id_fkey"
  FOREIGN KEY ("import_batch_id", "owner_id")
  REFERENCES "import_batches"("id", "owner_id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "transactions_import_batch_id_idx"
  ON "transactions"("import_batch_id")
  WHERE "import_batch_id" IS NOT NULL;
