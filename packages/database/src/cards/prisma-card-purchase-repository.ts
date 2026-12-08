import type {
  CardPurchaseFilters,
  CardPurchaseQueryRepository,
  CardPurchaseRepository,
  CardPurchaseTotal,
  CardPurchaseWrite,
  IdempotencyRequest,
} from '@seshat/application';
import {
  CardPurchase,
  Currency,
  Money,
  type CardInvoice,
} from '@seshat/domain';

import { insertFinancialAuditEvent } from '../audit/index.js';
import {
  claimIdempotencyKey,
  findActiveIdempotentResponse,
  storeIdempotentResponse,
} from '../idempotency/idempotency-records.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { PrismaTransactionRunner } from '../prisma/prisma-transaction-runner.js';
import { purchaseCharges } from './card-installment-sql.js';
import { lockOrFormInvoice } from './prisma-card-invoice-repository.js';

const MAX_PURCHASES = 500;

export class PrismaCardPurchaseRepository
  implements CardPurchaseRepository, CardPurchaseQueryRepository
{
  private readonly transactions: PrismaTransactionRunner;

  public constructor(
    private readonly client: PrismaClient,
    transactions?: PrismaTransactionRunner,
  ) {
    this.transactions = transactions ?? new PrismaTransactionRunner(client);
  }

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return findActiveIdempotentResponse(this.client, request);
  }

  public async insertAtomically(
    request: IdempotencyRequest,
    candidates: readonly CardInvoice[],
    build: (
      invoice: CardInvoice,
      postedAfterClose: boolean,
    ) => CardPurchaseWrite,
  ): Promise<string> {
    return this.transactions.run(async () => {
      const client = this.transactions.transactionClient;
      const replayed = await claimIdempotencyKey(client, request);
      if (replayed !== null) return replayed;
      let index = -1;
      for (const [position, candidate] of candidates.entries()) {
        if ((await lockOrFormInvoice(client, candidate)) === 'open') {
          index = position;
          break;
        }
      }
      const invoice = candidates[index];
      if (invoice === undefined) {
        throw new Error('No open card invoice within the routing window.');
      }
      const write = build(invoice, index > 0);
      const snapshot = write.purchase.toSnapshot();
      await client.cardPurchase.create({
        data: {
          amountMinorUnits: write.purchase.amount.toMinorUnits().toString(),
          cardId: snapshot.cardId,
          categoryId: snapshot.categoryId,
          createdAt: snapshot.createdAt,
          currencyCode: snapshot.amount.currency.code,
          currencyMinorUnitScale: snapshot.amount.currency.minorUnitScale,
          cycleClosesOn: civilDateToDate(snapshot.cycleClosesOn),
          description: snapshot.description,
          externalId: snapshot.externalId,
          id: snapshot.id,
          occurredAt: snapshot.occurredAt,
          ownerId: snapshot.ownerId,
          postedAfterClose: snapshot.postedAfterClose,
        },
      });
      await insertFinancialAuditEvent(client, write.auditEvent);
      await storeIdempotentResponse(client, request, write.response);
      return write.response;
    });
  }

  public async listForCard(
    cardId: string,
    ownerId: string,
    cycleClosesOn?: string,
  ): Promise<readonly CardPurchase[]> {
    const rows = await this.client.cardPurchase.findMany({
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      take: MAX_PURCHASES,
      where: {
        cardId,
        ownerId,
        ...(cycleClosesOn === undefined
          ? {}
          : { cycleClosesOn: civilDateToDate(cycleClosesOn) }),
      },
    });
    return rows.map(restorePurchase);
  }

  public async listForCardFiltered(
    cardId: string,
    ownerId: string,
    filters: CardPurchaseFilters,
  ): Promise<readonly CardPurchase[]> {
    const matched = await this.client.$queryRaw<{ id: string }[]>`
      SELECT p."id"::text AS "id"
      FROM "card_purchases" p
      WHERE ${purchasePredicate(cardId, ownerId, filters)}
      ORDER BY p."occurred_at" ASC, p."id" ASC
      LIMIT ${MAX_PURCHASES}::int`;
    if (matched.length === 0) return [];
    const rows = await this.client.cardPurchase.findMany({
      where: { cardId, id: { in: matched.map((row) => row.id) }, ownerId },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return matched.map((row) => {
      const record = byId.get(row.id);
      if (record === undefined) throw new Error('Card purchase vanished.');
      return restorePurchase(record);
    });
  }

  /**
   * Without a cycle filter, the amount of each matching purchase. With one,
   * the charges of the matching purchases in the matching cycles, so a
   * cycle total agrees with the invoice composition (INV-017, ADR-049).
   */
  public async totalsForCard(
    cardId: string,
    ownerId: string,
    filters: CardPurchaseFilters,
  ): Promise<readonly CardPurchaseTotal[]> {
    const where = purchasePredicate(cardId, ownerId, filters);
    const cycle = chargeCycleCondition(cardId, ownerId, filters);
    const rows =
      cycle === null
        ? await this.client.$queryRaw<TotalRow[]>`
            SELECT p."currency_code"::text AS "currency_code",
              p."currency_minor_unit_scale",
              SUM(p."amount_minor_units")::text AS "total",
              COUNT(*)::int AS "count"
            FROM "card_purchases" p
            WHERE ${where}
            GROUP BY 1, 2
            ORDER BY 1, 2`
        : await this.client.$queryRaw<TotalRow[]>`
            SELECT ch."currency_code"::text AS "currency_code",
              ch."currency_minor_unit_scale",
              SUM(ch."amount_minor_units")::text AS "total",
              COUNT(DISTINCT ch."purchase_id")::int AS "count"
            FROM ${purchaseCharges(cardId, ownerId)} AS ch
            JOIN "card_purchases" p
              ON p."id" = ch."purchase_id" AND p."owner_id" = ${ownerId}::uuid
            WHERE ${where} AND ${cycle}
            GROUP BY 1, 2
            ORDER BY 1, 2`;
    return rows.map((row) => ({
      amount: Money.fromMinorUnits(
        BigInt(row.total),
        Currency.create(row.currency_code, row.currency_minor_unit_scale),
      ),
      count: row.count,
    }));
  }
}

type TotalRow = Readonly<{
  currency_code: string;
  currency_minor_unit_scale: number;
  total: string;
  count: number;
}>;

/**
 * Owner and card always; each filter narrows with AND (ADR-049). A purchase
 * matches the cycle filters when one of its charges does: its own cycle
 * without a plan, or an installment not removed (or a prepayment) of its
 * plans (ADR-042).
 */
function purchasePredicate(
  cardId: string,
  ownerId: string,
  filters: CardPurchaseFilters,
): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    Prisma.sql`p."owner_id" = ${ownerId}::uuid`,
    Prisma.sql`p."card_id" = ${cardId}::uuid`,
  ];
  if (filters.installment !== undefined) {
    const planned = Prisma.sql`EXISTS (
      SELECT 1 FROM "card_installment_plans" plan
      WHERE plan."purchase_id" = p."id" AND plan."owner_id" = p."owner_id")`;
    parts.push(filters.installment ? planned : Prisma.sql`NOT ${planned}`);
  }
  const cycle = chargeCycleCondition(cardId, ownerId, filters);
  if (cycle !== null)
    parts.push(Prisma.sql`EXISTS (
      SELECT 1 FROM ${purchaseCharges(cardId, ownerId)} AS ch
      WHERE ch."purchase_id" = p."id" AND ${cycle})`);
  return Prisma.join(parts, ' AND ');
}

