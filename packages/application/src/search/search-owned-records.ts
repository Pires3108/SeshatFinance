import { foldSearchText, normalizeSearchTermSpacing } from '@seshat/domain';

import type { Clock } from '../ports/clock.js';

/** Fixed tie-break order between record types (ADR-048). */
export const searchRecordTypes = [
  'account',
  'transaction',
  'counterparty',
  'goal',
  'investment',
] as const;
export type SearchRecordType = (typeof searchRecordTypes)[number];

/** exact > prefix > substring, compared on the folded text. */
export const searchMatchKinds = ['exact', 'prefix', 'substring'] as const;
export type SearchMatchKind = (typeof searchMatchKinds)[number];
/** Index of a match kind in {@link searchMatchKinds}; lower ranks first. */
export type SearchMatchRank = 0 | 1 | 2;

/**
 * Lifecycle label of a result. `archived` and `inactive` belong to the
 * history and are listed by default; `trashed` only when the trash is
 * selected.
 */
export const searchRecordLifecycles = [
  'active',
  'paused',
  'inactive',
  'archived',
  'trashed',
] as const;
export type SearchRecordLifecycle = (typeof searchRecordLifecycles)[number];

export const SEARCH_TERM_MIN_LENGTH = 2;
export const SEARCH_TERM_MAX_LENGTH = 100;
export const DEFAULT_SEARCH_PAGE_SIZE = 20;
export const MAX_SEARCH_PAGE_SIZE = 50;
export const MAX_SEARCH_CURSOR_LENGTH = 48;
/** Searches one owner may run per {@link SEARCH_RATE_WINDOW_MS}. */
export const SEARCH_RATE_LIMIT = 30;
export const SEARCH_RATE_WINDOW_MS = 60_000;

/** Minimized summary of one owned record: enough to label and navigate. */
export type OwnedRecordSummary = Readonly<{
  type: SearchRecordType;
  id: string;
  title: string;
  subtitle: string | null;
  lifecycle: SearchRecordLifecycle;
  matchKind: SearchMatchKind;
  /** Account of a transaction, for its route; null for other types. */
  accountId: string | null;
  /**
   * Whether the record itself is in its module's trash, so its route opens
   * the trash view. A transaction of a trashed account is labeled `trashed`
   * but is not in the trash itself: its journal lists it in the ordinary view.
   */
  inTrash: boolean;
}>;

/** Rows strictly after (rank, id); a null id starts at the whole rank. */
export type SearchPosition = Readonly<{
  rank: SearchMatchRank;
  id: string | null;
}>;

export type OwnedRecordSearchOptions = Readonly<{
  includeTrash: boolean;
  after: SearchPosition | null;
  limit: number;
}>;

/**
 * One module's search over its own records. Ownership and lifecycle are part
 * of the query: only records of `ownerId` are read, trashed ones only with
 * `includeTrash`. `folded` is the term after {@link foldSearchText} and is
 * matched as literal text (no wildcard). Ordered by match rank then id,
 * strictly after `after`, at most `limit` rows.
 */
export interface OwnedRecordSearchReader {
  readonly type: SearchRecordType;
  search(
    ownerId: string,
    folded: string,
    options: OwnedRecordSearchOptions,
  ): Promise<readonly OwnedRecordSummary[]>;
}

/** Counts one search of the owner; false once the owner exceeds the limit. */
export interface SearchRateLimiter {
  allowAndRecord(ownerId: string, now: Date): Promise<boolean>;
}

export class InvalidSearchTermError extends Error {
  public constructor() {
    super('The search term is not valid.');
    this.name = 'InvalidSearchTermError';
  }
}

export class InvalidSearchCursorError extends Error {
  public constructor() {
    super('The cursor is not valid.');
    this.name = 'InvalidSearchCursorError';
  }
}

export class SearchRateLimitedError extends Error {
  public constructor() {
    super('Too many searches.');
    this.name = 'SearchRateLimitedError';
  }
}

export type SearchOwnedRecordsQuery = Readonly<{
  actorId: string;
  term: string;
  includeTrash?: boolean | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}>;

export type OwnedRecordSearchPage = Readonly<{
  items: readonly OwnedRecordSummary[];
  /** Opaque. Null on the last page. */
  nextCursor: string | null;
}>;

/** After `id` of `type` within `rank`. */
type Cursor = Readonly<{
  rank: SearchMatchRank;
  typeIndex: number;
  id: string;
}>;

/**
 * Authorized global search (US-068, RF-070, ADR-048). Each module searches
 * its own records with ownership and lifecycle in the query, so other
 * owners' records never reach the ranking, the page or the cursor. Results
 * are ordered by match kind, then type, then id, with a keyset cursor.
 */
