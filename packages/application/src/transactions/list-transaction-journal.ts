import {
  CivilDate,
  type Money,
  type Transaction,
  type TransactionKind,
  type TransactionLifecycle,
} from '@seshat/domain';

/**
 * US-069 / RF-071 / ADR-049: the owner's journal with combinable filters,
 * date or amount ordering, a keyset cursor and per-currency totals over the
 * whole filtered set.
 */
export const journalSortKeys = ['date', 'amount'] as const;
export type JournalSort = (typeof journalSortKeys)[number];
export const journalDirections = ['asc', 'desc'] as const;
export type JournalDirection = (typeof journalDirections)[number];

export const DEFAULT_JOURNAL_PAGE_SIZE = 50;
export const MAX_JOURNAL_PAGE_SIZE = 200;
/** Upper bound of ids accepted by each multi-valued filter. */
export const MAX_JOURNAL_FILTER_IDS = 50;
export const MAX_JOURNAL_CURSOR_LENGTH = 1_100;

/**
 * Every filter is optional except the period. `from` and `to` are civil
 * dates of a half-open period `[from, to)`, read in the IANA zone stored on
 * each transaction (ADR-034). Without `lifecycle`, active and archived
 * entries are listed and the trash is not (RN-005); a transaction of an
 * account in the trash counts as trashed.
 */
export type TransactionJournalFilters = Readonly<{
  from: CivilDate;
  to: CivilDate;
  accountIds?: readonly string[] | undefined;
  kind?: TransactionKind | undefined;
  /** A category matches its own entries and those of its subcategories. */
  categoryIds?: readonly string[] | undefined;
  counterpartyIds?: readonly string[] | undefined;
  costCenterIds?: readonly string[] | undefined;
  tagIds?: readonly string[] | undefined;
  /** True: account effect of a declared card invoice settlement. */
  debt?: boolean | undefined;
  /** True: settlement of an invoice cycle with an installment charge. */
  installment?: boolean | undefined;
  /** True: realization of a recurrence marked as a subscription. */
  subscription?: boolean | undefined;
  lifecycle?: TransactionLifecycle | undefined;
}>;

/** The position after which the next page starts. Opaque to clients. */
export type JournalCursor =
  | Readonly<{
      sort: 'date';
      direction: JournalDirection;
      /** `occurred_at` in UTC with microseconds, as PostgreSQL stores it. */
      occurredAt: string;
      id: string;
    }>
  | Readonly<{
      sort: 'amount';
      direction: JournalDirection;
      currencyCode: string;
      currencyMinorUnitScale: number;
      /** Income positive, expense negative, in minor units. */
      signedMinorUnits: bigint;
      id: string;
    }>;

export type TransactionJournalQuery = Readonly<{
  ownerId: string;
  filters: TransactionJournalFilters;
  sort: JournalSort;
  direction: JournalDirection;
  /** Rows to read; the use case asks for one more than the page size. */
  limit: number;
  after: JournalCursor | null;
}>;

export type JournalEntry = Readonly<{
  transaction: Transaction;
  /** IANA zone of the entry (ADR-034) and its civil date in that zone. */
  timeZone: string;
  civilDate: string;
  /** Stored instant with microseconds, for the date cursor. */
  occurredAtKey: string;
  subscription: boolean;
  cardSettlement: boolean;
  /** The account is in the trash, so the entry is listed with the trash. */
  accountTrashed: boolean;
}>;

/** Totals of one currency; never mixed with another currency. */
export type JournalTotal = Readonly<{
  inflow: Money;
  outflow: Money;
  net: Money;
  count: number;
}>;

export type TransactionJournalRead = Readonly<{
  entries: readonly JournalEntry[];
  totals: readonly JournalTotal[];
}>;