/** Conditions on one charge `ch`, or null without a cycle filter. */
function chargeCycleCondition(
  cardId: string,
  ownerId: string,
  filters: CardPurchaseFilters,
): Prisma.Sql | null {
  const parts: Prisma.Sql[] = [];
  if (filters.cycleClosesOn !== undefined)
    parts.push(
      Prisma.sql`ch."cycle_closes_on" = ${filters.cycleClosesOn}::date`,
    );
  if (filters.cycleFrom !== undefined)
    parts.push(Prisma.sql`ch."cycle_closes_on" >= ${filters.cycleFrom}::date`);
  if (filters.cycleTo !== undefined)
    parts.push(Prisma.sql`ch."cycle_closes_on" < ${filters.cycleTo}::date`);
  if (filters.invoiceStatus !== undefined) {
    // A cycle without an invoice row is still open.
    const closed = Prisma.sql`EXISTS (
      SELECT 1 FROM "card_invoices" inv
      WHERE inv."owner_id" = ${ownerId}::uuid
        AND inv."card_id" = ${cardId}::uuid
        AND inv."closes_on" = ch."cycle_closes_on"
        AND inv."status"::text = 'closed')`;
    parts.push(
      filters.invoiceStatus === 'closed' ? closed : Prisma.sql`NOT ${closed}`,
    );
  }
  if (filters.settlementDeclared !== undefined) {
    const settled = Prisma.sql`EXISTS (
      SELECT 1 FROM "invoice_settlements" s
      WHERE s."owner_id" = ${ownerId}::uuid AND s."card_id" = ${cardId}::uuid
        AND s."invoice_closes_on" = ch."cycle_closes_on")`;
    parts.push(
      filters.settlementDeclared ? settled : Prisma.sql`NOT ${settled}`,
    );
  }
  return parts.length === 0 ? null : Prisma.join(parts, ' AND ');
}

type PersistedPurchase = NonNullable<
  Awaited<ReturnType<PrismaClient['cardPurchase']['findFirst']>>
>;

/** DATE columns travel as UTC midnight; the civil value is the UTC date. */
export function civilDateToDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function dateToCivilDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Exact decimal string from integer minor units, without floating point. */
export function minorUnitsToDecimal(value: string, scale: number): string {
  const negative = value.startsWith('-');
  const digits = (negative ? value.slice(1) : value).padStart(scale + 1, '0');
  const amount =
    scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${amount}` : amount;
}

export function restorePurchase(row: PersistedPurchase): CardPurchase {
  return CardPurchase.restore({
    amount: {
      amount: minorUnitsToDecimal(
        row.amountMinorUnits.toFixed(0),
        row.currencyMinorUnitScale,
      ),
      currency: {
        code: row.currencyCode,
        minorUnitScale: row.currencyMinorUnitScale,
      },
    },
    cardId: row.cardId,
    categoryId: row.categoryId,
    createdAt: row.createdAt,
    cycleClosesOn: dateToCivilDate(row.cycleClosesOn),
    description: row.description,
    externalId: row.externalId,
    id: row.id,
    occurredAt: row.occurredAt,
    ownerId: row.ownerId,
    postedAfterClose: row.postedAfterClose,
  });
}