export class SearchOwnedRecordsUseCase {
  private readonly readers: readonly OwnedRecordSearchReader[];

  public constructor(
    readers: readonly OwnedRecordSearchReader[],
    private readonly limiter: SearchRateLimiter,
    private readonly clock: Clock,
  ) {
    const types = readers.map((reader) => reader.type);
    if (new Set(types).size !== types.length) {
      throw new Error('One search reader per record type is required.');
    }
    this.readers = [...readers].sort(
      (left, right) => typeIndex(left.type) - typeIndex(right.type),
    );
  }

  public async execute(
    query: SearchOwnedRecordsQuery,
  ): Promise<OwnedRecordSearchPage> {
    const limit = query.limit ?? DEFAULT_SEARCH_PAGE_SIZE;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_SEARCH_PAGE_SIZE
    ) {
      throw new RangeError('The page size is out of range.');
    }
    const folded = normalizeSearchTerm(query.term);
    const cursor =
      query.cursor === undefined ? null : decodeSearchCursor(query.cursor);
    if (!(await this.limiter.allowAndRecord(query.actorId, this.clock.now()))) {
      throw new SearchRateLimitedError();
    }
    const includeTrash = query.includeTrash ?? false;
    const pages = await Promise.all(
      this.readers.map(async (reader) => {
        const after = positionFor(cursor, typeIndex(reader.type));
        if (after === 'none') return [];
        const rows = await reader.search(query.actorId, folded, {
          after,
          includeTrash,
          limit: limit + 1,
        });
        return rows.filter(
          (row) =>
            row.type === reader.type &&
            (includeTrash || row.lifecycle !== 'trashed'),
        );
      }),
    );
    const ordered = pages.flat().sort(compareSummaries);
    const items = ordered.slice(0, limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        ordered.length > limit && last !== undefined
          ? encodeSearchCursor(last)
          : null,
    };
  }
}

/**
 * Trims the term, collapses its white space runs to one space (see
 * normalizeSearchTermSpacing()), NFC-normalizes it, checks 2 to 100
 * characters without control characters, and returns it folded for
 * comparison.
 */
export function normalizeSearchTerm(term: string): string {
  const normalized = normalizeSearchTermSpacing(term).normalize('NFC');
  const length = Array.from(normalized).length;
  if (
    length < SEARCH_TERM_MIN_LENGTH ||
    length > SEARCH_TERM_MAX_LENGTH ||
    /[\p{Cc}\p{Cs}]/u.test(normalized)
  ) {
    throw new InvalidSearchTermError();
  }
  const folded = foldSearchText(normalized);
  if (Array.from(folded).length < SEARCH_TERM_MIN_LENGTH) {
    throw new InvalidSearchTermError();
  }
  return folded;
}

export function searchMatchRank(kind: SearchMatchKind): SearchMatchRank {
  return searchMatchKinds.indexOf(kind) as SearchMatchRank;
}

export function compareSummaries(
  left: OwnedRecordSummary,
  right: OwnedRecordSummary,
): number {
  return (
    searchMatchRank(left.matchKind) - searchMatchRank(right.matchKind) ||
    typeIndex(left.type) - typeIndex(right.type) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

function typeIndex(type: SearchRecordType): number {
  return searchRecordTypes.indexOf(type);
}

/**
 * The part of a module's order (rank, id) after the cursor, given the global
 * order (rank, type, id). `none` when nothing of the type can follow.
 */
function positionFor(
  cursor: Cursor | null,
  index: number,
): SearchPosition | null | 'none' {
  if (cursor === null) return null;
  if (index > cursor.typeIndex) return { id: null, rank: cursor.rank };
  if (index === cursor.typeIndex) return { id: cursor.id, rank: cursor.rank };
  if (cursor.rank === 2) return 'none';
  return { id: null, rank: (cursor.rank + 1) as SearchMatchRank };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** `{rank}.{typeIndex}.{id}` after an item. Clients treat it as opaque. */
export function encodeSearchCursor(item: OwnedRecordSummary): string {
  return `${String(searchMatchRank(item.matchKind))}.${String(typeIndex(item.type))}.${item.id}`;
}

export function decodeSearchCursor(value: string): Cursor {
  if (value.length > MAX_SEARCH_CURSOR_LENGTH) {
    throw new InvalidSearchCursorError();
  }
  const match = /^([0-2])\.([0-9])\.(.+)$/u.exec(value);
  const id = match?.[3];
  const index = Number(match?.[2]);
  if (
    match === null ||
    id === undefined ||
    !UUID.test(id) ||
    index >= searchRecordTypes.length
  ) {
    throw new InvalidSearchCursorError();
  }
  return { id, rank: Number(match[1]) as SearchMatchRank, typeIndex: index };
}
