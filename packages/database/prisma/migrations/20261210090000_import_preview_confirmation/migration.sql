-- US-074 / ADR-051: editable preview and confirmation. A staged row can be
-- excluded from the confirmation; an edited row keeps the original staged
-- values and holds the effective ones in the edited_* columns. Editing the
-- staging never touches transactions or balances (INV-030). The confirmation
-- records when the batch became confirmed and audits it as an import batch.

ALTER TYPE "financial_audit_resource_type" ADD VALUE 'import-batch';

ALTER TABLE "import_batches"
  ADD COLUMN "confirmed_at" TIMESTAMPTZ(6);

ALTER TABLE "import_batches"
  ADD CONSTRAINT "import_batches_confirmed_check"
    CHECK (("status" = 'confirmed') = ("confirmed_at" IS NOT NULL));

ALTER TABLE "import_staged_rows"
  ADD COLUMN "excluded" BOOLEAN NOT NULL DEFAULT false;
