CREATE TABLE "forecast_scenarios" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" > 0),
    "base_version" CHAR(64) NOT NULL,
    "from_date" VARCHAR(10) NOT NULL,
    "to_date" VARCHAR(10) NOT NULL,
    "hypotheses" JSONB NOT NULL CHECK (jsonb_typeof("hypotheses") = 'array'),
    "base_totals" JSONB NOT NULL CHECK (jsonb_typeof("base_totals") = 'array'),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "forecast_scenarios_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "forecast_scenarios_owner_id_created_at_idx"
ON "forecast_scenarios" ("owner_id", "created_at");

CREATE UNIQUE INDEX "forecast_scenarios_id_owner_id_key"
ON "forecast_scenarios" ("id", "owner_id");

CREATE TABLE "forecast_scenario_revisions" (
    "scenario_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "version" INTEGER NOT NULL CHECK ("version" > 0),
    "hypotheses" JSONB NOT NULL CHECK (jsonb_typeof("hypotheses") = 'array'),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "forecast_scenario_revisions_pkey" PRIMARY KEY ("scenario_id", "version"),
    CONSTRAINT "forecast_scenario_revisions_scenario_fkey"
      FOREIGN KEY ("scenario_id", "owner_id")
      REFERENCES "forecast_scenarios" ("id", "owner_id")
      ON DELETE CASCADE ON UPDATE CASCADE
);
