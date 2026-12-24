/** Contract and wording of the notification preferences (US-086, ADR-054). */

export const notificationTypes = [
  'negative_balance',
  'card_invoice',
  'obligation',
  'goal',
] as const;
export type NotificationType = (typeof notificationTypes)[number];
export type EnabledTypes = Readonly<Record<NotificationType, boolean>>;
export type NotificationPreferences = Readonly<{
  types: EnabledTypes;
  version: number;
}>;

export const typeCopy: Readonly<
  Record<NotificationType, Readonly<{ label: string; hint: string }>>
> = {
  card_invoice: {
    hint: 'Até 3 dias antes do fechamento ou do vencimento.',
    label: 'Fatura de cartão',
  },
  goal: {
    hint: 'Até 3 dias antes do prazo de uma meta em andamento.',
    label: 'Meta',
  },
  negative_balance: {
    hint: 'Quando o saldo de uma conta ativa fica abaixo de zero.',
    label: 'Saldo negativo',
  },
  obligation: {
    hint: 'Até 3 dias antes do vencimento e quando vence sem ser resolvida.',
    label: 'Obrigação',
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Null when the response is not the expected one. */
export function parsePreferences(
  value: unknown,
): NotificationPreferences | null {
  if (!isRecord(value) || !isRecord(value.types)) return null;
  const { version } = value;
  const { card_invoice, goal, negative_balance, obligation } = value.types;
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof card_invoice !== 'boolean' ||
    typeof goal !== 'boolean' ||
    typeof negative_balance !== 'boolean' ||
    typeof obligation !== 'boolean'
  )
    return null;
  return {
    types: { card_invoice, goal, negative_balance, obligation },
    version,
  };
}

export function sameTypes(a: EnabledTypes, b: EnabledTypes): boolean {
  return notificationTypes.every((type) => a[type] === b[type]);
}
