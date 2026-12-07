-- US-068 / ADR-048: per-owner fixed-window counter for the global search.
-- One row per owner; the term and the results are never stored.
CREATE TABLE search_rate_limits (
  owner_id UUID PRIMARY KEY,
  window_started_at TIMESTAMPTZ NOT NULL,
  requests INTEGER NOT NULL CHECK (requests > 0),
  updated_at TIMESTAMPTZ NOT NULL
);
