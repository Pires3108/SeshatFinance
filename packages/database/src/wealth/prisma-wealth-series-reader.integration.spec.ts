import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  GetOwnedAccountBalanceUseCase,
  GetOwnedBalanceSummaryUseCase,
  GetWealthSeriesUseCase,
  ListTransactionJournalUseCase,
  type GetWealthSeriesCommand,
  type WealthSeries,
  type WealthSeriesResult,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionJournalReader } from '../transactions/prisma-transaction-journal-reader.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';
import { PrismaWealthSeriesReader } from './prisma-wealth-series-reader.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const checking = 'a1111111-1111-4111-8111-111111111111';
const savings = 'a2222222-2222-4222-8222-222222222222';
const dollars = 'a3333333-3333-4333-8333-333333333333';
const binned = 'a4444444-4444-4444-8444-444444444444';
const otherAccount = 'b1111111-1111-4111-8111-111111111111';
const food = 'c1111111-1111-4111-8111-111111111111';
const groceries = 'c2222222-2222-4222-8222-222222222222';
const otherFood = 'c4444444-4444-4444-8444-444444444444';
const card = 'e1111111-1111-4111-8111-111111111111';
const fund = 'f1111111-1111-4111-8111-111111111111';
const otherFund = 'f2222222-2222-4222-8222-222222222222';

type Row = Readonly<{
  account: string;
  kind: 'income' | 'expense';
  minor: bigint;
  at: string;
  owner?: string;
  currency?: string;
  category?: string | null;
  subcategory?: string | null;
  lifecycle?: 'active' | 'archived' | 'trashed';
  timeZone?: string;
}>;

/**
 * US-067 / RF-066 / CA-018 / ADR-050 in PostgreSQL: the series of two owners
 * never mix; currencies stay apart; each entry lands in the bucket of its own
 * civil date (ADR-034); income and expense equal the journal totals of each
 * bucket (ADR-049); the last balance equals the overview's book balance; a
 * bucket before the first valuation has no investment position.
 */
