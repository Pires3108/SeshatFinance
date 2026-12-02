import type { paths } from '@seshat/contracts';

import { dayBefore } from './forecast-presentation';
import { horizonEnd } from './eventos/event-presentation';
import {
  formatCivilDate,
  isCivilDate,
} from './recorrencias/recurrence-presentation';

/**
 * Vencimento e arquivo (US-063). Discarding or rescheduling an occurrence
 * only changes what the holder expects: no entry is written, no balance
 * changes and nothing is paid or received.
 */
export type OccurrencePage =
  paths['/api/v1/forecast/occurrences/pending']['get']['responses'][200]['content']['application/json'];
export type ListedOccurrence = OccurrencePage['items'][number];
export type OccurrenceStatus = ListedOccurrence['status'];
export type RescheduleOccurrenceBody =
  paths['/api/v1/forecast-occurrences/{occurrenceId}/reschedule']['post']['requestBody']['content']['application/json'];

export type DecisionKind = 'discard' | 'reschedule';
export type OccurrenceList = 'pending' | 'archived';

export const PAGE_SIZE = 50;

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const DECIMAL = /^\d+(?:\.\d+)?$/u;
const OCCURRENCE_ID = /^[0-9a-z.-]{1,128}$/u;
const statuses = new Set<unknown>([
  'upcoming',
  'overdue',
  'expired',
  'undated',
]);

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isNullableDate(value: unknown): boolean {
  return value === null || (typeof value === 'string' && DATE.test(value));
}

function isListedOccurrence(value: unknown): value is ListedOccurrence {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  const source =
    (item.source === 'recurrence' && typeof item.ruleId === 'string') ||
    (item.source === 'event' && typeof item.eventId === 'string');
  return (
    typeof item.id === 'string' &&
    OCCURRENCE_ID.test(item.id) &&
    source &&
    isNullableString(item.dueAt) &&
    typeof item.timeZone === 'string' &&
    typeof item.scheduledOn === 'string' &&
    DATE.test(item.scheduledOn) &&
    isNullableDate(item.rescheduledFrom) &&
    (item.kind === 'income' || item.kind === 'expense') &&
    typeof item.amount === 'string' &&
    DECIMAL.test(item.amount) &&
    typeof item.currencyCode === 'string' &&
    typeof item.description === 'string' &&
    typeof item.mandatory === 'boolean' &&
    isNullableString(item.counterpartyName) &&
    statuses.has(item.status)
  );
}

export function isOccurrencePage(value: unknown): value is OccurrencePage {
  if (typeof value !== 'object' || value === null) return false;
  const page = value as Record<string, unknown>;
  return (
    Array.isArray(page.items) &&
    page.items.every(isListedOccurrence) &&
    (page.nextCursor === null ||
      (typeof page.nextCursor === 'string' && page.nextCursor !== ''))
  );
}

/** BFF URL of one page of pending or archived occurrences. */
export function occurrencePagePath(
  list: OccurrenceList,
  cursor: string | null,
): string {
  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursor !== null) query.set('cursor', cursor);
  return `/api/forecast/occurrences/${list}?${query.toString()}`;
}

/** Adds the next page, skipping ids already shown (the list moved meanwhile). */
export function appendPage(
  current: readonly ListedOccurrence[],
  next: readonly ListedOccurrence[],
): ListedOccurrence[] {
  const seen = new Set(current.map((item) => item.id));
  return [...current, ...next.filter((item) => !seen.has(item.id))];
}

/**
 * Whether a projected occurrence is already past due: its civil date is
 * before today, or its exact due instant has passed.
 */
export function isPastDue(
  occurrence: Pick<ListedOccurrence, 'scheduledOn' | 'dueAt'>,
  today: string,
  now: Date = new Date(),
): boolean {
  if (occurrence.scheduledOn < today) return true;
  if (occurrence.dueAt === null) return false;
  const due = Date.parse(occurrence.dueAt);
  return !Number.isNaN(due) && due <= now.getTime();
}

export type StatusLabel = Readonly<{
  /** Short word read first: "Vencida", "Previsto", "Arquivada". */
  label: string;
  /** What it means, in words (never by color alone). */
  detail: string;
  /** Red emphasis for an overdue obligation. */
  alert: boolean;
}>;

