import type { paths } from '@seshat/contracts';

import {
  formatCivilDate,
  isCivilDate,
  parseDecimalInput,
} from '../recorrencias/recurrence-presentation';

export type ForecastEvent =
  paths['/api/v1/forecast-events']['get']['responses'][200]['content']['application/json'][number];
export type EventStatus = ForecastEvent['status'];
export type EventLifecycle = ForecastEvent['lifecycle'];
export type CreateEventBody = NonNullable<
  paths['/api/v1/forecast-events']['post']['requestBody']
>['content']['application/json'];
export type UpdateEventBody = NonNullable<
  paths['/api/v1/forecast-events/{eventId}']['patch']['requestBody']
>['content']['application/json'];
export type RescheduleEventBody = NonNullable<
  paths['/api/v1/forecast-events/{eventId}/reschedule']['post']['requestBody']
>['content']['application/json'];
export type EventLifecycleAction = NonNullable<
  paths['/api/v1/forecast-events/{eventId}/lifecycle']['post']['requestBody']
>['content']['application/json']['action'];

export type DueMode = 'date' | 'none';
export type EventField =
  'description' | 'amount' | 'currency' | 'due-on' | 'due-time';
export type Built<T> =
  | Readonly<{ ok: true; body: T }>
  | Readonly<{ ok: false; text: string; field: EventField }>;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/u;
const statuses = new Set(['upcoming', 'overdue', 'expired', 'undated']);
const lifecycles = new Set(['active', 'archived', 'trashed']);

export const RECORD_ONLY =
  'Cadastrar um evento não cria lançamento nem altera saldo.';

/** Lists of the events page: the stored lifecycles plus `realized`. */
export type EventView = EventLifecycle | 'realized';

const STALE_EVENT = 'O evento mudou; recarregue a página e tente novamente.';
export const REALIZED_EVENT =
  'Já foi registrado que este evento aconteceu: ele só muda pela lista “Realizados”, em “Desfazer registro”.';

/** A 409 on an event: a realized event, or a stale version. */
export function eventConflictText(code: unknown): string {
  return code === 'FORECAST_OCCURRENCE_ALREADY_RESOLVED'
    ? REALIZED_EVENT
    : STALE_EVENT;
}

/** Whether the holder recorded that the event happened (US-062). */
export function isRealizedEvent(
  event: Pick<ForecastEvent, 'realizedTransactionId'>,
): boolean {
  return (
    typeof event.realizedTransactionId === 'string' &&
    event.realizedTransactionId !== ''
  );
}

export const eventKindLabels: Readonly<Record<ForecastEvent['kind'], string>> =
  {
    expense: 'Saída prevista',
    income: 'Entrada prevista',
  };

/**
 * Read-time status in words (never by color alone). An overdue mandatory
 * event stays pending; an optional one leaves the active list after 48 h.
 */
export function eventStatusText(
  status: EventStatus,
  mandatory: boolean,
): string {
  switch (status) {
    case 'upcoming':
      return 'Previsto';
    case 'overdue':
      return mandatory
        ? 'Vencida — continua pendente até você resolver'
        : 'Vencida — sai da lista em 48 horas';
    case 'expired':
      return 'Expirado (arquivado da lista ativa)';
    case 'undated':
      return 'Sem data — não expira';
  }
}

/** Whether the event is an overdue obligation (shown in red and in words). */
export function isOverdueObligation(
  event: Pick<ForecastEvent, 'status' | 'mandatory'>,
): boolean {
  return event.status === 'overdue' && event.mandatory;
}

/** "14:30": the time of an instant in the event's zone. */
export function timeInZone(instant: string, timeZone: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      hourCycle: 'h23',
      minute: '2-digit',
      timeZone,
    }).formatToParts(date);
    const hour = parts.find((part) => part.type === 'hour')?.value ?? '';
    const minute = parts.find((part) => part.type === 'minute')?.value ?? '';
    return hour === '' || minute === '' ? '' : `${hour}:${minute}`;
  } catch {
    return '';
  }
}

/** "05/01/2027 às 14:30" (time in the event zone), or "Sem data". */
export function formatDue(
  due: Readonly<{
    dueOn: string | null;
    dueAt: string | null;
    timeZone: string;
  }>,
): string {
  if (due.dueOn === null) return 'Sem data';
  const time = due.dueAt === null ? '' : timeInZone(due.dueAt, due.timeZone);
  return time === ''
    ? formatCivilDate(due.dueOn)
    : `${formatCivilDate(due.dueOn)} às ${time}`;
}

/** Offset in minutes of `timeZone` at `instant` (UTC−3 → −180). */
function offsetMinutes(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    minute: '2-digit',
    month: '2-digit',
    second: '2-digit',
    timeZone,
    year: 'numeric',
  }).formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');
  const wall = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return Math.round((wall - instant) / 60_000);
}

/**
 * The civil date and wall time in the event zone as ISO-8601 with that
 * zone's offset ("2027-01-05T14:30:00-03:00"), so it falls on `date` there.
 */
