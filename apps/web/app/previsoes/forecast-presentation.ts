import type { paths } from '@seshat/contracts';

import { formatDue } from './eventos/event-presentation';
import {
  formatAmount,
  formatCivilDate,
} from './recorrencias/recurrence-presentation';

export type ForecastView =
  paths['/api/v1/forecast/occurrences']['get']['responses'][200]['content']['application/json'];
export type ForecastOccurrence = ForecastView['occurrences'][number];
export type ForecastTotal = ForecastView['totals'][number];

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const DECIMAL = /^\d+(?:\.\d+)?$/u;

const monthNames = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
] as const;

/** "2027-02" (or a civil date) → "Fevereiro de 2027". */
export function monthLabel(value: string): string {
  const [year = '', month = ''] = value.split('-');
  const name = monthNames[Number(month) - 1];
  return name === undefined ? value : `${name} de ${year}`;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** First day of the month after the date's month. */
export function nextMonthStart(date: string): string {
  const [year = 0, month = 1] = date.split('-').map(Number);
  return month === 12
    ? `${String(year + 1)}-01-01`
    : `${String(year)}-${pad(month + 1)}-01`;
}

/** Last civil day before `date` (for an exclusive bound). */
export function dayBefore(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

/** Months ("YYYY-MM") touched by [today, horizonEnd), in order. */
export function windowMonths(today: string, horizonEnd: string): string[] {
  const last = dayBefore(horizonEnd).slice(0, 7);
  const months: string[] = [];
  let month = today.slice(0, 7);
  while (month <= last && months.length < 24) {
    months.push(month);
    month = nextMonthStart(`${month}-01`).slice(0, 7);
  }
  return months;
}

/** The [from, to) window of one month, clipped to today and the horizon. */
export function monthWindow(
  month: string,
  today: string,
  horizonEnd: string,
): Readonly<{ from: string; to: string }> {
  const start = `${month}-01`;
  const end = nextMonthStart(start);
  return {
    from: start < today ? today : start,
    to: end > horizonEnd ? horizonEnd : end,
  };
}

export type MonthGroup = Readonly<{
  month: string;
  label: string;
  occurrences: readonly ForecastOccurrence[];
}>;

/** Groups occurrences by month of `scheduledOn`, keeping date order. */
export function groupByMonth(
  occurrences: readonly ForecastOccurrence[],
): MonthGroup[] {
  const sorted = [...occurrences].sort((a, b) =>
    a.scheduledOn === b.scheduledOn
      ? a.description.localeCompare(b.description, 'pt-BR')
      : a.scheduledOn < b.scheduledOn
        ? -1
        : 1,
  );
  const groups: {
    month: string;
    label: string;
    items: ForecastOccurrence[];
  }[] = [];
  for (const item of sorted) {
    const month = item.scheduledOn.slice(0, 7);
    const group = groups.at(-1);
    if (group?.month === month) group.items.push(item);
    else groups.push({ items: [item], label: monthLabel(month), month });
  }
  return groups.map(({ items, label, month }) => ({
    label,
    month,
    occurrences: items,
  }));
}

export type TotalLine = Readonly<{
  currencyCode: string;
  income: string;
  expense: string;
}>;

/** One line per currency: amounts of different currencies never add up. */
export function formatTotals(totals: readonly ForecastTotal[]): TotalLine[] {
  return [...totals]
    .sort((a, b) => a.currencyCode.localeCompare(b.currencyCode))
    .map((total) => ({
      currencyCode: total.currencyCode,
      expense: formatAmount(total.expense, total.currencyCode),
      income: formatAmount(total.income, total.currencyCode),
    }));
}

export function sourceText(
  occurrence: Pick<ForecastOccurrence, 'source' | 'description'>,
): string {
  return occurrence.source === 'event'
    ? `Evento: ${occurrence.description}`
    : `Recorrência: ${occurrence.description}`;
}

/** The civil date, plus the time in the event zone when it has one. */
export function occurrenceDateText(
  occurrence: Pick<ForecastOccurrence, 'scheduledOn' | 'dueAt' | 'timeZone'>,
): string {
  return occurrence.dueAt === null
    ? formatCivilDate(occurrence.scheduledOn)
    : formatDue({
        dueAt: occurrence.dueAt,
        dueOn: occurrence.scheduledOn,
        timeZone: occurrence.timeZone,
      });
}

export function mandatoryText(occurrence: ForecastOccurrence): string {
  return occurrence.mandatory ? 'Obrigatória' : 'Opcional';
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

/** A recurrence occurrence names its rule; an event occurrence its event. */
function hasSource(item: Record<string, unknown>): boolean {
  if (item.source === 'recurrence') return typeof item.ruleId === 'string';
  if (item.source === 'event') return typeof item.eventId === 'string';
  return false;
}

export function isForecastOccurrence(
  value: unknown,
): value is ForecastOccurrence {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    hasSource(item) &&
    (item.dueAt === undefined || isNullableString(item.dueAt)) &&
    typeof item.timeZone === 'string' &&
    typeof item.scheduledOn === 'string' &&
    DATE.test(item.scheduledOn) &&
    (item.kind === 'income' || item.kind === 'expense') &&
    typeof item.amount === 'string' &&
    DECIMAL.test(item.amount) &&
    typeof item.currencyCode === 'string' &&
    typeof item.description === 'string' &&
    typeof item.mandatory === 'boolean'
  );
}

export function isForecastTotal(value: unknown): value is ForecastTotal {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.currencyCode === 'string' &&
    typeof item.income === 'string' &&
    DECIMAL.test(item.income) &&
    typeof item.expense === 'string' &&
    DECIMAL.test(item.expense)
  );
}

export function isForecastView(value: unknown): value is ForecastView {
  if (typeof value !== 'object' || value === null) return false;
  const view = value as Record<string, unknown>;
  return (
    typeof view.from === 'string' &&
    DATE.test(view.from) &&
    typeof view.to === 'string' &&
    DATE.test(view.to) &&
    typeof view.horizonEnd === 'string' &&
    DATE.test(view.horizonEnd) &&
    Array.isArray(view.occurrences) &&
    view.occurrences.every(isForecastOccurrence) &&
    Array.isArray(view.totals) &&
    view.totals.every(isForecastTotal)
  );
}

const codeMessages: Readonly<Record<string, string>> = {
  FORECAST_TOO_MANY_RULES:
    'Há recorrências demais neste período. Escolha um intervalo menor.',
  FORECAST_WINDOW_TOO_LARGE:
    'O período tem ocorrências demais. Escolha um intervalo menor.',
  UNPROCESSABLE_REQUEST:
    'O período precisa começar hoje ou depois e terminar dentro dos próximos 12 meses.',
};

/** pt-BR message for a failed forecast read, by status and public code. */
export function forecastErrorMessage(status: number, code: unknown): string {
  if (status === 401)
    return 'Seu acesso expirou. Entre novamente para consultar a previsão.';
  if (status === 400) return 'O período informado é inválido.';
  if (status === 422)
    return (
      (typeof code === 'string' ? codeMessages[code] : undefined) ??
      codeMessages.UNPROCESSABLE_REQUEST ??
      ''
    );
  return 'Previsão indisponível no momento. Tente novamente.';
}
