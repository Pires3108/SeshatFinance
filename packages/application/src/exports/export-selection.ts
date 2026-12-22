import { CivilDate, civilDateAt, InvalidTimeZoneError } from '@seshat/domain';

import {
  EXPORT_SETS,
  isExportSetName,
  type ExportFilterName,
  type ExportSetName,
} from './export-contract.js';
import { isExportCivilDate, isExportUuid } from './export-values.js';

/** `active` covers every state that is neither archived nor in the trash. */
export const exportRecordStates = ['active', 'archived', 'trashed'] as const;
export type ExportRecordState = (typeof exportRecordStates)[number];

/** Covers every account of the initial capacity of one holder (RNF-012). */
export const MAX_EXPORT_FILTER_IDS = 100;

/** Untrusted selection as a caller sends it. */
export type ExportSelectionInput = Readonly<{
  sets?: unknown;
  /** First civil date of the period, inclusive. */
  from?: unknown;
  /** Civil date after the last one of the period, exclusive. */
  toExclusive?: unknown;
  accountIds?: unknown;
  categoryIds?: unknown;
  counterpartyIds?: unknown;
  states?: unknown;
  timeZone?: unknown;
}>;

export type ExportSelection = Readonly<{
  sets: readonly ExportSetName[];
  from: CivilDate | null;
  toExclusive: CivilDate | null;
  accountIds: readonly string[];
  categoryIds: readonly string[];
  counterpartyIds: readonly string[];
  states: readonly ExportRecordState[];
  timeZone: string;
}>;

export class InvalidExportSelectionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidExportSelectionError';
  }
}

const KEYS: readonly string[] = [
  'sets',
  'from',
  'toExclusive',
  'accountIds',
  'categoryIds',
  'counterpartyIds',
  'states',
  'timeZone',
];

/**
 * Validates a selection and returns it in canonical form: sets in contract
 * order, ids sorted and unique. Without `states`, active and archived records
 * are selected (INV-010); the trash is selected only when named (RN-005).
 */
export function parseExportSelection(
  input: ExportSelectionInput,
): ExportSelection {
  if (Object.keys(input).some((key) => !KEYS.includes(key)))
    throw new InvalidExportSelectionError('Unknown selection field.');
  const from = civilDate(input.from);
  const toExclusive = civilDate(input.toExclusive);
  if (from !== null && toExclusive !== null && from.compare(toExclusive) >= 0)
    throw new InvalidExportSelectionError('The period is empty.');
  return {
    accountIds: ids(input.accountIds),
    categoryIds: ids(input.categoryIds),
    counterpartyIds: ids(input.counterpartyIds),
    from,
    sets: sets(input.sets),
    states: states(input.states),
    timeZone: zone(input.timeZone),
    toExclusive,
  };
}

/** The filters of the selection that are in use. */
export function activeExportFilters(
  selection: ExportSelection,
): readonly ExportFilterName[] {
  const active: ExportFilterName[] = [];
  if (selection.from !== null || selection.toExclusive !== null)
    active.push('period');
  if (selection.accountIds.length > 0) active.push('accounts');
  if (selection.categoryIds.length > 0) active.push('categories');
  if (selection.counterpartyIds.length > 0) active.push('counterparties');
  return active;
}

function sets(value: unknown): readonly ExportSetName[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new InvalidExportSelectionError('At least one set is required.');
  if (!value.every(isExportSetName))
    throw new InvalidExportSelectionError('Unknown export set.');
  return EXPORT_SETS.filter((set) => value.includes(set));
}

function states(value: unknown): readonly ExportRecordState[] {
  if (value === undefined) return ['active', 'archived'];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item) => exportRecordStates.some((state) => state === item))
  )
    throw new InvalidExportSelectionError('Unknown record state.');
  return exportRecordStates.filter((state) => value.includes(state));
}

function ids(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_EXPORT_FILTER_IDS ||
    !value.every(isExportUuid)
  )
    throw new InvalidExportSelectionError(
      `A filter takes 1 to ${String(MAX_EXPORT_FILTER_IDS)} UUIDs.`,
    );
  return [...new Set(value)].sort();
}

function civilDate(value: unknown): CivilDate | null {
  if (value === undefined || value === null) return null;
  if (!isExportCivilDate(value))
    throw new InvalidExportSelectionError(
      'A period bound must be a YYYY-MM-DD civil date.',
    );
  return CivilDate.parse(value);
}

function zone(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64)
    throw new InvalidExportSelectionError('An IANA time zone is required.');
  try {
    civilDateAt(new Date(0), value);
  } catch (error) {
    if (error instanceof InvalidTimeZoneError)
      throw new InvalidExportSelectionError('An IANA time zone is required.');
    throw error;
  }
  return value;
}
