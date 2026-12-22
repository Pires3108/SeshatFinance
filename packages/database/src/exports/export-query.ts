import type {
  ExportCriteria,
  ExportMoney,
  ExportRecord,
  ExportRecordState,
} from '@seshat/application';
import { civilDateAt, Currency, Money } from '@seshat/domain';

import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaReadClient } from '../prisma/prisma-read-client.js';

/**
 * One bounded read of one export set, always scoped to the holder: a page of
 * the selection after a key, or the records of a list of keys.
 */
export type ExportQuery = Readonly<{
  ownerId: string;
  states: readonly ExportRecordState[];
  /** The filters of the selection; null when reading by keys. */
  criteria: ExportCriteria | null;
  after: string | null;
  keys: readonly string[] | null;
  limit: number;
}>;

/**
 * A row read by the module. The database applies a predicate that may accept
 * more than the selection (a period widened by one day covers every zone);
 * `matches` is false for the rows the exact rule leaves out.
 */
export type ExportCandidate = ExportRecord & Readonly<{ matches?: boolean }>;

/** What a module publishes to the export: one function per set it owns. */
export type ExportSetReader = (
  client: PrismaReadClient,
  query: ExportQuery,
) => Promise<readonly ExportCandidate[]>;

const DAY_MS = 86_400_000;
const KEY_SEPARATOR = ':';

/** Key window of a set identified by one UUID. */
export function idWindow(query: ExportQuery): Prisma.UuidFilter {
  if (query.keys !== null) return { in: [...query.keys] };
  return query.after === null ? {} : { gt: query.after };
}

export function compositeKey(first: string, second: string | number): string {
  return `${first}${KEY_SEPARATOR}${String(second)}`;
}

/** Key window of a set identified by two columns, in their order. */
export function compositeWindow<Where>(
  query: ExportQuery,
  at: (first: string, second: string) => Where,
  after: (first: string, second: string) => readonly Where[],
): { OR?: Where[] } {
  if (query.keys !== null)
    return { OR: query.keys.map((key) => at(...splitKey(key))) };
  return query.after === null
    ? {}
    : { OR: [...after(...splitKey(query.after))] };
}

/** Native states of a set for the requested record states. */
export function statesIn<State>(
  states: readonly ExportRecordState[],
  native: Readonly<Partial<Record<ExportRecordState, readonly State[]>>>,
): { in: State[] } {
  return { in: states.flatMap((state) => native[state] ?? []) };
}

/** Predicate for sets archived by an instant and without a trash. */
export function archivedAtIn(states: readonly ExportRecordState[]): {
  archivedAt?: null | { not: null };
  id?: { in: string[] };
} {
  const active = states.includes('active');
  const archived = states.includes('archived');
  if (active && archived) return {};
  if (active) return { archivedAt: null };
  return archived ? { archivedAt: { not: null } } : { id: { in: [] } };
}

/** `in` filter of an id list, or nothing when the filter is not in use. */
export function idsIn(
  ids: readonly string[] | undefined,
): { in: string[] } | null {
  return ids === undefined || ids.length === 0 ? null : { in: [...ids] };
}

/** The period over a civil date column; null when there is no period. */
export function civilPeriod(
  criteria: ExportCriteria | null,
): { gte?: Date; lt?: Date } | null {
  if (criteria === null) return null;
  const { from, toExclusive } = criteria;
  if (from === null && toExclusive === null) return null;
  return {
    ...(from === null ? {} : { gte: utcMidnight(from.toString()) }),
    ...(toExclusive === null
      ? {}
      : { lt: utcMidnight(toExclusive.toString()) }),
  };
}

/**
 * The period over an instant column, widened by one day on each side to
 * cover every UTC offset (ADR-034). `inPeriod` decides with the zone.
 */
export function instantWindow(
  criteria: ExportCriteria | null,
): { gte?: Date; lt?: Date } | null {
  const period = civilPeriod(criteria);
  if (period === null) return null;
  return {
    ...(period.gte === undefined
      ? {}
      : { gte: new Date(period.gte.getTime() - DAY_MS) }),
    ...(period.lt === undefined
      ? {}
      : { lt: new Date(period.lt.getTime() + DAY_MS) }),
  };
}

/** Whether the civil date of the instant in the zone is in the period. */
export function inPeriod(
  criteria: ExportCriteria | null,
  instant: Date,
  timeZone: string,
): boolean {
  if (
    criteria === null ||
    (criteria.from === null && criteria.toExclusive === null)
  )
    return true;
  const date = civilDateAt(instant, timeZone);
  return (
    (criteria.from === null || date.compare(criteria.from) >= 0) &&
    (criteria.toExclusive === null || date.compare(criteria.toExclusive) < 0)
  );
}

/** Minor units as exact decimal text with the ISO code. */
export function money(
  minorUnits: Prisma.Decimal,
  currency: Readonly<{ currencyCode: string; currencyMinorUnitScale: number }>,
): ExportMoney {
  return {
    amount: Money.fromMinorUnits(
      BigInt(minorUnits.toFixed(0)),
      Currency.create(currency.currencyCode, currency.currencyMinorUnitScale),
    ).toDecimal(),
    currency: currency.currencyCode,
  };
}

export function optionalMoney(
  minorUnits: Prisma.Decimal | null,
  currency: Readonly<{ currencyCode: string; currencyMinorUnitScale: number }>,
): ExportMoney | null {
  return minorUnits === null ? null : money(minorUnits, currency);
}

export function instant(value: Date): string {
  return value.toISOString();
}

export function optionalInstant(value: Date | null): string | null {
  return value === null ? null : instant(value);
}

/** A DATE column, which Prisma reads as midnight UTC. */
export function civilDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function optionalCivilDate(value: Date | null): string | null {
  return value === null ? null : civilDate(value);
}

function utcMidnight(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

function splitKey(key: string): readonly [string, string] {
  const at = key.indexOf(KEY_SEPARATOR);
  if (at < 0) throw new Error('A composite export key is required.');
  return [key.slice(0, at), key.slice(at + 1)];
}
