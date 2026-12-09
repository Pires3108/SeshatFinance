import type {
  ImportBatch,
  ImportBatchDetails,
  ImportRow,
  ImportRowEdit,
  ImportSummary,
} from './import-contract';
import { formatImportAmount } from './import-presentation';

/**
 * Pure helpers for reviewing and confirming a staged batch (US-074).
 * Amounts stay decimal strings end to end: they are never parsed to
 * JavaScript numbers.
 */

export const DESCRIPTION_MAX_LENGTH = 500;
export const COUNTERPARTY_MAX_LENGTH = 200;

export type EditField =
  'occurredOn' | 'kind' | 'amount' | 'description' | 'counterpartyName';

export type EditDraft = Readonly<{
  occurredOn: string;
  kind: '' | 'income' | 'expense';
  amount: string;
  description: string;
  counterpartyName: string;
}>;

export type EditErrors = Readonly<Partial<Record<EditField, string>>>;

export type EditValues = Omit<ImportRowEdit, 'version'>;

const CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const STORED_DECIMAL = /^(\d+)(?:\.(\d+))?$/u;
const GROUPED = /^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/u;
const PLAIN = /^\d+(?:,\d+)?$/u;

/** "1234.5" → "1.234,5": the stored amount as the user types it. */
export function editAmountText(amount: string | null): string {
  if (amount === null) return '';
  const match = STORED_DECIMAL.exec(amount);
  if (match === null) return '';
  const [, whole = '0', fraction] = match;
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, '.');
  return fraction === undefined ? grouped : `${grouped},${fraction}`;
}

export function editDraftFromRow(row: ImportRow): EditDraft {
  return {
    amount: editAmountText(row.amount),
    counterpartyName: row.counterpartyName ?? '',
    description: row.description ?? '',
    kind: row.kind ?? '',
    occurredOn: row.occurredOn ?? '',
  };
}

export type AmountParse =
  | Readonly<{ ok: true; amount: string }>
  | Readonly<{ ok: false; message: string }>;

/**
 * pt-BR amount ("1.234,56" or "45,90") → unsigned decimal string ("1234.56").
 * The sign is never typed: the kind says whether it is income or expense.
 */
export function parseEditAmount(text: string, scale: number): AmountParse {
  const value = text.trim();
  if (value.length === 0) return { message: 'Informe o valor.', ok: false };
  if (/^[+-]/u.test(value))
    return {
      message:
        'Informe o valor sem sinal: o tipo indica se é receita ou despesa.',
      ok: false,
    };
  if (value.length > 40 || !(GROUPED.test(value) || PLAIN.test(value)))
    return {
      message: 'Informe o valor no formato 1.234,56.',
      ok: false,
    };
  const [whole = '0', fraction = ''] = value.replace(/\./gu, '').split(',');
  if (fraction.length > scale)
    return {
      message:
        scale === 0
          ? 'Esta moeda não tem centavos: informe um valor inteiro.'
          : `Use no máximo ${String(scale)} casas decimais.`,
      ok: false,
    };
  if (/^0*$/u.test(whole) && /^0*$/u.test(fraction))
    return { message: 'O valor deve ser maior que zero.', ok: false };
  const normalizedWhole = whole.replace(/^0+(?=\d)/u, '');
  return {
    amount:
      fraction === '' ? normalizedWhole : `${normalizedWhole}.${fraction}`,
    ok: true,
  };
}

function isCalendarDate(value: string): boolean {
  const match = CIVIL_DATE.exec(value);
  if (match === null) return false;
  const [, year = '', month = '', day = ''] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= (days[m - 1] ?? 0);
}

export type EditCheck =
  | Readonly<{ ok: true; values: EditValues }>
  | Readonly<{ ok: false; errors: EditErrors }>;

/** Checks the edit form before sending it; the API revalidates it. */
export function validateEditDraft(draft: EditDraft, scale: number): EditCheck {
  const errors: Partial<Record<EditField, string>> = {};
  const date = draft.occurredOn.trim();
  if (date.length === 0) errors.occurredOn = 'Informe a data.';
  else if (!isCalendarDate(date))
    errors.occurredOn = 'Informe uma data válida.';
  if (draft.kind === '') errors.kind = 'Escolha receita ou despesa.';
  const amount = parseEditAmount(draft.amount, scale);
  if (!amount.ok) errors.amount = amount.message;
  const description = draft.description.trim();
  if (description.length === 0) errors.description = 'Informe a descrição.';
  else if (Array.from(description).length > DESCRIPTION_MAX_LENGTH)
    errors.description = `Use no máximo ${String(DESCRIPTION_MAX_LENGTH)} caracteres.`;
  const counterparty = draft.counterpartyName.trim();
  if (Array.from(counterparty).length > COUNTERPARTY_MAX_LENGTH)
    errors.counterpartyName = `Use no máximo ${String(COUNTERPARTY_MAX_LENGTH)} caracteres.`;
  if (Object.keys(errors).length > 0 || !amount.ok || draft.kind === '')
    return { errors, ok: false };
  return {
    ok: true,
    values: {
      amount: amount.amount,
      counterpartyName: counterparty.length === 0 ? null : counterparty,
      description,
      kind: draft.kind,
      occurredOn: date,
    },
  };
}

