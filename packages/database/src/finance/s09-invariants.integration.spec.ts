import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  ChangeInvestmentEventLifecycleUseCase,
  ChangeInvestmentLifecycleUseCase,
  CreateInvestmentUseCase,
  CreateManualExchangeQuoteUseCase,
  GetNetWorthUseCase,
  GetOwnedAccountBalanceUseCase,
  GetOwnedBalanceSummaryUseCase,
  InvestmentCalendar,
  InvestmentCustodyExceededError,
  InvestmentNotFoundError,
  ReadInvestmentPositionUseCase,
  ListOwnedManualExchangeQuotesUseCase,
  RecordInvestmentEventUseCase,
  ReportInvestmentCurrentValueUseCase,
  type InvestmentEventRepository,
  type RecordInvestmentEventCommand,
  type UserProfileRepository,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { PrismaInvestmentCurrentValueRepository } from '../investments/prisma-investment-current-value-repository.js';
import { PrismaInvestmentEventRepository } from '../investments/prisma-investment-event-repository.js';
import { PrismaInvestmentRepository } from '../investments/prisma-investment-repository.js';
import { PrismaManualExchangeQuoteRepository } from '../money/prisma-manual-exchange-quote-repository.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';

/**
 * Sprint 9 regression (US-058): investments, events, declared values and
 * net worth run through the real use cases in PostgreSQL, and every step is
 * checked against an independent SQL computation of net worth and custody
 * (INV-027, INV-028, INV-029, INV-049).
 */
const now = new Date('2026-11-30T15:00:00.000Z');
const clock = { now: (): Date => now };
const identifiers = { generate: (): string => randomUUID() };
const profiles = {
  findById: () => Promise.resolve({ timeZone: 'America/Sao_Paulo' }),
} as unknown as UserProfileRepository;

