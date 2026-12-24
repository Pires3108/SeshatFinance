import type { paths } from '@seshat/contracts';

import {
  amountInput,
  formatAmount,
  formatCivilDate,
  isCivilDate,
  parseDecimalInput,
} from './recorrencias/recurrence-presentation';

/**
 * "Registrar que aconteceu" (US-062): the holder declares that an expected
 * income or expense already happened outside the app. The Seshat only
 * records it as an ordinary entry; it never pays or receives anything.
 */
export type OccurrenceDetail =
  paths['/api/v1/forecast-occurrences/{occurrenceId}']['get']['responses'][200]['content']['application/json'];
export type Realization = NonNullable<OccurrenceDetail['realization']>;
export type RealizationBody =
  paths['/api/v1/forecast-occurrences/{occurrenceId}/realization']['post']['requestBody']['content']['application/json'];

export type RealizationField =
  'account' | 'amount' | 'occurred-on' | 'description' | 'counterparty';

export type RealizationInput = Readonly<{
  accountId: string;
  amount: string;
  occurredOn: string;
  description: string;
  categoryId: string;
  subcategoryId: string;
  costCenterId: string;
  counterpartyName: string;
}>;

export type BuiltRealization =
  | Readonly<{ ok: true; body: RealizationBody }>
  | Readonly<{ ok: false; text: string; field: RealizationField }>;

export const RECORD_ONLY_NOTE =
  'Você está registrando algo que já aconteceu fora da Seshat. A Seshat não realiza pagamentos nem recebimentos.';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const DECIMAL = /^\d+(?:\.\d+)?$/u;
const OCCURRENCE_ID = /^[0-9a-z.-]{1,128}$/u;

/** Prefix of the element ids of one occurrence's controls. */
export function realizationPrefix(occurrenceId: string): string {
  return `realize-${occurrenceId.replace(/[^0-9a-z-]/gu, '-')}`;
}

/** The id as it goes in a BFF URL (already URL-safe; encoded anyway). */
export function occurrencePath(occurrenceId: string): string {
  return `/api/forecast-occurrences/${encodeURIComponent(occurrenceId)}`;
}

export function isOccurrenceId(value: unknown): value is string {
  return typeof value === 'string' && OCCURRENCE_ID.test(value);
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isRealization(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.confirmedAt === 'string' &&
    !Number.isNaN(Date.parse(item.confirmedAt)) &&
    typeof item.resolutionId === 'string' &&
    typeof item.transactionId === 'string' &&
    typeof item.version === 'number' &&
    Number.isSafeInteger(item.version) &&
    item.version >= 1
  );
}

const DECISION_STATES = new Set<unknown>(['discarded', 'rescheduled']);

function isDecision(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    DECISION_STATES.has(item.state) &&
    typeof item.decidedAt === 'string' &&
    typeof item.resolutionId === 'string' &&
    (item.state === 'rescheduled'
      ? typeof item.rescheduledOn === 'string' && DATE.test(item.rescheduledOn)
      : item.rescheduledOn === null) &&
    typeof item.version === 'number' &&
    Number.isSafeInteger(item.version) &&
    item.version >= 1
  );
}

const STATES = new Set<unknown>([
  'projected',
  'confirmed',
  'discarded',
  'rescheduled',
]);

export function isOccurrenceDetail(value: unknown): value is OccurrenceDetail {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    isOccurrenceId(item.id) &&
    (item.source === 'recurrence' || item.source === 'event') &&
    typeof item.scheduledOn === 'string' &&
    DATE.test(item.scheduledOn) &&
    typeof item.timeZone === 'string' &&
    (item.kind === 'income' || item.kind === 'expense') &&
    typeof item.amount === 'string' &&
    DECIMAL.test(item.amount) &&
    typeof item.currencyCode === 'string' &&
    typeof item.currencyMinorUnitScale === 'number' &&
    Number.isInteger(item.currencyMinorUnitScale) &&
    item.currencyMinorUnitScale >= 0 &&
    item.currencyMinorUnitScale <= 18 &&
    typeof item.description === 'string' &&
    isNullableString(item.accountId) &&
    isNullableString(item.categoryId) &&
    isNullableString(item.subcategoryId) &&
    isNullableString(item.costCenterId) &&
    isNullableString(item.counterpartyId) &&
    isNullableString(item.counterpartyName) &&
    STATES.has(item.state) &&
    isRealization(item.realization) &&
    (item.state === 'confirmed') === (item.realization !== null) &&
    // Older API builds may omit `decision`; it is null unless decided.
    (item.decision === undefined || isDecision(item.decision)) &&
    (item.state !== 'discarded' && item.state !== 'rescheduled'
      ? true
      : typeof item.decision === 'object' &&
        item.decision !== null &&
        (item.decision as Record<string, unknown>).state === item.state)
  );
}

