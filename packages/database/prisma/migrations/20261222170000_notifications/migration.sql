-- US-086 (ADR-054, ADR-067): internal notifications and their preferences.
-- No column holds text, amounts or a copy of the source record.
CREATE TABLE "notification_marks" (
  "id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "type" VARCHAR(32) NOT NULL,
  "trigger" VARCHAR(32) NOT NULL,
  "source_type" VARCHAR(32) NOT NULL,
  "source_id" VARCHAR(47) NOT NULL,
  "reference_date" DATE NOT NULL,
  "state" VARCHAR(16) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "condition_ended_at" TIMESTAMPTZ(6),

  CONSTRAINT "notification_marks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_marks_state_check"
  CHECK ("state" IN ('pending', 'delivered', 'suppressed')),
  CONSTRAINT "notification_marks_trigger_check"
  CHECK (("type", "trigger", "source_type") IN (
    ('negative_balance', 'balance_negative', 'account'),
    ('card_invoice', 'invoice_closing_soon', 'card_invoice'),
    ('card_invoice', 'invoice_due_soon', 'card_invoice'),
    ('obligation', 'obligation_due_soon', 'recurrence_occurrence'),
    ('obligation', 'obligation_due_soon', 'forecast_event'),
    ('obligation', 'obligation_overdue', 'recurrence_occurrence'),
    ('obligation', 'obligation_overdue', 'forecast_event'),
    ('goal', 'goal_deadline_soon', 'goal')
  )),
  -- An identifier, plus a date where the date is part of the identity.
  CONSTRAINT "notification_marks_source_id_check"
  CHECK (
    "source_id" ~ (
      '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
      || CASE
        WHEN "source_type" IN ('card_invoice', 'recurrence_occurrence')
        THEN '\.[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        ELSE '$'
      END
    )
  )
);

CREATE UNIQUE INDEX "notification_marks_event_key"
  ON "notification_marks" (
    "owner_id", "type", "trigger", "source_type", "source_id", "reference_date"
  );

-- One notice per negative balance episode, on whatever dates it is checked.
CREATE UNIQUE INDEX "notification_marks_open_episode_key"
  ON "notification_marks" ("owner_id", "source_id")
  WHERE "trigger" = 'balance_negative' AND "condition_ended_at" IS NULL;

CREATE UNIQUE INDEX "notification_marks_id_owner_id_key"
  ON "notification_marks" ("id", "owner_id");

CREATE INDEX "notification_marks_pending_idx"
  ON "notification_marks" ("created_at", "id")
  WHERE "state" = 'pending';

CREATE TABLE "notifications" (
  "id" UUID NOT NULL,
  "mark_id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "type" VARCHAR(32) NOT NULL,
  "trigger" VARCHAR(32) NOT NULL,
  "source_type" VARCHAR(32) NOT NULL,
  "source_id" VARCHAR(47) NOT NULL,
  "reference_date" DATE NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "read_at" TIMESTAMPTZ(6),

  CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notifications_mark_id_owner_id_fkey"
  FOREIGN KEY ("mark_id", "owner_id")
  REFERENCES "notification_marks" ("id", "owner_id")
  ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "notifications_mark_id_owner_id_key"
  ON "notifications" ("mark_id", "owner_id");

CREATE INDEX "notifications_owner_id_created_at_id_idx"
  ON "notifications" ("owner_id", "created_at", "id");

CREATE INDEX "notifications_created_at_id_idx"
  ON "notifications" ("created_at", "id");

CREATE INDEX "notifications_unread_idx"
  ON "notifications" ("owner_id", "created_at", "id")
  WHERE "read_at" IS NULL;

CREATE TABLE "notification_preferences" (
  "owner_id" UUID NOT NULL,
  "negative_balance" BOOLEAN NOT NULL,
  "card_invoice" BOOLEAN NOT NULL,
  "obligation" BOOLEAN NOT NULL,
  "goal" BOOLEAN NOT NULL,
  "version" INTEGER NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("owner_id"),
  -- Version 1 is the default, which has no row.
  CONSTRAINT "notification_preferences_version_check" CHECK ("version" > 1)
);

CREATE TABLE "notification_preference_changes" (
  "id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "type" VARCHAR(32) NOT NULL,
  "enabled" BOOLEAN NOT NULL,
  "changed_at" TIMESTAMPTZ(6) NOT NULL,

  CONSTRAINT "notification_preference_changes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_preference_changes_type_check"
  CHECK ("type" IN ('negative_balance', 'card_invoice', 'obligation', 'goal'))
);

CREATE INDEX "notification_preference_changes_owner_id_changed_at_idx"
  ON "notification_preference_changes" ("owner_id", "changed_at");

CREATE FUNCTION "reject_notification_preference_change_update"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'notification preference changes are append-only'
    USING ERRCODE = '55000';
END;
$$;

-- DELETE stays possible for retention and account elimination (US-101).
CREATE TRIGGER "notification_preference_changes_reject_update"
BEFORE UPDATE ON "notification_preference_changes"
FOR EACH ROW
EXECUTE FUNCTION "reject_notification_preference_change_update"();
