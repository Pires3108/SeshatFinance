-- US-085 (ADR-062): asynchronous exports. Requests hold the frozen scope,
-- state and counts, never exported values.
CREATE TABLE "export_requests" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "format" VARCHAR(16) NOT NULL,
    "selection" JSONB NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "failure_code" VARCHAR(32),
    "records_total" INTEGER,
    "records_written" INTEGER NOT NULL,
    "file_id" UUID,
    "size_bytes" BIGINT,
    "requested_at" TIMESTAMPTZ(6) NOT NULL,
    "deadline_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),
    "expires_at" TIMESTAMPTZ(6),

    CONSTRAINT "export_requests_pkey" PRIMARY KEY ("id"),
    -- A code, not a list: a new format needs no migration.
    CONSTRAINT "export_requests_format_check" CHECK ("format" ~ '^[a-z][a-z_]*$'),
    CONSTRAINT "export_requests_selection_check" CHECK (jsonb_typeof("selection") = 'object'),
    CONSTRAINT "export_requests_status_check" CHECK ("status" IN ('queued', 'running', 'done', 'failed', 'expired')),
    CONSTRAINT "export_requests_failure_code_check" CHECK (("status" = 'failed') = ("failure_code" IS NOT NULL) AND "failure_code" ~ '^[a-z][a-z_]*$'),
    CONSTRAINT "export_requests_records_check" CHECK ("records_written" >= 0 AND "records_total" >= 0),
    CONSTRAINT "export_requests_done_check" CHECK ("status" <> 'done' OR ("file_id" IS NOT NULL AND "size_bytes" > 0 AND "records_total" IS NOT NULL AND "completed_at" IS NOT NULL AND "expires_at" IS NOT NULL)),
    -- US-085, INV-035, ADR-062: no file stays available for more than 24 hours.
    CONSTRAINT "export_requests_expiry_check" CHECK ("expires_at" <= "completed_at" + interval '24 hours'),
    CONSTRAINT "export_requests_file_check" CHECK ("file_id" IS NULL OR "status" IN ('running', 'done'))
);

CREATE UNIQUE INDEX "export_requests_file_id_key" ON "export_requests"("file_id");
CREATE INDEX "export_requests_owner_id_requested_at_idx" ON "export_requests"("owner_id", "requested_at");
CREATE INDEX "export_requests_status_expires_at_idx" ON "export_requests"("status", "expires_at");
CREATE INDEX "export_requests_requested_at_idx" ON "export_requests"("requested_at");

-- UNLOGGED: the encrypted content does not go through the WAL. A crash of the
-- database empties the table, and the export then shows as failed.
CREATE UNLOGGED TABLE "export_file_chunks" (
    "file_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "final" BOOLEAN NOT NULL,
    "key_id" VARCHAR(32) NOT NULL,
    "content" BYTEA NOT NULL,

    CONSTRAINT "export_file_chunks_pkey" PRIMARY KEY ("file_id", "position"),
    CONSTRAINT "export_file_chunks_position_check" CHECK ("position" >= 0),
    CONSTRAINT "export_file_chunks_content_check" CHECK (octet_length("content") BETWEEN 29 AND 1048576)
);

-- The content is already compressed and encrypted.
ALTER TABLE "export_file_chunks" ALTER COLUMN "content" SET STORAGE EXTERNAL;