/** Civil date ("YYYY-MM-DD") of an instant in a zone, or null. */
export function civilDateIn(instant: Date, timeZone: string): string | null {
  if (Number.isNaN(instant.getTime())) return null;
  try {
    const value = new Intl.DateTimeFormat('en-CA', {
      day: '2-digit',
      month: '2-digit',
      timeZone,
      year: 'numeric',
    }).format(instant);
    return DATE.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Today in the occurrence zone (the API judges "the future" there), falling
 * back to the browser's day when the zone is unknown.
 */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return (
    civilDateIn(now, timeZone) ??
    new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 10)
  );
}

/** Default "Data em que aconteceu": the due date, never after today. */
export function defaultOccurredOn(scheduledOn: string, today: string): string {
  return scheduledOn > today ? today : scheduledOn;
}

/** The form prefilled from the occurrence; the account only if eligible. */
export function realizationInputOf(
  detail: OccurrenceDetail,
  today: string,
  eligibleAccountIds: readonly string[],
): RealizationInput {
  const accountId =
    detail.accountId !== null && eligibleAccountIds.includes(detail.accountId)
      ? detail.accountId
      : eligibleAccountIds.length === 1
        ? (eligibleAccountIds[0] ?? '')
        : '';
  return {
    accountId,
    amount: amountInput(detail.amount),
    categoryId: detail.categoryId ?? '',
    costCenterId: detail.costCenterId ?? '',
    counterpartyName: detail.counterpartyName ?? '',
    description: detail.description,
    occurredOn: defaultOccurredOn(detail.scheduledOn, today),
    subcategoryId:
      detail.categoryId === null ? '' : (detail.subcategoryId ?? ''),
  };
}

export const CLASSIFICATION_CLEARED =
  'A classificação prevista (categoria, subcategoria ou centro de custo) não está mais disponível e foi removida. Escolha outra, se quiser.';

type ClassificationOption = Readonly<{
  id: string;
  parentCategoryId?: string | null;
}>;

/**
 * Keeps only the projected classification the holder can still choose: a
 * top-level category among the options, a subcategory of that category and
 * a listed cost center. Options that failed to load count as empty, so a
 * stale id is never sent unseen. `cleared` says whether anything was removed.
 */
export function availableClassification(
  input: RealizationInput,
  categories: readonly ClassificationOption[],
  costCenters: readonly ClassificationOption[],
): Readonly<{ input: RealizationInput; cleared: boolean }> {
  const categoryId = categories.some(
    (item) =>
      item.id === input.categoryId && (item.parentCategoryId ?? null) === null,
  )
    ? input.categoryId
    : '';
  const subcategoryId =
    categoryId !== '' &&
    categories.some(
      (item) =>
        item.id === input.subcategoryId && item.parentCategoryId === categoryId,
    )
      ? input.subcategoryId
      : '';
  const costCenterId = costCenters.some(
    (item) => item.id === input.costCenterId,
  )
    ? input.costCenterId
    : '';
  return {
    cleared:
      categoryId !== input.categoryId ||
      subcategoryId !== input.subcategoryId ||
      costCenterId !== input.costCenterId,
    input: { ...input, categoryId, costCenterId, subcategoryId },
  };
}

/** Accounts where the occurrence can be recorded: active, same currency. */
export function eligibleAccounts<
  T extends Readonly<{ lifecycle: string; currencyCode: string }>,
>(accounts: readonly T[], currencyCode: string): T[] {
  return accounts.filter(
    (account) =>
      account.lifecycle === 'active' && account.currencyCode === currencyCode,
  );
}

/**
 * Validates the form and builds the strict API body, or names the wrong
 * field. Classifications always go explicitly (null clears them); a
 * registered counterparty is kept by leaving both counterparty fields out.
 */