export function zonedInstant(
  date: string,
  time: string,
  timeZone: string,
): string | null {
  const match = TIME.exec(time);
  if (!isCivilDate(date) || match === null) return null;
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const wall = Date.UTC(
    year,
    month - 1,
    day,
    Number(match[1]),
    Number(match[2]),
  );
  try {
    let offset = offsetMinutes(wall, timeZone);
    offset = offsetMinutes(wall - offset * 60_000, timeZone);
    const sign = offset < 0 ? '-' : '+';
    const abs = Math.abs(offset);
    const hours = String(Math.floor(abs / 60)).padStart(2, '0');
    const minutes = String(abs % 60).padStart(2, '0');
    return `${date}T${time}:00${sign}${hours}:${minutes}`;
  } catch {
    return null;
  }
}

/** Exclusive end of the 12-month window: same day next year, or last day. */
export function horizonEnd(today: string): string {
  const [year = 0, month = 1, day = 1] = today.split('-').map(Number);
  const last = new Date(Date.UTC(year + 1, month, 0)).getUTCDate();
  return `${String(year + 1)}-${String(month).padStart(2, '0')}-${String(
    Math.min(day, last),
  ).padStart(2, '0')}`;
}

type DueInput = Readonly<{ mode: DueMode; dueOn: string; dueTime: string }>;

function buildDue(
  input: DueInput,
  timeZone: string | null,
):
  | Readonly<{ ok: true; dueOn: string | null; dueAt: string | null }>
  | Readonly<{ ok: false; text: string; field: EventField }> {
  if (input.mode === 'none') return { dueAt: null, dueOn: null, ok: true };
  if (!isCivilDate(input.dueOn))
    return {
      field: 'due-on',
      ok: false,
      text: 'Informe a data do evento ou escolha “Sem data”.',
    };
  const time = input.dueTime.trim();
  if (time === '') return { dueAt: null, dueOn: input.dueOn, ok: true };
  if (!TIME.test(time))
    return {
      field: 'due-time',
      ok: false,
      text: 'Informe o horário no formato 14:30, ou deixe em branco.',
    };
  const dueAt =
    timeZone === null ? null : zonedInstant(input.dueOn, time, timeZone);
  if (dueAt === null)
    return {
      field: 'due-time',
      ok: false,
      text: 'Não foi possível obter seu fuso horário para usar o horário. Deixe o horário em branco ou tente novamente.',
    };
  return { dueAt, dueOn: input.dueOn, ok: true };
}

function parseAmount(
  value: string,
): Readonly<{ ok: true; amount: string }> | Readonly<{ ok: false }> {
  const amount = parseDecimalInput(value);
  return amount === null || !/^\d+(?:\.\d{1,2})?$/u.test(amount)
    ? { ok: false }
    : { amount, ok: true };
}

export type EventFormInput = Readonly<{
  kind: ForecastEvent['kind'];
  description: string;
  amount: string;
  currencyCode: string;
  mandatory: boolean;
  dueMode: DueMode;
  dueOn: string;
  dueTime: string;
  accountId: string;
  categoryId: string;
  subcategoryId: string;
  costCenterId: string;
  counterpartyName: string;
}>;

/** Validates the form and builds the API body, or names the wrong field. */
export function buildCreateEventBody(
  input: EventFormInput,
  timeZone: string | null,
  window?: Readonly<{ min: string; max: string }>,
): Built<CreateEventBody> {
  const description = input.description.trim();
  if (description === '')
    return {
      field: 'description',
      ok: false,
      text: 'Informe a descrição do evento.',
    };
  const amount = parseAmount(input.amount);
  if (!amount.ok)
    return {
      field: 'amount',
      ok: false,
      text: 'Informe um valor maior que zero, com no máximo duas casas decimais, por exemplo 100,00.',
    };
  const due = buildDue(
    { dueOn: input.dueOn, dueTime: input.dueTime, mode: input.dueMode },
    timeZone,
  );
  if (!due.ok) return due;
  if (
    window !== undefined &&
    due.dueOn !== null &&
    (due.dueOn < window.min || due.dueOn > window.max)
  )
    return {
      field: 'due-on',
      ok: false,
      text: `A data do evento deve estar entre ${formatCivilDate(window.min)} e ${formatCivilDate(window.max)}.`,
    };
  const counterparty = input.counterpartyName.trim();
  return {
    body: {
      accountId: input.accountId === '' ? null : input.accountId,
      amount: amount.amount,
      categoryId: input.categoryId === '' ? null : input.categoryId,
      costCenterId: input.costCenterId === '' ? null : input.costCenterId,
      counterpartyName: counterparty === '' ? null : counterparty,
      currencyCode: input.currencyCode,
      currencyMinorUnitScale: 2,
      description,
      dueAt: due.dueAt,
      dueOn: due.dueOn,
      kind: input.kind,
      mandatory: input.mandatory,
      subcategoryId:
        input.categoryId === '' || input.subcategoryId === ''
          ? null
          : input.subcategoryId,
    },
    ok: true,
  };
}

