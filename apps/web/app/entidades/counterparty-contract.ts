/**
 * The fields the read-only Entidades page shows. The generated contract does
 * not describe the list body, so the response is checked at runtime.
 */
export type CounterpartyStatus =
  'active' | 'inactive' | 'merged' | 'eliminated';
export type CounterpartyType = 'person' | 'company' | 'institution';
/** `ordinary`: active and inactive; `trashed`: eliminated, not anonymized. */
export type CounterpartyView = 'ordinary' | 'trashed';

export type CounterpartySummary = Readonly<{
  id: string;
  name: string;
  type: CounterpartyType;
  status: CounterpartyStatus;
}>;

export const counterpartyStatusLabels: Readonly<
  Record<CounterpartyStatus, string>
> = {
  active: 'Ativa',
  inactive: 'Inativa',
  merged: 'Mesclada',
  eliminated: 'Na lixeira',
};

export const counterpartyTypeLabels: Readonly<
  Record<CounterpartyType, string>
> = {
  person: 'Pessoa',
  company: 'Empresa',
  institution: 'Instituição',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toSummary(
  value: unknown,
): Readonly<{ summary: CounterpartySummary; anonymized: boolean }> | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.type !== 'string' ||
    !Object.hasOwn(counterpartyTypeLabels, value.type) ||
    typeof value.status !== 'string' ||
    !Object.hasOwn(counterpartyStatusLabels, value.status) ||
    (value.anonymizedAt !== null && typeof value.anonymizedAt !== 'string')
  )
    return null;
  return {
    summary: {
      id: value.id,
      name: value.name,
      type: value.type as CounterpartyType,
      status: value.status as CounterpartyStatus,
    },
    anonymized: value.anonymizedAt !== null,
  };
}

const viewStatuses: Readonly<
  Record<CounterpartyView, ReadonlySet<CounterpartyStatus>>
> = {
  ordinary: new Set(['active', 'inactive']),
  trashed: new Set(['eliminated']),
};

/**
 * Only the fields the page needs; null when the body is not a list of
 * counterparties. Merged ones resolve to their target and are not listed;
 * anonymized ones keep no name and are never listed; eliminated ones only in
 * the trash view.
 */
export function parseCounterparties(
  value: unknown,
  view: CounterpartyView = 'ordinary',
): readonly CounterpartySummary[] | null {
  if (!Array.isArray(value)) return null;
  const parsed = value.map(toSummary);
  if (parsed.some((item) => item === null)) return null;
  return (parsed as NonNullable<(typeof parsed)[number]>[])
    .filter(
      (item) => !item.anonymized && viewStatuses[view].has(item.summary.status),
    )
    .map((item) => item.summary)
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}
