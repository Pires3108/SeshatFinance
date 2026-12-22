import type { ImportBatch } from './import-contract';

/** Pure helpers of the import history list (US-080). */

export const HISTORY_PAGE_SIZE = 10;

/** Days without changes after which the API discards a preview (ADR-051). */
export const PREVIEW_RETENTION_DAYS = 7;

export const PREVIEW_RETENTION_NOTE = `Uma prévia sem alterações por ${String(PREVIEW_RETENTION_DAYS)} dias é descartada automaticamente, sem lançar nada.`;

/** What the holder can do next with a batch of the list; null for nothing. */
export function historyAction(
  status: ImportBatch['status'],
): 'resume' | 'reverse' | null {
  if (status === 'preview') return 'resume';
  if (status === 'confirmed') return 'reverse';
  return null;
}

/** "3 linhas: 2 válidas, 1 com problemas". */
export function rowCountsText(totals: ImportBatch['totals']): string {
  const rows = totals.rows === 1 ? '1 linha' : `${String(totals.rows)} linhas`;
  if (totals.rows === 0) return 'Nenhuma linha';
  const valid =
    totals.valid === 1 ? '1 válida' : `${String(totals.valid)} válidas`;
  return totals.invalid === 0
    ? `${rows}: ${valid}`
    : `${rows}: ${valid}, ${String(totals.invalid)} com problemas`;
}

/** "Mostrando 11–20 de 23 importações, das mais recentes às mais antigas." */
export function historyRange(
  offset: number,
  shown: number,
  totalCount: number,
): string {
  if (totalCount === 1) return 'Mostrando 1 importação.';
  return `Mostrando ${String(offset + 1)}–${String(offset + shown)} de ${String(totalCount)} importações, das mais recentes às mais antigas.`;
}

/** Start of the last page: where to go when the asked page has emptied. */
export function lastPageOffset(totalCount: number): number {
  return totalCount === 0
    ? 0
    : Math.floor((totalCount - 1) / HISTORY_PAGE_SIZE) * HISTORY_PAGE_SIZE;
}
