-- US-080 / ADR-055: reversal of a confirmed import batch. The batch, its
-- confirmation instant, its staging and the link of every entry are kept
-- (INV-032). The entries reach the terminal elimination of RII-026 in the
-- same transaction (INV-033), so no reader needs a new rule.

-- Prisma sends the statements one by one, so the transaction is explicit.
-- Rather than queue every financial write behind a long one, the script gives
-- up after 5 s and leaves nothing applied; ADR-055 has the recovery step.
BEGIN;
SET LOCAL lock_timeout = '5s';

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

-- ADR-036 / ADR-055: the audit chain keeps its sequence, hashes and lock, but
-- the head advances once per statement. Advancing it per row left one dead
-- version per event for every later row to walk, so the time an owner's
-- other writes waited grew with the square of the batch.
CREATE OR REPLACE FUNCTION "link_financial_audit_event"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  head_sequence BIGINT;
  head_hash CHAR(64);
  previous RECORD;
BEGIN
  INSERT INTO "financial_audit_chain_heads"
    VALUES (NEW."owner_id", 0, repeat('0', 64))
    ON CONFLICT ("owner_id") DO NOTHING;
  SELECT "last_sequence", "last_hash" INTO head_sequence, head_hash
    FROM "financial_audit_chain_heads"
    WHERE "owner_id" = NEW."owner_id"
    FOR UPDATE;
  -- Only rows of this same statement can be past the locked head.
  SELECT "owner_sequence", "hash" INTO previous
    FROM "financial_audit_events"
    WHERE "owner_id" = NEW."owner_id" AND "owner_sequence" > head_sequence
    ORDER BY "owner_sequence" DESC
    LIMIT 1;
  IF FOUND THEN
    head_sequence := previous."owner_sequence";
    head_hash := previous."hash";
  END IF;
  NEW."owner_sequence" := head_sequence + 1;
  NEW."previous_hash" := head_hash;
  NEW."hash" := "financial_audit_event_hash"(
    NEW."owner_sequence", NEW."previous_hash", NEW."id", NEW."owner_id",
    NEW."actor_id", NEW."action"::text, NEW."resource_type"::text,
    NEW."resource_id", NEW."occurred_at", NEW."result", NEW."error_code",
    NEW."correlation_id"
  );
  RETURN NEW;
END;
$$;

CREATE FUNCTION "advance_financial_audit_chain_head"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE "financial_audit_chain_heads" AS head
    SET "last_sequence" = latest."owner_sequence", "last_hash" = latest."hash"
    FROM (
      SELECT DISTINCT ON ("owner_id") "owner_id", "owner_sequence", "hash"
      FROM "inserted_events"
      ORDER BY "owner_id", "owner_sequence" DESC
    ) AS latest
    WHERE head."owner_id" = latest."owner_id";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "financial_audit_events_advance_chain_head"
AFTER INSERT ON "financial_audit_events"
REFERENCING NEW TABLE AS "inserted_events"
FOR EACH STATEMENT
EXECUTE FUNCTION "advance_financial_audit_chain_head"();

COMMIT;
