-- US-077 / ADR-056: digital PDF statements. The file is read in memory and
-- never stored (ADR-052); the staging keeps only where each row was read and
-- which pages the holder must check, as numbers and codes.

ALTER TABLE "import_batches"
  DROP CONSTRAINT "import_batches_format_check",
  ADD CONSTRAINT "import_batches_format_check"
    CHECK ("format" IN ('ofx', 'csv', 'json', 'xlsx', 'pdf')),
  ADD COLUMN "document" JSONB,
  ADD CONSTRAINT "import_batches_document_check"
    CHECK ("document" IS NULL
      OR ("format" = 'pdf' AND jsonb_typeof("document") = 'object'));

ALTER TABLE "import_staged_rows"
  ADD COLUMN "source_page" INTEGER,
  ADD COLUMN "source_x" INTEGER,
  ADD COLUMN "source_y" INTEGER,
  ADD COLUMN "extraction_confidence" VARCHAR(8),
  ADD CONSTRAINT "import_staged_rows_extraction_check"
    CHECK (
      num_nonnulls("source_page", "source_x", "source_y",
        "extraction_confidence") IN (0, 4)
      AND ("source_page" IS NULL OR ("source_page" >= 1
        AND "source_x" >= 0 AND "source_y" >= 0
        AND "extraction_confidence" IN ('high', 'medium', 'low')))
    );
