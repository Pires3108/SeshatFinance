import { FORECAST_UNDO_GUIDANCE } from '../previsoes/realization-presentation';
import {
  isTransaction,
  type Transaction,
} from '../transactions/transaction-contract';
import {
  ADJUSTMENT_LABEL,
  displayDescription,
} from '../transactions/transaction-description';
import {
  isBatchDetails,
  isReversal,
  isReversalImpact,
  type ImportBatch,
  type ImportReversal,
  type ImportReversalDependency,
  type ImportReversalDependencyKind,
  type ImportReversalImpact,
} from './import-contract';
import { statusLabel } from './import-messages';
import {
  formatCivilDate,
  formatImportAmount,
  kindLabel,
} from './import-presentation';
import { entriesLabel } from './import-review';
import { publicErrorCode } from './public-error-code';

/** Reads, refusals and pt-BR copy of the batch reversal (US-080, ADR-055). */

export type ReversalRefusal = 'unauthorized' | 'forbidden' | 'missing';

/** Entries that block the reversal, by id, when they could be read. */
export type DependentRecords = ReadonlyMap<string, Transaction>;

/** Entries read to name them; the others are named by kind and date. */
const DEPENDENT_RECORD_LIMIT = 20;

/** The names may take this long; the impact is on screen meanwhile. */
export const DEPENDENT_RECORDS_TIME_LIMIT_MS = 5_000;

export type ReversalView =
  | Readonly<{ kind: 'loading' | 'unavailable' | ReversalRefusal }>
  | Readonly<{ kind: 'impact'; impact: ImportReversalImpact }>
  /** Neither confirmed nor reversed: there is nothing to reverse. */
  | Readonly<{ kind: 'closed'; batch: ImportBatch }>
  | Readonly<{
      kind: 'reversed';
      batch: ImportBatch;
      /** Null when the batch had been reversed before this screen acted. */
      outcome: ImportReversal | null;
    }>;

function refusal(status: number): ReversalRefusal | null {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  // 400: the address does not hold a valid batch id.
  if (status === 404 || status === 400) return 'missing';
  return null;
}

/** A batch the API does not let us reverse: already reversed, or not posted. */
async function readClosedBatch(batchId: string): Promise<ReversalView> {
  const response = await fetch(`/api/imports/${batchId}?limit=1`, {
    cache: 'no-store',
  });
  const refused = refusal(response.status);
  if (refused !== null) return { kind: refused };
  const data: unknown = response.ok ? await response.json() : null;
  // Still confirmed: it changed between the two reads, so read again.
  if (!isBatchDetails(data) || data.batch.status === 'confirmed')
    return { kind: 'unavailable' };
  return data.batch.status === 'reversed'
    ? { batch: data.batch, kind: 'reversed', outcome: null }
    : { batch: data.batch, kind: 'closed' };
}

