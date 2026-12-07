/**
 * The fields the read-only Entidades page shows. The generated contract does
 * not describe the list body, so the response is checked at runtime.
 */
export type CounterpartyStatus =
  'active' | 'inactive' | 'merged' | 'eliminated';
export type CounterpartyType = 'person' | 'company' | 'institution';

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

function toSummary(value: unknown): CounterpartySummary | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.type !== 'string' ||
    !Object.hasOwn(counterpartyTypeLabels, value.type) ||
    typeof value.status !== 'string' ||
    !Object.hasOwn(counterpartyStatusLabels, value.status)
  )
    return null;
  return {
    id: value.id,
    name: value.name,
    type: value.type as CounterpartyType,
    status: value.status as CounterpartyStatus,
  };
}

/**
 * Only the fields the page needs; null when the body is not a list of
 * counterparties. Merged ones resolve to their target and are not listed.
 */
export function parseCounterparties(
  value: unknown,
): readonly CounterpartySummary[] | null {
  if (!Array.isArray(value)) return null;
  const summaries = value.map(toSummary);
  if (summaries.some((summary) => summary === null)) return null;
  return (summaries as CounterpartySummary[])
    .filter((summary) => summary.status !== 'merged')
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}
