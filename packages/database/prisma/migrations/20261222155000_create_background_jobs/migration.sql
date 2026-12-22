-- ADR-053: background job queue and transactional outbox. Payloads, dedupe
-- keys and error codes carry only identifiers and codes, never financial or
-- personal content.
CREATE TABLE "background_jobs" (
    "id" UUID NOT NULL,
    "kind" VARCHAR(64) NOT NULL,
    "owner_id" UUID,
    "payload" JSONB NOT NULL,
    "dedupe_key" VARCHAR(200) NOT NULL,
    "correlation_id" UUID NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "attempts" INTEGER NOT NULL,
    "max_attempts" INTEGER NOT NULL,
    "available_at" TIMESTAMPTZ(6) NOT NULL,
    "expires_at" TIMESTAMPTZ(6),
    "lease_token" UUID,
    "lease_expires_at" TIMESTAMPTZ(6),
    "last_error_code" VARCHAR(64),
    "requeue_count" INTEGER NOT NULL DEFAULT 0,
    "requeued_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "background_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "background_jobs_status_check" CHECK ("status" IN ('pending', 'running', 'succeeded', 'dead')),
    CONSTRAINT "background_jobs_kind_check" CHECK ("kind" ~ '^[a-z]+([.][a-z]+(-[a-z]+)*)+([.]v[1-9][0-9]*)?$'),
    CONSTRAINT "background_jobs_dedupe_key_check" CHECK ("dedupe_key" ~ '^[a-z0-9:-]+$'),
    CONSTRAINT "background_jobs_payload_check" CHECK (jsonb_typeof("payload") = 'object' AND octet_length("payload"::text) <= 2048),
    CONSTRAINT "background_jobs_attempts_check" CHECK ("max_attempts" > 0 AND "attempts" BETWEEN 0 AND "max_attempts"),
    CONSTRAINT "background_jobs_error_code_check" CHECK ("last_error_code" ~ '^[a-z][a-z0-9_]*$'),
    CONSTRAINT "background_jobs_lease_check" CHECK (("status" = 'running') = ("lease_token" IS NOT NULL) AND ("lease_token" IS NULL) = ("lease_expires_at" IS NULL)),
    CONSTRAINT "background_jobs_finished_check" CHECK (("status" IN ('succeeded', 'dead')) = ("finished_at" IS NOT NULL)),
    CONSTRAINT "background_jobs_dead_check" CHECK ("status" <> 'dead' OR "last_error_code" IS NOT NULL)
);

CREATE UNIQUE INDEX "background_jobs_kind_dedupe_key_key" ON "background_jobs"("kind", "dedupe_key");
CREATE INDEX "background_jobs_status_available_at_idx" ON "background_jobs"("status", "available_at");
CREATE INDEX "background_jobs_status_expires_at_idx" ON "background_jobs"("status", "expires_at");
CREATE INDEX "background_jobs_status_lease_expires_at_idx" ON "background_jobs"("status", "lease_expires_at");
CREATE INDEX "background_jobs_status_finished_at_idx" ON "background_jobs"("status", "finished_at");
CREATE INDEX "background_jobs_owner_id_status_idx" ON "background_jobs"("owner_id", "status");