async function readRecord(
  id: string,
  signal: AbortSignal,
): Promise<Transaction | null> {
  try {
    const response = await fetch(
      `/api/transactions/${encodeURIComponent(id)}`,
      { cache: 'no-store', signal },
    );
    const data: unknown = response.ok ? await response.json() : null;
    return isTransaction(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * The impact has only the id and date of a blocking entry. Its title and its
 * account (a refund may be in another one) come from the entry itself; one
 * that cannot be read, or not before the signal aborts, is left out.
 */
export async function readRecords(
  impact: ImportReversalImpact,
  signal: AbortSignal,
): Promise<DependentRecords> {
  const ids = new Set(
    impact.dependencies.items.flatMap((item) =>
      item.dependentEntry === null ? [] : [item.dependentEntry.id],
    ),
  );
  const records = await Promise.all(
    [...ids]
      .slice(0, DEPENDENT_RECORD_LIMIT)
      .map((id) => readRecord(id, signal)),
  );
  const byId = new Map<string, Transaction>();
  for (const record of records)
    if (record !== null) byId.set(record.id, record);
  return byId;
}

export async function readReversal(batchId: string): Promise<ReversalView> {
  const id = encodeURIComponent(batchId);
  try {
    const response = await fetch(`/api/imports/${id}/reversal-impact`, {
      cache: 'no-store',
    });
    const refused = refusal(response.status);
    if (refused !== null) return { kind: refused };
    if (response.status === 422) return await readClosedBatch(id);
    const data: unknown = response.ok ? await response.json() : null;
    return isReversalImpact(data)
      ? { impact: data, kind: 'impact' }
      : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
}

export type ReversalFailure = Readonly<{
  /** What happened: true whether or not the impact can be read again. */
  message: string;
  /** What to do with the refreshed impact; shown only next to it. */
  hint?: string;
  /** The impact on screen is stale: read it again before another attempt. */
  reload: boolean;
  /** Open the confirmation again, empty, next to the refreshed impact. */
  askAgain?: boolean;
}>;

const LOST_RESPONSE: ReversalFailure = {
  message:
    'Não foi possível saber se a reversão foi concluída. Tente novamente: a mesma reversão não será feita duas vezes.',
  reload: false,
};

export function reversalFailure(
  status: number,
  code?: string,
): ReversalFailure {
  if (code === 'IMPORT_BATCH_HAS_DEPENDENCIES')
    return {
      hint: 'Veja abaixo o que resolver.',
      message:
        'Nada foi revertido: um registro feito depois da importação depende destes lançamentos.',
      reload: true,
    };
  if (code === 'IMPORT_BATCH_COUNT_MISMATCH')
    return {
      askAgain: true,
      hint: 'O impacto foi atualizado; confira e digite a quantidade de novo.',
      message:
        'Nada foi revertido: a quantidade digitada não é mais a de lançamentos a reverter.',
      reload: true,
    };
  if (code === 'IMPORT_BATCH_VERSION_CONFLICT')
    return {
      hint: 'O impacto foi atualizado; confira e tente de novo.',
      message:
        'Nada foi revertido: a importação ou um lançamento mudou em outra aba ou sessão.',
      reload: true,
    };
  if (status === 422)
    return {
      message: 'Esta importação não pode mais ser revertida.',
      reload: true,
    };
  if (status === 409)
    return {
      message:
        'Este pedido de reversão já está em andamento. Aguarde um instante e tente novamente.',
      reload: false,
    };
  if (status === 400)
    return {
      message:
        'Nada foi revertido: o pedido é inválido. Recarregue a página e tente de novo.',
      reload: false,
    };
  if (status === 429)
    return {
      message:
        'Muitas tentativas seguidas. Aguarde um pouco e tente novamente.',
      reload: false,
    };
  return LOST_RESPONSE;
}

export type ReversalResult =
  | Readonly<{ kind: 'reversed'; outcome: ImportReversal }>
  | Readonly<{ kind: 'refused'; refusal: ReversalRefusal }>
  | Readonly<{ kind: 'failed'; failure: ReversalFailure }>;

/**
 * Sends the reversal with the count the owner typed, which the API checks;
 * the same key replays the result of a lost response.
 */
export async function requestReversal(
  batchId: string,
  version: number,
  confirmedCount: number,
  key: string,
): Promise<ReversalResult> {
  try {
    const response = await fetch(`/api/imports/${batchId}/reverse`, {
      body: JSON.stringify({ confirmedCount, version }),
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      method: 'POST',
    });
    if (response.ok) {
      const data: unknown = await response.json();
      return isReversal(data)
        ? { kind: 'reversed', outcome: data }
        : { failure: LOST_RESPONSE, kind: 'failed' };
    }
    const refused = response.status === 400 ? null : refusal(response.status);
    if (refused !== null) return { kind: 'refused', refusal: refused };
    return {
      failure: reversalFailure(
        response.status,
        await publicErrorCode(response),
      ),
      kind: 'failed',
    };
  } catch {
    return { failure: LOST_RESPONSE, kind: 'failed' };
  }
}

/** Offered only with nothing in the way; the API checks again. */
export function canReverse(impact: ImportReversalImpact): boolean {
  return impact.reversible && impact.dependencies.totalCount === 0;
}

export const RECORDS_ONLY_NOTE =
  'A reversão muda só os registros no Seshat Finance. Nada é desfeito no banco nem fora do aplicativo.';

export const PERMANENT_NOTE =
  'A reversão é definitiva e não pode ser desfeita. Diferente da lixeira, ela não tem restauração em 30 dias. O único caminho de volta é importar o arquivo de novo.';

/** "Serão revertidos 3 lançamentos." and which ones that includes. */
export function impactMessage(
  entries: ImportReversalImpact['entries'],
): string {
  if (entries.toReverse === 0)
    return 'Todos os lançamentos desta importação já foram eliminados. A reversão só marcará a importação como revertida.';
  const count =
    entries.toReverse === 1
      ? 'Será revertido 1 lançamento'
      : `Serão revertidos ${entriesLabel(entries.toReverse)}`;
  return `${count} desta importação. Isso inclui os arquivados e os que estão na lixeira.`;
}

/** Entries edited after the import go too; null when there are none. */
export function editedMessage(edited: number): string | null {
  if (edited === 0) return null;
  const count =
    edited === 1
      ? '1 lançamento foi editado depois da importação (valor, tipo, data ou descrição) e também será revertido.'
      : `${String(edited)} lançamentos foram editados depois da importação (valor, tipo, data ou descrição) e também serão revertidos.`;
  return `${count} Importar o arquivo de novo não traz essas edições de volta.`;
}

/** The typed count when it is the number of entries to reverse, or null. */
export function typedCount(typed: string, toReverse: number): number | null {
  return typed.trim() === String(toReverse) ? Number(typed) : null;
}

/**
 * What is wrong with the typed count; null when it is right, or may still
 * become right and the owner has not tried to confirm.
 */
export function countError(
  typed: string,
  toReverse: number,
  tried: boolean,
): string | null {
  const text = typed.trim();
  const expected = String(toReverse);
  if (text === expected || (!tried && expected.startsWith(text))) return null;
  if (text === '') return 'Digite a quantidade de lançamentos a reverter.';
  return /^\d+$/u.test(text)
    ? `A quantidade digitada não confere. A reverter: ${entriesLabel(toReverse)}.`
    : 'Digite só algarismos, sem pontos nem espaços.';
}

export function trashMessage(trashed: number): string {
  if (trashed === 0)
    return 'Lançamentos na lixeira não poderão mais ser restaurados.';
  return trashed === 1
    ? '1 lançamento que está na lixeira não poderá mais ser restaurado.'
    : `${String(trashed)} lançamentos que estão na lixeira não poderão mais ser restaurados.`;
}

export function reversedMessage(outcome: ImportReversal): string {
  const { alreadyEliminatedCount: eliminated, reversedCount: count } = outcome;
  const reversed =
    count === 0
      ? 'Nenhum lançamento precisou ser revertido.'
      : count === 1
        ? '1 lançamento revertido.'
        : `${entriesLabel(count)} revertidos.`;
  if (eliminated === 0) return reversed;
  return `${reversed} ${
    eliminated === 1
      ? '1 já tinha sido eliminado antes.'
      : `${String(eliminated)} já tinham sido eliminados antes.`
  }`;
}

export function closedMessage(batch: ImportBatch): string {
  return `Só uma importação confirmada pode ser revertida. Situação desta: ${statusLabel(batch.status)}.`;
}

type DependencyCopy = Readonly<{
  title: string;
  reason: string;
  resolution: string;
  /** What changes when the imported entry itself is in the trash. */
  whenTrashed: string | null;
}>;

const dependencyCopy: Readonly<
  Record<ImportReversalDependencyKind, DependencyCopy>
> = {
  'card-settlement': {
    reason: 'Um lançamento foi registrado como pagamento de uma fatura.',
    resolution:
      'O pagamento de fatura não pode ser desvinculado hoje, então esta importação não pode ser revertida.',
    title: 'Pagamento de fatura',
    whenTrashed: null,
  },
  'forecast-realization': {
    reason:
      'Um lançamento registra que uma previsão aconteceu e ainda vale para ela.',
    resolution: `Para liberar a reversão, ${FORECAST_UNDO_GUIDANCE}.`,
    title: 'Previsão realizada',
    whenTrashed: null,
  },
  'goal-contribution': {
    reason: 'Parte do valor de um lançamento foi distribuída para uma meta.',
    resolution:
      'Em Metas, escolha a entrada em “Distribuir entrada entre metas”, apague os valores e confirme.',
    title: 'Contribuição para meta',
    whenTrashed: null,
  },
  'investment-event': {
    reason: 'Um lançamento faz parte de um evento de investimento.',
    resolution:
      'O evento de investimento não pode ser desvinculado hoje, então esta importação não pode ser revertida.',
    title: 'Evento de investimento',
    whenTrashed: null,
  },
  reconciliation: {
    reason:
      'O saldo da conta foi ajustado depois da importação, já contando com estes lançamentos.',
    resolution:
      'Se o ajuste não valer mais, mova o lançamento dele para a lixeira. Isso muda o saldo da conta: o valor do ajuste deixa de contar.',
    title: ADJUSTMENT_LABEL,
    whenTrashed: null,
  },
  refund: {
    reason: 'Há um reembolso ou uma compensação que depende de um lançamento.',
    resolution:
      'Mova o lançamento do reembolso para a lixeira nas movimentações da conta em que foi registrado. Se o reembolso tiver uma compensação ativa, mova a compensação antes.',
    title: 'Reembolso',
    whenTrashed:
      'Se a despesa estiver na lixeira, ela pode continuar lá: o que precisa ir para a lixeira é o lançamento do reembolso, que continua valendo no saldo.',
  },
  transfer: {
    reason: 'Um lançamento é um dos lados de uma transferência entre contas.',
    resolution:
      'Os dois lados de uma transferência não podem ser separados hoje.',
    title: 'Transferência',
    whenTrashed: null,
  },
};

export type DependencyGroup = DependencyCopy &
  Readonly<{
    kind: ImportReversalDependencyKind;
    items: readonly ImportReversalDependency[];
  }>;

/**
 * The listed dependencies by reason, in the API's order. The API does not
 * say which entry is in the trash, so that advice appears only when the
 * batch has entries there.
 */
export function dependencyGroups(
  impact: ImportReversalImpact,
): readonly DependencyGroup[] {
  const groups = new Map<
    ImportReversalDependencyKind,
    ImportReversalDependency[]
  >();
  for (const item of impact.dependencies.items) {
    const items = groups.get(item.kind);
    if (items === undefined) groups.set(item.kind, [item]);
    else items.push(item);
  }
  return [...groups].map(([kind, items]) => ({
    ...dependencyCopy[kind],
    items,
    kind,
    whenTrashed:
      impact.entries.trashed > 0 ? dependencyCopy[kind].whenTrashed : null,
  }));
}

/** "Mostrando 100 de 130 vínculos."; null when every one is listed. */
export function truncatedMessage(
  dependencies: ImportReversalImpact['dependencies'],
): string | null {
  const listed = dependencies.items.length;
  return dependencies.totalCount > listed
    ? `Mostrando ${String(listed)} de ${String(dependencies.totalCount)} vínculos. Os demais aparecem conforme você resolver estes.`
    : null;
}

export type RecordLink = Readonly<{ href: string; label: string }>;

function journalPath(accountId: string): string {
  return `/contas/${encodeURIComponent(accountId)}/movimentacoes`;
}

/**
 * The item in words: the blocking entry as the journal shows it when there
 * is one, then the imported entry it rests on.
 */
export function dependencyText(
  item: ImportReversalDependency,
  records: DependentRecords,
): string {
  const { dependentEntry, entry } = item;
  const imported =
    entry === null
      ? null
      : `${displayDescription(entry.description) ?? 'Sem descrição'} (${formatCivilDate(entry.occurredOn)})`;
  if (dependentEntry === null) return imported ?? 'Afeta a conta toda';
  const record = records.get(dependentEntry.id);
  const title =
    record === undefined
      ? item.kind === 'reconciliation'
        ? ADJUSTMENT_LABEL
        : 'Reembolso ou compensação'
      : `${kindLabel(record.kind)} · ${formatImportAmount(record.amount, record.currencyCode, record.currencyMinorUnitScale)} · ${displayDescription(record.description) ?? 'Sem descrição'}`;
  const blocking = `${title} (${formatCivilDate(dependentEntry.occurredOn)})`;
  return imported === null ? blocking : `${blocking}, ligado a ${imported}`;
}

/**
 * The entry to handle, or the closest screen to the related record. An
 * adjustment is always in the batch's account; a refund may not be, so
 * without its entry the link only opens the journal.
 */
export function dependencyLink(
  item: ImportReversalDependency,
  accountId: string,
  records: DependentRecords,
): RecordLink {
  const journal = journalPath(accountId);
  if (item.dependentEntry !== null) {
    const { id } = item.dependentEntry;
    const account =
      records.get(id)?.accountId ??
      (item.kind === 'reconciliation' ? accountId : null);
    return account === null
      ? { href: journal, label: 'Abrir as movimentações da conta' }
      : {
          href: `${journalPath(account)}#${encodeURIComponent(id)}`,
          label: 'Abrir o lançamento',
        };
  }
  switch (item.kind) {
    case 'goal-contribution':
      return {
        href: `/metas#${encodeURIComponent(item.resourceId)}`,
        label: 'Abrir a meta',
      };
    case 'card-settlement':
      return { href: '/cartoes', label: 'Abrir os cartões' };
    case 'investment-event':
      return { href: '/investimentos', label: 'Abrir os investimentos' };
    case 'forecast-realization':
      return { href: '/previsoes/eventos', label: 'Abrir os eventos futuros' };
    case 'reconciliation':
    case 'refund':
    case 'transfer':
      return item.entry === null
        ? { href: journal, label: 'Abrir as movimentações da conta' }
        : {
            href: `${journal}#${encodeURIComponent(item.entry.id)}`,
            label: 'Abrir o lançamento',
          };
  }
}

export function trashLink(accountId: string): RecordLink {
  return {
    href: `${journalPath(accountId)}?lifecycle=trashed`,
    label: 'Abrir a lixeira da conta',
  };
}
