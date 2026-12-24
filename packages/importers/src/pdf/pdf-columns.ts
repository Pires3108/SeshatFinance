import { normalizeLabel } from '../table/column-mapping.js';
import type { PdfCell, PdfLine } from './pdf-lines.js';
import {
  currenciesIn,
  readLeadingDate,
  readMoney,
  type PrintedDate,
} from './pdf-values.js';

export type PdfColumnKey =
  | 'date'
  | 'description'
  | 'amount'
  | 'debit'
  | 'credit'
  | 'balance'
  | 'externalId';

export type PdfSpan = Readonly<{ left: number; right: number }>;

/** The columns of one table and the band of the page it occupies. */
export type PdfTable = Readonly<{
  columns: Readonly<Partial<Record<PdfColumnKey, PdfSpan>>>;
  /** Currency named by the header, such as `Valor (R$)`. */
  currency: string | null;
  /** Columns were inferred from the values, without a header. */
  inferred: boolean;
  left: number;
  right: number;
}>;

export type PdfHeader = Readonly<{
  tables: readonly PdfTable[];
  /** A date printed on the header line, valid for the rows below it. */
  heading: PrintedDate | null;
}>;

/** Generic labels (pt-BR and English), without case or accents. */
const labels: Readonly<Record<string, PdfColumnKey>> = {
  amount: 'amount',
  balance: 'balance',
  credit: 'credit',
  credito: 'credit',
  creditos: 'credit',
  data: 'date',
  'data da compra': 'date',
  'data da transacao': 'date',
  'data de lancamento': 'date',
  'data do lancamento': 'date',
  'data lancamento': 'date',
  'data mov': 'date',
  'data movimento': 'date',
  date: 'date',
  debit: 'debit',
  debito: 'debit',
  debitos: 'debit',
  description: 'description',
  descricao: 'description',
  details: 'description',
  detalhes: 'description',
  dia: 'date',
  entrada: 'credit',
  entradas: 'credit',
  estabelecimento: 'description',
  fitid: 'externalId',
  historico: 'description',
  id: 'externalId',
  'id da operacao': 'externalId',
  'id da transacao': 'externalId',
  identificador: 'externalId',
  lancamento: 'description',
  lancamentos: 'description',
  memo: 'description',
  movimentacao: 'description',
  quantia: 'amount',
  saida: 'debit',
  saidas: 'debit',
  saldo: 'balance',
  'saldo por transacao': 'balance',
  transacao: 'description',
  valor: 'amount',
  'valor da transacao': 'amount',
  'valor do lancamento': 'amount',
  value: 'amount',
};
const LONGEST_LABEL_WORDS = 3;

function labelOf(text: string): PdfColumnKey | undefined {
  const label = normalizeLabel(text.replace(/\([^)]*\)|\bem\b|R\$|US\$/gu, ' '))
    .replace(/[.:]$/u, '')
    .trim();
  return Object.hasOwn(labels, label) ? labels[label] : undefined;
}

type Label = Readonly<{ key: PdfColumnKey; cell: PdfCell }>;

/** The labels of a cell: one, or several printed close together. */
function labelsIn(cell: PdfCell): Label[] {
  const whole = labelOf(cell.text);
  if (whole !== undefined) return [{ cell, key: whole }];
  if (cell.text.length > 120) return [];
  const words = [...cell.text.matchAll(/\S+/gu)];
  const width = (cell.right - cell.left) / Math.max(cell.text.length, 1);
  const found: Label[] = [];
  let index = 0;
  while (index < words.length) {
    let taken = 0;
    for (let size = LONGEST_LABEL_WORDS; size >= 1 && taken === 0; size -= 1) {
      const first = words[index];
      const last = words[index + size - 1];
      if (first === undefined || last === undefined) continue;
      const end = last.index + last[0].length;
      const text = cell.text.slice(first.index, end);
      const key = labelOf(text);
      if (key === undefined) continue;
      taken = size;
      found.push({
        cell: {
          left: cell.left + width * first.index,
          right: cell.left + width * end,
          text,
        },
        key,
      });
    }
    // Every word must belong to a label, or the cell is ordinary text.
    if (taken === 0) return [];
    index += taken;
  }
  return found;
}

