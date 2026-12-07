import {
  CardInvoice,
  CardPurchase,
  CivilDate,
  Currency,
  FinancialAuditEvent,
  Money,
  type CardPurchaseSnapshot,
} from '@seshat/domain';

import type { CategoryRepository } from '../classifications/manage-category.js';
import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { CreditCardRepository } from './create-credit-card.js';
import {
  CreditCardNotFoundError,
  type CardCycleResolver,
} from './manage-credit-card.js';

export const REGISTER_CARD_PURCHASE_OPERATION = 'card-purchase.create';

export type RegisterCardPurchaseCommand = Readonly<{
  actorId: string;
  amount: string;
  cardId: string;
  categoryId?: string | null | undefined;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string;
  externalId?: string | null | undefined;
  idempotencyKey: string;
  occurredAt: Date;
}>;

export type IdempotentCardPurchaseRecord = Readonly<{
  request: IdempotencyRequest;
  response: string;
}>;

/** Number of cycles searched for an open invoice (one year). */
export const INVOICE_ROUTING_CYCLES = 13;

/** Built once the destination invoice is known, inside the transaction. */
export type CardPurchaseWrite = Readonly<{
  purchase: CardPurchase;
  auditEvent: FinancialAuditEvent;
  response: string;
}>;

export interface CardPurchaseRepository {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  /**
   * In one transaction: claims the idempotency key, forms or locks the
   * candidate invoices in order and picks the first open one, then writes the
   * purchase built for it, its audit event and the idempotency record.
   * Returns the stored response instead of writing when an identical request
   * committed first. Closed invoices are never changed.
   */
  insertAtomically(
    request: IdempotencyRequest,
    candidates: readonly CardInvoice[],
    build: (
      invoice: CardInvoice,
      postedAfterClose: boolean,
    ) => CardPurchaseWrite,
  ): Promise<string>;
  listForCard(
    cardId: string,
    ownerId: string,
    cycleClosesOn?: string,
  ): Promise<readonly CardPurchase[]>;
}

export class CardPurchaseCurrencyMismatchError extends Error {
  public constructor() {
    super('Card purchase currency must match the credit card currency.');
    this.name = 'CardPurchaseCurrencyMismatchError';
  }
}

export class CardPurchaseCategoryUnavailableError extends Error {
  public constructor() {
    super('Owned category was not found.');
    this.name = 'CardPurchaseCategoryUnavailableError';
  }
}

/**
 * Records a purchase already made with the card (INV-014): one expense and the
 * same obligation in exactly one cycle, without touching the paying account.
 */
export class RegisterCardPurchaseUseCase {
  public constructor(
    private readonly cards: CreditCardRepository,
    private readonly purchases: CardPurchaseRepository,
    private readonly categories: Pick<CategoryRepository, 'findByIdForOwner'>,
    private readonly cycles: CardCycleResolver,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: RegisterCardPurchaseCommand,
  ): Promise<CardPurchase> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const currency = Currency.create(
      command.currencyCode,
      command.currencyMinorUnitScale,
    );
    const amount = Money.fromDecimal(command.amount, currency);
    const at = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation: REGISTER_CARD_PURCHASE_OPERATION,
      ownerId: command.actorId,
      payload: {
        amount: amount.toDecimal(),
        cardId: command.cardId.toLowerCase(),
        categoryId: command.categoryId?.toLowerCase() ?? null,
        currencyCode: currency.code,
        currencyMinorUnitScale: currency.minorUnitScale,
        description: command.description.trim(),
        externalId: command.externalId?.trim() ?? null,
        occurredAt: command.occurredAt.toISOString(),
      },
      requestedAt: at,
    };
    const replayed = await this.purchases.findIdempotentResponse(request);
    if (replayed !== null) return parseCardPurchaseResponse(replayed);

    const card = await this.cards.findByIdForOwner(
      command.cardId,
      command.actorId,
    );
    if (card === null) throw new CreditCardNotFoundError();
    if (!currency.equals(card.limit.currency)) {
      throw new CardPurchaseCurrencyMismatchError();
    }
    const categoryId = command.categoryId ?? null;
    if (
      categoryId !== null &&
      (await this.categories.findByIdForOwner(categoryId, command.actorId)) ===
        null
    ) {
      throw new CardPurchaseCategoryUnavailableError();
    }
    const resolved = await this.cycles.resolve(card, command.occurredAt);
    const candidates = resolved
      .followingCycles(INVOICE_ROUTING_CYCLES)
      .map((cycle) =>
        CardInvoice.form({
          cardId: card.id,
          closingBoundary: card.toSnapshot().closingBoundary,
          createdAt: at,
          currency,
          cycle,
          holidayDatasetVersion: resolved.holidayDatasetVersion,
          id: this.identifiers.generate(),
          ownerId: command.actorId,
          timeZone: resolved.timeZone,
        }),
      );
    const purchaseId = this.identifiers.generate();
    const auditId = this.identifiers.generate();
    const build = (
      invoice: CardInvoice,
      postedAfterClose: boolean,
    ): CardPurchaseWrite => {
      const purchase = CardPurchase.create({
        amount,
        cardId: card.id,
        categoryId,
        createdAt: at,
        cycleClosesOn: invoice.closesOn,
        description: command.description,
        externalId: command.externalId,
        id: purchaseId,
        occurredAt: command.occurredAt,
        ownerId: command.actorId,
        postedAfterClose,
      });
      return {
        auditEvent: FinancialAuditEvent.create({
          action: 'created',
          actorId: command.actorId,
          id: auditId,
          occurredAt: at,
          ownerId: command.actorId,
          resourceId: purchase.id,
          resourceType: 'card-purchase',
        }),
        purchase,
        response: serializeCardPurchaseResponse(purchase),
      };
    };
    // Validates the purchase before opening the transaction.
    const first = candidates[0];
    if (first === undefined) throw new Error('No invoice candidate.');
    build(first, false);
    const stored = await this.purchases.insertAtomically(
      request,
      candidates,
      build,
    );
    return parseCardPurchaseResponse(stored);
  }
}

