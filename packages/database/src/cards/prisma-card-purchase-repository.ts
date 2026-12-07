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
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { PrismaTransactionRunner } from '../prisma/prisma-transaction-runner.js';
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
    const rows = await this.client.cardPurchase.findMany({
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      take: MAX_PURCHASES,
      where: await this.purchaseWhere(cardId, ownerId, filters),
    });
    return rows.map(restorePurchase);
  }

  public async totalsForCard(
    cardId: string,
    ownerId: string,
    filters: CardPurchaseFilters,
  ): Promise<readonly CardPurchaseTotal[]> {
    const groups = await this.client.cardPurchase.groupBy({
      _count: { _all: true },
      _sum: { amountMinorUnits: true },
      by: ['currencyCode', 'currencyMinorUnitScale'],
      orderBy: [{ currencyCode: 'asc' }, { currencyMinorUnitScale: 'asc' }],
      where: await this.purchaseWhere(cardId, ownerId, filters),
    });
    return groups.map((group) => ({
      amount: Money.fromMinorUnits(
        BigInt(group._sum.amountMinorUnits?.toFixed(0) ?? '0'),
        Currency.create(group.currencyCode, group.currencyMinorUnitScale),
      ),
      count: group._count._all,
    }));
  }

  /** Owner and card always; each filter narrows with AND (ADR-049). */
  private async purchaseWhere(
    cardId: string,
    ownerId: string,
    filters: CardPurchaseFilters,
  ): Promise<Prisma.CardPurchaseWhereInput> {
    const and: Prisma.CardPurchaseWhereInput[] = [{ cardId, ownerId }];
    if (filters.cycleClosesOn !== undefined)
      and.push({ cycleClosesOn: civilDateToDate(filters.cycleClosesOn) });
    if (filters.cycleFrom !== undefined)
      and.push({ cycleClosesOn: { gte: civilDateToDate(filters.cycleFrom) } });
    if (filters.cycleTo !== undefined)
      and.push({ cycleClosesOn: { lt: civilDateToDate(filters.cycleTo) } });
    if (filters.installment !== undefined)
      and.push({
        installmentPlans: filters.installment
          ? { some: { ownerId } }
          : { none: { ownerId } },
      });
    if (filters.invoiceStatus !== undefined) {
      const closed = await this.client.cardInvoice.findMany({
        select: { closesOn: true },
        where: { cardId, ownerId, status: 'closed' },
      });
      const dates = closed.map((invoice) => invoice.closesOn);
      and.push({
        cycleClosesOn:
          filters.invoiceStatus === 'closed' ? { in: dates } : { notIn: dates },
      });
    }
    if (filters.settlementDeclared !== undefined) {
      const settled = await this.client.invoiceSettlement.findMany({
        distinct: ['invoiceClosesOn'],
        select: { invoiceClosesOn: true },
        where: { cardId, ownerId },
      });
      const dates = settled.map((settlement) => settlement.invoiceClosesOn);
      and.push({
        cycleClosesOn: filters.settlementDeclared
          ? { in: dates }
          : { notIn: dates },
      });
    }
    return { AND: and };
  }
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
