import { addDays, formatCivilDate } from '../movimentacoes/journal-filters';
import {
  exportGroups,
  groupOfSet,
  type ExportFailureCode,
  type ExportFormat,
  type ExportGroup,
  type ExportItem,
  type ExportSelection,
  type ExportStatus,
} from './export-contract';
import { isActive } from './export-request';

/**
 * pt-BR copy for the export screen (US-085). Messages are keyed by status and
 * public code only: server text is never shown.
 */

export const formatLabels: Readonly<
  Record<ExportFormat, Readonly<{ name: string; note: string }>>
> = {
  csv: {
    name: 'CSV (arquivo ZIP)',
    note: 'Uma tabela por tipo de dado, para abrir em planilhas.',
  },
  json: {
    name: 'JSON',
    note: 'Um único arquivo com todas as relações, para guardar ou levar a outro sistema.',
  },
};

export const groupLabels: Readonly<Record<ExportGroup, string>> = {
  accounts: 'Contas, reservas e cotações informadas',
  budgets: 'Orçamentos',
  cards: 'Cartões, compras, parcelas e faturas',
  forecast: 'Previsões, recorrências e cenários',
  goals: 'Metas e contribuições',
  imports: 'Importações de extrato e modelos',
  investments: 'Investimentos',
  loans: 'Empréstimos',
  profile: 'Perfil e preferências',
  registers: 'Entidades, categorias, etiquetas e centros de custo',
  transactions: 'Movimentações, transferências, ajustes e reembolsos',
};

export const statusLabels: Readonly<Record<ExportStatus, string>> = {
  done: 'Pronta para baixar',
  expired: 'Expirada',
  failed: 'Falhou',
  queued: 'Na fila',
  running: 'Em geração',
};

export const failureMessages: Readonly<Record<ExportFailureCode, string>> = {
  access_revoked:
    'Seu acesso a parte do que foi pedido mudou antes de o arquivo ficar pronto. Peça outra exportação.',
  file_too_large:
    'O arquivo passou do tamanho máximo. Nada foi cortado: peça de novo com um período menor ou menos tipos de dado.',
  file_unavailable:
    'O arquivo se perdeu no servidor antes do prazo. Seus registros não foram afetados.',
  format_limit:
    'O conteúdo não cabe neste formato. Peça de novo em outro formato ou com menos dados.',
  generation_failed:
    'Não foi possível gerar o arquivo. Seus registros não foram afetados.',
  timed_out:
    'A geração não terminou dentro do prazo. Seus registros não foram afetados.',
  too_many_records:
    'A exportação passou de 200 mil registros. Nada foi cortado: peça de novo com um período menor ou menos tipos de dado.',
};

const requestCodeMessages: Readonly<Record<string, string>> = {
  EXPORT_ALREADY_ACTIVE:
    'Você já tem uma exportação em andamento. Aguarde a conclusão ou exclua-a para pedir outra.',
  EXPORT_FILE_LIMIT:
    'Você chegou ao limite de arquivos disponíveis. Exclua um deles ou aguarde expirar para pedir outra exportação.',
  EXPORT_QUEUE_FULL:
    'O servidor está com muitas exportações em andamento. Tente novamente mais tarde.',
  EXPORT_SCOPE_UNAVAILABLE:
    'Uma conta, categoria ou entidade escolhida não está mais disponível. Recarregue a página e escolha de novo.',
};

/** Why a request was refused, from the allow-listed code or the status. */
export function requestErrorMessage(status: number, code?: string): string {
  if (code !== undefined && Object.hasOwn(requestCodeMessages, code))
    return requestCodeMessages[code] ?? '';
  if (status === 400) return 'O pedido é inválido. Confira os filtros.';
  if (status === 409)
    return 'Este pedido já está sendo processado. Aguarde um instante e atualize a lista.';
  if (status === 429)
    return 'Muitas tentativas seguidas. Aguarde um pouco e tente novamente.';
  return 'Não foi possível confirmar o pedido. Se ele não aparecer na lista, tente novamente: o mesmo pedido não será duplicado.';
}

/**
 * What an accepted request led to. A repeated key gets the first answer again
 * for 24 hours, so its export may have ended or been deleted since (ADR-062).
 */
