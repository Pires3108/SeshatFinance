-- US-073 / ADR-051: a tabular batch keeps the column mapping it was staged
-- with, and the template it came from, for traceability (RF-076, RF-079).
-- The mapping holds column positions and conventions only, never values.
-- No foreign key: a template may be deleted later; the snapshot remains.

ALTER TABLE "import_batches"
  ADD COLUMN "mapping" JSONB,
  ADD COLUMN "mapping_template_id" UUID;

ALTER TABLE "import_batches"
  ADD CONSTRAINT "import_batches_mapping_check"
    CHECK ("mapping" IS NULL OR jsonb_typeof("mapping") = 'object'),
  ADD CONSTRAINT "import_batches_mapping_template_check"
    CHECK ("mapping_template_id" IS NULL OR "mapping" IS NOT NULL);
