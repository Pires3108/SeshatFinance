-- US-079 / ADR-057: the bank template found in an imported file, as codes and
-- row numbers. Never the text that identified it.

ALTER TABLE "import_batches"
  ADD COLUMN "bank_template" JSONB,
  ADD CONSTRAINT "import_batches_bank_template_check"
    CHECK ("bank_template" IS NULL
      OR ("format" IN ('ofx', 'csv', 'pdf')
        AND jsonb_typeof("bank_template") = 'object'));
