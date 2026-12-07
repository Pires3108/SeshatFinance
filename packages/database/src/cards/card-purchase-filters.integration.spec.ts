import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  CreditCardNotFoundError,
  InvalidCardPurchaseFilterError,
  ListCardPurchasesUseCase,
  SummarizeCardPurchasesUseCase,
  type CardPurchaseFilters,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { cycleChargeSums } from './card-cycle-charges.js';
import { PrismaCardPurchaseRepository } from './prisma-card-purchase-repository.js';
import { PrismaCreditCardRepository } from './prisma-credit-card-repository.js';

const owner = '31111111-1111-4111-8111-111111111111';
const other = '32222222-2222-4222-8222-222222222222';
const account = '33333333-3333-4333-8333-333333333333';
const card = '34444444-4444-4444-8444-444444444444';
const tenCard = '35555555-5555-4555-8555-555555555555';

/**
 * US-069 / RF-071 / ADR-049: debt and installment filters of the card
 * context. Totals cover the same selection as the list, per currency, and
 * another holder never reaches the card.
 */
describe('card purchase filters in PostgreSQL (US-069)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let sql: Client | undefined;
  const ids: Record<string, string> = {};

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
    for (const directory of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directory)) continue;
      await sql.query(
        await readFile(
          new URL(`${directory}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    client = createPrismaClient(container.getConnectionUri());
    await sql.query(
      `INSERT INTO accounts (id, owner_id, name, type_key,
         initial_balance_minor_units, currency_code,
         currency_minor_unit_scale, updated_at)
       VALUES ($1, $2, 'Conta', 'checking-account', 0, 'BRL', 2, now())`,
      [account, owner],
    );
    await sql.query(
      `INSERT INTO credit_cards (id, owner_id, payment_account_id, name,
         brand, limit_minor_units, currency_code, currency_minor_unit_scale,
         closing_day, due_day, created_at)
       VALUES ($1, $2, $3, 'Cartão', 'visa', 1000000, 'BRL', 2, 5, 15, now())`,
      [card, owner, account],
    );
    // September closed and settled; October closed, not settled; November
    // open (no invoice row for December: still open).
    for (const [closesOn, status] of [
      ['2026-09-05', 'closed'],
      ['2026-10-05', 'closed'],
      ['2026-11-05', 'open'],
    ] as const)
      await insertInvoice(card, closesOn, status);
    for (const [index, [name, cycle, minor]] of (
      [
        ['september', '2026-09-05', 1_000],
        ['octoberPlan', '2026-10-05', 30_000],
        ['october', '2026-10-05', 2_500],
        ['november', '2026-11-05', 4_000],
        ['december', '2026-12-05', 700],
      ] as const
    ).entries())
      ids[name] = await insertPurchase(card, cycle, minor, index);
    await insertPlan(card, ids.octoberPlan ?? '', [
      '2026-10-05',
      '2026-11-05',
      '2026-12-05',
    ]);
    // A second card: a 10x purchase of the September cycle, with a
    // prepayment declared in March 2027 that removes April to June 2027,
    // and a single purchase of the February 2027 cycle.
    await sql.query(
      `INSERT INTO credit_cards (id, owner_id, payment_account_id, name,
         brand, limit_minor_units, currency_code, currency_minor_unit_scale,
         closing_day, due_day, created_at)
       VALUES ($1, $2, $3, 'Cartão 10x', 'visa', 1000000, 'BRL', 2, 5, 15,
         now())`,
      [tenCard, owner, account],
    );
    for (const [closesOn, status] of [
      ['2026-09-05', 'closed'],
      ['2026-10-05', 'closed'],
      ['2026-11-05', 'open'],
    ] as const)
      await insertInvoice(tenCard, closesOn, status);
    ids.tenPlan = await insertPurchase(tenCard, '2026-09-05', 100_000, 0);
    ids.single = await insertPurchase(tenCard, '2027-02-05', 1_234, 1);
    const tenPlanId = await insertPlan(
      tenCard,
      ids.tenPlan,
      Array.from({ length: 10 }, (_, index) =>
        new Date(Date.UTC(2026, 8 + index, 5)).toISOString().slice(0, 10),
      ),
    );
    const prepayment = randomUUID();
    await sql.query(
      `INSERT INTO card_installment_plan_changes (id, owner_id, plan_id,
         sequence, kind, effective_cycle_closes_on, amount_minor_units,
         discount_minor_units, recorded_at)
       VALUES ($1, $2, $3, 1, 'prepayment', '2027-03-05', 30000, 0, now())`,
      [prepayment, owner, tenPlanId],
    );
    const entry = randomUUID();
    await sql.query(
      `INSERT INTO transactions (id, owner_id, account_id, kind,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         occurred_at, updated_at)
       VALUES ($1, $2, $3, 'expense', 1000, 'BRL', 2, now(), now())`,
      [entry, owner, account],
    );
    await sql.query(
      `INSERT INTO invoice_settlements (id, owner_id, card_id,
         invoice_closes_on, account_id, transaction_id, amount_minor_units,
         currency_code, currency_minor_unit_scale, paid_at, created_at)
       VALUES ($1, $2, $3, '2026-09-05', $4, $5, 1000, 'BRL', 2, now(), now())`,
      [randomUUID(), owner, card, account, entry],
    );
    const tenEntry = randomUUID();
    await sql.query(
      `INSERT INTO transactions (id, owner_id, account_id, kind,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         occurred_at, updated_at)
       VALUES ($1, $2, $3, 'expense', 10000, 'BRL', 2, now(), now())`,
      [tenEntry, owner, account],
    );
    await sql.query(
      `INSERT INTO invoice_settlements (id, owner_id, card_id,
         invoice_closes_on, account_id, transaction_id, amount_minor_units,
         currency_code, currency_minor_unit_scale, paid_at, created_at)
       VALUES ($1, $2, $3, '2026-10-05', $4, $5, 10000, 'BRL', 2, now(),
         now())`,
      [randomUUID(), owner, tenCard, account, tenEntry],
    );
  }, 120_000);

  function db(): Client {
    if (sql === undefined) throw new Error('PostgreSQL unavailable.');
    return sql;
  }

  async function insertInvoice(
    cardId: string,
    closesOn: string,
    status: 'open' | 'closed',
  ): Promise<void> {
    await db().query(
      `INSERT INTO card_invoices (id, owner_id, card_id, closes_on,
         first_purchase_date, last_purchase_date, scheduled_due_on, due_on,
         closing_boundary, configuration_pending, holiday_dataset_version,
         time_zone, currency_code, currency_minor_unit_scale, status,
         closed_at, closed_total_minor_units, created_at)
       VALUES ($1, $2, $3, $4::date, $4::date - 30, $4::date, $4::date + 10,
         $4::date + 10, 'next-cycle', false, 'test', 'America/Sao_Paulo',
         'BRL', 2, $5::text,
         CASE WHEN $5::text = 'closed' THEN now() END,
         CASE WHEN $5::text = 'closed' THEN 0 END, now())`,
      [randomUUID(), owner, cardId, closesOn, status],
    );
  }

  async function insertPurchase(
    cardId: string,
    cycle: string,
    minor: number,
    hour: number,
  ): Promise<string> {
    const id = randomUUID();
    await db().query(
      `INSERT INTO card_purchases (id, owner_id, card_id,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         description, occurred_at, cycle_closes_on, created_at)
       VALUES ($1, $2, $3, $4, 'BRL', 2, 'Compra',
         $5::date - 3 + make_interval(hours => $6::int), $5, now())`,
      [id, owner, cardId, minor, cycle, hour],
    );
    return id;
  }

  /** A plan of 100.00 installments, one per cycle, without interest. */
  async function insertPlan(
    cardId: string,
    purchaseId: string,
    cycles: readonly string[],
  ): Promise<string> {
    const planId = randomUUID();
    const total = 10_000 * cycles.length;
    await db().query(
      `INSERT INTO card_installment_plans (id, owner_id, card_id,
         purchase_id, calculation_version, installment_count,
         principal_minor_units, interest_minor_units, total_minor_units,
         currency_code, currency_minor_unit_scale, created_at)
       VALUES ($1, $2, $3, $4, 1, $5, $6, 0, $6, 'BRL', 2, now())`,
      [planId, owner, cardId, purchaseId, cycles.length, total],
    );
    for (const [index, cycle] of cycles.entries())
      await db().query(
        `INSERT INTO card_installments (id, owner_id, plan_id, card_id,
           number, amount_minor_units, principal_minor_units,
           interest_minor_units, currency_code, currency_minor_unit_scale,
           cycle_closes_on)
         VALUES ($1, $2, $3, $4, $5, 10000, 10000, 0, 'BRL', 2, $6::date)`,
        [randomUUID(), owner, planId, cardId, index + 1, cycle],
      );
    return planId;
  }

  afterAll(async (): Promise<void> => {
    await sql?.end();
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  async function names(
    filters: CardPurchaseFilters,
    actorId = owner,
    cardId = card,
  ): Promise<string[]> {
    const listed = await new ListCardPurchasesUseCase(
      new PrismaCreditCardRepository(prisma()),
      new PrismaCardPurchaseRepository(prisma()),
    ).execute({ actorId, cardId, ...filters });
    return listed
      .map((purchase) => purchase.toSnapshot().id)
      .map(
        (id) =>
          Object.entries(ids).find(([, value]) => value === id)?.[0] ?? id,
      );
  }

  async function totals(
    filters: CardPurchaseFilters,
    actorId = owner,
    cardId = card,
  ): Promise<unknown[]> {
    return (
      await new SummarizeCardPurchasesUseCase(
        new PrismaCreditCardRepository(prisma()),
        new PrismaCardPurchaseRepository(prisma()),
      ).execute({ actorId, cardId, ...filters })
    ).map((total) => ({
      amount: total.amount.toDecimal(),
      count: total.count,
      currency: total.amount.currency.code,
    }));
  }

  it('combines period, installment, invoice status and settlement filters', async () => {
    expect(
      await names({ cycleFrom: '2026-10-01', cycleTo: '2026-12-01' }),
    ).toEqual(['octoberPlan', 'october', 'november']);
    expect(await names({ installment: true })).toEqual(['octoberPlan']);
    expect(
      await names({ cycleClosesOn: '2026-10-05', installment: false }),
    ).toEqual(['october']);
    expect(await names({ invoiceStatus: 'closed' })).toEqual([
      'september',
      'octoberPlan',
      'october',
    ]);
    // The plan also has installments in the open November and December.
    expect(await names({ invoiceStatus: 'open' })).toEqual([
      'octoberPlan',
      'november',
      'december',
    ]);
    expect(await names({ settlementDeclared: true })).toEqual(['september']);
    expect(
      await names({ invoiceStatus: 'closed', settlementDeclared: false }),
    ).toEqual(['octoberPlan', 'october']);
  });

  it('totals the same selection per currency', async () => {
    expect(await totals({})).toEqual([
      { amount: '382.00', count: 5, currency: 'BRL' },
    ]);
    // Only the October installment of the plan is in a closed cycle.
    expect(await totals({ invoiceStatus: 'closed' })).toEqual([
      { amount: '135.00', count: 3, currency: 'BRL' },
    ]);
    expect(
      await totals({ cycleFrom: '2027-01-01', cycleTo: '2027-02-01' }),
    ).toEqual([]);
  });

  it('matches an installment purchase by the cycles of its installments', async () => {
    const ten = (filters: CardPurchaseFilters): Promise<string[]> =>
      names(filters, owner, tenCard);
    expect(await ten({ cycleClosesOn: '2027-01-05' })).toEqual(['tenPlan']);
    expect(await ten({ cycleClosesOn: '2027-02-05' })).toEqual([
      'tenPlan',
      'single',
    ]);
    // March 2027 carries the last installment and the prepayment; April to
    // June were removed by it.
    expect(await ten({ cycleClosesOn: '2027-03-05' })).toEqual(['tenPlan']);
    expect(await ten({ cycleClosesOn: '2027-05-05' })).toEqual([]);
    expect(
      await ten({ cycleFrom: '2027-04-01', cycleTo: '2027-07-01' }),
    ).toEqual([]);
    expect(await ten({ invoiceStatus: 'closed' })).toEqual(['tenPlan']);
    expect(await ten({ invoiceStatus: 'open' })).toEqual([
      'tenPlan',
      'single',
    ]);
    expect(await ten({ settlementDeclared: true })).toEqual(['tenPlan']);
    expect(
      await ten({ installment: false, settlementDeclared: false }),
    ).toEqual(['single']);
  });

  it('totals the charges of the matching cycles like the invoice composition', async () => {
    const ten = (filters: CardPurchaseFilters): Promise<unknown[]> =>
      totals(filters, owner, tenCard);
    const composition = await cycleChargeSums(prisma(), tenCard, owner);
    expect(composition.size).toBeGreaterThan(0);
    for (const [cycle, charge] of composition)
      expect(await ten({ cycleClosesOn: cycle })).toEqual([
        {
          amount: charge.total.toDecimal(),
          count: cycle === '2027-02-05' ? 2 : 1,
          currency: 'BRL',
        },
      ]);
    expect(await ten({ cycleClosesOn: '2027-03-05' })).toEqual([
      { amount: '400.00', count: 1, currency: 'BRL' },
    ]);
    expect(
      await ten({ cycleFrom: '2026-09-01', cycleTo: '2027-08-01' }),
    ).toEqual([{ amount: '1012.34', count: 2, currency: 'BRL' }]);
    expect(await ten({ invoiceStatus: 'closed' })).toEqual([
      { amount: '200.00', count: 1, currency: 'BRL' },
    ]);
    // Without a cycle filter, the amount of each purchase.
    expect(await ten({})).toEqual([
      { amount: '1012.34', count: 2, currency: 'BRL' },
    ]);
  });

  it('refuses another holder and an inverted period', async () => {
    await expect(names({}, other)).rejects.toBeInstanceOf(
      CreditCardNotFoundError,
    );
    await expect(totals({ installment: true }, other)).rejects.toBeInstanceOf(
      CreditCardNotFoundError,
    );
    await expect(
      new PrismaCardPurchaseRepository(prisma()).listForCardFiltered(
        card,
        other,
        {},
      ),
    ).resolves.toEqual([]);
    await expect(
      names({ cycleFrom: '2026-11-01', cycleTo: '2026-11-01' }),
    ).rejects.toBeInstanceOf(InvalidCardPurchaseFilterError);
  });
});
