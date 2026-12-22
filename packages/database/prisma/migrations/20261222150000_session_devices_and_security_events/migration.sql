-- US-091 (ADR-065): summarized session device and the access audit trail.
ALTER TABLE "user_sessions"
  ADD COLUMN "browser" VARCHAR(32),
  ADD COLUMN "operating_system" VARCHAR(32),
  ADD CONSTRAINT "user_sessions_browser_check"
  CHECK ("browser" IN (
    'chrome', 'edge', 'firefox', 'opera', 'safari', 'samsung_internet'
  )),
  ADD CONSTRAINT "user_sessions_operating_system_check"
  CHECK ("operating_system" IN (
    'android', 'chrome_os', 'ios', 'linux', 'macos', 'windows'
  ));

-- No foreign key to user_sessions: the trail outlives a purged session.
CREATE TABLE "security_events" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "action" VARCHAR(40) NOT NULL,
  "session_id" UUID,
  "result" VARCHAR(16) NOT NULL,
  "occurred_at" TIMESTAMPTZ(6) NOT NULL,
  "correlation_id" UUID,

  CONSTRAINT "security_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "security_events_action_check" CHECK ("action" IN (
    'login',
    'logout',
    'session_revoked',
    'other_sessions_revoked',
    'all_sessions_revoked',
    'recovery_sessions_revoked'
  )),
  CONSTRAINT "security_events_result_check"
  CHECK ("result" IN ('succeeded', 'failed'))
);

CREATE INDEX "security_events_user_id_occurred_at_id_idx"
  ON "security_events"("user_id", "occurred_at", "id");

CREATE FUNCTION "reject_security_event_update"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'security events are append-only'
    USING ERRCODE = '55000';
END;
$$;

-- DELETE stays possible for the 12-month retention purge (RNF-058, US-101).
CREATE TRIGGER "security_events_reject_update"
BEFORE UPDATE ON "security_events"
FOR EACH ROW
EXECUTE FUNCTION "reject_security_event_update"();