/** "Vencida" for an overdue occurrence, in words and, for obligations, red. */
export function occurrenceStatusLabel(
  occurrence: Pick<ListedOccurrence, 'mandatory'>,
  status: OccurrenceStatus,
): StatusLabel {
  switch (status) {
    case 'overdue':
      return occurrence.mandatory
        ? {
            alert: true,
            detail: 'obrigatória, continua pendente até você resolver',
            label: 'Vencida',
          }
        : {
            alert: false,
            detail:
              'opcional, vai para os arquivados 48 horas após o vencimento',
            label: 'Vencida',
          };
    case 'expired':
      return {
        alert: false,
        detail: 'opcional, passou mais de 48 horas do vencimento',
        label: 'Arquivada',
      };
    case 'undated':
      return {
        alert: false,
        detail: 'sem data, não expira',
        label: 'Previsto',
      };
    case 'upcoming':
      return {
        alert: false,
        detail: occurrence.mandatory ? 'Obrigatória' : 'Opcional',
        label: 'Previsto',
      };
  }
}

/** "Reagendada de 10/11/2026", or null when it keeps its original date. */
export function rescheduledFromText(
  occurrence: Pick<ListedOccurrence, 'rescheduledFrom'>,
): string | null {
  return occurrence.rescheduledFrom === null
    ? null
    : `Reagendada de ${formatCivilDate(occurrence.rescheduledFrom)}`;
}

/** Only recurrence occurrences are discarded or rescheduled here. */
export function isDecidable(
  occurrence: Pick<ListedOccurrence, 'source'>,
): boolean {
  return occurrence.source === 'recurrence';
}

/** Allowed reschedule dates: from today to the day before today + 12 months. */
export function rescheduleBounds(
  today: string,
): Readonly<{ min: string; max: string }> {
  return { max: dayBefore(horizonEnd(today)), min: today };
}

/** Default new date: the original one when still allowed, else today. */
export function defaultRescheduleOn(
  scheduledOn: string,
  today: string,
): string {
  const { min, max } = rescheduleBounds(today);
  return scheduledOn >= min && scheduledOn <= max ? scheduledOn : today;
}

export function rescheduleOutOfRangeText(today: string): string {
  const { min, max } = rescheduleBounds(today);
  return `Escolha uma data entre ${formatCivilDate(min)} e ${formatCivilDate(max)}: de hoje até 12 meses à frente.`;
}

export type BuiltReschedule =
  | Readonly<{ ok: true; body: RescheduleOccurrenceBody }>
  | Readonly<{ ok: false; text: string }>;

/**
 * Only the date format is checked here: the range (today to before today +
 * 12 months, in the occurrence zone) is the API's to judge, and its 422
 * comes back as the same message under the field.
 */
export function buildRescheduleOccurrenceBody(on: string): BuiltReschedule {
  return isCivilDate(on)
    ? { body: { on }, ok: true }
    : { ok: false, text: 'Informe a nova data da ocorrência.' };
}

export const DECISION_NOTE =
  'Descartar ou reagendar só muda o que você espera: nada é lançado na conta e o saldo não muda. A Seshat não realiza pagamentos nem recebimentos.';

export const DISCARD_CONFIRM =
  'Ela sai da previsão e das pendências. Nenhum lançamento é criado e o saldo das contas não muda. Você pode desfazer o descarte depois.';

export function discardedText(description: string): string {
  return `Ocorrência descartada: ${description}. Nada foi lançado e o saldo não mudou.`;
}

export function rescheduledText(description: string, on: string): string {
  return `Ocorrência reagendada: ${description} agora está prevista para ${formatCivilDate(on)}. Nada foi lançado e o saldo não mudou.`;
}

/**
 * After an undo the occurrence may land on its original date or, when the
 * undone decision had replaced a reschedule, back on the rescheduled date
 * (ADR-045, US-063 addendum), so the text names the date the API returned.
 */
export function decisionUndoneText(
  kind: DecisionKind,
  description: string,
  on: string | null,
): string {
  const date = on === null ? '' : ` em ${formatCivilDate(on)}`;
  return kind === 'discard'
    ? `Descarte desfeito: ${description} voltou para a previsão${date}.`
    : `Reagendamento desfeito: ${description} voltou para a previsão${date}.`;
}

