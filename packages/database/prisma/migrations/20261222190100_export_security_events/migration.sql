-- US-085, INV-041 (ADR-062): the access audit trail (ADR-065) also records
-- exports. Never filters, counts, links or exported values.
ALTER TABLE "security_events"
  ADD COLUMN "export_id" UUID,
  DROP CONSTRAINT "security_events_action_check",
  ADD CONSTRAINT "security_events_action_check" CHECK ("action" IN (
    'login',
    'logout',
    'session_revoked',
    'other_sessions_revoked',
    'all_sessions_revoked',
    'recovery_sessions_revoked',
    'export_requested',
    'export_link_issued',
    'export_downloaded',
    'export_deleted'
  )),
  -- No foreign key: the trail outlives the export.
  ADD CONSTRAINT "security_events_export_check" CHECK (
    ("export_id" IS NOT NULL) = (
      "action" IN ('export_requested', 'export_link_issued', 'export_downloaded', 'export_deleted')
    )
  );
