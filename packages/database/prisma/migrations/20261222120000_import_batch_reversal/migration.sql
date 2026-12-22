-- US-080 / ADR-055: reversal of a confirmed import batch. The batch, its
-- confirmation instant, its staging and the link of every entry are kept
-- (INV-032). The entries reach the terminal elimination of RII-026 in the
-- same transaction (INV-033), so no reader needs a new rule.

ALTER TABLE "import_batches"
  ADD COLUMN "reversed_at" TIMESTAMPTZ(6);

ALTER TABLE "import_batches"
  DROP CONSTRAINT "import_batches_status_check",
  DROP CONSTRAINT "import_batches_confirmed_check";

ALTER TABLE "import_batches"
  ADD CONSTRAINT "import_batches_status_check"
    CHECK ("status" IN ('received', 'validating', 'preview', 'confirmed', 'reversed', 'failed', 'discarded')),
  ADD CONSTRAINT "import_batches_confirmed_check"
    CHECK (("status" IN ('confirmed', 'reversed')) = ("confirmed_at" IS NOT NULL)),
  ADD CONSTRAINT "import_batches_reversed_check"
    CHECK (("status" = 'reversed') = ("reversed_at" IS NOT NULL));