function tableOf(
  found: readonly Label[],
  left: number,
  right: number,
): PdfTable | null {
  const columns: Partial<Record<PdfColumnKey, PdfSpan>> = {};
  const currencies = new Set<string>();
  for (const { cell, key } of found) {
    columns[key] ??= { left: cell.left, right: cell.right };
    if (['amount', 'credit', 'debit'].includes(key)) {
      for (const code of currenciesIn(cell.text)) currencies.add(code);
    }
  }
  const { amount, balance, credit, date, debit, description } = columns;
  const located = date !== undefined || description !== undefined;
  const complete =
    amount === undefined
      ? (debit ?? credit) !== undefined && located
      : located || balance !== undefined;
  if (!complete) return null;
  // `Valor` beside debit and credit columns would be read twice.
  if (amount !== undefined) {
    delete columns.debit;
    delete columns.credit;
  }
  const [currency] = [...currencies];
  return {
    columns,
    currency: currencies.size === 1 ? (currency ?? null) : null,
    inferred: false,
    left,
    right,
  };
}

/**
 * A line naming at least an amount and what locates it. Two `Data` labels
 * on one line are two tables side by side, read one after the other.
 */
export function readHeader(line: PdfLine): PdfHeader | null {
  const found: Label[] = [];
  let heading: PrintedDate | null = null;
  for (const cell of line.cells) {
    if (readMoney(cell.text) !== null) {
      // Only a day heading may carry a value on the header line.
      if (heading === null) return null;
      continue;
    }
    const inCell = labelsIn(cell);
    if (inCell.length > 0) found.push(...inCell);
    else heading ??= readLeadingDate(cell.text)?.date ?? null;
  }
  const starts = found
    .filter(({ key }) => key === 'date')
    .map(({ cell }) => cell.left);
  const edges = starts.length > 1 ? starts : [Number.NEGATIVE_INFINITY];
  const tables = edges.flatMap((start, index) => {
    const left = index === 0 ? Number.NEGATIVE_INFINITY : start - 5;
    const following = edges[index + 1];
    const right =
      following === undefined ? Number.POSITIVE_INFINITY : following - 5;
    const table = tableOf(
      found.filter(({ cell }) => cell.left >= left && cell.left < right),
      left,
      right,
    );
    return table === null ? [] : [table];
  });
  return tables.length === 0 ? null : { heading, tables };
}

const EDGE_TOLERANCE = 6;

/**
 * Without any header: the right edges of the money on lines that start with
 * a date. One edge is the amount; with two or more, the last is taken as a
 * running balance and must prove itself by arithmetic later.
 */
export function inferTable(lines: readonly PdfLine[]): PdfTable | null {
  const edges: { left: number; right: number; count: number }[] = [];
  for (const line of lines) {
    const [first] = line.cells;
    if (first === undefined || readLeadingDate(first.text) === null) continue;
    for (const cell of line.cells) {
      if (readMoney(cell.text) === null) continue;
      const edge = edges.find(
        (known) => Math.abs(known.right - cell.right) <= EDGE_TOLERANCE,
      );
      if (edge === undefined) {
        edges.push({ count: 1, left: cell.left, right: cell.right });
      } else {
        edge.count += 1;
        edge.left = Math.min(edge.left, cell.left);
      }
    }
  }
  const most = Math.max(0, ...edges.map((edge) => edge.count));
  const columns = edges
    .filter((edge) => edge.count * 2 >= most)
    .sort((first, second) => first.right - second.right);
  const last = columns.at(-1);
  if (last === undefined) return null;
  const amount = columns.at(-2) ?? last;
  return {
    columns: {
      amount: { left: amount.left, right: amount.right },
      ...(amount === last
        ? {}
        : { balance: { left: last.left, right: last.right } }),
    },
    currency: null,
    inferred: true,
    left: Number.NEGATIVE_INFINITY,
    right: Number.POSITIVE_INFINITY,
  };
}
