-- US-075 / ADR-051: assisted duplicate detection. A staged row may carry a
-- duplicate suspicion (rule evidence with a snapshot of the compared record)
-- and the holder's explicit decision, with its author, instant and optional
-- reason. A suspicion is never resolved automatically (RN-039, INV-031), and
-- deciding never touches transactions or balances (INV-030).

ALTER TABLE "import_staged_rows"
  ADD COLUMN "duplicate_decided_by" UUID,
  ADD COLUMN "duplicate_decided_at" TIMESTAMPTZ(6),
  ADD COLUMN "duplicate_decision_reason" VARCHAR(200);

ALTER TABLE "import_staged_rows"
  ADD CONSTRAINT "import_staged_rows_duplicate_status_check"
    CHECK ("duplicate_status" IS NULL
      OR "duplicate_status" IN ('exact', 'suspected')),
  ADD CONSTRAINT "import_staged_rows_duplicate_evidence_check"
    CHECK (("duplicate_status" IS NULL) = ("duplicate_evidence" IS NULL)),
  ADD CONSTRAINT "import_staged_rows_duplicate_decision_check"
    CHECK ("duplicate_decision" IS NULL OR (
      "duplicate_decision" IN ('keep_existing', 'import_new', 'keep_both')
      AND "duplicate_status" IS NOT NULL)),
  ADD CONSTRAINT "import_staged_rows_duplicate_decided_check"
    CHECK (("duplicate_decision" IS NULL) = ("duplicate_decided_by" IS NULL)
      AND ("duplicate_decision" IS NULL) = ("duplicate_decided_at" IS NULL)),
  ADD CONSTRAINT "import_staged_rows_duplicate_reason_check"
    CHECK ("duplicate_decision_reason" IS NULL
      OR "duplicate_decision" IS NOT NULL);

-- Candidate lookup by external identifier, always inside one owner and
-- account.
CREATE INDEX "transactions_owner_account_external_id_idx"
  ON "transactions"("owner_id", "account_id", "external_id")
  WHERE "external_id" IS NOT NULL;