describe('S09 invariants in PostgreSQL (INV-027/028/029/049)', () => {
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
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  function kit(events: InvestmentEventRepository = eventRepository()): {
    record: RecordInvestmentEventUseCase;
    eventLifecycle: ChangeInvestmentEventLifecycleUseCase;
    lifecycle: ChangeInvestmentLifecycleUseCase;
    report: ReportInvestmentCurrentValueUseCase;
    netWorth: GetNetWorthUseCase;
    quotes: CreateManualExchangeQuoteUseCase;
  } {
    const investments = new PrismaInvestmentRepository(prisma());
    const accounts = new PrismaAccountRepository(prisma());
    const values = new PrismaInvestmentCurrentValueRepository(prisma());
    const quotes = new PrismaManualExchangeQuoteRepository(prisma());
    const calendar = new InvestmentCalendar(profiles, clock);
    return {
      eventLifecycle: new ChangeInvestmentEventLifecycleUseCase(
        events,
        clock,
        identifiers,
      ),
      lifecycle: new ChangeInvestmentLifecycleUseCase(
        investments,
        clock,
        identifiers,
      ),
      netWorth: new GetNetWorthUseCase(
        new GetOwnedBalanceSummaryUseCase(
          accounts,
          new GetOwnedAccountBalanceUseCase(
            accounts,
            new PrismaTransactionRepository(prisma()),
          ),
        ),
        investments,
        eventRepository(),
        values,
        new ListOwnedManualExchangeQuotesUseCase(quotes),
        calendar,
        clock,
      ),
      quotes: new CreateManualExchangeQuoteUseCase(quotes, clock, identifiers),
      record: new RecordInvestmentEventUseCase(
        investments,
        accounts,
        events,
        clock,
        identifiers,
      ),
      report: new ReportInvestmentCurrentValueUseCase(
        investments,
        values,
        calendar,
        clock,
        identifiers,
      ),
    };
  }

  function eventRepository(): PrismaInvestmentEventRepository {
    return new PrismaInvestmentEventRepository(prisma());
  }

  async function account(
    ownerId: string,
    initial: string,
    currency = 'BRL',
  ): Promise<string> {
    const id = randomUUID();
    await prisma()
      .$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, created_at, updated_at) VALUES (${id}::uuid, ${ownerId}::uuid, 'Synthetic', 'checking-account', ${initial}::numeric, ${currency}, 2, ${now}, ${now})`;
    return id;
  }

  async function stock(ownerId: string, type = 'stock'): Promise<string> {
    const created = await new CreateInvestmentUseCase(
      new PrismaInvestmentRepository(prisma()),
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      code: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      idempotencyKey: randomUUID(),
      institution: 'Corretora Exemplo',
      liquidity: { kind: 'daily' },
      name: 'Ativo sintético',
      startDate: '2026-01-02',
      type,
    });
    return created.id;
  }

  function command(
    ownerId: string,
    investmentId: string,
    overrides: Partial<RecordInvestmentEventCommand> = {},
  ): RecordInvestmentEventCommand {
    return {
      accountId: null,
      actorId: ownerId,
      amount: '1500.00',
      idempotencyKey: randomUUID(),
      investmentId,
      kind: 'contribution',
      occurredAt: new Date('2026-03-10T15:00:00.000Z'),
      quantity: '100',
      timeZone: 'America/Sao_Paulo',
      unitPrice: null,
      ...overrides,
    };
  }

  /**
   * Independent SQL for BRL net worth in minor units: account book balances
   * (accounts outside the trash) plus the effective value of every
   * investment outside the trash, recomputed from the declared value and the
   * active events dated after its reference date.
   */
  async function sqlNetWorth(ownerId: string): Promise<string> {
    const [row] = await prisma().$queryRaw<{ total: string }[]>`
      SELECT (
        coalesce((SELECT sum(initial_balance_minor_units) FROM accounts
          WHERE owner_id = ${ownerId}::uuid AND lifecycle <> 'trashed'
            AND currency_code = 'BRL'), 0)
        + coalesce((SELECT sum(CASE WHEN t.kind = 'income'
            THEN t.amount_minor_units ELSE -t.amount_minor_units END)
          FROM transactions t JOIN accounts a ON a.id = t.account_id
          WHERE t.owner_id = ${ownerId}::uuid
            AND t.lifecycle IN ('active', 'archived')
            AND a.lifecycle <> 'trashed' AND a.currency_code = 'BRL'), 0)
        + coalesce((SELECT sum(
            coalesce(v.amount_minor_units, 0)
            + coalesce((SELECT sum(CASE
                WHEN e.kind = 'contribution' THEN e.amount_minor_units
                WHEN e.kind = 'redemption' THEN -e.amount_minor_units
                WHEN e.kind IN ('yield', 'dividend', 'interest')
                  AND e.account_id IS NULL THEN e.amount_minor_units
                ELSE 0 END)
              FROM investment_events e
              WHERE e.investment_id = i.id AND e.lifecycle = 'active'
                AND (v.reference_date IS NULL
                  OR e.occurred_on > v.reference_date)), 0))
          FROM investments i
          LEFT JOIN investment_current_values v ON v.investment_id = i.id
          WHERE i.owner_id = ${ownerId}::uuid AND i.lifecycle <> 'trashed'
            AND i.currency_code = 'BRL'), 0)
      )::text AS total`;
    return row?.total ?? 'missing';
  }

  async function sqlCustody(investmentId: string): Promise<string> {
    const [row] = await prisma().$queryRaw<{ held: string }[]>`
      SELECT coalesce(sum(CASE WHEN kind = 'contribution' THEN quantity
        ELSE -quantity END), 0)::text AS held
      FROM investment_events
      WHERE investment_id = ${investmentId}::uuid AND lifecycle = 'active'
        AND quantity IS NOT NULL`;
    return row?.held ?? 'missing';
  }

  async function useCaseNetWorth(ownerId: string): Promise<string> {
    const view = await kit().netWorth.execute(ownerId);
    return view.netWorth.total.toMinorUnits().toString();
  }

  it('aporte and resgate never change net worth; income and declared value do', async () => {
    const ownerId = randomUUID();
    const steps = kit();
    const accountId = await account(ownerId, '1000000');
    const investmentId = await stock(ownerId);
    const start = await sqlNetWorth(ownerId);
    expect(await useCaseNetWorth(ownerId)).toBe(start);

    await steps.record.execute(command(ownerId, investmentId, { accountId }));
    await steps.record.execute(
      command(ownerId, investmentId, {
        accountId,
        amount: '400.00',
        kind: 'redemption',
        occurredAt: new Date('2026-04-10T15:00:00.000Z'),
        quantity: '20',
      }),
    );
    expect(await sqlNetWorth(ownerId)).toBe(start);
    expect(await useCaseNetWorth(ownerId)).toBe(start);

    await steps.record.execute(
      command(ownerId, investmentId, {
        accountId,
        amount: '30.00',
        kind: 'dividend',
        quantity: null,
      }),
    );
    await steps.record.execute(
      command(ownerId, investmentId, {
        amount: '10.00',
        kind: 'yield',
        quantity: null,
      }),
    );
    await steps.record.execute(
      command(ownerId, investmentId, {
        amount: '5.00',
        kind: 'fee',
        quantity: null,
      }),
    );
    const withIncome = await sqlNetWorth(ownerId);
    expect(BigInt(withIncome) - BigInt(start)).toBe(4000n);
    expect(await useCaseNetWorth(ownerId)).toBe(withIncome);

    await steps.report.execute({
      actorId: ownerId,
      amount: '1200.00',
      expectedVersion: 0,
      idempotencyKey: randomUUID(),
      investmentId,
      referenceDate: '2026-11-30',
    });
    const reported = await sqlNetWorth(ownerId);
    // Effective value went from 1110.00 (flows) to the declared 1200.00.
    expect(BigInt(reported) - BigInt(withIncome)).toBe(9000n);
    expect(await useCaseNetWorth(ownerId)).toBe(reported);
    expect(await sqlCustody(investmentId)).toBe('80.00000000');
  });

  it('two concurrent resgates above custody persist at most the custody', async () => {
    const ownerId = randomUUID();
    const steps = kit();
    const investmentId = await stock(ownerId);
    await steps.record.execute(
      command(ownerId, investmentId, { amount: '100.00', quantity: '10' }),
    );
    const resgate = (): Promise<unknown> =>
      kit().record.execute(
        command(ownerId, investmentId, {
          amount: '60.00',
          kind: 'redemption',
          occurredAt: new Date('2026-04-10T15:00:00.000Z'),
          quantity: '6',
        }),
      );
    const results = await Promise.allSettled([resgate(), resgate()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(
      InvestmentCustodyExceededError,
    );
    expect(await sqlCustody(investmentId)).toBe('4.00000000');
  });

  it('a failure in the middle of a write leaves no partial state', async () => {
    const ownerId = randomUUID();
    const accountId = await account(ownerId, '1000000');
    const investmentId = await stock(ownerId);
    const before = await sqlNetWorth(ownerId);
    const real = eventRepository();
    // Writes the entry and the event, then fails on a duplicated audit id.
    const failing: InvestmentEventRepository = {
      changeAtomically: real.changeAtomically.bind(real),
      findByIdForOwner: real.findByIdForOwner.bind(real),
      findIdempotentResponse: real.findIdempotentResponse.bind(real),
      listForInvestment: real.listForInvestment.bind(real),
      recordAtomically: (request, write, response) =>
        real.recordAtomically(
          request,
          {
            ...write,
            auditEvents: [...write.auditEvents, ...write.auditEvents],
          },
          response,
        ),
    };
    const key = randomUUID();
    await expect(
      kit(failing).record.execute(
        command(ownerId, investmentId, { accountId, idempotencyKey: key }),
      ),
    ).rejects.toThrow();
    await expect(
      prisma().investmentEvent.count({ where: { investmentId } }),
    ).resolves.toBe(0);
    await expect(
      prisma().transaction.count({ where: { accountId } }),
    ).resolves.toBe(0);
    await expect(
      prisma().idempotencyRecord.count({ where: { key } }),
    ).resolves.toBe(0);
    await expect(
      prisma().financialAuditEvent.count({
        where: {
          ownerId,
          resourceType: { in: ['investment_event', 'transaction'] },
        },
      }),
    ).resolves.toBe(0);
    expect(await sqlNetWorth(ownerId)).toBe(before);
  });

  it('trash and restore move the event, its entry and the investment together', async () => {
    const ownerId = randomUUID();
    const steps = kit();
    const accountId = await account(ownerId, '1000000');
    const investmentId = await stock(ownerId);
    const start = await sqlNetWorth(ownerId);
    const aporte = await steps.record.execute(
      command(ownerId, investmentId, { accountId }),
    );
    await steps.report.execute({
      actorId: ownerId,
      amount: '1700.00',
      expectedVersion: 0,
      idempotencyKey: randomUUID(),
      investmentId,
      referenceDate: '2026-11-30',
    });
    const reported = await sqlNetWorth(ownerId);
    expect(BigInt(reported) - BigInt(start)).toBe(20000n);

    // The event and its entry go to the trash together (INV-027).
    await steps.eventLifecycle.execute({
      action: 'trash',
      actorId: ownerId,
      eventId: aporte.id,
      expectedVersion: 1,
    });
    const entry = await prisma().transaction.findUniqueOrThrow({
      where: { id: aporte.transactionId ?? '' },
    });
    expect(entry.lifecycle).toBe('trashed');
    await steps.eventLifecycle.execute({
      action: 'restore',
      actorId: ownerId,
      eventId: aporte.id,
      expectedVersion: 2,
    });

    // A trashed investment leaves the invested total; restoring brings it back.
    await steps.lifecycle.execute({
      action: 'trash',
      actorId: ownerId,
      expectedVersion: 1,
      investmentId,
    });
    const trashed = await kit().netWorth.execute(ownerId);
    expect(trashed.netWorth.investedTotal.toDecimal()).toBe('0.00');
    expect(trashed.netWorth.total.toMinorUnits().toString()).toBe(
      await sqlNetWorth(ownerId),
    );
    await steps.lifecycle.execute({
      action: 'restore',
      actorId: ownerId,
      expectedVersion: 2,
      investmentId,
    });
    expect(await sqlNetWorth(ownerId)).toBe(reported);
    expect(await useCaseNetWorth(ownerId)).toBe(reported);
  });

  it('a currency without a quote stays apart and a quote never rewrites the original', async () => {
    const ownerId = randomUUID();
    await account(ownerId, '50000');
    const euroId = await account(ownerId, '20000', 'EUR');
    const withoutQuote = await kit().netWorth.execute(ownerId);
    expect(withoutQuote.netWorth.unconvertedCount).toBe(1);
    expect(withoutQuote.netWorth.total.toMinorUnits().toString()).toBe(
      await sqlNetWorth(ownerId),
    );

    await kit().quotes.execute({
      actorId: ownerId,
      effectiveAt: new Date('2026-11-01T12:00:00.000Z'),
      idempotencyKey: randomUUID(),
      rate: '6.25',
      source: 'Banco Central',
      sourceCurrencyCode: 'EUR',
      targetCurrencyCode: 'BRL',
    });
    const quoted = await kit().netWorth.execute(ownerId);
    expect(quoted.netWorth.unconvertedCount).toBe(0);
    // 500.00 BRL + 200.00 EUR × 6.25.
    expect(quoted.netWorth.total.toDecimal()).toBe('1750.00');
    const euro = quoted.netWorth.accounts.find((line) => line.id === euroId);
    expect(euro?.original.toDecimal()).toBe('200.00');
    expect(euro?.conversion).toMatchObject({
      rate: '6.25',
      status: 'available',
    });
    const [stored] = await prisma().$queryRaw<
      { amount: string; currency: string }[]
    >`SELECT initial_balance_minor_units::text AS amount, currency_code AS currency
      FROM accounts WHERE id = ${euroId}::uuid`;
    expect(stored).toEqual({ amount: '20000', currency: 'EUR' });
  });
  it('another holder cannot read or change an investment (INV-001)', async () => {
    const ownerId = randomUUID();
    const stranger = randomUUID();
    const investmentId = await stock(ownerId);
    await expect(
      new ReadInvestmentPositionUseCase(
        new PrismaInvestmentRepository(prisma()),
        eventRepository(),
        new PrismaInvestmentCurrentValueRepository(prisma()),
        new InvestmentCalendar(profiles, clock),
      ).execute({ actorId: stranger, investmentId }),
    ).rejects.toThrow(InvestmentNotFoundError);
    await expect(
      kit().record.execute(command(stranger, investmentId)),
    ).rejects.toThrow(InvestmentNotFoundError);
    await expect(
      kit().report.execute({
        actorId: stranger,
        amount: '1.00',
        expectedVersion: 0,
        idempotencyKey: randomUUID(),
        investmentId,
        referenceDate: '2026-11-30',
      }),
    ).rejects.toThrow(InvestmentNotFoundError);
    const view = await kit().netWorth.execute(stranger);
    expect(view.investments).toHaveLength(0);
  });
});
