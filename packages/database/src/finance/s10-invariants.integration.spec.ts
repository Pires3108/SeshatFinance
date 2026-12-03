import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ArchiveExpiredOptionalEventsUseCase,
  BudgetConsumptionReader,
  CardCycleResolver,
  ChangeForecastEventLifecycleUseCase,
  ChangeRecurrenceRuleLifecycleUseCase,
  ConfirmForecastOccurrenceUseCase,
  CreateBudgetUseCase,
  CreateCreditCardUseCase,
  CreateForecastEventUseCase,
  CreateRecurrenceRuleUseCase,
  DiscardForecastOccurrenceUseCase,
  EventForecastSource,
  ForecastCalendar,
  ForecastEventNotFoundError,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceLocator,
  ForecastOccurrenceNotFoundError,
  GetForecastEventUseCase,
  GetForecastOccurrenceUseCase,
  GetOwnedAccountBalanceUseCase,
  GoalCalendar,
  IdempotencyConflictError,
  ListBudgetsUseCase,
  ListForecastOccurrencesUseCase,
  ListOverdueForecastOccurrencesUseCase,
  ListTemporalTransactionsUseCase,
  PauseRecurrenceRuleUseCase,
  RecurrenceForecastSource,
  RegisterCardPurchaseUseCase,
  RescheduledOccurrenceSource,
  RescheduleForecastEventUseCase,
  RescheduleForecastOccurrenceUseCase,
  ResumeRecurrenceRuleUseCase,
  ReviseRecurrenceRuleUseCase,
  TemporalBudgetEntrySource,
  UndoForecastOccurrenceRealizationUseCase,
  type Clock,
  type ConfirmForecastOccurrenceCommand,
  type ForecastOccurrenceResolutionRepository,
  type ForecastReferenceSources,
  type UserProfileRepository,
} from '@seshat/application';
import {
  Account,
  AccountType,
  Currency,
  FinancialAuditEvent,
  InvalidForecastWindowError,
  Money,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import { PrismaFinancialAuditEventRepository } from '../audit/prisma-financial-audit-event-repository.js';
import { PrismaBudgetRepository } from '../budgets/prisma-budget-repository.js';
import { PrismaCardPurchaseRepository } from '../cards/prisma-card-purchase-repository.js';
import { PrismaCreditCardRepository } from '../cards/prisma-credit-card-repository.js';
import { PrismaCategoryRepository } from '../classifications/prisma-category-repository.js';
import { PrismaCostCenterRepository } from '../classifications/prisma-cost-center-repository.js';
import { PrismaCounterpartyRepository } from '../counterparties/prisma-counterparty-repository.js';
import { PrismaForecastEventRepository } from '../forecasts/prisma-forecast-event-repository.js';
import { PrismaForecastOccurrenceResolutionRepository } from '../forecasts/prisma-forecast-occurrence-resolution-repository.js';
import { PrismaRecurrenceRuleRepository } from '../forecasts/prisma-recurrence-rule-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';
import { PrismaHolidaySettingsRepository } from '../users/prisma-holiday-settings-repository.js';
import { PrismaUserProfileRepository } from '../users/prisma-user-profile-repository.js';

/**
 * Sprint 10 regression (US-064, ADR-045): recurrences, future events,
 * projection, decisions and declared realizations run through the real use
 * cases in PostgreSQL. Every assertion reads the tables with independent
 * SQL: book balance, realized invoice, realized budget and net worth never
 * move on a projection (INV-020), one occurrence has at most one active
 * linked entry (INV-021), the projection stays in the 12-month horizon
 * (INV-023) and an obligation is never archived by time (INV-024).
 */
// 2026-12-01 12:00 in São Paulo: today = 2026-12-01, horizon ends 2027-12-01.
const now = new Date('2026-12-01T15:00:00.000Z');
const clock: Clock = { now: (): Date => now };
const brl = Currency.create('BRL', 2);
const uuids = { generate: (): string => randomUUID() };
const noProfile = { findById: () => Promise.resolve(null) };
const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url));

function clockAt(instant: string): Clock {
  const at = new Date(instant);
  return { now: (): Date => at };
}

