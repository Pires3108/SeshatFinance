import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ArchiveExpiredOptionalEventsUseCase,
  ConfirmForecastOccurrenceUseCase,
  CreateForecastEventUseCase,
  CreateRecurrenceRuleUseCase,
  DiscardForecastOccurrenceUseCase,
  ForecastCalendar,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceLocator,
  ListForecastOccurrencesUseCase,
  ListOverdueForecastOccurrencesUseCase,
  RecurrenceForecastSource,
  ReopenForecastOccurrenceUseCase,
  RescheduledOccurrenceSource,
  RescheduleForecastOccurrenceUseCase,
  ForecastRealizationVersionConflictError,
  UndoForecastOccurrenceRealizationUseCase,
  type ForecastReferenceSources,
} from '@seshat/application';
import {
  Account,
  AccountType,
  Currency,
  FinancialAuditEvent,
  Money,
  SYSTEM_AUDIT_ACTOR_ID,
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
import { PrismaForecastEventRepository } from './prisma-forecast-event-repository.js';
import { PrismaForecastOccurrenceResolutionRepository } from './prisma-forecast-occurrence-resolution-repository.js';
import { PrismaRecurrenceRuleRepository } from './prisma-recurrence-rule-repository.js';

const ownerId = '88888888-8888-4888-8888-888888888888';
const accountId = '99999999-9999-4999-8999-999999999999';
const brl = Currency.create('BRL', 2);
// 2026-12-01 12:00 in São Paulo.
const now = new Date('2026-12-01T15:00:00.000Z');
const clock = { now: (): Date => now };
const calendar = new ForecastCalendar(
  { findById: () => Promise.resolve(null) },
  clock,
);
const uuids = { generate: (): string => randomUUID() };

/**
 * US-063 in PostgreSQL: the 14-day archive job (RN-028, RNF-057), the
 * discard and the reschedule of recurrence occurrences (RF-063, INV-020,
 * INV-021) and the paginated pending list before the horizon (INV-024).
 */
describe('forecast due, archive and pending list in PostgreSQL (US-063)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let sql: Client | undefined;
  let ruleId = '';

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    sql = new Client({ connectionString: container.getConnectionUri() });
    await sql.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directoryName of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directoryName)) continue;
      await sql.query(
        await readFile(
          new URL(`${directoryName}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    client = createPrismaClient(container.getConnectionUri());
    await new PrismaAccountRepository(client).insert(
      Account.create({
        color: null,
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        description: null,
        icon: null,
        id: accountId,
        initialBalance: Money.fromDecimal('1000.00', brl),
        institution: null,
        name: 'Conta corrente',
        ownerId,
        type: AccountType.create('checking-account'),
      }),
      FinancialAuditEvent.create({
        action: 'created',
        actorId: ownerId,
        id: randomUUID(),
        occurredAt: new Date('2026-01-01T12:00:00.000Z'),
        ownerId,
        resourceId: accountId,
        resourceType: 'account',
      }),
    );
    // Monthly obligation on day 10 since 2025-12-10: 12 dates are overdue
    // on 2026-12-01 (2025-12-10 … 2026-11-10), all before the horizon.
    const rule = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '90.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Condomínio',
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2025-12-10',
    });
    ruleId = rule.rule.id;
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await sql?.end();
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  function db(): Client {
    if (sql === undefined) throw new Error('PostgreSQL unavailable.');
    return sql;
  }

  function rules(): PrismaRecurrenceRuleRepository {
    return new PrismaRecurrenceRuleRepository(prisma());
  }

  function events(): PrismaForecastEventRepository {
    return new PrismaForecastEventRepository(prisma());
  }

  function resolutions(): PrismaForecastOccurrenceResolutionRepository {
    return new PrismaForecastOccurrenceResolutionRepository(prisma());
  }

  function references(): ForecastReferenceSources {
    return {
      accounts: new PrismaAccountRepository(prisma()),
      categories: new PrismaCategoryRepository(prisma()),
      costCenters: new PrismaCostCenterRepository(prisma()),
      counterparties: new PrismaCounterpartyRepository(prisma()),
    };
  }

  function locator(): ForecastOccurrenceLocator {
    return new ForecastOccurrenceLocator(rules(), events());
  }

  function occurrence(date: string): string {
    return `r.${ruleId}.1.${date}`;
  }

  async function count(table: string, where = 'TRUE'): Promise<number> {
    const result = await db().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ${table} WHERE ${where}`,
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  async function createEvent(
    dueOn: string | null,
    mandatory: boolean,
  ): Promise<string> {
    // Registered on 2026-12-01; the job runs weeks later.
    const created = await new CreateForecastEventUseCase(
      events(),
      references(),
      calendar,
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '100.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Evento',
      dueOn,
      idempotencyKey: randomUUID(),
      kind: 'income',
      mandatory,
    });
    return created.event.id;
  }

  function archiveJob(at: string): ArchiveExpiredOptionalEventsUseCase {
    return new ArchiveExpiredOptionalEventsUseCase(
      events(),
      { now: (): Date => new Date(at) },
      uuids,
    );
  }

  async function lifecycleOf(id: string): Promise<string> {
    const result = await db().query<{ lifecycle: string }>(
      'SELECT lifecycle FROM forecast_events WHERE id = $1',
      [id],
    );
    return result.rows[0]?.lifecycle ?? 'missing';
  }

  it('two concurrent archive runs write one transition and one audit; undated and obligations stay active', async () => {
    const optional = await createEvent('2026-12-10', false);
    const undated = await createEvent(null, false);
    const obligation = await createEvent('2026-12-10', true);
    const transactionsBefore = await count('transactions');

    // 2026-12-10 in São Paulo is due 2026-12-11T03:00Z; 14 days later:
    expect(
      await archiveJob('2026-12-25T02:59:59.999Z').execute(),
    ).toMatchObject({ archived: 0 });
    expect(await lifecycleOf(optional)).toBe('active');

    const exact = '2026-12-25T03:00:00.000Z';
    const results = await Promise.all([
      archiveJob(exact).execute(),
      archiveJob(exact).execute(),
    ]);
    expect(results.reduce((sum, item) => sum + item.archived, 0)).toBe(1);
    expect(await lifecycleOf(optional)).toBe('archived');
    expect(await lifecycleOf(undated)).toBe('active');
    expect(await lifecycleOf(obligation)).toBe('active');
    expect(
      await count(
        'financial_audit_events',
        `resource_id = '${optional}' AND action = 'archived' AND actor_id = '${SYSTEM_AUDIT_ACTOR_ID}'`,
      ),
    ).toBe(1);

    // A later run changes nothing, and no transaction was ever written.
    expect(await archiveJob('2027-06-01T00:00:00.000Z').execute()).toEqual({
      archived: 0,
      failed: 0,
      skipped: 0,
    });
    expect(await lifecycleOf(obligation)).toBe('active');
    expect(await count('transactions')).toBe(transactionsBefore);
  });

  function pending(): ListOverdueForecastOccurrencesUseCase {
    return new ListOverdueForecastOccurrencesUseCase(
      rules(),
      resolutions(),
      events(),
      clock,
    );
  }

  async function pendingIds(limit: number): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await pending().execute({
        actorId: ownerId,
        cursor,
        limit,
        list: 'pending',
      });
      expect(page.items.length).toBeLessThanOrEqual(limit);
      seen.push(
        ...page.items
          .filter((item) => item.occurrence.ruleId === ruleId)
          .map(
            (item) =>
              `${item.occurrence.scheduledOn.toString()} ${item.occurrence.id}`,
          ),
      );
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return seen;
  }

  it('pages the overdue obligations since the rule start, before the horizon', async () => {
    const seen = await pendingIds(5);
    expect(seen).toHaveLength(12);
    expect(seen[0]).toBe(`2025-12-10 ${occurrence('2025-12-10')}`);
    expect(seen.at(-1)).toBe(`2026-11-10 ${occurrence('2026-11-10')}`);
    expect(new Set(seen).size).toBe(12);
  });

  it('discards and reschedules without a transaction; a rescheduled date is projected and confirmed once', async () => {
    const decisions = resolutions();
    const discard = new DiscardForecastOccurrenceUseCase(
      locator(),
      decisions,
      clock,
      uuids,
    );
    const reschedule = new RescheduleForecastOccurrenceUseCase(
      locator(),
      decisions,
      calendar,
      clock,
      uuids,
    );
    const transactionsBefore = await count('transactions');

    // Two different decisions race on the same date: exactly one wins.
    const raced = await Promise.allSettled([
      discard.execute({
        actorId: ownerId,
        idempotencyKey: randomUUID(),
        occurrenceId: occurrence('2026-01-10'),
      }),
      reschedule.execute({
        actorId: ownerId,
        idempotencyKey: randomUUID(),
        occurrenceId: occurrence('2026-01-10'),
        on: '2026-12-15',
      }),
    ]);
    expect(raced.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    const lost = raced.find((item) => item.status === 'rejected');
    expect(lost?.status === 'rejected' ? lost.reason : null).toBeInstanceOf(
      ForecastOccurrenceAlreadyResolvedError,
    );
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `rule_id = '${ruleId}' AND scheduled_on = '2026-01-10' AND undone_at IS NULL`,
      ),
    ).toBe(1);

    const discarded = await discard.execute({
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: occurrence('2026-02-10'),
    });
    const moved = await reschedule.execute({
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: occurrence('2026-03-10'),
      on: '2026-12-20',
    });
    expect(moved.occurrence.scheduledOn.toString()).toBe('2026-12-20');

    const seen = await pendingIds(50);
    expect(seen).not.toContain(`2026-02-10 ${occurrence('2026-02-10')}`);
    expect(seen).not.toContain(`2026-03-10 ${occurrence('2026-03-10')}`);

    const projection = new ListForecastOccurrencesUseCase(
      [new RecurrenceForecastSource(rules())],
      calendar,
      decisions,
      new RescheduledOccurrenceSource(decisions, rules()),
    );
    const projected = (
      await projection.execute({ actorId: ownerId })
    ).occurrences.map((item) => `${item.scheduledOn.toString()} ${item.id}`);
    expect(projected).toContain(`2026-12-20 ${occurrence('2026-03-10')}`);

    const confirm = new ConfirmForecastOccurrenceUseCase(
      locator(),
      decisions,
      references(),
      calendar,
      clock,
      uuids,
    );
    const confirmed = await confirm.execute({
      accountId,
      actorId: ownerId,
      amount: '90.00',
      idempotencyKey: randomUUID(),
      occurredOn: '2026-12-01',
      occurrenceId: occurrence('2026-03-10'),
    });
    expect(confirmed.state).toBe('confirmed');
    await expect(
      confirm.execute({
        accountId,
        actorId: ownerId,
        amount: '90.00',
        idempotencyKey: randomUUID(),
        occurredOn: '2026-12-01',
        occurrenceId: occurrence('2026-03-10'),
      }),
    ).rejects.toThrow(ForecastOccurrenceAlreadyResolvedError);
    expect(await count('transactions')).toBe(transactionsBefore + 1);
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `rule_id = '${ruleId}' AND scheduled_on = '2026-03-10'`,
      ),
    ).toBe(2);

    // Undo of the discard: the date is pending again.
    const reopened = await new ReopenForecastOccurrenceUseCase(
      decisions,
      clock,
      uuids,
      locator(),
    ).execute({
      actorId: ownerId,
      expectedVersion: discarded.resolution?.version ?? 0,
      occurrenceId: occurrence('2026-02-10'),
      state: 'discarded',
    });
    expect(reopened.state).toBe('projected');
    expect(await pendingIds(50)).toContain(
      `2026-02-10 ${occurrence('2026-02-10')}`,
    );
  });

  /** INV-020, read straight from the tables: initial + non-trashed entries. */
  async function sqlBalance(): Promise<string> {
    const result = await db().query<{ minor: string }>(
      `SELECT (a.initial_balance_minor_units + COALESCE(SUM(
          CASE t.kind WHEN 'income' THEN t.amount_minor_units
                      ELSE -t.amount_minor_units END), 0))::text AS minor
         FROM accounts a
         LEFT JOIN transactions t
           ON t.account_id = a.id AND t.lifecycle <> 'trashed'
        WHERE a.id = $1
        GROUP BY a.initial_balance_minor_units`,
      [accountId],
    );
    return result.rows[0]?.minor ?? 'missing';
  }

  function confirmUseCase(): ConfirmForecastOccurrenceUseCase {
    return new ConfirmForecastOccurrenceUseCase(
      locator(),
      resolutions(),
      references(),
      calendar,
      clock,
      uuids,
    );
  }

  function rescheduleUseCase(): RescheduleForecastOccurrenceUseCase {
    return new RescheduleForecastOccurrenceUseCase(
      locator(),
      resolutions(),
      calendar,
      clock,
      uuids,
    );
  }

  it('undoing a confirmation that replaced a reschedule brings the reschedule back; balances move only on the confirmation', async () => {
    const before = await sqlBalance();
    const transactionsBefore = await count('transactions');
    await new DiscardForecastOccurrenceUseCase(
      locator(),
      resolutions(),
      clock,
      uuids,
    ).execute({
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: occurrence('2026-04-10'),
    });
    await rescheduleUseCase().execute({
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: occurrence('2026-05-10'),
      on: '2026-12-22',
    });
    // INV-020: discard and reschedule never touch a balance.
    expect(await sqlBalance()).toBe(before);
    expect(await count('transactions')).toBe(transactionsBefore);

    const confirmed = await confirmUseCase().execute({
      accountId,
      actorId: ownerId,
      amount: '90.00',
      idempotencyKey: randomUUID(),
      occurredOn: '2026-12-01',
      occurrenceId: occurrence('2026-05-10'),
    });
    expect(BigInt(await sqlBalance())).toBe(BigInt(before) - 9000n);

    const undone = await new UndoForecastOccurrenceRealizationUseCase(
      resolutions(),
      clock,
      uuids,
      locator(),
    ).execute({
      actorId: ownerId,
      expectedVersion: confirmed.resolution?.version ?? 0,
      occurrenceId: occurrence('2026-05-10'),
    });
    expect(undone.state).toBe('rescheduled');
    expect(undone.occurrence.scheduledOn.toString()).toBe('2026-12-22');
    expect(await sqlBalance()).toBe(before);
    const date = `rule_id = '${ruleId}' AND scheduled_on = '2026-05-10'`;
    expect(
      await count(
        'forecast_occurrence_resolutions r JOIN transactions t ON t.id = r.transaction_id',
        `r.${date} AND r.undone_at IS NULL AND t.lifecycle = 'active'`,
      ),
    ).toBe(0);
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `${date} AND undone_at IS NULL AND state = 'rescheduled' AND rescheduled_on = '2026-12-22' AND replaced_by_id IS NULL`,
      ),
    ).toBe(1);
    const projected = (
      await new ListForecastOccurrencesUseCase(
        [new RecurrenceForecastSource(rules())],
        calendar,
        resolutions(),
        new RescheduledOccurrenceSource(resolutions(), rules()),
      ).execute({ actorId: ownerId })
    ).occurrences.map((item) => `${item.scheduledOn.toString()} ${item.id}`);
    expect(projected).toContain(`2026-12-22 ${occurrence('2026-05-10')}`);
  });

  it('a confirmation and a second reschedule racing to replace one reschedule: one wins, one active resolution', async () => {
    await rescheduleUseCase().execute({
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: occurrence('2026-06-10'),
      on: '2026-12-23',
    });
    const transactionsBefore = await count('transactions');
    const raced = await Promise.allSettled([
      confirmUseCase().execute({
        accountId,
        actorId: ownerId,
        amount: '90.00',
        idempotencyKey: randomUUID(),
        occurredOn: '2026-12-01',
        occurrenceId: occurrence('2026-06-10'),
      }),
      rescheduleUseCase().execute({
        actorId: ownerId,
        idempotencyKey: randomUUID(),
        occurrenceId: occurrence('2026-06-10'),
        on: '2026-12-24',
      }),
    ]);
    const won = raced.filter((item) => item.status === 'fulfilled');
    expect(won).toHaveLength(1);
    const lost = raced.find((item) => item.status === 'rejected');
    const reason: unknown = lost?.status === 'rejected' ? lost.reason : null;
    expect(
      reason instanceof ForecastOccurrenceAlreadyResolvedError ||
        reason instanceof ForecastRealizationVersionConflictError,
    ).toBe(true);
    const date = `rule_id = '${ruleId}' AND scheduled_on = '2026-06-10'`;
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `${date} AND undone_at IS NULL`,
      ),
    ).toBe(1);
    const confirmedWon = raced[0].status === 'fulfilled';
    expect(await count('transactions')).toBe(
      transactionsBefore + (confirmedWon ? 1 : 0),
    );
    expect(
      await count(
        'forecast_occurrence_resolutions',
        `${date} AND replaced_by_id IS NOT NULL`,
      ),
    ).toBe(1);
  });

  it('lists an overdue mandatory future event (INV-024)', async () => {
    const overdue = await createEvent('2026-12-05', true);
    const later = new ListOverdueForecastOccurrencesUseCase(
      rules(),
      resolutions(),
      events(),
      { now: (): Date => new Date('2026-12-20T15:00:00.000Z') },
    );
    const page = await later.execute({
      actorId: ownerId,
      limit: 100,
      list: 'pending',
    });
    expect(page.items.some((item) => item.occurrence.eventId === overdue)).toBe(
      true,
    );
  });
});