export type EditEventInput = Readonly<{
  kind: ForecastEvent['kind'];
  description: string;
  amount: string;
  currencyCode: string;
  mandatory: boolean;
  counterpartyName: string;
}>;

export function editEventInputOf(event: ForecastEvent): EditEventInput {
  return {
    amount: event.amount.replace('.', ','),
    counterpartyName: event.counterpartyName ?? '',
    currencyCode: event.currencyCode,
    description: event.description,
    kind: event.kind,
    mandatory: event.mandatory,
  };
}

/**
 * Terms only: the due date changes by rescheduling. The amount always goes
 * with its currency; a counterparty picked from the list is left as is.
 */
export function buildUpdateEventBody(
  input: EditEventInput,
  event: ForecastEvent,
): Built<UpdateEventBody> {
  const description = input.description.trim();
  if (description === '')
    return {
      field: 'description',
      ok: false,
      text: 'Informe a descrição do evento.',
    };
  const amount = parseAmount(input.amount);
  if (!amount.ok)
    return {
      field: 'amount',
      ok: false,
      text: 'Informe um valor maior que zero, com no máximo duas casas decimais, por exemplo 100,00.',
    };
  if (event.accountId !== null && input.currencyCode !== event.currencyCode)
    return {
      field: 'currency',
      ok: false,
      text: 'A moeda deve ser a mesma da conta vinculada.',
    };
  const counterparty = input.counterpartyName.trim();
  return {
    body: {
      amount: amount.amount,
      currencyCode: input.currencyCode,
      currencyMinorUnitScale: 2,
      description,
      kind: input.kind,
      mandatory: input.mandatory,
      ...(event.counterpartyId === null
        ? { counterpartyName: counterparty === '' ? null : counterparty }
        : {}),
    },
    ok: true,
  };
}

export type RescheduleInput = DueInput;

/** Whether only rescheduling brings the event back to the active list. */
export function needsReschedule(
  event: Pick<ForecastEvent, 'lifecycle' | 'status'>,
): boolean {
  return event.lifecycle !== 'trashed' && event.status === 'expired';
}

export function rescheduleInputOf(event: ForecastEvent): RescheduleInput {
  return {
    dueOn: event.dueOn ?? '',
    dueTime:
      event.dueAt === null ? '' : timeInZone(event.dueAt, event.timeZone),
    mode: event.dueOn === null ? 'none' : 'date',
  };
}

/** `{ dueOn, dueAt }` in the event zone, or `{ due: null }` to undate it. */
export function buildRescheduleBody(
  input: RescheduleInput,
  timeZone: string,
): Built<RescheduleEventBody> {
  if (input.mode === 'none') return { body: { due: null }, ok: true };
  const due = buildDue(input, timeZone);
  if (!due.ok) return due;
  return {
    body: { dueAt: due.dueAt, dueOn: due.dueOn ?? input.dueOn },
    ok: true,
  };
}

/**
 * Lifecycle actions offered for an event, in the order shown. An expired
 * optional event (48 h past due) is listed among the archived whatever its
 * stored lifecycle; it comes back only by rescheduling, never by restoring.
 */
export function eventLifecycleActions(
  event: Pick<ForecastEvent, 'lifecycle' | 'status'>,
): readonly Readonly<{ action: EventLifecycleAction; label: string }>[] {
  if (event.lifecycle !== 'trashed' && event.status === 'expired')
    return [{ action: 'trash', label: 'Mover para a lixeira' }];
  switch (event.lifecycle) {
    case 'active':
      return [
        { action: 'archive', label: 'Arquivar' },
        { action: 'trash', label: 'Mover para a lixeira' },
      ];
    case 'archived':
      return [
        { action: 'restore', label: 'Restaurar' },
        { action: 'trash', label: 'Mover para a lixeira' },
      ];
    case 'trashed':
      return [{ action: 'restore-from-trash', label: 'Restaurar da lixeira' }];
  }
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isForecastEvent(value: unknown): value is ForecastEvent {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.description === 'string' &&
    (item.kind === 'income' || item.kind === 'expense') &&
    typeof item.amount === 'string' &&
    /^\d+(?:\.\d+)?$/u.test(item.amount) &&
    typeof item.currencyCode === 'string' &&
    typeof item.mandatory === 'boolean' &&
    isNullableString(item.dueOn) &&
    isNullableString(item.dueAt) &&
    typeof item.timeZone === 'string' &&
    typeof item.status === 'string' &&
    statuses.has(item.status) &&
    typeof item.lifecycle === 'string' &&
    lifecycles.has(item.lifecycle) &&
    typeof item.version === 'number' &&
    (item.occurrenceId === undefined ||
      typeof item.occurrenceId === 'string') &&
    (item.realizedTransactionId === undefined ||
      isNullableString(item.realizedTransactionId))
  );
}

export function isForecastEventList(value: unknown): value is ForecastEvent[] {
  return Array.isArray(value) && value.every(isForecastEvent);
}
