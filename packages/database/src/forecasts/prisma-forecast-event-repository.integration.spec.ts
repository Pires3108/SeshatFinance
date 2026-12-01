import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ChangeForecastEventLifecycleUseCase,
  CreateForecastEventUseCase,
  EventForecastSource,
  ForecastCalendar,
  ForecastEventNotFoundError,
  ForecastEventVersionConflictError,
  GetForecastEventUseCase,
  GetOwnedAccountBalanceUseCase,
  InvalidForecastEventReferenceError,
  ListForecastEventsUseCase,
  ListForecastOccurrencesUseCase,
  RescheduleForecastEventUseCase,
  UpdateForecastEventUseCase,
  type CreateForecastEventCommand,
  type ForecastReferenceSources,
} from '@seshat/application';
import {
  Account,
  AccountType,
  CivilDate,
  Counterparty,
  Currency,
  FinancialAuditEvent,
  ForecastEvent,
  InvalidForecastEventError,
  Money,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import { PrismaCategoryRepository } from '../classifications/prisma-category-repository.js';
import { PrismaCostCenterRepository } from '../classifications/prisma-cost-center-repository.js';
import { PrismaCounterpartyRepository } from '../counterparties/prisma-counterparty-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';
import { PrismaForecastEventRepository } from './prisma-forecast-event-repository.js';

const ownerId = '33333333-3333-4333-8333-333333333333';
const otherId = '22222222-2222-4222-8222-222222222222';
const accountId = '44444444-4444-4444-8444-444444444444';
const otherAccountId = '55555555-5555-4555-8555-555555555555';
const counterpartyId = '77777777-7777-4777-8777-777777777777';
const otherCounterpartyId = '88888888-8888-4888-8888-888888888888';
const brl = Currency.create('BRL', 2);
// 2026-11-30 12:00 in São Paulo (10:00 in New York).
const now = new Date('2026-11-30T15:00:00.000Z');
const clock = { now: (): Date => now };
const identifiers = { generate: (): string => randomUUID() };
const calendar = new ForecastCalendar(
  { findById: () => Promise.resolve(null) },
  clock,
);
const newYork = new ForecastCalendar(
  {
    findById: (): Promise<never> =>
      Promise.resolve({ timeZone: 'America/New_York' } as never),
  },
  clock,
);

const centralEurope = new ForecastCalendar(
  {
    findById: (): Promise<never> =>
      Promise.resolve({ timeZone: 'CET' } as never),
  },
  clock,
);

const command = (
  overrides: Partial<CreateForecastEventCommand> = {},
): CreateForecastEventCommand => ({
  accountId,
  actorId: ownerId,
  amount: '100.00',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Freela',
  dueOn: '2026-12-10',
  idempotencyKey: randomUUID(),
  kind: 'income',
  mandatory: false,
  ...overrides,
});

describe('future events in PostgreSQL (US-061, RF-059, ADR-045)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const migrationClient = new Client({
      connectionString: container.getConnectionUri(),
    });
    await migrationClient.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directoryName of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directoryName)) continue;
      await migrationClient.query(
        await readFile(
          new URL(`${directoryName}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    await migrationClient.end();
    client = createPrismaClient(container.getConnectionUri());
    const accounts = new PrismaAccountRepository(client);
    for (const [id, owner] of [
      [accountId, ownerId],
      [otherAccountId, otherId],
    ] as const) {
      await accounts.insert(
        Account.create({
          color: null,
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
          description: null,
          icon: null,
          id,
          initialBalance: Money.fromDecimal('10000.00', brl),
          institution: null,
          name: 'Conta corrente',
          ownerId: owner,
          type: AccountType.create('checking-account'),
        }),
        FinancialAuditEvent.create({
          action: 'created',
          actorId: owner,
          id: randomUUID(),
          occurredAt: new Date('2026-01-01T12:00:00.000Z'),
          ownerId: owner,
          resourceId: id,
          resourceType: 'account',
        }),
      );
    }
    const counterparties = new PrismaCounterpartyRepository(client);
    for (const [id, owner] of [
      [counterpartyId, ownerId],
      [otherCounterpartyId, otherId],
    ] as const) {
      await counterparties.insert(
        Counterparty.create({
          createdAt: new Date('2026-01-01T12:00:00.000Z'),
          document: null,
          email: null,
          id,
          name: 'Cliente',
          notes: null,
          ownerId: owner,
          phone: null,
          type: 'person',
        }),
      );
    }
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  const repository = (): PrismaForecastEventRepository =>
    new PrismaForecastEventRepository(prisma());

  function references(): ForecastReferenceSources {
    return {
      accounts: new PrismaAccountRepository(prisma()),
      categories: new PrismaCategoryRepository(prisma()),
      costCenters: new PrismaCostCenterRepository(prisma()),
      counterparties: new PrismaCounterpartyRepository(prisma()),
    };
  }

  function create(zone = calendar): CreateForecastEventUseCase {
    return new CreateForecastEventUseCase(
      repository(),
      references(),
      zone,
      clock,
      identifiers,
    );
  }

  function reschedule(): RescheduleForecastEventUseCase {
    return new RescheduleForecastEventUseCase(
      repository(),
      calendar,
      clock,
      identifiers,
    );
  }

  /** Balance and ledger read by independent SQL (INV-020). */
  async function ledger(): Promise<{
    balance: string;
    transactions: string;
    accounts: string;
  }> {
    const [transactions] = await prisma().$queryRaw<{ total: string }[]>`
      SELECT count(*)::text AS "total" FROM "transactions"
    `;
    const [accounts] = await prisma().$queryRaw<{ state: string }[]>`
      SELECT coalesce(string_agg(
        "id"::text || ':' || "initial_balance_minor_units"::text || ':'
          || "version"::text, ',' ORDER BY "id"), '') AS "state"
      FROM "accounts"
    `;
    const balance = (
      await new GetOwnedAccountBalanceUseCase(
        new PrismaAccountRepository(prisma()),
        new PrismaTransactionRepository(prisma()),
      ).execute(accountId, ownerId)
    ).toDecimal();
    return {
      accounts: accounts?.state ?? '',
      balance,
      transactions: transactions?.total ?? '',
    };
  }

  it('registers an optional income of 100,00 BRL, replays the key and audits it, leaving the ledger untouched (INV-020)', async () => {
    const before = await ledger();
    const input = command({ counterpartyId });
    const created = await create().execute(input);
    const replayed = await create().execute(input);
    expect(replayed.event.id).toBe(created.event.id);
    const stored = await repository().findByIdForOwner(
      created.event.id,
      ownerId,
    );
    expect(stored?.toSnapshot()).toEqual(created.event.toSnapshot());
    expect(stored?.toSnapshot()).toMatchObject({
      amount: { amount: '100.00' },
      counterpartyId,
      dueAt: null,
      dueOn: '2026-12-10',
      lifecycle: 'active',
      timeZone: 'America/Sao_Paulo',
      version: 1,
    });
    expect(
      await prisma().financialAuditEvent.count({
        where: { resourceId: created.event.id, resourceType: 'forecast_event' },
      }),
    ).toBe(1);
    const projection = await new ListForecastOccurrencesUseCase(
      [new EventForecastSource(repository())],
      calendar,
    ).execute({ actorId: ownerId, from: '2026-12-01', to: '2027-01-01' });
    expect(projection.occurrences.map((item) => item.id)).toContain(
      `e.${created.event.id}`,
    );
    const moved = await reschedule().execute({
      actorId: ownerId,
      dueAt: '2027-01-05T09:30:00-03:00',
      dueOn: '2027-01-05',
      eventId: created.event.id,
      expectedVersion: 1,
    });
    expect(moved.event.version).toBe(2);
    expect(
      (
        await repository().findByIdForOwner(created.event.id, ownerId)
      )?.due?.at?.toISOString(),
    ).toBe('2027-01-05T12:30:00.000Z');
    expect(await ledger()).toEqual(before);
  });

  it('copies the profile zone and checks the due instant against it in PostgreSQL', async () => {
    const created = await create(newYork).execute(
      command({ dueAt: '2026-12-10T23:30:00-05:00', dueOn: '2026-12-10' }),
    );
    const stored = await repository().findByIdForOwner(
      created.event.id,
      ownerId,
    );
    expect(stored?.timeZone).toBe('America/New_York');
    // 2026-12-11T04:30Z is still 10/12 in New York (not in São Paulo).
    expect(stored?.due?.at?.toISOString()).toBe('2026-12-11T04:30:00.000Z');
    expect(created.dueInstant?.toISOString()).toBe('2026-12-11T04:30:00.000Z');
    await expect(
      prisma().$executeRawUnsafe(
        `UPDATE "forecast_events" SET "time_zone" = 'America/Sao_Paulo'
         WHERE "id" = '${created.event.id}'::uuid`,
      ),
    ).rejects.toThrow(/forecast_events_due_check/u);
  });

  it('lists by lifecycle with undated events last and projects only active dated ones', async () => {
    const owner = randomUUID();
    const make = (dueOn: string | null): Promise<string> =>
      create()
        .execute(command({ accountId: null, actorId: owner, dueOn }))
        .then((view) => view.event.id);
    const undated = await make(null);
    const later = await make('2027-02-01');
    const sooner = await make('2026-12-05');
    const archived = await make('2026-12-06');
    await new ChangeForecastEventLifecycleUseCase(
      repository(),
      clock,
      identifiers,
    ).execute({
      action: 'archive',
      actorId: owner,
      eventId: archived,
      expectedVersion: 1,
    });
    const list = new ListForecastEventsUseCase(repository(), clock);
    expect((await list.execute(owner)).map((view) => view.event.id)).toEqual([
      sooner,
      later,
      undated,
    ]);
    expect(
      (await list.execute(owner, 'archived')).map((view) => view.event.id),
    ).toEqual([archived]);
    const window = {
      from: CivilDate.parse('2026-11-30'),
      toExclusive: CivilDate.parse('2027-01-01'),
    };
    expect(
      (await repository().listForProjection(owner, window, 10)).map(
        (event) => event.id,
      ),
    ).toEqual([sooner]);
    expect(
      await repository().listForProjection(
        owner,
        { ...window, toExclusive: CivilDate.parse('2027-11-30') },
        0,
      ),
    ).toHaveLength(1);
  });

  it('refuses a stale version and serializes concurrent writes', async () => {
    const created = (await create().execute(command())).event;
    const update = (description: string): Promise<unknown> =>
      new UpdateForecastEventUseCase(
        repository(),
        references(),
        clock,
        identifiers,
      ).execute({
        actorId: ownerId,
        description,
        eventId: created.id,
        expectedVersion: 1,
      });
    const results = await Promise.allSettled([update('A'), update('B')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(ForecastEventVersionConflictError);
    expect(
      (await repository().findByIdForOwner(created.id, ownerId))?.version,
    ).toBe(2);
    await expect(
      reschedule().execute({
        actorId: ownerId,
        dueOn: '2027-01-01',
        eventId: created.id,
        expectedVersion: 1,
      }),
    ).rejects.toThrow(ForecastEventVersionConflictError);
  });

  it('audits every lifecycle transition', async () => {
    const created = (await create().execute(command())).event;
    const lifecycle = new ChangeForecastEventLifecycleUseCase(
      repository(),
      clock,
      identifiers,
    );
    let version = 1;
    for (const action of [
      'archive',
      'trash',
      'restore-from-trash',
      'restore',
    ] as const) {
      await lifecycle.execute({
        action,
        actorId: ownerId,
        eventId: created.id,
        expectedVersion: version,
      });
      version += 1;
    }
    const actions = await prisma().financialAuditEvent.findMany({
      orderBy: { occurredAt: 'asc' },
      select: { action: true },
      where: { resourceId: created.id },
    });
    expect(actions.map((item) => item.action)).toEqual([
      'created',
      'archived',
      'moved_to_trash',
      'restored_from_trash',
      'unarchived',
    ]);
  });

  it('stores the canonical zone of an alias profile (CET) so PostgreSQL agrees with the domain', async () => {
    const created = await create(centralEurope).execute(
      command({
        accountId: null,
        dueAt: '2027-07-14T22:30:00Z',
        dueOn: '2027-07-15',
      }),
    );
    const stored = await repository().findByIdForOwner(
      created.event.id,
      ownerId,
    );
    expect(stored?.timeZone).toBe('Europe/Brussels');
    expect(stored?.due?.on.toString()).toBe('2027-07-15');
    expect(stored?.due?.at?.toISOString()).toBe('2027-07-14T22:30:00.000Z');
    // Bypassing the canonical name, PostgreSQL reads CET as a fixed +01
    // abbreviation (14/07 23:30): the CHECK refusal is a 422, not a 500.
    const raw = ForecastEvent.create({
      createdAt: now,
      due: {
        at: new Date('2027-07-14T22:30:00.000Z'),
        on: CivilDate.parse('2027-07-15'),
      },
      id: randomUUID(),
      ownerId,
      terms: created.event.terms(),
      timeZone: 'CET',
      today: CivilDate.parse('2026-11-30'),
    });
    await expect(
      repository().insertAtomically(
        {
          key: randomUUID(),
          operation: 'forecast-event.create',
          ownerId,
          payload: { test: 'cet' },
          requestedAt: now,
        },
        {
          auditEvents: [
            FinancialAuditEvent.create({
              action: 'created',
              actorId: ownerId,
              id: randomUUID(),
              occurredAt: now,
              ownerId,
              resourceId: raw.id,
              resourceType: 'forecast-event',
            }),
          ],
          event: raw,
        },
        () => '{}',
      ),
    ).rejects.toThrow(InvalidForecastEventError);
    expect(await repository().findByIdForOwner(raw.id, ownerId)).toBeNull();
  });

  it('audits updated and unarchived when an archived event is rescheduled, in one transaction', async () => {
    const created = (await create().execute(command())).event;
    await new ChangeForecastEventLifecycleUseCase(
      repository(),
      clock,
      identifiers,
    ).execute({
      action: 'archive',
      actorId: ownerId,
      eventId: created.id,
      expectedVersion: 1,
    });
    const moved = await reschedule().execute({
      actorId: ownerId,
      dueOn: '2027-01-20',
      eventId: created.id,
      expectedVersion: 2,
    });
    expect(moved.event.lifecycle).toBe('active');
    const stored = await prisma().forecastEvent.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(stored).toMatchObject({ archivedAt: null, lifecycle: 'active' });
    const actions = await prisma().financialAuditEvent.findMany({
      select: { action: true },
      where: { resourceId: created.id },
    });
    expect(actions.map((item) => item.action).sort()).toEqual([
      'archived',
      'created',
      'unarchived',
      'updated',
    ]);
  });

  it('isolates owners and refuses references of another holder', async () => {
    const created = (await create().execute(command())).event;
    expect(await repository().findByIdForOwner(created.id, otherId)).toBeNull();
    expect(
      await new ListForecastEventsUseCase(repository(), clock).execute(otherId),
    ).toHaveLength(0);
    await expect(
      new GetForecastEventUseCase(repository(), clock).execute({
        actorId: otherId,
        eventId: created.id,
      }),
    ).rejects.toThrow(ForecastEventNotFoundError);
    expect(
      await repository().saveAtomically(created.id, otherId, 1, (event) => {
        throw new Error(`unreachable ${event.id}`);
      }),
    ).toBeNull();
    expect(
      await repository().listForProjection(
        otherId,
        {
          from: CivilDate.parse('2026-11-30'),
          toExclusive: CivilDate.parse('2027-11-30'),
        },
        10,
      ),
    ).toHaveLength(0);
    await expect(
      create().execute(command({ accountId: otherAccountId })),
    ).rejects.toThrow(InvalidForecastEventReferenceError);
    await expect(
      create().execute(command({ counterpartyId: otherCounterpartyId })),
    ).rejects.toThrow(InvalidForecastEventReferenceError);
    // Bypassing the use case, the composite foreign key still refuses it.
    await expect(
      repository().saveAtomically(created.id, ownerId, 1, (event) => {
        event.update(
          { ...event.terms(), counterpartyId: otherCounterpartyId },
          now,
        );
        return {
          auditEvents: [
            FinancialAuditEvent.create({
              action: 'updated',
              actorId: ownerId,
              id: randomUUID(),
              occurredAt: now,
              ownerId,
              resourceId: event.id,
              resourceType: 'forecast-event',
            }),
          ],
          event,
        };
      }),
    ).rejects.toThrow(InvalidForecastEventReferenceError);
    expect(
      (await repository().findByIdForOwner(created.id, ownerId))?.version,
    ).toBe(1);
  });

  it('rejects in PostgreSQL what the domain refuses', async () => {
    const insert = (o: Partial<Record<string, string>>): Promise<unknown> => {
      const v = {
        amount: '100',
        archived: 'NULL',
        counterparty: 'NULL',
        counterpartyName: 'NULL',
        dueAt: 'NULL',
        dueOn: `'2026-12-10'`,
        kind: `'income'`,
        lifecycle: `'active'`,
        trashed: 'NULL',
        ...o,
      };
      return prisma().$executeRawUnsafe(`
        INSERT INTO "forecast_events" ("id", "owner_id", "kind",
          "amount_minor_units", "currency_code", "currency_minor_unit_scale",
          "description", "counterparty_id", "counterparty_name", "mandatory",
          "due_on", "due_at", "time_zone", "lifecycle", "archived_at",
          "trashed_at", "created_at", "updated_at", "version")
        VALUES ('${randomUUID()}'::uuid, '${ownerId}'::uuid, ${v.kind},
          ${v.amount}, 'BRL', 2, 'x', ${v.counterparty}, ${v.counterpartyName},
          false, ${v.dueOn}, ${v.dueAt}, 'America/Sao_Paulo', ${v.lifecycle},
          ${v.archived}, ${v.trashed}, now(), now(), 1)
      `);
    };
    await expect(insert({})).resolves.toBe(1);
    await expect(insert({ amount: '0' })).rejects.toThrow(
      /forecast_events_amount_check/u,
    );
    await expect(insert({ kind: `'transfer'` })).rejects.toThrow(
      /forecast_events_kind_check/u,
    );
    await expect(
      insert({ dueAt: `'2026-12-10T12:00:00Z'`, dueOn: 'NULL' }),
    ).rejects.toThrow(/forecast_events_due_check/u);
    await expect(insert({ dueAt: `'2026-12-11T02:00:00Z'` })).resolves.toBe(1); // 10/12 23:00 in São Paulo
    await expect(insert({ dueAt: `'2026-12-11T03:00:00Z'` })).rejects.toThrow(
      /forecast_events_due_check/u,
    );
    await expect(
      insert({
        counterparty: `'${counterpartyId}'::uuid`,
        counterpartyName: `'Cliente'`,
      }),
    ).rejects.toThrow(/forecast_events_counterparty_check/u);
    await expect(
      insert({ counterparty: `'${otherCounterpartyId}'::uuid` }),
    ).rejects.toThrow(/forecast_events_counterparty_fkey/u);
    await expect(insert({ lifecycle: `'paused'` })).rejects.toThrow(
      /forecast_events_lifecycle_check/u,
    );
    await expect(insert({ lifecycle: `'archived'` })).rejects.toThrow(
      /forecast_events_lifecycle_check/u,
    );
    await expect(
      insert({ archived: 'now()', lifecycle: `'archived'` }),
    ).resolves.toBe(1);
  });
});