describe('S10 invariants in PostgreSQL (INV-020/021/023/024)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let sql: Client | undefined;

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

  const rules = (): PrismaRecurrenceRuleRepository =>
    new PrismaRecurrenceRuleRepository(prisma());
  const events = (): PrismaForecastEventRepository =>
    new PrismaForecastEventRepository(prisma());
  const resolutions = (): PrismaForecastOccurrenceResolutionRepository =>
    new PrismaForecastOccurrenceResolutionRepository(prisma());
  const locator = (): ForecastOccurrenceLocator =>
    new ForecastOccurrenceLocator(rules(), events());
  const calendarAt = (at: Clock = clock): ForecastCalendar =>
    new ForecastCalendar(noProfile, at);

  function references(): ForecastReferenceSources {
    return {
      accounts: new PrismaAccountRepository(prisma()),
      categories: new PrismaCategoryRepository(prisma()),
      costCenters: new PrismaCostCenterRepository(prisma()),
      counterparties: new PrismaCounterpartyRepository(prisma()),
    };
  }

  function confirmer(
    repository: ForecastOccurrenceResolutionRepository = resolutions(),
  ): ConfirmForecastOccurrenceUseCase {
    return new ConfirmForecastOccurrenceUseCase(
      locator(),
      repository,
      references(),
      calendarAt(),
      clock,
      uuids,
    );
  }

  const undo = (): UndoForecastOccurrenceRealizationUseCase =>
    new UndoForecastOccurrenceRealizationUseCase(
      resolutions(),
      clock,
      uuids,
      locator(),
    );
  const discard = (): DiscardForecastOccurrenceUseCase =>
    new DiscardForecastOccurrenceUseCase(
      locator(),
      resolutions(),
      clock,
      uuids,
    );
  const reschedule = (): RescheduleForecastOccurrenceUseCase =>
    new RescheduleForecastOccurrenceUseCase(
      locator(),
      resolutions(),
      calendarAt(),
      clock,
      uuids,
    );
  const getOccurrence = (): GetForecastOccurrenceUseCase =>
    new GetForecastOccurrenceUseCase(locator(), resolutions());

  function projection(at: Clock = clock): ListForecastOccurrencesUseCase {
    const decisions = resolutions();
    return new ListForecastOccurrencesUseCase(
      [
        new RecurrenceForecastSource(rules()),
        new EventForecastSource(events()),
      ],
      calendarAt(at),
      decisions,
      new RescheduledOccurrenceSource(decisions, rules()),
    );
  }

  const overdue = (at: Clock = clock): ListOverdueForecastOccurrencesUseCase =>
    new ListOverdueForecastOccurrencesUseCase(
      rules(),
      resolutions(),
      events(),
      at,
    );

  const archiveJob = (instant: string): ArchiveExpiredOptionalEventsUseCase =>
    new ArchiveExpiredOptionalEventsUseCase(events(), clockAt(instant), uuids);

  /** A holder of their own with one BRL checking account. */
  async function holder(
    initial = '1000.00',
  ): Promise<{ ownerId: string; accountId: string }> {
    const ownerId = randomUUID();
    const accountId = randomUUID();
    await new PrismaAccountRepository(prisma()).insert(
      Account.create({
        color: null,
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
        description: null,
        icon: null,
        id: accountId,
        initialBalance: Money.fromDecimal(initial, brl),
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
    return { accountId, ownerId };
  }

  async function createRule(
    ownerId: string,
    accountId: string | null,
    overrides: Partial<{
      amount: string;
      categoryId: string | null;
      frequency: 'daily' | 'monthly';
      kind: 'income' | 'expense';
      mandatory: boolean;
      startOn: string;
    }> = {},
  ): Promise<string> {
    const created = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendarAt(),
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: overrides.amount ?? '50.00',
      categoryId: overrides.categoryId ?? null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Regra sintética',
      frequency: overrides.frequency ?? 'monthly',
      idempotencyKey: randomUUID(),
      kind: overrides.kind ?? 'expense',
      mandatory: overrides.mandatory ?? true,
      startOn: overrides.startOn ?? '2026-12-01',
    });
    return created.rule.id;
  }

  async function createEvent(
    ownerId: string,
    accountId: string | null,
    dueOn: string | null,
    mandatory: boolean,
  ): Promise<string> {
    const created = await new CreateForecastEventUseCase(
      events(),
      references(),
      calendarAt(),
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '100.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Evento sintético',
      dueOn,
      idempotencyKey: randomUUID(),
      kind: 'income',
      mandatory,
    });
    return created.event.id;
  }

  async function ruleVersion(ruleId: string, ownerId: string): Promise<number> {
    return (await rules().findByIdForOwner(ruleId, ownerId))?.version ?? 0;
  }

  function confirmation(
    ownerId: string,
    accountId: string,
    occurrenceId: string,
    overrides: Partial<ConfirmForecastOccurrenceCommand> = {},
  ): ConfirmForecastOccurrenceCommand {
    return {
      accountId,
      actorId: ownerId,
      amount: '50.00',
      idempotencyKey: randomUUID(),
      occurredOn: '2026-12-01',
      occurrenceId,
      ...overrides,
    };
  }

  async function count(
    table: string,
    where: string,
    values: unknown[] = [],
  ): Promise<number> {
    const result = await db().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ${table} WHERE ${where}`,
      values,
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  /** Book balance: initial balance plus non-trashed entries (minor units). */
  async function sqlBalance(accountId: string): Promise<string> {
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

  /** Net worth in BRL: accounts outside the trash and their entries. */
  async function sqlNetWorth(ownerId: string): Promise<string> {
    const result = await db().query<{ total: string }>(
      `SELECT (
         COALESCE((SELECT SUM(initial_balance_minor_units) FROM accounts
           WHERE owner_id = $1 AND lifecycle <> 'trashed'
             AND currency_code = 'BRL'), 0)
         + COALESCE((SELECT SUM(CASE WHEN t.kind = 'income'
             THEN t.amount_minor_units ELSE -t.amount_minor_units END)
           FROM transactions t JOIN accounts a ON a.id = t.account_id
           WHERE t.owner_id = $1 AND t.lifecycle IN ('active', 'archived')
             AND a.lifecycle <> 'trashed' AND a.currency_code = 'BRL'), 0)
       )::text AS total`,
      [ownerId],
    );
    return result.rows[0]?.total ?? 'missing';
  }

  /** Realized card obligation: purchases minus declared settlements. */
  async function sqlInvoice(ownerId: string, cardId: string): Promise<string> {
    const result = await db().query<{ total: string }>(
      `SELECT ((SELECT COALESCE(SUM(amount_minor_units), 0) FROM card_purchases
                 WHERE owner_id = $1 AND card_id = $2)
             - (SELECT COALESCE(SUM(amount_minor_units), 0)
                  FROM invoice_settlements
                 WHERE owner_id = $1 AND card_id = $2))::text AS total`,
      [ownerId, cardId],
    );
    return result.rows[0]?.total ?? 'missing';
  }

  /** Realized budget of a category in December 2026 (São Paulo). */
  async function sqlBudget(
    ownerId: string,
    categoryId: string,
  ): Promise<string> {
    const result = await db().query<{ total: string }>(
      `SELECT COALESCE(SUM(amount_minor_units), 0)::text AS total
         FROM transactions
        WHERE owner_id = $1 AND kind = 'expense' AND lifecycle <> 'trashed'
          AND (category_id = $2 OR subcategory_id = $2)
          AND (occurred_at AT TIME ZONE 'America/Sao_Paulo')::date
              BETWEEN DATE '2026-12-01' AND DATE '2026-12-31'`,
      [ownerId, categoryId],
    );
    return result.rows[0]?.total ?? 'missing';
  }

  /** Active, non-trashed entries linked to one occurrence (INV-021). */
  async function linkedEntries(
    ruleId: string,
    scheduledOn: string,
  ): Promise<number> {
    return count(
      `forecast_occurrence_resolutions r
         JOIN transactions t ON t.id = r.transaction_id`,
      `r.rule_id = $1 AND r.scheduled_on = $2 AND r.undone_at IS NULL
         AND t.lifecycle = 'active'`,
      [ruleId, scheduledOn],
    );
  }

  /** No occurrence of any holder has two active linked entries. */
  async function duplicatedOccurrences(): Promise<number> {
    const result = await db().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM (
         SELECT COALESCE(r.rule_id::text || r.scheduled_on::text,
                         r.forecast_event_id::text) AS occurrence
           FROM forecast_occurrence_resolutions r
           JOIN transactions t ON t.id = r.transaction_id
          WHERE r.undone_at IS NULL AND t.lifecycle = 'active'
          GROUP BY 1 HAVING COUNT(*) > 1) AS duplicated`,
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  it('INV-020: rules, events, projection, discard and reschedule never change balance, realized invoice, realized budget or net worth', async () => {
    const { accountId, ownerId } = await holder();
    const profiles = new PrismaUserProfileRepository(prisma());
    await profiles.upsert({
      createdAt: now,
      displayName: null,
      id: ownerId,
      locale: 'pt-BR',
      presentationCurrency: 'BRL',
      refundPresentation: 'separate-income',
      timeZone: 'America/Sao_Paulo',
      updatedAt: now,
      version: 1,
    });
    // A category with a budget, a card paid from the account with one
    // purchase, and one realized expense in the category.
    const categoryId = randomUUID();
    await prisma().category.create({
      data: {
        createdAt: now,
        id: categoryId,
        name: 'Moradia',
        ownerId,
        updatedAt: now,
      },
    });
    const goalCalendar = new GoalCalendar(profiles, clock);
    const budgetReader = new BudgetConsumptionReader(
      new TemporalBudgetEntrySource(
        new ListTemporalTransactionsUseCase(
          new PrismaTransactionRepository(prisma()),
          profiles,
        ),
      ),
      goalCalendar,
    );
    await new CreateBudgetUseCase(
      new PrismaBudgetRepository(prisma()),
      { isOwned: () => Promise.resolve(true) },
      budgetReader,
      goalCalendar,
      uuids,
    ).execute({
      actorId: ownerId,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      dimension: { id: categoryId, kind: 'category' },
      idempotencyKey: randomUUID(),
      limit: '500.00',
      name: 'Moradia',
    });
    await prisma().transaction.create({
      data: {
        accountId,
        amountMinorUnits: '4000',
        categoryId,
        createdAt: now,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        id: randomUUID(),
        kind: 'expense',
        occurredAt: new Date('2026-12-01T13:00:00.000Z'),
        ownerId,
        updatedAt: now,
      },
    });
    const accounts = new PrismaAccountRepository(prisma());
    const cards = new PrismaCreditCardRepository(prisma());
    const card = await new CreateCreditCardUseCase(
      accounts,
      cards,
      clock,
      uuids,
    ).execute({
      actorId: ownerId,
      brand: 'Visa',
      closingDay: 28,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      dueDay: 7,
      limit: '1000.00',
      name: 'Cartão S10',
      paymentAccountId: accountId,
    });
    await new RegisterCardPurchaseUseCase(
      cards,
      new PrismaCardPurchaseRepository(prisma()),
      new PrismaCategoryRepository(prisma()),
      new CardCycleResolver(
        profiles,
        new PrismaHolidaySettingsRepository(prisma()),
      ),
      clock,
      uuids,
    ).execute({
      actorId: ownerId,
      amount: '120.35',
      cardId: card.id,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Compra',
      idempotencyKey: randomUUID(),
      occurredAt: new Date('2026-11-20T14:00:00.000Z'),
    });

    const snapshot = async (): Promise<string[]> => [
      await sqlBalance(accountId),
      await sqlInvoice(ownerId, card.id),
      await sqlBudget(ownerId, categoryId),
      await sqlNetWorth(ownerId),
      String(await count('transactions', 'owner_id = $1', [ownerId])),
    ];
    const budgetRealized = async (): Promise<string> => {
      const [view] = await new ListBudgetsUseCase(
        new PrismaBudgetRepository(prisma()),
        budgetReader,
      ).execute({ actorId: ownerId });
      return view?.consumption?.realized.toMinorUnits().toString() ?? 'none';
    };
    const start = await snapshot();
    expect(start).toEqual(['96000', '12035', '4000', '96000', '1']);
    expect(await budgetRealized()).toBe('4000');

    // An expense rule on the card's payment account and the budgeted
    // category, an income rule and three events: nothing is realized.
    const expenseRule = await createRule(ownerId, accountId, {
      amount: '700.00',
      categoryId,
    });
    await createRule(ownerId, accountId, {
      amount: '300.00',
      kind: 'income',
      mandatory: false,
    });
    await createEvent(ownerId, accountId, '2026-12-10', false);
    await createEvent(ownerId, accountId, '2026-12-15', true);
    await createEvent(ownerId, accountId, null, false);
    expect(await snapshot()).toEqual(start);

    const view = await projection().execute({ actorId: ownerId });
    expect(view.occurrences.length).toBe(12 + 12 + 2);
    expect(view.totals[0]?.expense.toDecimal()).toBe('8400.00');
    expect(await snapshot()).toEqual(start);
    expect(await budgetRealized()).toBe('4000');

    // Discarding and rescheduling are decisions, never entries.
    await discard().execute({
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: `r.${expenseRule}.1.2027-01-01`,
    });
    await reschedule().execute({
      actorId: ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: `r.${expenseRule}.1.2027-02-01`,
      on: '2027-02-20',
    });
    await projection().execute({ actorId: ownerId });
    expect(await snapshot()).toEqual(start);

    // Only the declared realization is an ordinary expense: the balance,
    // the budget and net worth move once by its amount; the invoice not.
    const confirmed = await confirmer().execute(
      confirmation(ownerId, accountId, `r.${expenseRule}.1.2026-12-01`, {
        amount: '710.00',
        categoryId,
      }),
    );
    expect(await snapshot()).toEqual(['25000', '12035', '75000', '25000', '2']);
    expect(await budgetRealized()).toBe('75000');
    expect(
      await new GetOwnedAccountBalanceUseCase(
        accounts,
        new PrismaTransactionRepository(prisma()),
      ).execute(accountId, ownerId),
    ).toEqual(Money.fromDecimal('250.00', brl));

    // Undoing puts every figure back where it was.
    await undo().execute({
      actorId: ownerId,
      expectedVersion: confirmed.resolution?.version ?? 0,
      occurrenceId: `r.${expenseRule}.1.2026-12-01`,
    });
    expect((await snapshot()).slice(0, 4)).toEqual(start.slice(0, 4));
    expect(await budgetRealized()).toBe('4000');
  });

  it('INV-021: five concurrent confirmations with distinct keys persist exactly one active linked entry', async () => {
    const { accountId, ownerId } = await holder();
    const ruleId = await createRule(ownerId, accountId);
    const id = `r.${ruleId}.1.2026-12-01`;
    const before = await sqlBalance(accountId);
    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        confirmer().execute(confirmation(ownerId, accountId, id)),
      ),
    );
    expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    );
    for (const item of outcomes) {
      if (item.status === 'rejected') {
        expect(item.reason).toBeInstanceOf(
          ForecastOccurrenceAlreadyResolvedError,
        );
      }
    }
    expect(await linkedEntries(ruleId, '2026-12-01')).toBe(1);
    expect(BigInt(await sqlBalance(accountId)) - BigInt(before)).toBe(-5000n);
    expect(await duplicatedOccurrences()).toBe(0);
  });

  it('INV-021: five concurrent confirmations with one key persist one entry and answer it or a conflict', async () => {
    const { accountId, ownerId } = await holder();
    const ruleId = await createRule(ownerId, accountId);
    const id = `r.${ruleId}.1.2026-12-01`;
    const key = randomUUID();
    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        confirmer().execute(
          confirmation(ownerId, accountId, id, { idempotencyKey: key }),
        ),
      ),
    );
    const fulfilled = outcomes.flatMap((item) =>
      item.status === 'fulfilled' ? [item.value] : [],
    );
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    // Every answer is the original record; a concurrent run gets 409.
    expect(
      new Set(fulfilled.map((item) => item.resolution?.transactionId)).size,
    ).toBe(1);
    for (const item of outcomes) {
      if (item.status === 'rejected') {
        expect(
          item.reason instanceof IdempotencyConflictError ||
            item.reason instanceof ForecastOccurrenceAlreadyResolvedError,
        ).toBe(true);
      }
    }
    expect(await linkedEntries(ruleId, '2026-12-01')).toBe(1);
    expect(
      await count('idempotency_records', 'key = $1', [key.toLowerCase()]),
    ).toBe(1);
    expect(await duplicatedOccurrences()).toBe(0);
  });

  it('INV-021: after a revise from today, five concurrent confirmations of the new version write nothing', async () => {
    const { accountId, ownerId } = await holder();
    const ruleId = await createRule(ownerId, accountId);
    await confirmer().execute(
      confirmation(ownerId, accountId, `r.${ruleId}.1.2026-12-01`),
    );
    await new ReviseRecurrenceRuleUseCase(
      rules(),
      references(),
      calendarAt(),
      clock,
      uuids,
    ).execute({
      actorId: ownerId,
      amount: '55.00',
      effectiveFrom: '2026-12-01',
      expectedVersion: await ruleVersion(ruleId, ownerId),
      ruleId,
    });
    const before = await sqlBalance(accountId);
    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        confirmer().execute(
          confirmation(ownerId, accountId, `r.${ruleId}.2.2026-12-01`),
        ),
      ),
    );
    for (const item of outcomes) {
      expect(item.status).toBe('rejected');
      if (item.status === 'rejected') {
        expect(item.reason).toBeInstanceOf(
          ForecastOccurrenceAlreadyResolvedError,
        );
      }
    }
    expect(await sqlBalance(accountId)).toBe(before);
    expect(await linkedEntries(ruleId, '2026-12-01')).toBe(1);
    // The next date belongs to v2 and is still confirmable once.
    await confirmer().execute(
      confirmation(ownerId, accountId, `r.${ruleId}.2.2027-01-01`),
    );
    expect(await linkedEntries(ruleId, '2027-01-01')).toBe(1);
  });

  it('INV-021: the database itself refuses a second active resolution of a confirmed date, in any version', async () => {
    // The rule lock already serializes the use case, so this direct insert
    // is what fails when the partial unique index is missing.
    const { accountId, ownerId } = await holder();
    const ruleId = await createRule(ownerId, accountId);
    await confirmer().execute(
      confirmation(ownerId, accountId, `r.${ruleId}.1.2026-12-01`),
    );
    const insert = (version: number): Promise<unknown> =>
      db().query(
        `INSERT INTO forecast_occurrence_resolutions
           (id, owner_id, source, rule_id, rule_version, scheduled_on, state,
            transaction_id, projected_snapshot, created_at, version)
         VALUES ($1, $2, 'recurrence', $3, $4, '2026-12-01', 'discarded',
                 NULL, '{}'::jsonb, now(), 1)`,
        [randomUUID(), ownerId, ruleId, version],
      );
    await expect(insert(1)).rejects.toThrow(
      /forecast_occurrence_resolutions_active_rule_key/u,
    );
    await expect(insert(2)).rejects.toThrow(
      /forecast_occurrence_resolutions_active_rule_key/u,
    );
    expect(await linkedEntries(ruleId, '2026-12-01')).toBe(1);
    expect(
      await count(
        'forecast_occurrence_resolutions',
        'rule_id = $1 AND undone_at IS NULL',
        [ruleId],
      ),
    ).toBe(1);
  });

  it('INV-021: the schema has the partial unique indexes of the active resolution', async () => {
    const result = await db().query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'forecast_occurrence_resolutions'
        ORDER BY indexname`,
    );
    const byName = new Map(
      result.rows.map((row) => [row.indexname, row.indexdef]),
    );
    const ruleKey = byName.get(
      'forecast_occurrence_resolutions_active_rule_key',
    );
    expect(ruleKey).toMatch(/CREATE UNIQUE INDEX/u);
    expect(ruleKey).toMatch(/\(owner_id, rule_id, scheduled_on\)/u);
    expect(ruleKey).toMatch(/undone_at IS NULL/u);
    expect(ruleKey).toMatch(/source\)::text = 'recurrence'/u);
    const eventKey = byName.get(
      'forecast_occurrence_resolutions_active_event_key',
    );
    expect(eventKey).toMatch(/CREATE UNIQUE INDEX/u);
    expect(eventKey).toMatch(/\(forecast_event_id\)/u);
    expect(eventKey).toMatch(/undone_at IS NULL/u);
    // One transaction declares at most one occurrence.
    expect(
      byName.get('forecast_occurrence_resolutions_transaction_id_key'),
    ).toMatch(/CREATE UNIQUE INDEX .*\(transaction_id\)/u);
    // Occurrences are computed on read: no table materializes them.
    const tables = await db().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE '%occurrence%'
        ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      'forecast_occurrence_resolutions',
    ]);
  });

  it('INV-023: the projection stays in [today, today + 12 months) and a wider window is refused', async () => {
    const { accountId, ownerId } = await holder();
    const daily = await createRule(ownerId, accountId, {
      frequency: 'daily',
      startOn: '2026-01-01',
    });
    const monthly = await createRule(ownerId, accountId, {
      startOn: '2027-01-31',
    });
    await createEvent(ownerId, accountId, '2027-11-30', false);
    const view = await projection().execute({ actorId: ownerId });
    const dates = view.occurrences.map((item) => item.scheduledOn.toString());
    expect(view.horizon.from.toString()).toBe('2026-12-01');
    expect(view.horizon.toExclusive.toString()).toBe('2027-12-01');
    expect(
      dates.every((date) => date >= '2026-12-01' && date < '2027-12-01'),
    ).toBe(true);
    const ofDaily = view.occurrences.filter((item) => item.ruleId === daily);
    expect(ofDaily).toHaveLength(365);
    expect(ofDaily[0]?.scheduledOn.toString()).toBe('2026-12-01');
    expect(ofDaily.at(-1)?.scheduledOn.toString()).toBe('2027-11-30');
    expect(
      view.occurrences
        .filter((item) => item.ruleId === monthly)
        .map((item) => item.scheduledOn.toString())
        .slice(0, 3),
    ).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(dates).toContain('2027-11-30');

    await expect(
      projection().execute({ actorId: ownerId, to: '2027-12-01' }),
    ).resolves.toBeDefined();
    await expect(
      projection().execute({ actorId: ownerId, to: '2027-12-02' }),
    ).rejects.toThrow(InvalidForecastWindowError);
    await expect(
      projection().execute({ actorId: ownerId, from: '2026-11-30' }),
    ).rejects.toThrow(InvalidForecastWindowError);

    // One millisecond before midnight in São Paulo, today is still 30/11.
    const lastInstant = clockAt('2026-12-01T02:59:59.999Z');
    expect(
      (
        await projection(lastInstant).execute({ actorId: ownerId })
      ).horizon.toExclusive.toString(),
    ).toBe('2027-11-30');
    const firstInstant = clockAt('2026-12-01T03:00:00.000Z');
    expect(
      (
        await projection(firstInstant).execute({ actorId: ownerId })
      ).horizon.toExclusive.toString(),
    ).toBe('2027-12-01');
  });

  it('INV-024: an obligation is still pending 48 h and 14 days after due, after the archive job; an undated event stays active', async () => {
    const { accountId, ownerId } = await holder();
    const obligation = await createEvent(
      ownerId,
      accountId,
      '2026-12-10',
      true,
    );
    const optional = await createEvent(ownerId, accountId, '2026-12-10', false);
    const undated = await createEvent(ownerId, accountId, null, false);
    const rule = await createRule(ownerId, accountId, {
      startOn: '2026-12-10',
    });
    const lifecycle = async (id: string): Promise<string> =>
      (
        await db().query<{ lifecycle: string }>(
          'SELECT lifecycle FROM forecast_events WHERE id = $1',
          [id],
        )
      ).rows[0]?.lifecycle ?? 'missing';
    const transactions = await count('transactions', 'owner_id = $1', [
      ownerId,
    ]);
    // 2026-12-10 in São Paulo falls due at 2026-12-11T03:00:00.000Z.
    for (const instant of [
      '2026-12-13T03:00:00.000Z',
      '2026-12-25T03:00:00.000Z',
      '2027-06-01T00:00:00.000Z',
    ]) {
      await archiveJob(instant).execute();
      expect(await lifecycle(obligation)).toBe('active');
      expect(await lifecycle(undated)).toBe('active');
      const page = await overdue(clockAt(instant)).execute({
        actorId: ownerId,
        limit: 100,
        list: 'pending',
      });
      const pending = new Map(
        page.items.map((item) => [item.occurrence.id, item.status]),
      );
      expect(pending.get(`e.${obligation}`)).toBe('overdue');
      expect(pending.get(`r.${rule}.1.2026-12-10`)).toBe('overdue');
      expect(pending.has(`e.${optional}`)).toBe(false);
      const archived = await overdue(clockAt(instant)).execute({
        actorId: ownerId,
        limit: 100,
        list: 'archived',
      });
      const archivedIds = archived.items.map((item) => item.occurrence.id);
      expect(archivedIds).not.toContain(`e.${obligation}`);
      expect(archivedIds).not.toContain(`r.${rule}.1.2026-12-10`);
      const status = await new GetForecastEventUseCase(
        events(),
        clockAt(instant),
        resolutions(),
      ).execute({ actorId: ownerId, eventId: undated });
      expect(status.status).toBe('undated');
    }
    // The optional dated event was persisted as archived at 14 days.
    expect(await lifecycle(optional)).toBe('archived');
    expect(await count('transactions', 'owner_id = $1', [ownerId])).toBe(
      transactions,
    );
  });

  it('only the explicit realization command creates a resolution: time, the worker and reads leave the occurrence projected', async () => {
    const { accountId, ownerId } = await holder();
    const rule = await createRule(ownerId, accountId, {
      startOn: '2026-12-05',
    });
    const optional = await createEvent(ownerId, accountId, '2026-12-03', false);
    const balance = await sqlBalance(accountId);
    for (const instant of [
      '2026-12-06T03:00:00.000Z',
      '2026-12-20T00:00:00.000Z',
      '2027-01-20T00:00:00.000Z',
    ]) {
      const later = clockAt(instant);
      await archiveJob(instant).execute();
      await projection(later).execute({ actorId: ownerId });
      await overdue(later).execute({ actorId: ownerId, list: 'pending' });
      await overdue(later).execute({ actorId: ownerId, list: 'archived' });
    }
    expect(
      await count('forecast_occurrence_resolutions', 'owner_id = $1', [
        ownerId,
      ]),
    ).toBe(0);
    expect(await count('transactions', 'owner_id = $1', [ownerId])).toBe(0);
    expect(await sqlBalance(accountId)).toBe(balance);
    const state = await getOccurrence().execute({
      actorId: ownerId,
      occurrenceId: `r.${rule}.1.2026-12-05`,
    });
    expect(state.state).toBe('projected');
    const pending = await overdue(clockAt('2027-01-20T00:00:00.000Z')).execute({
      actorId: ownerId,
      limit: 100,
      list: 'pending',
    });
    expect(pending.items.map((item) => item.occurrence.id)).toContain(
      `r.${rule}.1.2026-12-05`,
    );
    // The worker only archives the optional event; it never confirms it.
    expect(
      await count('forecast_events', "id = $1 AND lifecycle = 'archived'", [
        optional,
      ]),
    ).toBe(1);
  });

  it('revising, pausing, resuming, ending or trashing a rule never changes a confirmed transaction', async () => {
    const { accountId, ownerId } = await holder();
    const ruleId = await createRule(ownerId, accountId);
    const confirmed = await confirmer().execute(
      confirmation(ownerId, accountId, `r.${ruleId}.1.2026-12-01`, {
        amount: '52.30',
      }),
    );
    const transactionId = confirmed.resolution?.transactionId ?? '';
    const entry = async (): Promise<unknown> =>
      (
        await db().query(
          `SELECT kind::text, amount_minor_units::text AS amount, occurred_at,
                  lifecycle::text, version
             FROM transactions WHERE id = $1`,
          [transactionId],
        )
      ).rows[0];
    const stored = await entry();
    const balance = await sqlBalance(accountId);
    const change = async (step: () => Promise<unknown>): Promise<void> => {
      await step();
      expect(await entry()).toEqual(stored);
      expect(await sqlBalance(accountId)).toBe(balance);
      expect(await linkedEntries(ruleId, '2026-12-01')).toBe(1);
    };
    const version = (): Promise<number> => ruleVersion(ruleId, ownerId);
    await change(async () =>
      new ReviseRecurrenceRuleUseCase(
        rules(),
        references(),
        calendarAt(),
        clock,
        uuids,
      ).execute({
        actorId: ownerId,
        amount: '99.00',
        effectiveFrom: '2026-12-01',
        expectedVersion: await version(),
        ruleId,
      }),
    );
    await change(async () =>
      new PauseRecurrenceRuleUseCase(
        rules(),
        calendarAt(),
        clock,
        uuids,
      ).execute({
        actorId: ownerId,
        expectedVersion: await version(),
        from: '2027-02-01',
        ruleId,
      }),
    );
    await change(async () =>
      new ResumeRecurrenceRuleUseCase(
        rules(),
        calendarAt(),
        clock,
        uuids,
      ).execute({
        actorId: ownerId,
        expectedVersion: await version(),
        from: '2027-03-01',
        ruleId,
      }),
    );
    const lifecycle = new ChangeRecurrenceRuleLifecycleUseCase(
      rules(),
      calendarAt(),
      clock,
      uuids,
    );
    await change(async () =>
      lifecycle.execute({
        action: 'end',
        actorId: ownerId,
        expectedVersion: await version(),
        ruleId,
      }),
    );
    await change(async () =>
      lifecycle.execute({
        action: 'trash',
        actorId: ownerId,
        expectedVersion: await version(),
        ruleId,
      }),
    );
    // A trashed rule projects nothing; the confirmation remains.
    const view = await projection().execute({ actorId: ownerId });
    expect(view.occurrences.filter((item) => item.ruleId === ruleId)).toEqual(
      [],
    );
    expect(
      (
        await getOccurrence().execute({
          actorId: ownerId,
          occurrenceId: `r.${ruleId}.1.2026-12-01`,
        })
      ).state,
    ).toBe('confirmed');
  });

  it('RF-058: transaction history alone produces an empty projection', async () => {
    const { accountId, ownerId } = await holder();
    for (const month of ['09', '10', '11']) {
      await prisma().transaction.create({
        data: {
          accountId,
          amountMinorUnits: '5000',
          createdAt: now,
          currencyCode: 'BRL',
          currencyMinorUnitScale: 2,
          description: 'Academia',
          id: randomUUID(),
          kind: 'expense',
          occurredAt: new Date(`2026-${month}-05T13:00:00.000Z`),
          ownerId,
          updatedAt: now,
        },
      });
    }
    const view = await projection().execute({ actorId: ownerId });
    expect(view.occurrences).toEqual([]);
    expect(view.totals).toEqual([]);
    const pending = await overdue().execute({
      actorId: ownerId,
      list: 'pending',
    });
    expect(pending.items).toEqual([]);
  });

  it('ADR-045: changing the profile zone afterwards does not move the stored occurrences', async () => {
    const { accountId, ownerId } = await holder();
    const inZone = (timeZone: string): ForecastCalendar =>
      new ForecastCalendar(
        {
          findById: () => Promise.resolve({ timeZone }),
        } as unknown as UserProfileRepository,
        clock,
      );
    const created = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      inZone('America/Sao_Paulo'),
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '50.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Academia',
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2026-12-31',
    });
    const read = async (timeZone: string): Promise<string[]> =>
      (
        await new ListForecastOccurrencesUseCase(
          [new RecurrenceForecastSource(rules())],
          inZone(timeZone),
          resolutions(),
        ).execute({ actorId: ownerId })
      ).occurrences.map(
        (item) => `${item.id} ${item.scheduledOn.toString()} ${item.timeZone}`,
      );
    const inSaoPaulo = await read('America/Sao_Paulo');
    expect(inSaoPaulo[0]).toBe(
      `r.${created.rule.id}.1.2026-12-31 2026-12-31 America/Sao_Paulo`,
    );
    expect(await read('America/New_York')).toEqual(inSaoPaulo);
    expect(await read('Asia/Tokyo')).toEqual(inSaoPaulo);
    expect(
      await count(
        'recurrence_rules',
        "id = $1 AND time_zone = 'America/Sao_Paulo'",
        [created.rule.id],
      ),
    ).toBe(1);
  });

  it('only the confirmation use case writes a confirmed resolution (static check)', async () => {
    const callers = new Map<string, string[]>();
    const patterns = [
      'ForecastOccurrenceResolution.confirm(',
      '.confirmAtomically(',
    ];
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          if (
            !['node_modules', 'dist', '.next', 'generated'].includes(entry.name)
          ) {
            await visit(path);
          }
          continue;
        }
        if (
          !/\.tsx?$/u.test(entry.name) ||
          /\.(spec|e2e|test)\./u.test(entry.name)
        ) {
          continue;
        }
        if (entry.name.includes('test-store')) continue;
        const source = await readFile(path, 'utf8');
        for (const pattern of patterns) {
          if (source.includes(pattern)) {
            const file = relative(repositoryRoot, path).replaceAll('\\', '/');
            callers.set(pattern, [...(callers.get(pattern) ?? []), file]);
          }
        }
      }
    };
    for (const root of ['apps', 'packages']) {
      await visit(join(repositoryRoot, root));
    }
    expect(callers.get('ForecastOccurrenceResolution.confirm(')).toEqual([
      'packages/application/src/forecasts/realize-forecast-occurrence.ts',
    ]);
    expect([...(callers.get('.confirmAtomically(') ?? [])].sort()).toEqual([
      'apps/api/src/forecasts/lazy-forecast-occurrence-resolution-repository.ts',
      'packages/application/src/forecasts/realize-forecast-occurrence.ts',
    ]);
  });

  it('a failure after the entry is written leaves no entry, resolution, audit or idempotency key', async () => {
    const { accountId, ownerId } = await holder();
    const rule = await createRule(ownerId, accountId);
    const id = `r.${rule}.1.2026-12-01`;
    const real = resolutions();
    // The entry and the resolution are inserted, then the repeated audit
    // ids violate their primary key inside the same transaction.
    const failing = new Proxy(real, {
      get(target, property, receiver): unknown {
        if (property === 'confirmAtomically') {
          return (
            ...[request, write, response]: Parameters<
              PrismaForecastOccurrenceResolutionRepository['confirmAtomically']
            >
          ) =>
            target.confirmAtomically(
              request,
              {
                ...write,
                auditEvents: [...write.auditEvents, ...write.auditEvents],
              },
              response,
            );
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const key = randomUUID();
    const balance = await sqlBalance(accountId);
    await expect(
      confirmer(failing).execute(
        confirmation(ownerId, accountId, id, { idempotencyKey: key }),
      ),
    ).rejects.toThrow();
    expect(await count('transactions', 'owner_id = $1', [ownerId])).toBe(0);
    expect(
      await count('forecast_occurrence_resolutions', 'owner_id = $1', [
        ownerId,
      ]),
    ).toBe(0);
    expect(
      await count('idempotency_records', 'key = $1', [key.toLowerCase()]),
    ).toBe(0);
    expect(
      await count(
        'financial_audit_events',
        "owner_id = $1 AND resource_type IN ('transaction', 'forecast-occurrence')",
        [ownerId],
      ),
    ).toBe(0);
    expect(await sqlBalance(accountId)).toBe(balance);
    expect(
      (await getOccurrence().execute({ actorId: ownerId, occurrenceId: id }))
        .state,
    ).toBe('projected');
    // The same key then succeeds once.
    await confirmer().execute(
      confirmation(ownerId, accountId, id, { idempotencyKey: key }),
    );
    expect(await linkedEntries(rule, '2026-12-01')).toBe(1);
  });

  it('INV-001: another holder cannot read, confirm, reschedule, discard or undo; confirm and undo are audited in the chain', async () => {
    const { accountId, ownerId } = await holder();
    const stranger = await holder();
    const rule = await createRule(ownerId, accountId);
    const event = await createEvent(ownerId, accountId, '2026-12-20', true);
    const id = `r.${rule}.1.2026-12-01`;
    const audits = (): Promise<number> =>
      count('financial_audit_events', 'owner_id = $1', [ownerId]);
    const before = await audits();

    await expect(
      getOccurrence().execute({ actorId: stranger.ownerId, occurrenceId: id }),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      confirmer().execute(
        confirmation(stranger.ownerId, stranger.accountId, id),
      ),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      reschedule().execute({
        actorId: stranger.ownerId,
        idempotencyKey: randomUUID(),
        occurrenceId: id,
        on: '2026-12-20',
      }),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      discard().execute({
        actorId: stranger.ownerId,
        idempotencyKey: randomUUID(),
        occurrenceId: id,
      }),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      new RescheduleForecastEventUseCase(
        events(),
        calendarAt(),
        clock,
        uuids,
      ).execute({
        actorId: stranger.ownerId,
        dueOn: '2026-12-21',
        eventId: event,
        expectedVersion: 1,
      }),
    ).rejects.toThrow(ForecastEventNotFoundError);
    await expect(
      new ChangeForecastEventLifecycleUseCase(events(), clock, uuids).execute({
        action: 'trash',
        actorId: stranger.ownerId,
        eventId: event,
        expectedVersion: 1,
      }),
    ).rejects.toThrow(ForecastEventNotFoundError);
    await expect(
      new PauseRecurrenceRuleUseCase(
        rules(),
        calendarAt(),
        clock,
        uuids,
      ).execute({
        actorId: stranger.ownerId,
        expectedVersion: 1,
        from: '2026-12-01',
        ruleId: rule,
      }),
    ).rejects.toThrow();
    const strangerView = await projection().execute({
      actorId: stranger.ownerId,
    });
    expect(strangerView.occurrences).toHaveLength(0);
    expect(await audits()).toBe(before);
    expect(
      await count('forecast_occurrence_resolutions', 'owner_id = $1', [
        stranger.ownerId,
      ]),
    ).toBe(0);

    // The holder's confirmation: the entry and the resolution are audited.
    const confirmed = await confirmer().execute(
      confirmation(ownerId, accountId, id),
    );
    const resolutionId = confirmed.resolution?.id ?? '';
    const transactionId = confirmed.resolution?.transactionId ?? '';
    expect(await audits()).toBe(before + 2);
    await expect(
      undo().execute({
        actorId: stranger.ownerId,
        expectedVersion: confirmed.resolution?.version ?? 0,
        occurrenceId: id,
      }),
    ).rejects.toThrow();
    expect(await linkedEntries(rule, '2026-12-01')).toBe(1);
    await undo().execute({
      actorId: ownerId,
      expectedVersion: confirmed.resolution?.version ?? 0,
      occurrenceId: id,
    });
    expect(await audits()).toBe(before + 4);
    const actions = await db().query<{ resource_id: string; action: string }>(
      `SELECT resource_id, action::text AS action FROM financial_audit_events
        WHERE owner_id = $1 AND resource_id IN ($2, $3)
        ORDER BY owner_sequence`,
      [ownerId, resolutionId, transactionId],
    );
    expect(
      actions.rows.map((row) => [
        row.resource_id === resolutionId ? 'resolution' : 'transaction',
        row.action,
      ]),
    ).toEqual([
      ['transaction', 'created'],
      ['resolution', 'created'],
      ['transaction', 'moved-to-trash'],
      ['resolution', 'updated'],
    ]);
    const chain = await new PrismaFinancialAuditEventRepository(
      prisma(),
    ).verifyChainForOwner(ownerId);
    expect(chain.firstInvalidSequence).toBeNull();
    expect(chain.checkedEvents).toBe(BigInt(await audits()));
  });
});