export function acceptedMessage(
  id: string | null,
  repeatedKey: boolean,
  list: readonly ExportItem[] | null,
): string {
  if (list === null)
    return 'O servidor recebeu o pedido, mas não foi possível atualizar a lista.';
  const item = list.find((listed) => listed.id === id);
  if (repeatedKey && item === undefined)
    return 'Seu pedido anterior já tinha sido recebido, e a exportação dele não está mais na lista. Nenhuma outra foi criada: se ainda precisar dela, peça de novo.';
  if (repeatedKey && item !== undefined && !isActive(item))
    return 'Seu pedido anterior já tinha sido recebido, e a exportação dele já terminou: veja o estado na lista. Nenhuma outra foi criada.';
  return 'Exportação pedida. Você pode sair desta página: ela continua no servidor.';
}

const count = new Intl.NumberFormat('pt-BR');

export function recordsLabel(records: number): string {
  return `${count.format(records)} ${records === 1 ? 'registro' : 'registros'}`;
}

export function progressLabel(item: ExportItem): string {
  if (item.status === 'queued') return 'Aguardando a vez na fila.';
  return item.recordsTotal === null
    ? 'Contando os registros.'
    : `${count.format(item.recordsWritten)} de ${recordsLabel(item.recordsTotal)}.`;
}

/** Size with one decimal at most: `812 bytes`, `1,4 KB`, `66 MB`. */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} ${bytes === 1 ? 'byte' : 'bytes'}`;
  const [value, unit] =
    bytes < 1024 ** 2 ? [bytes / 1024, 'KB'] : [bytes / 1024 ** 2, 'MB'];
  return `${new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 }).format(value)} ${unit}`;
}

/** What the export was asked to hold, one line per choice. */
export function selectionSummary(
  selection: ExportSelection,
): readonly string[] {
  const chosen = new Set(selection.sets.map((set) => groupOfSet[set]));
  const groups = exportGroups.filter((group) => chosen.has(group));
  return [
    groups.length === exportGroups.length
      ? 'Todos os tipos de dado'
      : groups.map((group) => groupLabels[group]).join('; '),
    periodSummary(selection.from, selection.toExclusive),
    ...filterSummary(selection),
    statesSummary(selection.states),
  ];
}

function periodSummary(
  from: string | null,
  toExclusive: string | null,
): string {
  const last =
    toExclusive === null ? null : formatCivilDate(addDays(toExclusive, -1));
  if (from === null) return last === null ? 'Todo o período' : `Até ${last}`;
  return last === null
    ? `A partir de ${formatCivilDate(from)}`
    : `De ${formatCivilDate(from)} a ${last}`;
}

function filterSummary(selection: ExportSelection): readonly string[] {
  const line = (
    ids: readonly string[] | undefined,
    one: string,
    many: string,
  ): readonly string[] =>
    ids === undefined || ids.length === 0
      ? []
      : [`${String(ids.length)} ${ids.length === 1 ? one : many}`];
  return [
    ...line(selection.accountIds, 'conta', 'contas'),
    ...line(selection.categoryIds, 'categoria', 'categorias'),
    ...line(selection.counterpartyIds, 'entidade', 'entidades'),
  ];
}

function statesSummary(states: ExportSelection['states']): string {
  const archived = states.includes('archived');
  const trashed = states.includes('trashed');
  return `${archived ? 'Com' : 'Sem'} arquivados, ${trashed ? 'com' : 'sem'} lixeira`;
}

export function deletionWarning(item: ExportItem): string {
  if (isActive(item))
    return 'A geração será interrompida e nenhum arquivo ficará disponível.';
  return item.status === 'done'
    ? 'O arquivo será apagado do servidor e não poderá mais ser baixado. Cópias que você já baixou não mudam.'
    : 'O registro sai desta lista. Não há arquivo para baixar.';
}

/** News of an export that ended while the page was open, or null. */
export function endedMessage(
  before: readonly ExportItem[],
  after: readonly ExportItem[],
): Readonly<{ kind: 'status' | 'error'; text: string }> | null {
  const waiting = new Set(before.filter(isActive).map(({ id }) => id));
  const ended = after.find((item) => waiting.has(item.id) && !isActive(item));
  if (ended === undefined) return null;
  if (ended.status === 'done')
    return { kind: 'status', text: 'Sua exportação está pronta para baixar.' };
  return {
    kind: 'error',
    text:
      ended.failureCode === null
        ? 'Sua exportação terminou sem um arquivo disponível.'
        : `Sua exportação falhou. ${failureMessages[ended.failureCode]}`,
  };
}