/**
 * Debt and installment filters of a card's purchases (US-069, RF-071,
 * ADR-049). They combine with AND; an absent filter does not restrict.
 */
/**
 * The cycle filters apply to the cycles where the purchase is charged: its
 * own cycle without a plan, otherwise each installment not removed and each
 * prepayment (ADR-042). A purchase matches when one such cycle meets them all.
 */
export type CardPurchaseFilters = Readonly<{
  /** Exactly this cycle (closing date). */
  cycleClosesOn?: string | undefined;
  /** Cycle closing date in `[cycleFrom, cycleTo)`, civil dates. */
  cycleFrom?: string | undefined;
  cycleTo?: string | undefined;
  /** True: the purchase has an installment plan. */
  installment?: boolean | undefined;
  /** State of the invoice of its cycle; a cycle without invoice is open. */
  invoiceStatus?: 'open' | 'closed' | undefined;
  /** True: a settlement was declared for the invoice of its cycle. */
  settlementDeclared?: boolean | undefined;
}>;

/** Per-currency totals of a purchase selection; currencies never mix. */
export type CardPurchaseTotal = Readonly<{ amount: Money; count: number }>;

export interface CardPurchaseQueryRepository {
  /** Owner-scoped; at most the first 500 purchases by date then id. */
  listForCardFiltered(
    cardId: string,
    ownerId: string,
    filters: CardPurchaseFilters,
  ): Promise<readonly CardPurchase[]>;
  /**
   * Over every matching purchase, without the list cap. With a cycle filter,
   * the amount sums the charges in the matching cycles (ADR-049).
   */
  totalsForCard(
    cardId: string,
    ownerId: string,
    filters: CardPurchaseFilters,
  ): Promise<readonly CardPurchaseTotal[]>;
}

export class InvalidCardPurchaseFilterError extends Error {
  public constructor() {
    super('Invalid card purchase filter.');
    this.name = 'InvalidCardPurchaseFilterError';
  }
}

export class ListCardPurchasesUseCase {
  public constructor(
    private readonly cards: CreditCardRepository,
    private readonly purchases: CardPurchaseQueryRepository,
  ) {}

  public async execute(
    query: Readonly<{
      actorId: string;
      cardId: string;
    }> &
      CardPurchaseFilters,
  ): Promise<readonly CardPurchase[]> {
    const { actorId, cardId, ...filters } = query;
    assertCardPurchaseFilters(filters);
    const card = await this.cards.findByIdForOwner(cardId, actorId);
    if (card === null) throw new CreditCardNotFoundError();
    return this.purchases.listForCardFiltered(card.id, actorId, filters);
  }
}

/** Totals of a card's purchases under the same filters as the list. */
export class SummarizeCardPurchasesUseCase {
  public constructor(
    private readonly cards: CreditCardRepository,
    private readonly purchases: CardPurchaseQueryRepository,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; cardId: string }> & CardPurchaseFilters,
  ): Promise<readonly CardPurchaseTotal[]> {
    const { actorId, cardId, ...filters } = query;
    assertCardPurchaseFilters(filters);
    const card = await this.cards.findByIdForOwner(cardId, actorId);
    if (card === null) throw new CreditCardNotFoundError();
    return this.purchases.totalsForCard(card.id, actorId, filters);
  }
}

function assertCardPurchaseFilters(filters: CardPurchaseFilters): void {
  try {
    for (const value of [
      filters.cycleClosesOn,
      filters.cycleFrom,
      filters.cycleTo,
    ]) {
      if (value !== undefined) CivilDate.parse(value);
    }
  } catch {
    throw new InvalidCardPurchaseFilterError();
  }
  if (
    filters.cycleFrom !== undefined &&
    filters.cycleTo !== undefined &&
    CivilDate.parse(filters.cycleFrom).compare(
      CivilDate.parse(filters.cycleTo),
    ) >= 0
  )
    throw new InvalidCardPurchaseFilterError();
}

const dateFields = new Set(['createdAt', 'occurredAt']);

/** Serializes the purchase exactly as recorded, for idempotent replay. */
export function serializeCardPurchaseResponse(purchase: CardPurchase): string {
  return JSON.stringify(purchase.toSnapshot());
}

export function parseCardPurchaseResponse(response: string): CardPurchase {
  const snapshot = JSON.parse(response, (key: string, value: unknown) =>
    dateFields.has(key) && typeof value === 'string' ? new Date(value) : value,
  ) as CardPurchaseSnapshot;
  return CardPurchase.restore(snapshot);
}
