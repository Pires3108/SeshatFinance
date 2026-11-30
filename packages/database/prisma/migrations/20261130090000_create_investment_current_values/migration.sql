-- US-056 / ADR-044 (RN-034, RN-074): the current value the holder declares
-- for an investment, with the civil date it refers to. One row per
-- investment, versioned and audited like the account reserve. The effective
-- value is derived at read time from this row and the later events; nothing
-- here touches an account balance.

ALTER TYPE "financial_audit_resource_type" ADD VALUE 'investment-current-value';

CREATE TABLE "investment_current_values" (
  "investment_id" UUID NOT NULL,
  "owner_id" UUID NOT NULL,
  "amount_minor_units" DECIMAL(1000,0) NOT NULL,
  "currency_code" CHAR(3) NOT NULL,
  "currency_minor_unit_scale" SMALLINT NOT NULL,
  "reference_date" DATE NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "updated_at" TIMESTAMPTZ(6) NOT NULL,
  "version" INTEGER NOT NULL,
  CONSTRAINT "investment_current_values_pkey" PRIMARY KEY ("investment_id"),
  CONSTRAINT "investment_current_values_investment_fkey"
    FOREIGN KEY ("investment_id", "owner_id")
    REFERENCES "investments"("id", "owner_id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "investment_current_values_amount_check"
    CHECK ("amount_minor_units" >= 0),
  CONSTRAINT "investment_current_values_currency_scale_check"
    CHECK ("currency_minor_unit_scale" BETWEEN 0 AND 18),
  CONSTRAINT "investment_current_values_version_check" CHECK ("version" >= 1)
);

CREATE UNIQUE INDEX "investment_current_values_investment_id_owner_id_key"
  ON "investment_current_values"("investment_id", "owner_id");
CREATE INDEX "investment_current_values_owner_id_idx"
  ON "investment_current_values"("owner_id");