export function buildRealizationBody(
  input: RealizationInput,
  detail: Pick<
    OccurrenceDetail,
    'currencyMinorUnitScale' | 'counterpartyId' | 'currencyCode'
  >,
  today: string,
): BuiltRealization {
  if (input.accountId === '')
    return {
      field: 'account',
      ok: false,
      text: `Escolha a conta em ${detail.currencyCode} em que isso aconteceu.`,
    };
  const amount = parseDecimalInput(input.amount);
  const fraction = amount?.split('.')[1] ?? '';
  if (amount === null || fraction.length > detail.currencyMinorUnitScale)
    return {
      field: 'amount',
      ok: false,
      text:
        detail.currencyMinorUnitScale === 0
          ? 'Informe um valor maior que zero, sem casas decimais.'
          : `Informe um valor maior que zero, com no máximo ${String(detail.currencyMinorUnitScale)} casas decimais, por exemplo 100,00.`,
    };
  if (!isCivilDate(input.occurredOn))
    return {
      field: 'occurred-on',
      ok: false,
      text: 'Informe a data em que aconteceu.',
    };
  if (input.occurredOn > today)
    return {
      field: 'occurred-on',
      ok: false,
      text: `Informe ${formatCivilDate(today)} ou uma data anterior: registre só o que já aconteceu.`,
    };
  const description = input.description.trim();
  if (description.length > 255)
    return {
      field: 'description',
      ok: false,
      text: 'A descrição pode ter no máximo 255 caracteres.',
    };
  const counterparty = input.counterpartyName.trim();
  if (counterparty.length > 200)
    return {
      field: 'counterparty',
      ok: false,
      text: 'A contraparte pode ter no máximo 200 caracteres.',
    };
  return {
    body: {
      accountId: input.accountId,
      amount,
      categoryId: input.categoryId === '' ? null : input.categoryId,
      costCenterId: input.costCenterId === '' ? null : input.costCenterId,
      description: description === '' ? null : description,
      occurredOn: input.occurredOn,
      subcategoryId:
        input.categoryId === '' || input.subcategoryId === ''
          ? null
          : input.subcategoryId,
      ...(detail.counterpartyId === null
        ? { counterpartyName: counterparty === '' ? null : counterparty }
        : {}),
    },
    ok: true,
  };
}

/** What confirming does, in words, before the holder confirms. */
export function realizationEffectText(
  effect: Readonly<{
    kind: OccurrenceDetail['kind'];
    amount: string;
    currencyCode: string;
    accountName: string;
    occurredOn: string;
  }>,
): string {
  const what = effect.kind === 'income' ? 'receita' : 'despesa';
  return `Será registrada uma ${what} efetivada de ${formatAmount(
    effect.amount,
    effect.currencyCode,
  )} em ${effect.accountName} em ${formatCivilDate(
    effect.occurredOn,
  )}. O saldo da conta muda uma única vez. A Seshat não realiza pagamentos nem recebimentos.`;
}

/** Confirmation shown after recording, naming what changed. */
export function recordedText(
  recorded: Readonly<{
    kind: OccurrenceDetail['kind'];
    description: string;
    amount: string;
    currencyCode: string;
    accountName: string;
    occurredOn: string;
  }>,
): string {
  const what = recorded.kind === 'income' ? 'Receita' : 'Despesa';
  return `Registrado que aconteceu: ${recorded.description}. ${what} de ${formatAmount(
    recorded.amount,
    recorded.currencyCode,
  )} lançada em ${recorded.accountName} em ${formatCivilDate(
    recorded.occurredOn,
  )}; a ocorrência saiu da previsão.`;
}

/** Confirmation shown after undoing a record. */
export function undoneText(description: string): string {
  return `Registro desfeito: ${description} voltou para a previsão e o lançamento foi para a lixeira.`;
}

/**
 * Marks an entry recorded from a forecast (US-062). Such an entry changes
 * only through its occurrence, never through the direct transaction actions.
 */
export const FORECAST_ENTRY_LABEL = 'Registrado a partir de uma previsão';
export const FORECAST_ENTRY_GUIDANCE =
  'Movimentações registradas a partir de uma previsão só mudam pela previsão: para corrigir, desfaça o registro e registre de novo.';

/** Where the holder undoes a record made from a forecast. */
export const FORECAST_UNDO_GUIDANCE =
  'desfaça o registro em Movimentações ou em Previsões › Eventos futuros › Realizados';

/**
 * The transaction routes answer a bare 409 for an entry recorded from a
 * forecast (no public code tells it apart from a stale version), so the
 * direct actions explain both cases.
 */
export const FORECAST_CONFLICT_HINT = `Se ela foi registrada a partir de uma previsão, só muda pela previsão: ${FORECAST_UNDO_GUIDANCE} e registre de novo.`;

/**
 * Restoring an entry whose record was undone answers the same bare 409: it
 * never comes back on its own, the holder records the occurrence again.
 */
