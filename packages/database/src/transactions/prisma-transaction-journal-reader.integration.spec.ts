import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  InvalidTransactionJournalCursorError,
  ListTransactionJournalUseCase,
  type ListTransactionJournalCommand,
  type TransactionJournalPage,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionJournalReader } from './prisma-transaction-journal-reader.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const checking = 'a1111111-1111-4111-8111-111111111111';
const savings = 'a2222222-2222-4222-8222-222222222222';
const dollars = 'a3333333-3333-4333-8333-333333333333';
const binned = 'a4444444-4444-4444-8444-444444444444';
const paging = 'a5555555-5555-4555-8555-555555555555';
const zones = 'a6666666-6666-4666-8666-666666666666';
const otherAccount = 'b1111111-1111-4111-8111-111111111111';
const food = 'c1111111-1111-4111-8111-111111111111';
const groceries = 'c2222222-2222-4222-8222-222222222222';
const leisure = 'c3333333-3333-4333-8333-333333333333';
const otherFood = 'c4444444-4444-4444-8444-444444444444';
const market = 'd1111111-1111-4111-8111-111111111111';
const card = 'e1111111-1111-4111-8111-111111111111';

type Row = Readonly<{
  account: string;
  kind: 'income' | 'expense';
  minor: bigint;
  at: string;
  owner?: string;
  currency?: string;
  category?: string | null;
  subcategory?: string | null;
  counterparty?: string | null;
  lifecycle?: 'active' | 'archived' | 'trashed';
  timeZone?: string;
  subscription?: boolean;
  id?: string;
}>;

/**
 * US-069 / RF-071 / CA-018 / ADR-049 in PostgreSQL: filters combine with
 * AND on one owner-scoped predicate shared by the page and the totals; the
 * keyset cursor never repeats nor skips a row; each row is placed in the
 * period by its own time zone (ADR-034); the trash only on request (RN-005).
 */