export interface TransactionJournalRepository {
  /**
   * Reads one page and the totals of the whole filtered set (ignoring the
   * cursor and the limit) from one consistent snapshot. Every predicate is
   * scoped to the owner, so ids of other owners match nothing.
   */
  readJournal(query: TransactionJournalQuery): Promise<TransactionJournalRead>;
}

export type ListTransactionJournalCommand = Readonly<{
  actorId: string;
  from: string;
  to: string;
  accountIds?: readonly string[] | undefined;
  kind?: TransactionKind | undefined;
  categoryIds?: readonly string[] | undefined;
  counterpartyIds?: readonly string[] | undefined;
  costCenterIds?: readonly string[] | undefined;
  tagIds?: readonly string[] | undefined;
  debt?: boolean | undefined;
  installment?: boolean | undefined;
  subscription?: boolean | undefined;
  lifecycle?: TransactionLifecycle | undefined;
  sort?: JournalSort | undefined;
  direction?: JournalDirection | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
}>;

export type TransactionJournalPage = Readonly<{
  from: string;
  to: string;
  sort: JournalSort;
  direction: JournalDirection;
  limit: number;
  entries: readonly JournalEntry[];
  nextCursor: string | null;
  totals: readonly JournalTotal[];
}>;

export class InvalidTransactionJournalQueryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidTransactionJournalQueryError';
  }
}

export class InvalidTransactionJournalCursorError extends Error {
  public constructor() {
    super('The cursor is not valid.');
    this.name = 'InvalidTransactionJournalCursorError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export class ListTransactionJournalUseCase {
  public constructor(private readonly journal: TransactionJournalRepository) {}

  public async execute(
    command: ListTransactionJournalCommand,
  ): Promise<TransactionJournalPage> {
    const sort = command.sort ?? 'date';
    const direction = command.direction ?? 'asc';
    if (!journalSortKeys.includes(sort))
      throw new InvalidTransactionJournalQueryError('Unknown sort.');
    if (!journalDirections.includes(direction))
      throw new InvalidTransactionJournalQueryError('Unknown direction.');
    const limit = command.limit ?? DEFAULT_JOURNAL_PAGE_SIZE;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_JOURNAL_PAGE_SIZE
    )
      throw new InvalidTransactionJournalQueryError(
        'The page size must be an integer from 1 to 200.',
      );
    const filters = journalFilters(command);
    const after =
      command.cursor === undefined
        ? null
        : decodeJournalCursor(command.cursor, sort, direction);
    const read = await this.journal.readJournal({
      after,
      direction,
      filters,
      limit: limit + 1,
      ownerId: command.actorId,
      sort,
    });
    const entries = read.entries.slice(0, limit);
    const last = entries.at(-1);
    return {
      direction,
      entries,
      from: filters.from.toString(),
      limit,
      nextCursor:
        read.entries.length > limit && last !== undefined
          ? encodeJournalCursor(journalCursorOf(last, sort, direction))
          : null,
      sort,
      to: filters.to.toString(),
      totals: read.totals,
    };
  }
}

function journalFilters(
  command: ListTransactionJournalCommand,
): TransactionJournalFilters {
  let from: CivilDate;
  let to: CivilDate;
  try {
    from = CivilDate.parse(command.from);
    to = CivilDate.parse(command.to);
  } catch {
    throw new InvalidTransactionJournalQueryError('Invalid period.');
  }
  // A day of margin on both sides must stay inside the calendar.
  if (from.compare(to) >= 0 || from.year < 2 || to.year > 9998)
    throw new InvalidTransactionJournalQueryError('Invalid period.');
  return {
    accountIds: ids(command.accountIds),
    categoryIds: ids(command.categoryIds),
    costCenterIds: ids(command.costCenterIds),
    counterpartyIds: ids(command.counterpartyIds),
    debt: command.debt,
    from,
    installment: command.installment,
    kind: command.kind,
    lifecycle: command.lifecycle,
    subscription: command.subscription,
    tagIds: ids(command.tagIds),
    to,
  };
}

