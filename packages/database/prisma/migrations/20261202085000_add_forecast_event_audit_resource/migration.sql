-- US-061 / ADR-045: audit resource for future events. Kept in its own
-- migration so the new enum value is committed before any use.
ALTER TYPE "financial_audit_resource_type" ADD VALUE 'forecast-event';