describe('Transaction journal in PostgreSQL (US-069)', () => {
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
    for (const [id, accountOwner, currency] of [
      [checking, owner, 'BRL'],
      [savings, owner, 'BRL'],
      [dollars, owner, 'USD'],
      [binned, owner, 'BRL'],
      [paging, owner, 'BRL'],
      [zones, owner, 'BRL'],
      [otherAccount, other, 'BRL'],
    ] as const) {
      await db().query(
        `INSERT INTO accounts (id, owner_id, name, type_key,
           initial_balance_minor_units, currency_code,
           currency_minor_unit_scale, updated_at)
         VALUES ($1, $2, 'Conta', 'checking-account', 0, $3, 2, now())`,
        [id, accountOwner, currency],
      );
    }
    for (const [id, categoryOwner, parent] of [
      [food, owner, null],
      [groceries, owner, food],
      [leisure, owner, null],
      [otherFood, other, null],
    ] as const) {
      await db().query(
        `INSERT INTO categories (id, owner_id, name, parent_category_id,
           updated_at) VALUES ($1, $2, $4, $3, now())`,
        [id, categoryOwner, parent, `Categoria ${id.slice(0, 2)}`],
      );
    }
    await db().query(
      `INSERT INTO counterparties (id, owner_id, name, type, updated_at)
       VALUES ($1, $2, 'Mercado', 'company', now())`,
      [market, owner],
    );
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

  function journal(): ListTransactionJournalUseCase {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return new ListTransactionJournalUseCase(
      new PrismaTransactionJournalReader(client),
    );
  }

  async function insert(row: Row): Promise<string> {
    const id = row.id ?? randomUUID();
    const lifecycle = row.lifecycle ?? 'active';
    await db().query(
      `INSERT INTO transactions (id, owner_id, account_id, kind,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         occurred_at, lifecycle, archived_at, trashed_at, updated_at,
         category_id, subcategory_id, counterparty_id, is_subscription)
       VALUES ($1, $2, $3, $4, $5, $6, 2, $7, $8,
         CASE WHEN $13 = 'archived' THEN now() END,
         CASE WHEN $13 = 'trashed' THEN now() END, now(), $9, $10, $11, $12)`,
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
        row.counterparty ?? null,
        row.subscription ?? false,
        lifecycle,
      ],
    );
    // The insert trigger stamps the profile zone (ADR-034); a later zone
    // change "for new items only" leaves rows with another zone.
    if (row.timeZone !== undefined)
      await db().query('UPDATE transactions SET time_zone = $2 WHERE id = $1', [
        id,
        row.timeZone,
      ]);
    return id;
  }

  function list(
    command: Partial<ListTransactionJournalCommand>,
    actorId = owner,
  ): Promise<TransactionJournalPage> {
    return journal().execute({
      actorId,
      from: '2026-11-01',
      to: '2026-12-01',
      ...command,
    });
  }

  /** Every page, following nextCursor until it is null. */
  async function all(
    command: Partial<ListTransactionJournalCommand>,
  ): Promise<{ ids: string[]; pages: TransactionJournalPage[] }> {
    const pages: TransactionJournalPage[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 100; guard += 1) {
      const page = await list({
        ...command,
        ...(cursor === undefined ? {} : { cursor }),
      });
      pages.push(page);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return {
      ids: pages.flatMap((page) =>
        page.entries.map((entry) => entry.transaction.id),
      ),
      pages,
    };
  }

  function only(
    page: TransactionJournalPage | undefined,
  ): TransactionJournalPage {
    if (page === undefined) throw new Error('Missing page.');
    return page;
  }

  function totals(page: TransactionJournalPage): unknown[] {
    return page.totals.map((total) => ({
      count: total.count,
      currency: total.inflow.currency.code,
      inflow: total.inflow.toDecimal(),
      net: total.net.toDecimal(),
      outflow: total.outflow.toDecimal(),
    }));
  }

  it('lists only the intersection of account, category and month, with totals equal to the results', async () => {
    const hit = await insert({
      account: checking,
      at: '2026-11-10T15:00:00Z',
      category: food,
      counterparty: market,
      kind: 'expense',
      minor: 12_345n,
    });
    const subcategoryHit = await insert({
      account: checking,
      at: '2026-11-20T15:00:00Z',
      category: food,
      kind: 'income',
      minor: 1_000n,
      subcategory: groceries,
    });
    const archivedHit = await insert({
      account: checking,
      at: '2026-11-25T15:00:00Z',
      category: food,
      kind: 'expense',
      lifecycle: 'archived',
      minor: 500n,
    });
    // Misses: another category, another account, another month, the trash.
    await insert({
      account: checking,
      at: '2026-11-10T15:00:00Z',
      category: leisure,
      kind: 'expense',
      minor: 7_000n,
    });
    await insert({
      account: savings,
      at: '2026-11-10T15:00:00Z',
      category: food,
      kind: 'expense',
      minor: 8_000n,
    });
    await insert({
      account: checking,
      at: '2026-12-10T15:00:00Z',
      category: food,
      kind: 'expense',
      minor: 9_000n,
    });
    const trashed = await insert({
      account: checking,
      at: '2026-11-11T15:00:00Z',
      category: food,
      kind: 'expense',
      lifecycle: 'trashed',
      minor: 4_000n,
    });

    const page = await list({ accountIds: [checking], categoryIds: [food] });

    expect(page.entries.map((entry) => entry.transaction.id)).toEqual([
      hit,
      subcategoryHit,
      archivedHit,
    ]);
    expect(totals(page)).toEqual([
      {
        count: 3,
        currency: 'BRL',
        inflow: '10.00',
        net: '-118.45',
        outflow: '128.45',
      },
    ]);
    // Same totals by summing the listed results independently.
    const signed = page.entries.reduce((sum, entry) => {
      const minor = entry.transaction.amount.toMinorUnits();
      return entry.transaction.toSnapshot().kind === 'income'
        ? sum + minor
        : sum - minor;
    }, 0n);
    expect(signed).toBe(-11_845n);

    // A subcategory selects only its own entries; filters combine with AND.
    const narrowed = await list({
      accountIds: [checking],
      categoryIds: [groceries],
      kind: 'income',
    });
    expect(narrowed.entries.map((entry) => entry.transaction.id)).toEqual([
      subcategoryHit,
    ]);
    const byCounterparty = await list({ counterpartyIds: [market] });
    expect(byCounterparty.entries.map((entry) => entry.transaction.id)).toEqual(
      [hit],
    );
    // The trash only when requested explicitly (RN-005).
    const trash = await list({
      accountIds: [checking],
      categoryIds: [food],
      lifecycle: 'trashed',
    });
    expect(trash.entries.map((entry) => entry.transaction.id)).toEqual([
      trashed,
    ]);
  });

  it('pages entries with the same instant exactly once, in a stable order, with constant totals', async () => {
    const at = '2026-11-15T12:00:00Z';
    const ids: string[] = [];
    for (let index = 0; index < 7; index += 1)
      ids.push(
        await insert({
          account: paging,
          at,
          kind: index % 2 === 0 ? 'expense' : 'income',
          minor: 1_000n,
        }),
      );
    const sorted = [...ids].sort();

    for (const direction of ['asc', 'desc'] as const) {
      const { ids: seen, pages } = await all({
        accountIds: [paging],
        direction,
        limit: 2,
      });
      expect(seen).toEqual(
        direction === 'asc' ? sorted : [...sorted].reverse(),
      );
      expect(new Set(seen).size).toBe(7);
      expect(pages).toHaveLength(4);
      const first = totals(only(pages[0]));
      for (const page of pages) expect(totals(page)).toEqual(first);
      expect(first).toEqual([
        {
          count: 7,
          currency: 'BRL',
          inflow: '30.00',
          net: '-10.00',
          outflow: '40.00',
        },
      ]);
    }
  });

  it('orders by amount per currency (ascending code), signed, with ties by id across pages', async () => {
    const account = (currency: string): string =>
      currency === 'USD' ? dollars : savings;
    const rows: { id: string; currency: string; signed: bigint }[] = [];
    for (const [currency, kind, minor] of [
      ['USD', 'expense', 500n],
      ['BRL', 'expense', 2_500n],
      ['USD', 'income', 500n],
      ['BRL', 'income', 2_500n],
      ['BRL', 'expense', 2_500n],
      ['BRL', 'income', 100n],
      ['USD', 'income', 500n],
      ['BRL', 'expense', 100n],
    ] as const) {
      const id = await insert({
        account: account(currency),
        at: '2026-11-05T12:00:00Z',
        currency,
        kind,
        minor,
      });
      rows.push({ currency, id, signed: kind === 'income' ? minor : -minor });
    }
    const filter = {
      accountIds: [dollars, savings],
      from: '2026-11-05',
      to: '2026-11-06',
    };
    for (const direction of ['asc', 'desc'] as const) {
      const expected = [...rows]
        .sort((left, right) => {
          if (left.currency !== right.currency)
            return left.currency < right.currency ? -1 : 1;
          const byAmount =
            left.signed === right.signed
              ? 0
              : left.signed < right.signed
                ? -1
                : 1;
          const byId = left.id < right.id ? -1 : 1;
          const order = byAmount === 0 ? byId : byAmount;
          return direction === 'asc' ? order : -order;
        })
        .map((row) => row.id);
      const { ids, pages } = await all({
        ...filter,
        direction,
        limit: 3,
        sort: 'amount',
      });
      expect(ids).toEqual(expected);
      // Never summed across currencies.
      expect(totals(only(pages.at(-1)))).toEqual([
        {
          count: 5,
          currency: 'BRL',
          inflow: '26.00',
          net: '-25.00',
          outflow: '51.00',
        },
        {
          count: 3,
          currency: 'USD',
          inflow: '10.00',
          net: '5.00',
          outflow: '5.00',
        },
      ]);
    }
  });

  it('places each entry in the month by the civil date of its own time zone', async () => {
    // 2026-12-01 02:30 UTC is 2026-11-30 in São Paulo, 2026-12-01 in UTC.
    const lateNovemberInSaoPaulo = await insert({
      account: zones,
      at: '2026-12-01T02:30:00Z',
      kind: 'expense',
      minor: 100n,
    });
    const decemberInUtc = await insert({
      account: zones,
      at: '2026-12-01T02:30:00Z',
      kind: 'expense',
      minor: 200n,
      timeZone: 'UTC',
    });
    // 2026-11-01 01:00 UTC is 2026-11-01 in Tokyo, 2026-10-31 in São Paulo.
    const firstOfNovemberInTokyo = await insert({
      account: zones,
      at: '2026-11-01T01:00:00Z',
      kind: 'income',
      minor: 300n,
      timeZone: 'Asia/Tokyo',
    });
    const octoberInSaoPaulo = await insert({
      account: zones,
      at: '2026-11-01T01:00:00Z',
      kind: 'income',
      minor: 400n,
    });

    const november = await list({ accountIds: [zones] });
    expect(
      november.entries.map((entry) => [entry.transaction.id, entry.civilDate]),
    ).toEqual([
      [firstOfNovemberInTokyo, '2026-11-01'],
      [lateNovemberInSaoPaulo, '2026-11-30'],
    ]);
    const december = await list({
      accountIds: [zones],
      from: '2026-12-01',
      to: '2027-01-01',
    });
    expect(december.entries.map((entry) => entry.transaction.id)).toEqual([
      decemberInUtc,
    ]);
    const october = await list({
      accountIds: [zones],
      from: '2026-10-01',
      to: '2026-11-01',
    });
    expect(october.entries.map((entry) => entry.transaction.id)).toEqual([
      octoberInSaoPaulo,
    ]);
  });

  it('lists entries of an account in the trash only with the trash, and keeps archived ones in the history', async () => {
    const archived = await insert({
      account: binned,
      at: '2026-11-03T12:00:00Z',
      kind: 'expense',
      lifecycle: 'archived',
      minor: 100n,
    });
    expect(
      (await list({ accountIds: [binned] })).entries.map(
        (entry) => entry.transaction.id,
      ),
    ).toEqual([archived]);
    expect(
      (await list({ accountIds: [binned], lifecycle: 'archived' })).entries,
    ).toHaveLength(1);
    await db().query(
      `UPDATE accounts SET lifecycle = 'trashed', trashed_at = now()
       WHERE id = $1`,
      [binned],
    );
    const ordinary = await list({ accountIds: [binned] });
    expect(ordinary.entries).toEqual([]);
    expect(ordinary.totals).toEqual([]);
    const trash = await list({ accountIds: [binned], lifecycle: 'trashed' });
    expect(
      trash.entries.map((entry) => [
        entry.transaction.id,
        entry.accountTrashed,
      ]),
    ).toEqual([[archived, true]]);
  });

  it('matches nothing for ids of another holder, alone or mixed with own ids', async () => {
    const own = await insert({
      account: otherAccount,
      at: '2026-11-08T12:00:00Z',
      category: otherFood,
      kind: 'expense',
      minor: 999n,
      owner: other,
    });
    // The other holder filters by this holder's account and category.
    for (const command of [
      { accountIds: [checking] },
      { categoryIds: [food] },
      { counterpartyIds: [market] },
    ]) {
      const page = await list(command, other);
      expect(page.entries).toEqual([]);
      expect(page.totals).toEqual([]);
      expect(page.nextCursor).toBeNull();
    }
    const mixed = await list({ accountIds: [checking, otherAccount] }, other);
    expect(mixed.entries.map((entry) => entry.transaction.id)).toEqual([own]);
    // And this holder never sees the other holder's entry.
    const mine = await list({ accountIds: [otherAccount] });
    expect(mine.entries).toEqual([]);
    expect(mine.totals).toEqual([]);
    // A cursor holds no authority: another holder's position lists nothing
    // of the first holder.
    const first = await list({ accountIds: [paging], limit: 1 });
    expect(first.nextCursor).not.toBeNull();
    const across = await list(
      { cursor: first.nextCursor ?? '', limit: 1 },
      other,
    );
    expect(
      across.entries.every(
        (entry) => entry.transaction.toSnapshot().ownerId === other,
      ),
    ).toBe(true);
  });

  it('filters by subscription, debt and installment', async () => {
    const subscription = await insert({
      account: savings,
      at: '2026-11-21T12:00:00Z',
      kind: 'expense',
      minor: 3_990n,
      subscription: true,
    });
    const settlement = await insert({
      account: savings,
      at: '2026-11-22T12:00:00Z',
      kind: 'expense',
      minor: 10_000n,
    });
    const plainSettlement = await insert({
      account: savings,
      at: '2026-11-23T12:00:00Z',
      kind: 'expense',
      minor: 2_000n,
    });
    await db().query(
      `INSERT INTO credit_cards (id, owner_id, payment_account_id, name,
         brand, limit_minor_units, currency_code, currency_minor_unit_scale,
         closing_day, due_day, created_at)
       VALUES ($1, $2, $3, 'Cartão', 'visa', 100000, 'BRL', 2, 5, 15, now())`,
      [card, owner, savings],
    );
    for (const closesOn of ['2026-11-05', '2026-10-05', '2026-09-05'])
      await db().query(
        `INSERT INTO card_invoices (id, owner_id, card_id, closes_on,
           first_purchase_date, last_purchase_date, scheduled_due_on, due_on,
           closing_boundary, configuration_pending, holiday_dataset_version,
           time_zone, currency_code, currency_minor_unit_scale, status,
           created_at)
         VALUES ($1, $2, $3, $4::date, $4::date - 30, $4::date, $4::date + 10,
           $4::date + 10, 'next-cycle', false, 'test', 'America/Sao_Paulo',
           'BRL', 2, 'open', now())`,
        [randomUUID(), owner, card, closesOn],
      );
    const purchase = randomUUID();
    const plan = randomUUID();
    await db().query(
      `INSERT INTO card_purchases (id, owner_id, card_id, amount_minor_units,
         currency_code, currency_minor_unit_scale, description, occurred_at,
         cycle_closes_on, created_at)
       VALUES ($1, $2, $3, 20000, 'BRL', 2, 'Geladeira',
         '2026-10-01T12:00:00Z', '2026-10-05', now())`,
      [purchase, owner, card],
    );
    await db().query(
      `INSERT INTO card_installment_plans (id, owner_id, card_id, purchase_id,
         calculation_version, installment_count, principal_minor_units,
         interest_minor_units, total_minor_units, currency_code,
         currency_minor_unit_scale, created_at)
       VALUES ($1, $2, $3, $4, 1, 2, 20000, 0, 20000, 'BRL', 2, now())`,
      [plan, owner, card, purchase],
    );
    for (const [number, cycle] of [
      [1, '2026-10-05'],
      [2, '2026-11-05'],
    ] as const)
      await db().query(
        `INSERT INTO card_installments (id, owner_id, plan_id, card_id,
           number, amount_minor_units, principal_minor_units,
           interest_minor_units, currency_code, currency_minor_unit_scale,
           cycle_closes_on)
         VALUES ($1, $2, $3, $4, $5, 10000, 10000, 0, 'BRL', 2, $6)`,
        [randomUUID(), owner, plan, card, number, cycle],
      );
    // The November cycle carries an installment; September has none.
    for (const [transactionId, closesOn] of [
      [settlement, '2026-11-05'],
      [plainSettlement, '2026-09-05'],
    ] as const)
      await db().query(
        `INSERT INTO invoice_settlements (id, owner_id, card_id,
           invoice_closes_on, account_id, transaction_id, amount_minor_units,
           currency_code, currency_minor_unit_scale, paid_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 1000, 'BRL', 2, now(), now())`,
        [randomUUID(), owner, card, closesOn, savings, transactionId],
      );
    const ids = async (
      command: Partial<ListTransactionJournalCommand>,
    ): Promise<string[]> =>
      (
        await list({ accountIds: [savings], from: '2026-11-21', ...command })
      ).entries.map((entry) => entry.transaction.id);

    expect(await ids({ subscription: true })).toEqual([subscription]);
    expect(await ids({ subscription: false })).toEqual([
      settlement,
      plainSettlement,
    ]);
    expect(await ids({ debt: true })).toEqual([settlement, plainSettlement]);
    expect(await ids({ debt: false })).toEqual([subscription]);
    expect(await ids({ installment: true })).toEqual([settlement]);
    expect(await ids({ installment: false })).toEqual([
      subscription,
      plainSettlement,
    ]);
    const page = await list({
      accountIds: [savings],
      debt: true,
      from: '2026-11-21',
    });
    expect(page.entries.every((entry) => entry.cardSettlement)).toBe(true);
  });

  it('refuses a cursor issued for another ordering', async () => {
    const first = await list({ accountIds: [paging], limit: 1 });
    await expect(
      list({
        accountIds: [paging],
        cursor: first.nextCursor ?? '',
        sort: 'amount',
      }),
    ).rejects.toBeInstanceOf(InvalidTransactionJournalCursorError);
  });
});