export const FORECAST_RESTORE_HINT =
  'Se este lançamento veio de um registro desfeito, ele não volta da lixeira: para registrar de novo, use a previsão.';

/** "Realizado declarado em 01/12/2026", the day in the occurrence zone. */
export function realizedText(confirmedAt: string, timeZone: string): string {
  const day = civilDateIn(new Date(confirmedAt), timeZone);
  return day === null
    ? 'Realizado declarado'
    : `Realizado declarado em ${formatCivilDate(day)}`;
}

/**
 * How the page reacts to a failed request: `field` gets the focus, `reload`
 * offers reloading the projection, `retry` resends the same attempt (same
 * Idempotency-Key) and `unauthorized` links to the sign-in.
 */
export type RealizationFailure = Readonly<{
  text: string;
  field?: RealizationField;
  reload?: true;
  retry?: true;
  unauthorized?: true;
}>;

export const STALE_FORECAST = 'A previsão mudou; recarregue e tente novamente.';

export function realizationErrorOf(
  status: number,
  code: unknown,
): RealizationFailure {
  if (status === 401)
    return {
      text: 'Seu acesso expirou. Entre novamente para registrar.',
      unauthorized: true,
    };
  if (status === 400)
    return { text: 'Confira os dados informados e tente novamente.' };
  if (status === 404)
    return {
      reload: true,
      text: 'Esta previsão não existe mais. Recarregue a previsão.',
    };
  if (status === 409)
    return code === 'FORECAST_OCCURRENCE_ALREADY_RESOLVED'
      ? {
          reload: true,
          text: 'Esta ocorrência já foi registrada ou descartada. Recarregue a previsão para ver a situação atual.',
        }
      : { reload: true, text: STALE_FORECAST };
  if (status === 422) {
    if (code === 'FORECAST_REALIZATION_FUTURE_DATE')
      return {
        field: 'occurred-on',
        text: 'Informe a data de hoje ou uma data anterior: registre só o que já aconteceu.',
      };
    if (code === 'FORECAST_REALIZATION_REFERENCE_UNAVAILABLE')
      return {
        field: 'account',
        text: 'Escolha uma conta ativa na moeda da previsão. A categoria, a subcategoria ou o centro de custo também pode estar indisponível.',
      };
    return {
      text: 'Não foi possível registrar: confira o valor e a data informados.',
    };
  }
  return {
    retry: true,
    text: 'Não foi possível registrar agora. Tente novamente.',
  };
}

/**
 * The occurrence could not be read before the form opened: nothing was
 * sent yet, so the generic failure speaks of loading, not of recording.
 */
export function realizationLoadErrorOf(
  status: number,
  code: unknown,
): RealizationFailure {
  const failure = realizationErrorOf(status, code);
  return failure.retry === true
    ? {
        retry: true,
        text: 'Não foi possível carregar a previsão. Tente novamente.',
      }
    : failure;
}

/**
 * The amount with as many decimal places as the projected one, so "55"
 * reads "55,00" in a currency with cents.
 */
export function amountWithScaleOf(amount: string, projected: string): string {
  const scale = projected.split('.')[1]?.length ?? 0;
  const [whole = amount, fraction = ''] = amount.split('.');
  if (scale === 0 || fraction.length >= scale) return amount;
  return `${whole}.${fraction.padEnd(scale, '0')}`;
}

/** Undoing moves the recorded entry to the trash; the forecast comes back. */
export const UNDO_CONFIRM =
  'O lançamento registrado vai para a lixeira, deixa de afetar o saldo da conta e a previsão volta a ficar pendente. A Seshat não realiza estornos: isso só desfaz o seu registro.';

export function undoErrorOf(status: number, code: unknown): RealizationFailure {
  if (status === 401)
    return {
      text: 'Seu acesso expirou. Entre novamente para desfazer o registro.',
      unauthorized: true,
    };
  if (status === 404)
    return code === 'FORECAST_OCCURRENCE_NOT_REALIZED'
      ? { reload: true, text: 'Este registro já foi desfeito.' }
      : { reload: true, text: 'Esta previsão não existe mais.' };
  if (status === 409 || status === 428)
    return {
      reload: true,
      text: 'O registro mudou; recarregue e tente novamente.',
    };
  return {
    retry: true,
    text: 'Não foi possível desfazer o registro agora. Tente novamente.',
  };
}

/** The public code of a BFF error body, if any. */
export async function errorCodeOf(response: Response): Promise<unknown> {
  try {
    const data: unknown = await response.json();
    return typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>).code
      : undefined;
  } catch {
    return undefined;
  }
}
