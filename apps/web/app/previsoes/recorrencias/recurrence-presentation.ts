import type { paths } from '@seshat/contracts';

export type RecurrenceView =
  paths['/api/v1/recurrences']['get']['responses'][200]['content']['application/json'][number];
export type RecurrenceVersion = RecurrenceView['current'];
export type CreateRecurrenceBody = NonNullable<
  paths['/api/v1/recurrences']['post']['requestBody']
>['content']['application/json'];
export type Frequency = CreateRecurrenceBody['frequency'];
export type CustomUnit = NonNullable<CreateRecurrenceBody['customUnit']>;
export type MissingDayPolicy = NonNullable<
  CreateRecurrenceBody['missingDayPolicy']
>;
export type EndMode = 'none' | 'date' | 'count';

export const MAX_INTERVAL = 999;
export const MAX_OCCURRENCES = 9999;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export const frequencyLabels: Readonly<Record<Frequency, string>> = {
  biweekly: 'Quinzenal (a cada 14 dias)',
  custom: 'Personalizada',
  daily: 'Diária',
  monthly: 'Mensal',
  weekly: 'Semanal',
  yearly: 'Anual',
};

export const customUnitLabels: Readonly<
  Record<CustomUnit, Readonly<{ one: string; many: string }>>
> = {
  day: { many: 'dias', one: 'dia' },
  month: { many: 'meses', one: 'mês' },
  week: { many: 'semanas', one: 'semana' },
  year: { many: 'anos', one: 'ano' },
};

export const kindLabels: Readonly<Record<RecurrenceVersion['kind'], string>> = {
  expense: 'Despesa',
  income: 'Receita',
};

export const missingDayLabels: Readonly<Record<MissingDayPolicy, string>> = {
  'last-valid-day': 'Usar o último dia válido do mês',
  skip: 'Pular a data',
};

export type ScheduleTerms = Readonly<{
  startOn: string;
  frequency: Frequency;
  intervalCount: number;
  customUnit: CustomUnit | null;
  endOn: string | null;
  occurrenceCount: number | null;
  missingDayPolicy: MissingDayPolicy;
}>;

export function formatCivilDate(value: string): string {
  const [year = '', month = '', day = ''] = value.split('-');
  return `${day}/${month}/${year}`;
}

/** Decimal string "1500.5" + "BRL" → "1.500,5 BRL"; never via number. */
export function formatAmount(amount: string, currencyCode: string): string {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(amount);
  if (match === null) return 'Valor indisponível';
  const [, whole = '0', fraction = ''] = match;
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, '.');
  return `${grouped}${fraction.length > 0 ? `,${fraction}` : ''} ${currencyCode}`;
}

export function frequencyText(
  terms: Readonly<{
    frequency: Frequency;
    intervalCount: number;
    customUnit: CustomUnit | null;
  }>,
): string {
  if (terms.frequency !== 'custom' || terms.customUnit === null)
    return frequencyLabels[terms.frequency];
  const unit = customUnitLabels[terms.customUnit];
  return terms.intervalCount === 1
    ? `A cada ${unit.one}`
    : `A cada ${String(terms.intervalCount)} ${unit.many}`;
}

/** Whether the "day missing in the month" choice applies to the schedule. */
export function usesMonths(
  frequency: Frequency,
  customUnit: CustomUnit | null,
): boolean {
  return (
    frequency === 'monthly' ||
    frequency === 'yearly' ||
    (frequency === 'custom' &&
      (customUnit === 'month' || customUnit === 'year'))
  );
}

export function endText(
  terms: Readonly<{ endOn: string | null; occurrenceCount: number | null }>,
): string {
  if (terms.endOn !== null)
    return `Até ${formatCivilDate(terms.endOn)} (inclusive)`;
  if (terms.occurrenceCount !== null)
    return terms.occurrenceCount === 1
      ? '1 ocorrência'
      : `${String(terms.occurrenceCount)} ocorrências`;
  return 'Sem data final';
}