const serverFieldOf: Readonly<Record<string, EditField>> = {
  amount: 'amount',
  counterpartyName: 'counterpartyName',
  date: 'occurredOn',
  description: 'description',
  kind: 'kind',
};

const serverCodeMessages: Readonly<Record<string, string>> = {
  conflicting_kind: 'O tipo contradiz o sinal do valor.',
  counterparty_name_too_long: `Use no máximo ${String(COUNTERPARTY_MAX_LENGTH)} caracteres.`,
  description_too_long: `Use no máximo ${String(DESCRIPTION_MAX_LENGTH)} caracteres.`,
  invalid_amount: 'Informe o valor no formato 1.234,56.',
  invalid_counterparty_name: 'Nome inválido.',
  invalid_date: 'Informe uma data válida.',
  invalid_description: 'Descrição inválida.',
  invalid_kind: 'Escolha receita ou despesa.',
  missing_amount: 'Informe o valor.',
  missing_date: 'Informe a data.',
  missing_description: 'Informe a descrição.',
  missing_kind: 'Escolha receita ou despesa.',
  zero_amount: 'O valor deve ser maior que zero.',
};

/** The row's own errors on editable fields, as inline form messages. */
export function serverEditErrors(errors: ImportRow['errors']): EditErrors {
  const result: Partial<Record<EditField, string>> = {};
  for (const error of errors) {
    const field = serverFieldOf[error.field];
    if (field === undefined || result[field] !== undefined) continue;
    result[field] = serverCodeMessages[error.code] ?? 'Valor inválido.';
  }
  return result;
}

/** Rows that still block the confirmation: included and with errors. */
export function needsReview(row: ImportRow): boolean {
  return !row.excluded && row.errors.length > 0;
}

export type ReviewAction = 'edit' | 'exclude' | 'include' | 'confirm';

const reviewCodeMessages: Readonly<Record<string, string>> = {
  IMPORT_ACCOUNT_UNAVAILABLE:
    'A conta de destino não está mais ativa nesta moeda. Nada foi lançado.',
  IMPORT_BATCH_HAS_INVALID_ROWS:
    'Ainda há linhas com problemas incluídas. Corrija ou exclua essas linhas antes de confirmar.',
  IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES:
    'Há possíveis lançamentos duplicados sem decisão. Decida cada um antes de confirmar.',
  IMPORT_BATCH_NOTHING_TO_CONFIRM:
    'Não há linhas incluídas para confirmar. Inclua ao menos uma linha válida.',
  IMPORT_BATCH_NOT_STAGED:
    'Esta importação não está mais em prévia. A tela foi atualizada.',
  IMPORT_BATCH_VERSION_CONFLICT:
    'A prévia foi alterada em outra aba ou sessão. Ela foi recarregada: revise e tente de novo.',
};

const reviewFallbacks: Readonly<Record<ReviewAction, string>> = {
  confirm:
    'Não foi possível confirmar a importação. Tente novamente; a mesma confirmação não será duplicada.',
  edit: 'Não foi possível salvar a linha. Tente novamente.',
  exclude: 'Não foi possível excluir a linha. Tente novamente.',
  include: 'Não foi possível incluir a linha. Tente novamente.',
};

/** The message for a failed review call, from the allow-listed code. */
export function reviewErrorMessage(
  action: ReviewAction,
  status: number,
  code?: string,
): string {
  if (code !== undefined) {
    const message = reviewCodeMessages[code];
    if (message !== undefined) return message;
  }
  if (status === 409)
    return reviewCodeMessages.IMPORT_BATCH_VERSION_CONFLICT ?? '';
  if (status === 404)
    return 'Esta linha ou importação não foi encontrada. A prévia foi recarregada.';
  if (status === 400)
    return action === 'edit'
      ? 'Os dados da linha são inválidos. Confira os campos.'
      : 'O pedido é inválido. Recarregue a página e tente de novo.';
  if (status === 422)
    return 'Esta ação não é possível no estado atual da importação.';
  if (status === 429)
    return 'Muitas tentativas seguidas. Aguarde um pouco e tente novamente.';
  return reviewFallbacks[action];
}

/** Whether the browser's copy of the batch is stale after this failure. */
export function reloadsAfter(status: number): boolean {
  return status === 404 || status === 409 || status === 422;
}

