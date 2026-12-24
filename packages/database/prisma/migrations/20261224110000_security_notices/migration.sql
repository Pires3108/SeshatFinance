-- US-087 (ADR-054, ADR-067): notices of access changes. Their source is the
-- identifier of the event; no preference or launch row exists for them.
ALTER TABLE "notification_marks"
  DROP CONSTRAINT "notification_marks_trigger_check",
  ADD CONSTRAINT "notification_marks_trigger_check"
  CHECK (("type", "trigger", "source_type") IN (
    ('negative_balance', 'balance_negative', 'account'),
    ('card_invoice', 'invoice_closing_soon', 'card_invoice'),
    ('card_invoice', 'invoice_due_soon', 'card_invoice'),
    ('obligation', 'obligation_due_soon', 'recurrence_occurrence'),
    ('obligation', 'obligation_due_soon', 'forecast_event'),
    ('obligation', 'obligation_overdue', 'recurrence_occurrence'),
    ('obligation', 'obligation_overdue', 'forecast_event'),
    ('goal', 'goal_deadline_soon', 'goal'),
    ('security', 'password_changed', 'security_event'),
    ('security', 'all_sessions_revoked', 'security_event')
  ));