type Civil = Readonly<{ year: number; month: number; day: number }>;

function parseCivil(value: string): Civil {
  const [year = 0, month = 1, day = 1] = value.split('-').map(Number);
  return { day, month, year };
}

function civilToString(value: Civil): string {
  return `${String(value.year).padStart(4, '0')}-${String(value.month).padStart(2, '0')}-${String(value.day).padStart(2, '0')}`;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addDays(start: Civil, days: number): string {
  const date = new Date(Date.UTC(start.year, start.month - 1, start.day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** start + months, on the start day or per the missing-day policy. */
function addMonths(
  start: Civil,
  months: number,
  policy: MissingDayPolicy,
): string | null {
  const index = start.month - 1 + months;
  const year = start.year + Math.floor(index / 12);
  const month = (((index % 12) + 12) % 12) + 1;
  const last = daysInMonth(year, month);
  if (start.day <= last) return civilToString({ day: start.day, month, year });
  return policy === 'skip' ? null : civilToString({ day: last, month, year });
}

/**
 * The n-th date of the series, always anchored on the start date (never on
 * the previous occurrence). Null when the missing-day policy omits it.
 */
export function seriesDate(terms: ScheduleTerms, n: number): string | null {
  const start = parseCivil(terms.startOn);
  const every = terms.intervalCount;
  switch (terms.frequency) {
    case 'daily':
      return addDays(start, n);
    case 'weekly':
      return addDays(start, 7 * n);
    case 'biweekly':
      return addDays(start, 14 * n);
    case 'monthly':
      return addMonths(start, n, terms.missingDayPolicy);
    case 'yearly':
      return addMonths(start, 12 * n, terms.missingDayPolicy);
    case 'custom':
      switch (terms.customUnit) {
        case 'day':
          return addDays(start, every * n);
        case 'week':
          return addDays(start, 7 * every * n);
        case 'month':
          return addMonths(start, every * n, terms.missingDayPolicy);
        case 'year':
          return addMonths(start, 12 * every * n, terms.missingDayPolicy);
        case null:
          return null;
      }
  }
}

/** Exclusive end of the 12-month horizon, with the last-valid-day rule. */
export function horizonEnd(today: string): string {
  return addMonths(parseCivil(today), 12, 'last-valid-day') ?? today;
}

/**
 * Preview of the next dates from `today` within 12 months, mirroring the
 * API rules: inclusive limits, the count spans the whole series (skipped
 * dates included). The saved rule shows the dates the API computes.
 */
export function previewOccurrences(
  terms: ScheduleTerms,
  today: string,
  limit = 3,
): readonly string[] {
  const end = horizonEnd(today);
  const result: string[] = [];
  const maxSteps = terms.occurrenceCount ?? 50_000;
  for (let n = 0; n < maxSteps && result.length < limit; n += 1) {
    const date = seriesDate(terms, n);
    if (date === null) {
      if (terms.frequency === 'custom' && terms.customUnit === null) break;
      continue;
    }
    if (terms.endOn !== null && date > terms.endOn) break;
    if (date >= end) break;
    if (date >= today) result.push(date);
  }
  return result;
}

export function localToday(now: Date = new Date()): string {
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);
}

export function isCivilDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const { year, month, day } = parseCivil(value);
  return (
    month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
  );
}

export function laterDate(a: string, b: string): string {
  return a > b ? a : b;
}

export type RuleStatus = Readonly<{ label: string; detail: string | null }>;

/** Textual status: never conveyed by color alone. */
export function ruleStatus(rule: RecurrenceView): RuleStatus {
  if (rule.lifecycle === 'trashed')
    return { detail: null, label: 'Na lixeira' };
  if (rule.lifecycle === 'ended')
    return {
      detail:
        rule.endedOn === null
          ? null
          : `sem ocorrências depois de ${formatCivilDate(rule.endedOn)}`,
      label: 'Encerrada',
    };
  if (rule.current.status === 'paused')
    return {
      detail: `a partir de ${formatCivilDate(rule.current.effectiveFrom)}`,
      label: 'Pausada',
    };
  return { detail: null, label: 'Ativa' };
}

/** Brazilian decimal ("1.234,56") to API decimal ("1234.56"), or null. */
export function parseDecimalInput(value: string): string | null {
  const compact = value.trim().replace(/\s/gu, '');
  if (!/^\d{1,3}(?:\.?\d{3})*(?:,\d+)?$|^\d+(?:,\d+)?$/u.test(compact)) {
    return null;
  }
  const decimal = compact.replace(/\./gu, '').replace(',', '.');
  return /^0+(?:\.0+)?$/u.test(decimal) ? null : decimal;
}

export type FormInput = Readonly<{
  kind: RecurrenceVersion['kind'];
  description: string;
  amount: string;
  currencyCode: string;
  mandatory: boolean;
  frequency: Frequency;
  intervalCount: string;
  customUnit: CustomUnit;
  startOn: string;
  endMode: EndMode;
  endOn: string;
  occurrenceCount: string;
  missingDayPolicy: MissingDayPolicy;
  accountId: string;
  categoryId: string;
  subcategoryId: string;
  costCenterId: string;
  counterpartyName: string;
}>;

/** Validates the form and builds the API body, or returns the pt-BR error. */
export function buildCreateBody(
  input: FormInput,
): CreateRecurrenceBody | string {
  const description = input.description.trim();
  if (description === '') return 'Informe a descrição da recorrência.';
  const amount = parseDecimalInput(input.amount);
  if (amount === null)
    return 'Informe um valor maior que zero, por exemplo 1.500,00.';
  if (!/^\d+(?:\.\d{1,2})?$/u.test(amount))
    return 'O valor aceita no máximo duas casas decimais.';
  if (!isCivilDate(input.startOn)) return 'Informe a data de início.';
  const custom = input.frequency === 'custom';
  const interval = custom ? Number(input.intervalCount) : 1;
  if (
    custom &&
    (!/^\d{1,3}$/u.test(input.intervalCount) ||
      interval < 1 ||
      interval > MAX_INTERVAL)
  )
    return 'Informe de quantas em quantas unidades a recorrência se repete (de 1 a 999).';
  let endOn: string | null = null;
  let occurrenceCount: number | null = null;
  if (input.endMode === 'date') {
    if (!isCivilDate(input.endOn)) return 'Informe a data final.';
    if (input.endOn < input.startOn)
      return 'A data final não pode ser anterior à data de início.';
    endOn = input.endOn;
  }
  if (input.endMode === 'count') {
    occurrenceCount = Number(input.occurrenceCount);
    if (
      !/^\d{1,4}$/u.test(input.occurrenceCount) ||
      occurrenceCount < 1 ||
      occurrenceCount > MAX_OCCURRENCES
    )
      return 'Informe a quantidade de ocorrências (de 1 a 9999).';
  }
  const counterparty = input.counterpartyName.trim();
  return {
    accountId: input.accountId === '' ? null : input.accountId,
    amount,
    categoryId: input.categoryId === '' ? null : input.categoryId,
    costCenterId: input.costCenterId === '' ? null : input.costCenterId,
    counterpartyName: counterparty === '' ? null : counterparty,
    currencyCode: input.currencyCode,
    currencyMinorUnitScale: 2,
    customUnit: custom ? input.customUnit : null,
    description,
    endOn,
    frequency: input.frequency,
    intervalCount: interval,
    kind: input.kind,
    mandatory: input.mandatory,
    missingDayPolicy: input.missingDayPolicy,
    occurrenceCount,
    startOn: input.startOn,
    subcategoryId:
      input.categoryId === '' || input.subcategoryId === ''
        ? null
        : input.subcategoryId,
  };
}

export function isRecurrenceList(value: unknown): value is RecurrenceView[] {
  return (
    Array.isArray(value) &&
    value.every((item) => {
      if (typeof item !== 'object' || item === null) return false;
      const record = item as Record<string, unknown>;
      return (
        typeof record.id === 'string' &&
        typeof record.lifecycle === 'string' &&
        typeof record.version === 'number' &&
        Array.isArray(record.nextOccurrences) &&
        typeof record.current === 'object' &&
        record.current !== null
      );
    })
  );
}

export type ReviseRecurrenceBody = NonNullable<
  paths['/api/v1/recurrences/{ruleId}']['patch']['requestBody']
>['content']['application/json'];

export type EditInput = Readonly<{
  description: string;
  amount: string;
  currencyCode: string;
  mandatory: boolean;
  endMode: EndMode;
  endOn: string;
  occurrenceCount: string;
  counterpartyName: string;
  effectiveFrom: string;
}>;

/** Text of the amount as typed in the form ("1500.5" → "1500,5"). */
export function amountInput(amount: string): string {
  return amount.replace('.', ',');
}

export function editInputOf(rule: RecurrenceView, from: string): EditInput {
  const terms = rule.current;
  return {
    amount: amountInput(terms.amount),
    counterpartyName: terms.counterpartyName ?? '',
    currencyCode: terms.currencyCode,
    description: terms.description,
    effectiveFrom: from,
    endMode:
      terms.endOn !== null
        ? 'date'
        : terms.occurrenceCount !== null
          ? 'count'
          : 'none',
    endOn: terms.endOn ?? '',
    mandatory: terms.mandatory,
    occurrenceCount:
      terms.occurrenceCount === null ? '' : String(terms.occurrenceCount),
  };
}

/**
 * Body of a change from `effectiveFrom` on. Frequency, interval, unit and
 * missing-day policy are never sent: the API refuses changing them. The
 * amount always goes with the currency.
 */
export function buildReviseBody(
  input: EditInput,
  rule: RecurrenceView,
  minFrom: string,
): ReviseRecurrenceBody | string {
  const description = input.description.trim();
  if (description === '') return 'Informe a descrição da recorrência.';
  const amount = parseDecimalInput(input.amount);
  if (amount === null || !/^\d+(?:\.\d{1,2})?$/u.test(amount))
    return 'Informe um valor maior que zero, com no máximo duas casas decimais.';
  if (!isCivilDate(input.effectiveFrom))
    return 'Informe a partir de quando a alteração vale.';
  if (input.effectiveFrom < minFrom)
    return `A alteração só pode valer a partir de ${formatCivilDate(minFrom)}.`;
  let endOn: string | null = null;
  let occurrenceCount: number | null = null;
  if (input.endMode === 'date') {
    if (!isCivilDate(input.endOn)) return 'Informe a data final.';
    if (input.endOn < rule.startOn)
      return 'A data final não pode ser anterior à data de início.';
    endOn = input.endOn;
  }
  if (input.endMode === 'count') {
    occurrenceCount = Number(input.occurrenceCount);
    if (
      !/^\d{1,4}$/u.test(input.occurrenceCount) ||
      occurrenceCount < 1 ||
      occurrenceCount > MAX_OCCURRENCES
    )
      return 'Informe a quantidade de ocorrências (de 1 a 9999).';
  }
  const counterparty = input.counterpartyName.trim();
  return {
    amount,
    counterpartyName: counterparty === '' ? null : counterparty,
    currencyCode: input.currencyCode,
    currencyMinorUnitScale: 2,
    description,
    effectiveFrom: input.effectiveFrom,
    endOn,
    mandatory: input.mandatory,
    occurrenceCount,
  };
}

/** Earliest date a change, pause or resume can take effect. */
export function earliestChange(rule: RecurrenceView, today: string): string {
  return laterDate(today, laterDate(rule.startOn, rule.current.effectiveFrom));
}