/** Why the batch cannot be confirmed now; null when it can. */
export function confirmBlocker(
  batch: ImportBatch,
  summary: ImportSummary,
): string | null {
  if (batch.status === 'confirmed') return 'Esta importação já foi confirmada.';
  if (batch.status !== 'preview')
    return 'Só uma importação em prévia pode ser confirmada.';
  if (summary.invalid > 0)
    return summary.invalid === 1
      ? 'Há 1 linha com problemas incluída. Corrija ou exclua essa linha para confirmar.'
      : `Há ${String(summary.invalid)} linhas com problemas incluídas. Corrija ou exclua essas linhas para confirmar.`;
  if (summary.valid === 0)
    return 'Não há linhas incluídas para confirmar. Inclua ao menos uma linha válida.';
  return null;
}

/**
 * "+3.000,00 BRL", "−45,90 BRL" (true minus sign) or "0,00 BRL": the
 * direction is always written, so it never depends on color alone.
 */
export function formatSignedAmount(
  amount: string,
  currencyCode: string,
  scale: number,
): string {
  const negative = amount.startsWith('-');
  const magnitude = negative ? amount.slice(1) : amount;
  const text = formatImportAmount(magnitude, currencyCode, scale);
  if (text === '—' || /^[0.]*$/u.test(magnitude)) return text;
  return `${negative ? '\u2212' : '+'}${text}`;
}

/** "1 lançamento" / "3 lançamentos". */
export function entriesLabel(count: number): string {
  return count === 1 ? '1 lançamento' : `${String(count)} lançamentos`;
}

export function importedMessage(count: number): string {
  return count === 1
    ? '1 lançamento importado.'
    : `${String(count)} lançamentos importados.`;
}

export function remainingMessage(invalid: number): string {
  if (invalid === 0) return 'Nenhuma linha incluída tem problemas.';
  return invalid === 1
    ? '1 linha incluída com problemas em toda a importação.'
    : `${String(invalid)} linhas incluídas com problemas em toda a importação.`;
}

/**
 * One idempotency key per batch version: a retry of the same version reuses
 * it, any review action (which bumps the version) starts a new one.
 */
export type ConfirmKey = Readonly<{
  batchId: string;
  version: number;
  key: string;
}>;

export function confirmKeyFor(
  current: ConfirmKey | null,
  batchId: string,
  version: number,
  newKey: () => string,
): ConfirmKey {
  return current !== null &&
    current.batchId === batchId &&
    current.version === version
    ? current
    : { batchId, key: newKey(), version };
}

/**
 * Whether a row leaves the list once reviewed: with "only rows to fix" on,
 * a row that no longer needs review disappears, so focus must move to the
 * message that announces the change instead of falling to the page.
 */
export function leavesFilteredView(
  row: ImportRow,
  onlyNeedingReview: boolean,
): boolean {
  return onlyNeedingReview && !needsReview(row);
}

export type ConfirmedImport = Readonly<{
  accountId: string;
  count: number;
}>;

/**
 * A reload can find the batch already confirmed (another tab, a lost
 * response): the screen then shows the outcome, not a dead preview.
 */
export function confirmedImport(
  details: ImportBatchDetails,
): ConfirmedImport | null {
  if (details.batch.status !== 'confirmed') return null;
  return { accountId: details.batch.accountId, count: details.summary.valid };
}

export type ReviewControlIds = Readonly<{
  filter: string;
  summaryHeading: string;
  effectsCaption: string;
  confirmEffectsCaption: string;
  editHeading: string;
  editField: (field: EditField) => string;
  editError: (field: EditField) => string;
  editStatus: string;
  confirmHeading: string;
  confirmError: string;
  confirmBlocker: string;
  confirmStepBlocker: string;
  remaining: string;
  rowsCaption: string;
}>;

/** Distinct ids for every control of the review step, from one useId. */
export function reviewControlIds(base: string): ReviewControlIds {
  return {
    confirmBlocker: `${base}-confirm-blocker`,
    confirmStepBlocker: `${base}-confirm-step-blocker`,
    confirmError: `${base}-confirm-error`,
    confirmHeading: `${base}-confirm-heading`,
    editError: (field: EditField) => `${base}-edit-${field}-error`,
    editField: (field: EditField) => `${base}-edit-${field}`,
    editHeading: `${base}-edit-heading`,
    editStatus: `${base}-edit-status`,
    confirmEffectsCaption: `${base}-confirm-effects-caption`,
    effectsCaption: `${base}-effects-caption`,
    filter: `${base}-filter`,
    remaining: `${base}-remaining`,
    rowsCaption: `${base}-rows-caption`,
    summaryHeading: `${base}-summary-heading`,
  };
}
