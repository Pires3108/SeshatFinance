-- US-087 (ADR-054, ADR-068): the hourly evaluation of the triggers.
-- Users that exist now. What already holds for them at their first complete
-- evaluation is recorded without a notice, and then the row is removed.
CREATE TABLE "notification_launch_owners" (
  "owner_id" UUID NOT NULL,

  CONSTRAINT "notification_launch_owners_pkey" PRIMARY KEY ("owner_id")
);

INSERT INTO "notification_launch_owners" ("owner_id")
SELECT "id" FROM "user_profiles";

-- Open marks of one user, in pages.
CREATE INDEX "notification_marks_open_idx"
  ON "notification_marks" ("owner_id", "id")
  WHERE "condition_ended_at" IS NULL;