/** The date of the occurrence an undo returned, when the body carries it. */
export function scheduledOnOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const value = (body as Readonly<{ scheduledOn?: unknown }>).scheduledOn;
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value
    : null;
}

export function undoDecisionLabel(kind: DecisionKind): string {
  return kind === 'discard' ? 'Desfazer descarte' : 'Desfazer reagendamento';
}

export type DecisionFailure = Readonly<{
  text: string;
  /** The date field gets the message (out-of-range reschedule). */
  field?: true;
  reload?: true;
  retry?: true;
  unauthorized?: true;
}>;

/** pt-BR message for a failed discard or reschedule. */
export function decisionErrorOf(
  kind: DecisionKind,
  status: number,
  code: unknown,
  today: string,
): DecisionFailure {
  const action = kind === 'discard' ? 'descartar' : 'reagendar';
  if (status === 401)
    return {
      text: `Seu acesso expirou. Entre novamente para ${action}.`,
      unauthorized: true,
    };
  if (status === 400)
    return kind === 'reschedule'
      ? { field: true, text: 'Informe uma data válida.' }
      : { text: 'Não foi possível enviar o pedido. Tente novamente.' };
  if (status === 404)
    return {
      reload: true,
      text: 'Esta ocorrência não existe mais. Recarregue a lista.',
    };
  if (status === 409)
    return code === 'FORECAST_OCCURRENCE_ALREADY_RESOLVED'
      ? {
          reload: true,
          text: 'Esta ocorrência já foi registrada ou descartada.',
        }
      : {
          reload: true,
          text: 'A ocorrência mudou; recarregue e tente novamente.',
        };
  if (status === 422) {
    if (code === 'FORECAST_RESCHEDULE_DATE_OUT_OF_RANGE')
      return { field: true, text: rescheduleOutOfRangeText(today) };
    if (code === 'FORECAST_OCCURRENCE_NOT_RECURRENCE')
      return {
        text: 'Ocorrências de eventos futuros são reagendadas ou arquivadas em Eventos futuros.',
      };
    return { text: `Não foi possível ${action} esta ocorrência.` };
  }
  return {
    retry: true,
    text: `Não foi possível ${action} agora. Tente novamente.`,
  };
}

/** pt-BR message for a failed "Desfazer descarte/reagendamento". */
export function undoDecisionErrorOf(
  kind: DecisionKind,
  status: number,
  code: unknown,
): DecisionFailure {
  const what = kind === 'discard' ? 'o descarte' : 'o reagendamento';
  if (status === 401)
    return {
      text: `Seu acesso expirou. Entre novamente para desfazer ${what}.`,
      unauthorized: true,
    };
  if (status === 404)
    return code === 'FORECAST_OCCURRENCE_NOT_DISCARDED' ||
      code === 'FORECAST_OCCURRENCE_NOT_RESCHEDULED'
      ? { reload: true, text: `Não há ${what} para desfazer.` }
      : { reload: true, text: 'Esta ocorrência não existe mais.' };
  if (status === 409 || status === 428)
    return {
      reload: true,
      text: 'A ocorrência mudou; recarregue e tente novamente.',
    };
  return {
    retry: true,
    text: `Não foi possível desfazer ${what} agora. Tente novamente.`,
  };
}

/** pt-BR message for a failed page of pending or archived occurrences. */
export function occurrencePageErrorOf(status: number): string {
  if (status === 401)
    return 'Seu acesso expirou. Entre novamente para consultar as ocorrências.';
  if (status === 422)
    return 'Há recorrências ou eventos demais para listar agora.';
  return 'Não foi possível carregar as ocorrências. Tente novamente.';
}

/**
 * Status of an occurrence of the projection (which has no `status`): it is
 * "Vencida" once its date or exact due instant has passed.
 */
export function projectedStatusLabel(
  occurrence: Pick<ListedOccurrence, 'mandatory' | 'scheduledOn' | 'dueAt'>,
  today: string,
  now: Date = new Date(),
): StatusLabel {
  return occurrenceStatusLabel(
    occurrence,
    isPastDue(occurrence, today, now) ? 'overdue' : 'upcoming',
  );
}
