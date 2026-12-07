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
export type RecurrencePreview =
  paths['/api/v1/recurrences/preview']['post']['responses'][200]['content']['application/json'];

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const PREVIEW_LIMIT = 12;

/** Validates the preview the API computed (at most 12 civil dates). */
export function isRecurrencePreview(
  value: unknown,
): value is RecurrencePreview {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.horizonEnd === 'string' &&
    DATE.test(record.horizonEnd) &&
    Array.isArray(record.occurrences) &&
    record.occurrences.length <= PREVIEW_LIMIT &&
    record.occurrences.every(
      (item) => typeof item === 'string' && DATE.test(item),
    )
  );
}

export const MAX_INTERVAL = 999;
export const MAX_OCCURRENCES = 9999;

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

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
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

/**
 * Terms in effect on `today`: the version with the greatest effectiveFrom
 * not after today (the latest number on a tie). Before the start date, the
 * earliest version. Later versions are scheduled changes.
 */
export function versionInEffect(
  rule: RecurrenceView,
  today: string,
): RecurrenceVersion {
  const versions = rule.versions.length > 0 ? rule.versions : [rule.current];
  const ordered = [...versions].sort((a, b) =>
    a.effectiveFrom === b.effectiveFrom
      ? a.number - b.number
      : a.effectiveFrom < b.effectiveFrom
        ? -1
        : 1,
  );
  let effective = ordered[0] ?? rule.current;
  for (const version of ordered)
    if (version.effectiveFrom <= today) effective = version;
  return effective;
}

export const SUBSCRIPTION_LABEL = 'Assinatura';

/** Versions read from an API before US-069 carry no marker: not a subscription. */
export function isSubscription(
  version: Readonly<{ subscription?: boolean }>,
): boolean {
  return version.subscription === true;
}

/** True when a version only repeats the terms of the one before it. */
function sameTerms(a: RecurrenceVersion, b: RecurrenceVersion): boolean {
  const ignored = new Set(['number', 'effectiveFrom']);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (key) => !ignored.has(key),
  );
  const left = a as Readonly<Record<string, unknown>>;
  const right = b as Readonly<Record<string, unknown>>;
  return keys.every((key) => left[key] === right[key]);
}

/** Scheduled changes after today, in date order, described in pt-BR. */
export function scheduledChanges(
  rule: RecurrenceView,
  today: string,
): string[] {
  let previous = versionInEffect(rule, today);
  const effectiveNumber = previous.number;
  // Before the start date the first version is the one shown as current:
  // it is the start of the series, not a scheduled change.
  // A date belongs to one version only (ADR-045): on a tie the latest number
  // wins, so earlier versions with the same date never take effect.
  const winners = new Map<string, RecurrenceVersion>();
  for (const version of rule.versions) {
    const kept = winners.get(version.effectiveFrom);
    if (kept === undefined || version.number > kept.number)
      winners.set(version.effectiveFrom, version);
  }
  const future = [...winners.values()]
    .filter(
      (version) =>
        version.effectiveFrom > today && version.number !== effectiveNumber,
    )
    .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
  const lines: string[] = [];
  for (const version of future) {
    if (sameTerms(version, previous)) continue;
    const date = formatCivilDate(version.effectiveFrom);
    if (version.status !== previous.status) {
      lines.push(
        version.status === 'paused'
          ? `Pausa a partir de ${date}`
          : `Retomada a partir de ${date}`,
      );
    } else {
      const parts: string[] = [];
      if (
        version.amount !== previous.amount ||
        version.currencyCode !== previous.currencyCode
      )
        parts.push(formatAmount(version.amount, version.currencyCode));
      if (version.description !== previous.description)
        parts.push(`descrição "${version.description}"`);
      if (version.mandatory !== previous.mandatory)
        parts.push(version.mandatory ? 'Obrigatória' : 'Opcional');
      if (isSubscription(version) !== isSubscription(previous))
        parts.push(
          isSubscription(version) ? SUBSCRIPTION_LABEL : 'sem assinatura',
        );
      if (
        version.endOn !== previous.endOn ||
        version.occurrenceCount !== previous.occurrenceCount
      )
        parts.push(endText(version));
      if (version.counterpartyName !== previous.counterpartyName)
        parts.push(
          version.counterpartyName === null
            ? 'sem contraparte'
            : `contraparte ${version.counterpartyName}`,
        );
      lines.push(
        `A partir de ${date}: ${parts.length > 0 ? parts.join(' · ') : 'outros dados da regra alterados'}`,
      );
    }
    previous = version;
  }
  return lines;
}

/** Textual status of the terms in effect today: never conveyed by color. */
export function ruleStatus(rule: RecurrenceView, today: string): RuleStatus {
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
  const effective = versionInEffect(rule, today);
  if (effective.status === 'paused')
    return {
      detail: `a partir de ${formatCivilDate(effective.effectiveFrom)}`,
      label: 'Pausada',
    };
  const pause = rule.versions
    .filter(
      (version) => version.effectiveFrom > today && version.status === 'paused',
    )
    .map((version) => version.effectiveFrom)
    .sort()[0];
  return pause === undefined
    ? { detail: null, label: 'Ativa' }
    : {
        detail: null,
        label: `Ativa · pausa agendada para ${formatCivilDate(pause)}`,
      };
}

export type ErrorField =
  | 'description'
  | 'amount'
  | 'currency'
  | 'start'
  | 'interval'
  | 'end-on'
  | 'count'
  | 'from';

const fieldPrefixes: readonly (readonly [string, ErrorField])[] = [
  ['Informe a descrição', 'description'],
  ['Informe um valor', 'amount'],
  ['O valor', 'amount'],
  ['A moeda', 'currency'],
  ['Informe a data de início', 'start'],
  ['Informe de quantas', 'interval'],
  ['Informe a data final', 'end-on'],
  ['A data final', 'end-on'],
  ['Informe a quantidade', 'count'],
  ['Informe a partir de quando', 'from'],
  ['A alteração só pode valer', 'from'],
];

/** The form field a validation message refers to, to focus and mark it. */
export function errorField(message: string): ErrorField | null {
  return (
    fieldPrefixes.find(([prefix]) => message.startsWith(prefix))?.[1] ?? null
  );
}

export const LINKED_CURRENCY = 'A moeda deve ser a mesma da conta vinculada.';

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
  /** RF-071: organizational marker copied to each declared realization. */
  subscription: boolean;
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
    subscription: input.subscription,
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
  subscription: boolean;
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
    subscription: isSubscription(terms),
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
  if (
    rule.current.accountId !== null &&
    input.currencyCode !== rule.current.currencyCode
  )
    return LINKED_CURRENCY;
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
    subscription: input.subscription,
  };
}

/** Earliest date a change, pause or resume can take effect. */
export function earliestChange(rule: RecurrenceView, today: string): string {
  return laterDate(today, laterDate(rule.startOn, rule.current.effectiveFrom));
}