describe('Wealth series in PostgreSQL (US-067)', () => {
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
    await seed();
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await sql?.end();
    await client?.$disconnect();
    await stop?.();
  });

  function db(): Client {
    if (sql === undefined) throw new Error('PostgreSQL unavailable.');
    return sql;
  }

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  async function insert(row: Row): Promise<string> {
    const id = randomUUID();
    const lifecycle = row.lifecycle ?? 'active';
    await db().query(
      `INSERT INTO transactions (id, owner_id, account_id, kind,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         occurred_at, lifecycle, archived_at, trashed_at, updated_at,
         category_id, subcategory_id)
       VALUES ($1, $2, $3, $4, $5, $6, 2, $7, $8,
         CASE WHEN $11 = 'archived' THEN now() END,
         CASE WHEN $11 = 'trashed' THEN now() END, now(), $9, $10)`,
      [
        id,
        row.owner ?? owner,
        row.account,
        row.kind,
        row.minor.toString(),
        row.currency ?? 'BRL',
        row.at,
        lifecycle,
        row.category ?? null,
        row.subcategory ?? null,
        lifecycle,
      ],
    );
    if (row.timeZone !== undefined)
      await db().query('UPDATE transactions SET time_zone = $2 WHERE id = $1', [
        id,
        row.timeZone,
      ]);
    return id;
  }

  async function seed(): Promise<void> {
    for (const [id, accountOwner, currency, initial, lifecycle] of [
      [checking, owner, 'BRL', 100000, 'active'],
      [savings, owner, 'BRL', 5000, 'archived'],
      [dollars, owner, 'USD', 5000, 'active'],
      [binned, owner, 'BRL', 99900, 'trashed'],
      [otherAccount, other, 'BRL', 50000, 'active'],
    ] as const)
      await db().query(
        `INSERT INTO accounts (id, owner_id, name, type_key,
           initial_balance_minor_units, currency_code,
           currency_minor_unit_scale, lifecycle, archived_at, trashed_at,
           updated_at)
         VALUES ($1, $2, 'Conta', 'checking-account', $4, $3, 2,
           $5::account_lifecycle,
           CASE WHEN $5 = 'archived' THEN now() END,
           CASE WHEN $5 = 'trashed' THEN now() END, now())`,
        [id, accountOwner, currency, initial, lifecycle],
      );
    for (const [id, categoryOwner, parent] of [
      [food, owner, null],
      [groceries, owner, food],
      [otherFood, other, null],
    ] as const)
      await db().query(
        `INSERT INTO categories (id, owner_id, name, parent_category_id,
           updated_at) VALUES ($1, $2, $4, $3, now())`,
        [id, categoryOwner, parent, `Categoria ${id.slice(0, 2)}`],
      );

    // Before the period: part of the opening balance only.
    await insert({
      account: checking,
      at: '2025-12-20T15:00:00Z',
      kind: 'income',
      minor: 10000n,
    });
    await insert({
      account: checking,
      at: '2026-01-05T15:00:00Z',
      kind: 'income',
      minor: 500000n,
    });
    // 23:30 on 31 January in São Paulo is already February in UTC.
    await insert({
      account: checking,
      at: '2026-02-01T02:30:00Z',
      category: food,
      kind: 'expense',
      minor: 20000n,
    });
    // 00:30 on 1 February in São Paulo.
    await insert({
      account: checking,
      at: '2026-02-01T03:30:00Z',
      category: food,
      kind: 'expense',
      minor: 10000n,
      subcategory: groceries,
    });
    await insert({
      account: savings,
      at: '2026-02-10T15:00:00Z',
      kind: 'expense',
      minor: 5000n,
    });
    await insert({
      account: dollars,
      at: '2026-02-15T15:00:00Z',
      currency: 'USD',
      kind: 'income',
      minor: 1000n,
    });
    // 01:00 on 1 March in Tokyo, still February in UTC.
    await insert({
      account: checking,
      at: '2026-02-28T16:00:00Z',
      category: food,
      kind: 'expense',
      minor: 700n,
      timeZone: 'Asia/Tokyo',
    });
    await insert({
      account: checking,
      at: '2026-03-15T15:00:00Z',
      kind: 'expense',
      lifecycle: 'archived',
      minor: 2000n,
    });
    await insert({
      account: checking,
      at: '2026-03-15T16:00:00Z',
      kind: 'expense',
      lifecycle: 'trashed',
      minor: 99900n,
    });
    await insert({
      account: binned,
      at: '2026-02-02T15:00:00Z',
      kind: 'income',
      minor: 77700n,
    });
    // Card invoice payment: listed by the journal, so counted as expense.
    await db().query(
      `INSERT INTO credit_cards (id, owner_id, payment_account_id, name,
         brand, limit_minor_units, currency_code, currency_minor_unit_scale,
         closing_day, due_day, created_at)
       VALUES ($1, $2, $3, 'Cartão', 'visa', 100000, 'BRL', 2, 5, 15, now())`,
      [card, owner, checking],
    );
    await db().query(
      `INSERT INTO card_invoices (id, owner_id, card_id, closes_on,
         first_purchase_date, last_purchase_date, scheduled_due_on, due_on,
         closing_boundary, configuration_pending, holiday_dataset_version,
         time_zone, currency_code, currency_minor_unit_scale, status,
         created_at)
       VALUES ($1, $2, $3, '2026-03-05'::date, '2026-02-05'::date,
         '2026-03-05'::date, '2026-03-15'::date, '2026-03-15'::date,
         'next-cycle', false, 'test', 'America/Sao_Paulo', 'BRL', 2, 'open',
         now())`,
      [randomUUID(), owner, card],
    );
    const settlement = await insert({
      account: checking,
      at: '2026-03-14T15:00:00Z',
      kind: 'expense',
      minor: 30000n,
    });
    await db().query(
      `INSERT INTO invoice_settlements (id, owner_id, card_id,
         invoice_closes_on, account_id, transaction_id, amount_minor_units,
         currency_code, currency_minor_unit_scale, paid_at, created_at)
       VALUES ($1, $2, $3, '2026-03-05', $4, $5, 30000, 'BRL', 2, now(),
         now())`,
      [randomUUID(), owner, card, checking, settlement],
    );
    // Owner B: same months, other amounts.
    await insert({
      account: otherAccount,
      at: '2026-01-10T15:00:00Z',
      category: otherFood,
      kind: 'expense',
      minor: 12300n,
      owner: other,
    });

    for (const [id, investmentOwner] of [
      [fund, owner],
      [otherFund, other],
    ] as const)
      await db().query(
        `INSERT INTO investments (id, owner_id, type, institution, name,
           currency_code, currency_minor_unit_scale, start_date,
           liquidity_kind, lifecycle, created_at, updated_at, version)
         VALUES ($1, $2, 'cdb', 'Banco', 'CDB', 'BRL', 2, '2026-01-10',
           'daily', 'active', now(), now(), 1)`,
        [id, investmentOwner],
      );
    for (const [investment, investmentOwner, kind, minor, on, lifecycle] of [
      [fund, owner, 'contribution', 100000, '2026-01-10', 'active'],
      [fund, owner, 'contribution', 20000, '2026-03-05', 'active'],
      [fund, owner, 'yield', 1500, '2026-03-10', 'active'],
      [fund, owner, 'redemption', 10000, '2026-03-20', 'active'],
      [fund, owner, 'contribution', 55500, '2026-03-21', 'trashed'],
      [otherFund, other, 'contribution', 888800, '2026-01-10', 'active'],
    ] as const)
      await db().query(
        `INSERT INTO investment_events (id, owner_id, investment_id, kind,
           amount_minor_units, currency_code, currency_minor_unit_scale,
           occurred_at, time_zone, occurred_on, lifecycle, created_at,
           updated_at, version)
         VALUES ($1, $2, $3, $4, $5, 'BRL', 2, $6::date + time '12:00',
           'America/Sao_Paulo', $6::date, $7, now(), now(), 1)`,
        [randomUUID(), investmentOwner, investment, kind, minor, on, lifecycle],
      );
    for (const [investment, investmentOwner, minor] of [
      [fund, owner, 105000],
      [otherFund, other, 999900],
    ] as const)
      await db().query(
        `INSERT INTO investment_current_values (investment_id, owner_id,
           amount_minor_units, currency_code, currency_minor_unit_scale,
           reference_date, created_at, updated_at, version)
         VALUES ($1, $2, $3, 'BRL', 2, '2026-02-28', now(), now(), 1)`,
        [investment, investmentOwner, minor],
      );
  }

  function read(
    command: Partial<GetWealthSeriesCommand>,
    actorId = owner,
  ): Promise<WealthSeriesResult> {
    return new GetWealthSeriesUseCase(
      new PrismaWealthSeriesReader(prisma()),
    ).execute({
      actorId,
      from: '2026-01-01',
      granularity: 'month',
      to: '2026-04-01',
      ...command,
    });
  }

  function currency(result: WealthSeriesResult, code: string): WealthSeries {
    const found = result.series.find((item) => item.currency.code === code);
    if (found === undefined) throw new Error(`No ${code} series.`);
    return found;
  }

  function column(
    series: WealthSeries,
    pick: (point: WealthSeries['points'][number]) => string | null,
  ): (string | null)[] {
    return series.points.map(pick);
  }

  it('keeps currencies apart and places each entry by its own civil date', async () => {
    const result = await read({});
    expect(result.series.map(({ currency: item }) => item.code)).toEqual([
      'BRL',
      'USD',
    ]);
    const real = currency(result, 'BRL');
    expect(column(real, (point) => point.key)).toEqual([
      '2026-01',
      '2026-02',
      '2026-03',
    ]);
    expect(column(real, (point) => point.income.toDecimal())).toEqual([
      '5000.00',
      '0.00',
      '0.00',
    ]);
    // January: 200 at 23:30 local; February: 100 + 50; March: 7 (Tokyo)
    // + 20 archived + 300 card invoice payment; the trash stays out.
    expect(column(real, (point) => point.expense.toDecimal())).toEqual([
      '200.00',
      '150.00',
      '327.00',
    ]);
    // Opening 1000 + 50 + 100 (December), then the net of each month.
    expect(column(real, (point) => point.balance.toDecimal())).toEqual([
      '5950.00',
      '5800.00',
      '5473.00',
    ]);
    const dollar = currency(result, 'USD');
    expect(column(dollar, (point) => point.income.toDecimal())).toEqual([
      '0.00',
      '10.00',
      '0.00',
    ]);
    expect(column(dollar, (point) => point.balance.toDecimal())).toEqual([
      '50.00',
      '60.00',
      '60.00',
    ]);
    expect(
      column(dollar, (point) => point.investmentPosition?.toDecimal() ?? null),
    ).toEqual(['0.00', '0.00', '0.00']);
  });

  it('counts an entry before `from` in its own civil date in the opening balance only', async () => {
    // 23:30 on 31 January in São Paulo (2026-02-01T02:30Z) is before a
    // period that starts on 1 February: opening balance, not February flow.
    const result = await read({ from: '2026-02-01' });
    const real = currency(result, 'BRL');
    expect(column(real, (point) => point.key)).toEqual(['2026-02', '2026-03']);
    expect(column(real, (point) => point.income.toDecimal())).toEqual([
      '0.00',
      '0.00',
    ]);
    // February: only 100 at 00:30 local + 50; the 200 stays in January.
    expect(column(real, (point) => point.expense.toDecimal())).toEqual([
      '150.00',
      '327.00',
    ]);
    // Opening 5950 (January's closing balance, the 200 included) - 150.
    // Without the 200 in the opening balance February would end at 6000.
    expect(column(real, (point) => point.balance.toDecimal())).toEqual([
      '5800.00',
      '5473.00',
    ]);

    const first = real.points[0];
    if (first === undefined) throw new Error('No first bucket.');
    expect(first.from.toString()).toBe('2026-02-01');
    const page = await new ListTransactionJournalUseCase(
      new PrismaTransactionJournalReader(prisma()),
    ).execute({
      actorId: owner,
      from: first.from.toString(),
      limit: 1,
      to: first.to.toString(),
    });
    const total = page.totals.find(
      ({ inflow }) => inflow.currency.code === 'BRL',
    );
    expect(first.income.toDecimal()).toBe(total?.inflow.toDecimal() ?? '0.00');
    expect(first.expense.toDecimal()).toBe(
      total?.outflow.toDecimal() ?? '0.00',
    );
  });

  it('never shows another owner’s data, even for that owner’s ids', async () => {
    const foreign = await read({
      accountIds: [otherAccount],
      categoryIds: [otherFood],
    });
    for (const series of foreign.series)
      for (const point of series.points) {
        expect(point.income.toDecimal()).toBe('0.00');
        expect(point.expense.toDecimal()).toBe('0.00');
        expect(point.balance.toDecimal()).toBe('0.00');
      }
    // Investments ignore the filters and remain the actor's own.
    expect(
      column(currency(foreign, 'BRL'), (point) =>
        point.investmentContributions.toDecimal(),
      ),
    ).toEqual(['1000.00', '0.00', '200.00']);

    const mine = JSON.stringify(
      (await read({})).series.flatMap(({ points }) =>
        points.flatMap((point) => [
          point.income.toDecimal(),
          point.expense.toDecimal(),
          point.balance.toDecimal(),
          point.investmentContributions.toDecimal(),
          point.investmentPosition?.toDecimal(),
        ]),
      ),
    );
    for (const leaked of ['123.00', '500.00', '8888.00', '9999.00'])
      expect(mine).not.toContain(leaked);

    const theirs = currency(await read({}, other), 'BRL');
    expect(column(theirs, (point) => point.expense.toDecimal())).toEqual([
      '123.00',
      '0.00',
      '0.00',
    ]);
    expect(column(theirs, (point) => point.balance.toDecimal())).toEqual([
      '377.00',
      '377.00',
      '377.00',
    ]);
  });

  it.each([
    { name: 'no filter' },
    { accountIds: [checking], name: 'one account' },
    { categoryIds: [food], name: 'a category with subcategories' },
    { accountIds: [checking, savings], categoryIds: [food], name: 'both' },
    { accountIds: [otherAccount], name: 'a foreign account' },
  ])(
    'reconciles income and expense with the journal totals ($name)',
    async ({ accountIds, categoryIds }) => {
      const journal = new ListTransactionJournalUseCase(
        new PrismaTransactionJournalReader(prisma()),
      );
      for (const granularity of ['month', 'year'] as const) {
        const range =
          granularity === 'month'
            ? { from: '2026-01-01', to: '2026-04-01' }
            : { from: '2025-06-15', to: '2027-01-01' };
        const result = await read({
          accountIds,
          categoryIds,
          granularity,
          ...range,
        });
        const buckets = result.series[0]?.points ?? [];
        expect(buckets.length).toBeGreaterThan(0);
        for (const bucket of buckets) {
          const page = await journal.execute({
            accountIds,
            actorId: owner,
            categoryIds,
            from: bucket.from.toString(),
            limit: 1,
            to: bucket.to.toString(),
          });
          for (const series of result.series) {
            const point = series.points.find((item) => item.key === bucket.key);
            const total = page.totals.find(
              ({ inflow }) => inflow.currency.code === series.currency.code,
            );
            expect(point?.income.toDecimal()).toBe(
              total?.inflow.toDecimal() ?? '0.00',
            );
            expect(point?.expense.toDecimal()).toBe(
              total?.outflow.toDecimal() ?? '0.00',
            );
          }
        }
      }
    },
  );

  it('ends on the book balance the overview reads for the same accounts', async () => {
    const accounts = new PrismaAccountRepository(prisma());
    const balances = new GetOwnedAccountBalanceUseCase(
      accounts,
      new PrismaTransactionRepository(prisma()),
    );
    const summary = await new GetOwnedBalanceSummaryUseCase(
      accounts,
      balances,
    ).execute(owner);
    const result = await read({});
    for (const total of summary.totalsByCurrency)
      expect(
        currency(result, total.currency.code)
          .points.at(-1)
          ?.balance.toDecimal(),
      ).toBe(total.toDecimal());

    const selected = await read({ accountIds: [checking] });
    expect(currency(selected, 'BRL').points.at(-1)?.balance.toDecimal()).toBe(
      (await balances.execute(checking, owner)).toDecimal(),
    );

    const yearly = await read({
      from: '2025-01-01',
      granularity: 'year',
      to: '2027-01-01',
    });
    expect(
      column(currency(yearly, 'BRL'), (point) => point.balance.toDecimal()),
    ).toEqual(['1150.00', '5473.00']);
  });

  it('shows registered investment flows and no position before the first valuation', async () => {
    const real = currency(await read({}), 'BRL');
    expect(
      column(real, (point) => point.investmentContributions.toDecimal()),
    ).toEqual(['1000.00', '0.00', '200.00']);
    expect(
      column(real, (point) => point.investmentRedemptions.toDecimal()),
    ).toEqual(['0.00', '0.00', '100.00']);
    expect(
      column(real, (point) => point.investmentNetFlow.toDecimal()),
    ).toEqual(['1000.00', '0.00', '100.00']);
    expect(real.points.map((point) => point.positionUnavailable)).toEqual([
      true,
      false,
      false,
    ]);
    // 1050 declared on 28 February; March adds 200 + 15 reinvested - 100.
    expect(
      column(real, (point) => point.investmentPosition?.toDecimal() ?? null),
    ).toEqual([null, '1050.00', '1165.00']);
    expect(real.points[0]?.positionMissingCount).toBe(1);
  });
});
