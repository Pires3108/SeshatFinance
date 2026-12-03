import 'reflect-metadata';

import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import { ResolveAuthenticatedActorUseCase } from '@seshat/application';
import { CivilDate } from '@seshat/domain';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const ownerId = 'b36bfe2a-f319-49a8-aade-2a536ea3af38';
const otherId = 'c36bfe2a-f319-49a8-aade-2a536ea3af38';
const auth = { authorization: 'Bearer scenario-owner-token' };
const other = { authorization: 'Bearer scenario-other-token' };
const url = '/api/v1/forecast/scenarios';
const baseUrl = '/api/v1/forecast/occurrences';

type ScenarioBody = Readonly<{
  id: string;
  version: number;
  baseVersion: string;
  from: string;
  to: string;
  hypotheses: readonly Readonly<{
    id: string;
    amount: string;
    description: string;
  }>[];
}>;

describe('independent forecast scenarios (US-065) over HTTP and PostgreSQL', () => {
  let app: NestFastifyApplication;
  let database: PostgresTestDatabase | undefined;
  let sql: Client;
  let closeApp: (() => Promise<void>) | undefined;
  let closeSql: (() => Promise<void>) | undefined;
  const previousDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    process.env.DATABASE_URL = database.connectionString;
    sql = new Client({ connectionString: database.connectionString });
    closeSql = () => sql.end();
    await sql.connect();
    const migrations = new URL(
      '../../../packages/database/prisma/migrations/',
      import.meta.url,
    );
    for (const directory of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directory)) continue;
      await sql.query(
        await readFile(
          new URL(`${directory}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      .useValue({
        execute: (token: string) =>
          Promise.resolve(
            token === 'scenario-owner-token'
              ? { id: ownerId }
              : token === 'scenario-other-token'
                ? { id: otherId }
                : null,
          ),
      })
      .compile();
    app = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    closeApp = () => app.close();
    configureApplication(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await closeApp?.();
    await closeSql?.();
    await database?.stop();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  function create(
    name: string,
    key: string = randomUUID(),
  ): ReturnType<NestFastifyApplication['inject']> {
    return app.inject({
      method: 'POST',
      url,
      headers: { ...auth, 'idempotency-key': key },
      payload: { name },
    });
  }

  it('isolates A from B, the base projection and the real ledger across edits and deletion', async () => {
    const initialDates = (
      await app.inject({ method: 'GET', url: baseUrl, headers: auth })
    ).json<{ from: string; to: string }>();
    const today = CivilDate.parse(initialDates.from);
    const account = await app.inject({
      method: 'POST',
      url: '/api/v1/accounts',
      headers: auth,
      payload: {
        name: 'Testing account',
        typeKey: 'checking-account',
        color: null,
        description: null,
        icon: null,
        institution: null,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        initialBalance: '100.00',
      },
    });
    expect(account.statusCode).toBe(201);
    const { id: accountId } = account.json<{ id: string }>();
    const balanceUrl = `/api/v1/accounts/${accountId}/balance`;
    const fundFields = {
      amount: '50.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      mandatory: true,
      kind: 'income',
      accountId,
    };
    async function event(description: string): Promise<string> {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/forecast-events',
        headers: { ...auth, 'idempotency-key': randomUUID() },
        payload: {
          ...fundFields,
          description,
          dueOn: today.addDays(2).toString(),
        },
      });
      expect(response.statusCode).toBe(201);
      return response.json<{ id: string }>().id;
    }
    const eventId = await event('Expected funds for scenario');
    const realizedId = await event('Already recorded funds');
    const realized = await app.inject({
      method: 'POST',
      url: `/api/v1/forecast-occurrences/e.${realizedId}/realization`,
      headers: { ...auth, 'idempotency-key': randomUUID() },
      payload: { accountId, amount: '50.00', occurredOn: today.toString() },
    });
    expect(realized.statusCode).toBe(201);
    const ledger = await sql.query(
      'SELECT * FROM transactions WHERE owner_id = $1 ORDER BY id',
      [ownerId],
    );
    expect(ledger.rowCount).toBe(1);
    const balance = await app.inject({
      method: 'GET',
      url: balanceUrl,
      headers: auth,
    });
    expect(balance.statusCode).toBe(200);
    const base = await app.inject({
      method: 'GET',
      url: baseUrl,
      headers: auth,
    });
    expect(base.statusCode).toBe(200);
    const key = randomUUID();
    const first = await create('Scenario A', key);
    const second = await create('Scenario B');
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const a = first.json<ScenarioBody>();
    const b = second.json<ScenarioBody>();
    expect((await create('Scenario A', key)).body).toBe(first.body);
    expect((await create('Changed name', key)).statusCode).toBe(409);
    expect(a.baseVersion).toBe(b.baseVersion);
    expect(a.hypotheses).toHaveLength(1);
    const hypothesisId = a.hypotheses[0]?.id ?? '';
    const editUrl = `${url}/${a.id}/occurrences/${hypothesisId}`;
    const wrongScenario = await app.inject({
      method: 'PATCH',
      url: `${url}/${b.id}/occurrences/${hypothesisId}`,
      headers: auth,
      payload: { version: b.version, present: false },
    });
    expect(wrongScenario.statusCode).toBe(404);
    const beyondHorizon = await app.inject({
      method: 'POST',
      url,
      headers: { ...auth, 'idempotency-key': randomUUID() },
      payload: {
        name: 'Oversized scenario',
        to: CivilDate.parse(initialDates.to).addDays(1).toString(),
      },
    });
    expect(beyondHorizon.statusCode).toBe(422);
    const invalid = await app.inject({
      method: 'PATCH',
      url: editUrl,
      headers: auth,
      payload: { version: a.version, scheduledOn: initialDates.to },
    });
    expect(invalid.statusCode).toBe(422);

    const responses = await Promise.all(
      ['9007199254740993.01', '9007199254740993.02'].map((amount) =>
        app.inject({
          method: 'PATCH',
          url: editUrl,
          headers: auth,
          payload: { version: a.version, amount },
        }),
      ),
    );
    expect(responses.map((response) => response.statusCode).sort()).toEqual([
      200, 409,
    ]);
    const saved = responses
      .find((response) => response.statusCode === 200)
      ?.json<ScenarioBody>();
    expect(saved).toMatchObject({ version: 2, baseVersion: a.baseVersion });
    expect(['9007199254740993.01', '9007199254740993.02']).toContain(
      saved?.hypotheses[0]?.amount,
    );
    const history = await sql.query<{ version: number; amount: string }>(
      "SELECT version, hypotheses -> 0 -> 'amount' ->> 'amount' AS amount FROM forecast_scenario_revisions WHERE scenario_id = $1 ORDER BY version",
      [a.id],
    );
    expect(history.rows).toEqual([
      { version: 1, amount: '50.00' },
      { version: 2, amount: saved?.hypotheses[0]?.amount },
    ]);
    const getB = (): ReturnType<NestFastifyApplication['inject']> =>
      app.inject({ method: 'GET', url: `${url}/${b.id}`, headers: auth });
    expect((await getB()).body).toBe(second.body);
    expect(
      (await app.inject({ method: 'GET', url: baseUrl, headers: auth })).body,
    ).toBe(base.body);
    const rejectsSimulation = await app.inject({
      method: 'POST',
      url: `/api/v1/forecast-occurrences/${hypothesisId}/realization`,
      headers: { ...auth, 'idempotency-key': randomUUID() },
      payload: { accountId, amount: '90.00', occurredOn: today.toString() },
    });
    expect(rejectsSimulation.statusCode).toBe(400);

    const revisedBase = await app.inject({
      method: 'PATCH',
      url: `/api/v1/forecast-events/${eventId}`,
      headers: { ...auth, 'if-match': '"1"' },
      payload: { amount: '120.00' },
    });
    expect(revisedBase.statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: baseUrl, headers: auth })).body,
    ).not.toBe(base.body);
    expect((await getB()).body).toBe(second.body);

    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `${url}/${a.id}?version=1`,
          headers: auth,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `${url}/${a.id}?version=2`,
          headers: auth,
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `${url}/${a.id}`,
          headers: auth,
        })
      ).statusCode,
    ).toBe(404);
    expect((await create('Scenario A', key)).statusCode).toBe(404);
    expect((await getB()).body).toBe(second.body);
    expect(
      (
        await sql.query(
          'SELECT * FROM forecast_scenario_revisions WHERE scenario_id = $1',
          [a.id],
        )
      ).rowCount,
    ).toBe(0);
    const audit = await sql.query<{ action: string }>(
      "SELECT action FROM financial_audit_events WHERE resource_id = $1 AND resource_type = 'forecast-scenario' ORDER BY owner_sequence",
      [a.id],
    );
    expect(audit.rows.map(({ action }) => action)).toEqual([
      'created',
      'updated',
      'eliminated',
    ]);
    expect(
      (
        await sql.query(
          'SELECT * FROM transactions WHERE owner_id = $1 ORDER BY id',
          [ownerId],
        )
      ).rows,
    ).toEqual(ledger.rows);
    expect(
      (await app.inject({ method: 'GET', url: balanceUrl, headers: auth }))
        .body,
    ).toBe(balance.body);
  });

  it('creates one revision and audit event for a concurrent idempotent request', async () => {
    const key = randomUUID();
    const name = 'Concurrent scenario';
    const responses = await Promise.all([create(name, key), create(name, key)]);
    const success = responses.find((response) => response.statusCode === 201);
    expect(success).toBeDefined();
    const scenario = success?.json<ScenarioBody>();
    for (const response of responses) {
      expect([201, 409]).toContain(response.statusCode);
      if (response.statusCode === 201)
        expect(response.body).toBe(success?.body);
    }
    expect((await create(name, key)).body).toBe(success?.body);
    const scenarios = await sql.query<{ id: string; version: number }>(
      'SELECT id, version FROM forecast_scenarios WHERE owner_id = $1 AND name = $2',
      [ownerId, name],
    );
    expect(scenarios.rows).toEqual([{ id: scenario?.id, version: 1 }]);
    const revisions = await sql.query<{ version: number }>(
      'SELECT version FROM forecast_scenario_revisions WHERE scenario_id = $1',
      [scenario?.id],
    );
    expect(revisions.rows).toEqual([{ version: 1 }]);
    const audit = await sql.query<{ action: string }>(
      "SELECT action FROM financial_audit_events WHERE resource_id = $1 AND resource_type = 'forecast-scenario'",
      [scenario?.id],
    );
    expect(audit.rows).toEqual([{ action: 'created' }]);
  });

  it('authorizes every route and conceals another holder’s scenarios', async () => {
    const created = await create('Owner only');
    expect(created.statusCode).toBe(201);
    const scenario = created.json<ScenarioBody>();
    const occurrenceId = scenario.hypotheses[0]?.id ?? 'sim.confidential';
    const requests = [
      { method: 'GET', url },
      { method: 'POST', url, payload: { name: 'Other scenario' } },
      { method: 'GET', url: `${url}/${scenario.id}` },
      {
        method: 'PATCH',
        url: `${url}/${scenario.id}/occurrences/${occurrenceId}`,
        payload: { version: 1, present: false },
      },
      { method: 'DELETE', url: `${url}/${scenario.id}?version=1` },
    ] as const;
    for (const request of requests) {
      expect((await app.inject(request)).statusCode).toBe(401);
    }
    const listed = await app.inject({ ...requests[0], headers: other });
    expect(listed.json()).toEqual({ items: [] });
    for (const request of requests.slice(2)) {
      const response = await app.inject({ ...request, headers: other });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('Owner only');
    }
    const own = await app.inject({
      method: 'GET',
      url: `${url}/${scenario.id}`,
      headers: auth,
    });
    expect(own.body).toBe(created.body);
  });
});