/** Deduplicated, lower-case ids; an empty selection means no filter. */
function ids(
  values: readonly string[] | undefined,
): readonly string[] | undefined {
  if (values === undefined || values.length === 0) return undefined;
  const unique = [...new Set(values.map((value) => value.toLowerCase()))];
  if (
    unique.length > MAX_JOURNAL_FILTER_IDS ||
    unique.some((value) => !UUID.test(value))
  )
    throw new InvalidTransactionJournalQueryError('Invalid filter ids.');
  return unique.sort();
}

/** The cursor positioned on an entry under the given ordering. */
export function journalCursorOf(
  entry: JournalEntry,
  sort: JournalSort,
  direction: JournalDirection,
): JournalCursor {
  const value = entry.transaction.toSnapshot();
  if (sort === 'date')
    return {
      direction,
      id: value.id,
      occurredAt: entry.occurredAtKey,
      sort,
    };
  const minorUnits = entry.transaction.amount.toMinorUnits();
  return {
    currencyCode: value.amount.currency.code,
    currencyMinorUnitScale: value.amount.currency.minorUnitScale,
    direction,
    id: value.id,
    signedMinorUnits: value.kind === 'income' ? minorUnits : -minorUnits,
    sort,
  };
}

/**
 * `date~{asc|desc}~{instant}~{id}` or
 * `amount~{asc|desc}~{currency}~{scale}~{signed minor units}~{id}`.
 * URL-safe; clients treat it as opaque.
 */
export function encodeJournalCursor(cursor: JournalCursor): string {
  return cursor.sort === 'date'
    ? ['date', cursor.direction, cursor.occurredAt, cursor.id].join('~')
    : [
        'amount',
        cursor.direction,
        cursor.currencyCode,
        String(cursor.currencyMinorUnitScale),
        cursor.signedMinorUnits.toString(),
        cursor.id,
      ].join('~');
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u;

/** UTC instant with microseconds that names a real calendar time. */
function isCanonicalInstant(value: string): boolean {
  if (!INSTANT.test(value)) return false;
  const milliseconds = `${value.slice(0, 23)}Z`;
  const parsed = new Date(milliseconds);
  return (
    !Number.isNaN(parsed.getTime()) && parsed.toISOString() === milliseconds
  );
}

/**
 * Strict: only a cursor this module could have issued for the same sort and
 * direction is accepted, in its canonical form.
 */
export function decodeJournalCursor(
  value: string,
  sort: JournalSort,
  direction: JournalDirection,
): JournalCursor {
  if (value.length > MAX_JOURNAL_CURSOR_LENGTH)
    throw new InvalidTransactionJournalCursorError();
  const parts = value.split('~');
  if (parts[0] !== sort || parts[1] !== direction)
    throw new InvalidTransactionJournalCursorError();
  if (sort === 'date') {
    const [, , occurredAt, id] = parts;
    if (
      parts.length !== 4 ||
      occurredAt === undefined ||
      !isCanonicalInstant(occurredAt) ||
      id === undefined ||
      !UUID.test(id)
    )
      throw new InvalidTransactionJournalCursorError();
    return { direction, id, occurredAt, sort };
  }
  const [, , currencyCode, scale, signed, id] = parts;
  if (
    parts.length !== 6 ||
    currencyCode === undefined ||
    !/^[A-Z]{3}$/u.test(currencyCode) ||
    scale === undefined ||
    !/^(?:0|[1-9]\d?)$/u.test(scale) ||
    Number(scale) > 18 ||
    signed === undefined ||
    !/^(?:0|-?[1-9]\d{0,999})$/u.test(signed) ||
    id === undefined ||
    !UUID.test(id)
  )
    throw new InvalidTransactionJournalCursorError();
  return {
    currencyCode,
    currencyMinorUnitScale: Number(scale),
    direction,
    id,
    signedMinorUnits: BigInt(signed),
    sort,
  };
}
