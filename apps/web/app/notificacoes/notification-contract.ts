/** Contract and wording of the notification center (US-086, ADR-054). */

export type NotificationItem = Readonly<{
  id: string;
  /** Kept as text: a code this page does not know still has a neutral text. */
  type: string;
  trigger: string;
  referenceDate: string;
  createdAt: string;
  readAt: string | null;
}>;

export type NotificationPage = Readonly<{
  items: readonly NotificationItem[];
  nextCursor: string | null;
}>;

/** Where opening leads: a page of this app, or no record to open. */
export type NotificationDestination =
  Readonly<{ status: 'available'; href: string }> | { status: 'unavailable' };

export type NotificationFilter = 'all' | 'unread';

const PAGE_SIZE = 20;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

const typeLabels: ReadonlyMap<string, string> = new Map([
  ['negative_balance', 'Saldo negativo'],
  ['card_invoice', 'Fatura de cartão'],
  ['obligation', 'Obrigação'],
  ['goal', 'Meta'],
  ['security', 'Segurança'],
]);

/** One fixed text per trigger, always followed by the absolute date. */
const triggerTexts: ReadonlyMap<string, string> = new Map([
  ['balance_negative', 'O saldo de uma conta ficou negativo em'],
  ['invoice_closing_soon', 'Uma fatura de cartão fecha em'],
  ['invoice_due_soon', 'Uma fatura de cartão vence em'],
  ['obligation_due_soon', 'Uma obrigação vence em'],
  ['obligation_overdue', 'Uma obrigação venceu em'],
  ['goal_deadline_soon', 'O prazo de uma meta termina em'],
  ['password_changed', 'A senha da sua conta foi alterada em'],
  ['all_sessions_revoked', 'Todas as sessões da sua conta foram encerradas em'],
]);

/** What someone else could have done with the password of the user. */
const accessTriggers: ReadonlySet<string> = new Set([
  'password_changed',
  'all_sessions_revoked',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function parseItem(value: unknown): NotificationItem | null {
  if (!isRecord(value)) return null;
  const { createdAt, id, readAt, referenceDate, trigger, type } = value;
  if (
    !isUuid(id) ||
    typeof type !== 'string' ||
    typeof trigger !== 'string' ||
    typeof referenceDate !== 'string' ||
    !isInstant(createdAt) ||
    (readAt !== null && !isInstant(readAt))
  )
    return null;
  return { createdAt, id, readAt, referenceDate, trigger, type };
}

/** The page as shown, or null when the response is not the expected one. */
export function parseNotificationPage(value: unknown): NotificationPage | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const { nextCursor } = value;
  if (nextCursor !== null && typeof nextCursor !== 'string') return null;
  const items = value.items.map(parseItem);
  return items.every((item) => item !== null) ? { items, nextCursor } : null;
}

/** The count, or null when there is no number to show. */
export function parseUnreadCount(value: unknown): number | null {
  if (!isRecord(value)) return null;
  const { unread } = value;
  return typeof unread === 'number' &&
    Number.isSafeInteger(unread) &&
    unread >= 0
    ? unread
    : null;
}

export function notificationListPath(
  filter: NotificationFilter,
  cursor: string | null,
): string {
  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (filter === 'unread') query.set('unread', 'true');
  if (cursor !== null) query.set('cursor', cursor);
  return `/api/notifications?${query.toString()}`;
}

/** dd/mm/yyyy from the text itself: no time zone can move the day. */
export function formatReferenceDate(value: string): string | null {
  const [, year, month, day] = CIVIL_DATE.exec(value) ?? [];
  return year === undefined || month === undefined || day === undefined
    ? null
    : `${day}/${month}/${year}`;
}

export function notificationTypeLabel(type: string): string {
  return typeLabels.get(type) ?? 'Notificação';
}

/** Never an amount, a description or the name of a record (ADR-054). */
export function notificationText(
  item: Pick<NotificationItem, 'referenceDate' | 'trigger'>,
): string {
  const date = formatReferenceDate(item.referenceDate);
  const text = triggerTexts.get(item.trigger);
  if (date === null) return 'Há uma notificação sobre um dos seus registros.';
  return text === undefined
    ? `Há uma notificação sobre um dos seus registros, com data de ${date}.`
    : `${text} ${date}.`;
}

/** Whether the notice says what to do when it was not the user. */
export function suggestsPasswordReset(trigger: string): boolean {
  return accessTriggers.has(trigger);
}

/**
 * The most specific page of each kind. Accounts and goals open on the record;
 * the other pages list it, but cannot focus it from the address yet.
 */
function hrefOf(target: unknown): string | null {
  if (!isRecord(target)) return null;
  switch (target.kind) {
    case 'account':
      return isUuid(target.accountId) ? `/contas/${target.accountId}` : null;
    case 'goal':
      return isUuid(target.goalId) ? `/metas#${target.goalId}` : null;
    case 'card_invoice':
      return '/cartoes';
    case 'forecast_event':
      return '/previsoes/eventos';
    case 'recurrence_occurrence':
      return '/previsoes';
    case 'security':
      return '/seguranca';
    default:
      return null;
  }
}

/** Null when the response is not one this page can follow. */
export function parseDestination(
  value: unknown,
): NotificationDestination | null {
  if (!isRecord(value)) return null;
  if (value.status === 'unavailable') return { status: 'unavailable' };
  if (value.status !== 'available') return null;
  const href = hrefOf(value.target);
  return href === null ? null : { href, status: 'available' };
}

/** `current` followed by the items of `next` it does not have yet. */
export function appendNotifications(
  current: readonly NotificationItem[],
  next: readonly NotificationItem[],
): readonly NotificationItem[] {
  const known = new Set(current.map((item) => item.id));
  return [...current, ...next.filter((item) => !known.has(item.id))];
}

export function unreadSummary(unread: number): string {
  if (unread === 0) return 'Nenhuma notificação não lida.';
  return unread === 1
    ? '1 notificação não lida.'
    : `${String(unread)} notificações não lidas.`;
}
