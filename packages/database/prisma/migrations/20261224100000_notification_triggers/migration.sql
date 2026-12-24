-- US-087 (ADR-054, ADR-068): the hourly evaluation of the triggers.
-- Users that exist now, by notification type. What already holds for them at
-- the first complete evaluation of a type is recorded without a notice, and
-- then the row is removed. After too many failed runs it is removed anyway.
CREATE TABLE "notification_launch_owners" (
  "owner_id" UUID NOT NULL,
  "type" TEXT NOT NULL,
  "failed_runs" SMALLINT NOT NULL DEFAULT 0,

  CONSTRAINT "notification_launch_owners_pkey" PRIMARY KEY ("owner_id", "type"),
  CONSTRAINT "notification_launch_owners_type_check"
  CHECK ("type" IN ('negative_balance', 'card_invoice', 'obligation', 'goal')),
  CONSTRAINT "notification_launch_owners_failed_runs_check"
  CHECK ("failed_runs" >= 0)
);

INSERT INTO "notification_launch_owners" ("owner_id", "type")
SELECT "id", "type"
FROM "user_profiles"
CROSS JOIN (
  VALUES ('negative_balance'), ('card_invoice'), ('obligation'), ('goal')
) AS "types" ("type");

-- Open marks of one user, in pages.
CREATE INDEX "notification_marks_open_idx"
  ON "notification_marks" ("owner_id", "id")
  WHERE "condition_ended_at" IS NULL;
