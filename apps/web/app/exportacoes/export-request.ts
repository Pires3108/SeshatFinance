import { addDays, isCivilDate } from '../movimentacoes/journal-filters';
import {
  exportGroups,
  groupOfSet,
  type ExportFormat,
  type ExportGroup,
  type ExportItem,
  type ExportRequest,
  type ExportSet,
} from './export-contract';

/** Limit of the API for the ids of one filter. */
export const MAX_FILTER_IDS = 100;
/** Moderate on purpose: a generation takes from seconds to minutes. */
export const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_INTERVAL_MS = 60_000;

export const idFilters = [
  'accountIds',
  'categoryIds',
  'counterpartyIds',
] as const;
export type IdFilter = (typeof idFilters)[number];

export type ExportDraft = Readonly<{
  format: ExportFormat;
  groups: ReadonlySet<ExportGroup>;
  /** Civil dates as typed; both are inclusive and optional. */
  from: string;
  to: string;
  accountIds: readonly string[];
  categoryIds: readonly string[];
  counterpartyIds: readonly string[];
  includeArchived: boolean;
  includeTrash: boolean;
}>;

export type ExportField = 'groups' | 'period' | IdFilter;
export type ExportIssue = Readonly<{ field: ExportField; message: string }>;

/** Everything, with the archived records and without the trash (RN-078). */
export const initialDraft: ExportDraft = {
  accountIds: [],
  categoryIds: [],
  counterpartyIds: [],
  format: 'csv',
  from: '',
  groups: new Set(exportGroups),
  includeArchived: true,
  includeTrash: false,
  to: '',
};

const allSets = Object.keys(groupOfSet) as readonly ExportSet[];

/** The body the API accepts, or what the holder has to correct. */
export function buildExportRequest(
  draft: ExportDraft,
  timeZone: string,
):
  | Readonly<{ ok: true; body: ExportRequest }>
  | Readonly<{ ok: false; issues: readonly ExportIssue[] }> {
  const issues: ExportIssue[] = [];
  const sets = allSets.filter((set) => draft.groups.has(groupOfSet[set]));
  if (sets.length === 0)
    issues.push({
      field: 'groups',
      message: 'Escolha pelo menos um tipo de dado.',
    });
  const period = periodOf(draft.from, draft.to);
  if (typeof period === 'string')
    issues.push({ field: 'period', message: period });
  for (const field of idFilters)
    if (draft[field].length > MAX_FILTER_IDS)
      issues.push({
        field,
        message: `Escolha até ${String(MAX_FILTER_IDS)} itens neste filtro, ou nenhum para incluir todos.`,
      });
  if (typeof period === 'string' || issues.length > 0)
    return { issues, ok: false };
  return {
    body: {
      format: draft.format,
      sets,
      states: [
        'active',
        ...(draft.includeArchived ? (['archived'] as const) : []),
        ...(draft.includeTrash ? (['trashed'] as const) : []),
      ],
      timeZone,
      ...period,
      ...(draft.accountIds.length === 0
        ? {}
        : { accountIds: draft.accountIds }),
      ...(draft.categoryIds.length === 0
        ? {}
        : { categoryIds: draft.categoryIds }),
      ...(draft.counterpartyIds.length === 0
        ? {}
        : { counterpartyIds: draft.counterpartyIds }),
    },
    ok: true,
  };
}

/** The API takes an exclusive end; the screen shows the last day included. */
function periodOf(
  from: string,
  to: string,
): string | Readonly<{ from: string | null; toExclusive: string | null }> {
  if ((from !== '' && !isCivilDate(from)) || (to !== '' && !isCivilDate(to)))
    return 'Informe datas válidas.';
  if (from !== '' && to !== '' && to < from)
    return 'A data final deve ser igual ou posterior à inicial.';
  const toExclusive = to === '' ? null : addDays(to, 1);
  if (toExclusive !== null && !isCivilDate(toExclusive))
    return 'Informe datas válidas.';
  return { from: from === '' ? null : from, toExclusive };
}

/** The same scope again, for an export that failed or expired. */
export function repeatRequest(item: ExportItem): ExportRequest {
  return { ...item.selection, format: item.format };
}

/**
 * Failures the same scope may get past. The others need another scope, so
 * asking for the same thing again would only fail again.
 */
export function canRepeat(item: ExportItem): boolean {
  return (
    item.status === 'expired' ||
    (item.status === 'failed' &&
      (item.failureCode === 'file_unavailable' ||
        item.failureCode === 'generation_failed' ||
        item.failureCode === 'timed_out'))
  );
}

export function isActive(item: Pick<ExportItem, 'status'>): boolean {
  return item.status === 'queued' || item.status === 'running';
}

/** A request whose outcome is unknown, and the key that identifies it. */
export type PendingRequest = Readonly<{ body: string; key: string }>;

/**
 * A new key for every request, except when the same request is repeated after
 * its outcome was lost. The API answers a known key with the first response
 * for 24 hours, even if that export was deleted since (ADR-062).
 */
export function requestKeyFor(
  unresolved: PendingRequest | null,
  body: string,
  newKey: () => string,
): PendingRequest {
  return unresolved?.body === body ? unresolved : { body, key: newKey() };
}

/** Whether a response leaves open if the export was created. */
export function isUnknownOutcome(status: number): boolean {
  return status >= 500;
}

/**
 * How long to wait before reading the list again, or null to stop: nothing in
 * progress, or a page nobody is looking at. Failures make it slower.
 */
export function pollDelay(
  state: Readonly<{
    active: boolean;
    hidden: boolean;
    failures: number;
    /** Time since the last answer; a page shown again may be overdue. */
    elapsedMs: number;
  }>,
): number | null {
  if (!state.active || state.hidden) return null;
  const interval = Math.min(
    POLL_INTERVAL_MS * 2 ** state.failures,
    MAX_POLL_INTERVAL_MS,
  );
  return Math.min(interval, Math.max(0, interval - state.elapsedMs));
}
