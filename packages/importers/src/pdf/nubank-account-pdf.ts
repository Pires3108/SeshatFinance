import type { StagedRowErrorCode } from '@seshat/domain';

import {
  foundEvidence,
  mismatchedAt,
  nothingToCheck,
} from '../bank-templates/bank-template.js';
import { normalizeLabel } from '../table/column-mapping.js';
import {
  joinWrapped,
  lineHeight,
  median,
  placedMoney,
  signedHundredths,
  statementRow,
  type PdfBankTemplate,
  type PlacedMoney,
  type PrintedPages,
  type TemplateRow,
} from './pdf-bank-template.js';
import { LeftOutLines, mayBeMovement } from './pdf-left-out-lines.js';
import { lineText, type PdfCell, type PdfLine } from './pdf-lines.js';
import { groupTexts, pairByPosition, type PlacedText } from './pdf-pairing.js';
import {
  readLeadingDate,
  readMoney,
  readPeriods,
  type PrintedDate,
} from './pdf-values.js';

type Direction = 'in' | 'out';
type SummaryKey = 'opening' | 'yield' | Direction | 'closing';

const summaryLabels: Readonly<Record<string, SummaryKey>> = {
  'rendimento liquido': 'yield',
  'saldo final do periodo': 'closing',
  'saldo inicial': 'opening',
  'total de entradas': 'in',
  'total de saidas': 'out',
};
/** The types the validated statement shows; they tell where the column is. */
const knownType =
  /^(?:compra no debito|transferencia (?:enviada|recebida) pelo pix)\b/u;
/** The columns are close: a long type may come out joined to its details. */
const joinedType =
  /^(compra no d[ée]bito|transfer[êe]ncia (?:enviada|recebida) pelo pix)\s(.+)$/iu;
const footer =
  /^(?:tem alguma duvida|extrato gerado dia|nu (?:pagamentos|financeira)\b|cnpj\b)/u;
/** How far a value may end from the right edge of its column. */
const VALUE_REACH = 60;
const TYPE_REACH = 4;

/** What a printed value belongs to, from the top of the page. */
type Slot =
  | Readonly<{ kind: 'summary'; y: number; key: SummaryKey; line: PdfLine }>
  | Readonly<{
      kind: 'heading';
      y: number;
      direction: Direction;
      /** Null under the day already open. */
      date: PrintedDate | null;
    }>
  | Readonly<{ kind: 'movement'; y: number; left: number; type: string }>;

/** `Total de entradas` or `Total de saídas`, alone or after its day. */
function blockHeading(
  line: PdfLine,
): Readonly<{ direction: Direction; date: PrintedDate | null }> | null {
  const [first, second] = line.cells;
  if (first === undefined) return null;
  const date = readLeadingDate(first.text);
  const label = date?.rest === '' ? second : first;
  const key = summaryLabels[normalizeLabel(label?.text ?? '')];
  return key === 'in' || key === 'out'
    ? { date: date?.date ?? null, direction: key }
    : null;
}

const startsWith = (line: PdfLine, pattern: RegExp): boolean =>
  pattern.test(normalizeLabel(line.cells[0]?.text ?? ''));
const namesCurrency = (line: PdfLine): boolean =>
  /\bem r\$/u.test(normalizeLabel(lineText(line)));
const opensMovements = (line: PdfLine): boolean =>
  startsWith(line, /^movimentacoes$/u);

/**
 * The footer starts at the page margin. At the details column the same words
 * are the bank of a transfer, on a wrapped line.
 */
const isFooter = (line: PdfLine, typeLeft: number): boolean =>
  (line.cells[0]?.left ?? typeLeft) < typeLeft - TYPE_REACH &&
  startsWith(line, footer);

function fits(slot: Slot, value: PlacedMoney): boolean {
  const { sign } = value.money;
  if (slot.kind === 'movement') return sign === null;
  const key = slot.kind === 'heading' ? slot.direction : slot.key;
  if (key === 'in') return sign === 'plus' || isZero(value);
  if (key === 'out') return sign === 'minus' || isZero(value);
  return true;
}

const isZero = ({ money }: PlacedMoney): boolean =>
  /^[0.]+$/u.test(money.digits);
const size = (value: PlacedMoney): bigint =>
  BigInt(value.money.digits.replace('.', ''));

interface Block {
  direction: Direction | null;
  date: PrintedDate | null;
  /** Printed total, unsigned; null when it could not be told. */
  total: bigint | null;
  rows: Draft[];
}

interface Draft {
  page: number;
  y: number;
  left: number;
  type: string;
  texts: string[];
  sureTexts: boolean;
  value: PlacedMoney | null;
  displaced: boolean;
  block: Block;
}

/** The left edge of the type column, from the types already known. */
function typeColumn(pages: PrintedPages): number | null {
  return median(
    pages.flatMap(({ lines }) =>
      lines.flatMap(({ cells }) =>
        cells.flatMap(({ left, text }) =>
          knownType.test(normalizeLabel(text)) ? [left] : [],
        ),
      ),
    ),
  );
}

/** Values end at the right margin; `R$` marks the highlighted balance. */
function valueColumn(pages: PrintedPages): number {
  return pages
    .flatMap(({ lines }) => lines.flatMap(({ cells }) => cells))
    .reduce((right, cell) => {
      const money = readMoney(cell.text);
      return money !== null && money.currency === null
        ? Math.max(right, cell.right)
        : right;
    }, 0);
}

/**
 * Nubank, account (PDF): blocks of money in or out, each with its printed
 * total, and unsigned movements below. Only the block tells the direction.
 */
export const nubankAccountPdf: PdfBankTemplate = {
  detect(pages) {
    const lines = pages.flatMap((page) => page.lines);
    const named = lines.some((line) =>
      /\bnubank\.com\.br\b/iu.test(lineText(line)),
    );
    if (!named) return null;
    const movements = lines.some(opensMovements);
    const currency = lines.some(namesCurrency);
    const headings = lines.some((line) => blockHeading(line)?.date != null);
    return {
      confidence: 'high',
      evidence: foundEvidence({
        day_headings: headings,
        document_title: movements,
        institution_name: true,
        value_format: currency,
      }),
      known: movements && currency && headings,
      template: 'nubank-account',
      version: 1,
    };
  },

  read(pages) {
    const typeLeft = typeColumn(pages);
    if (typeLeft === null) return null;
    const valueRight = valueColumn(pages);
    const height = lineHeight(pages);
    const leftOut = new LeftOutLines(pages.map(({ lines }) => lines));
    const summary = new Map<SummaryKey, bigint>();
    const blocks: Block[] = [];
    const drafts: Draft[] = [];
    let block: Block | null = null;
    let started = false;
    let unused = 0;

    for (const page of pages) {
      if (page.unreadable) {
        // The blocks that began in a lost page are unknown.
        block = null;
        continue;
      }
      const hasHeader = page.lines.some(namesCurrency);
      let inside = started && !hasHeader;
      let ended = false;
      const slots: Slot[] = [];
      const values: PlacedMoney[] = [];
      const texts: PlacedText[] = [];
      const summaryLeft = started
        ? null
        : (page.lines
            .flatMap(({ cells }) => cells)
            .find(({ text }) => normalizeLabel(text) === 'saldo inicial')
            ?.left ?? null);

      for (const line of page.lines) {
        ended ||= inside && isFooter(line, typeLeft);
        const isValue = (cell: PdfCell): boolean => {
          const money = readMoney(cell.text);
          return (
            money !== null &&
            money.currency === null &&
            Math.abs(cell.right - valueRight) <= VALUE_REACH
          );
        };
        const own = line.cells.filter(isValue);
        const words = line.cells.filter((cell) => !isValue(cell));
        if (ended) {
          leftOut.add(line, mayBeMovement(line));
          continue;
        }
        // Values may be drawn a line away, even across the section title.
        values.push(...own.flatMap((cell) => placedMoney(cell, line) ?? []));
        if (!inside) {
          const label =
            summaryLeft === null
              ? undefined
              : words.find(
                  (cell) =>
                    Math.abs(cell.left - summaryLeft) <= TYPE_REACH &&
                    Object.hasOwn(summaryLabels, normalizeLabel(cell.text)),
                );
          const key = summaryLabels[normalizeLabel(label?.text ?? '')];
          if (label !== undefined && key !== undefined) {
            slots.push({ key, kind: 'summary', line, y: line.y });
          } else if (words.length > 0 && !isSummaryBox(line)) {
            leftOut.add(line, mayBeMovement(line));
          }
          if (started ? namesCurrency(line) : opensMovements(line)) {
            inside = true;
            started = true;
            // The title may share its line with the first description.
            if (opensMovements(line)) {
              addText(texts, line, words.slice(1), typeLeft);
            }
          }
          continue;
        }
        const heading = blockHeading(line);
        if (heading !== null) {
          slots.push({ ...heading, kind: 'heading', y: line.y });
          addText(texts, line, words, typeLeft);
          continue;
        }
        const type = words.find(
          (cell) =>
            Math.abs(cell.left - typeLeft) <= TYPE_REACH &&
            /\p{L}/u.test(cell.text),
        );
        if (type !== undefined) {
          const joined = joinedType.exec(type.text);
          if (joined !== null) texts.push({ text: joined[2] ?? '', y: line.y });
          slots.push({
            kind: 'movement',
            left: type.left,
            type: joined?.[1] ?? type.text,
            y: line.y,
          });
        } else if (words.length > 0 && !words.some(isDetail(typeLeft))) {
          leftOut.add(line, mayBeMovement(line));
        }
        addText(texts, line, words, typeLeft);
      }

      const found = pairByPosition(slots, values, height);
      // Values off their lines must also come in the order of their kinds.
      const pairing =
        found.how === 'ordered' &&
        !slots.every((slot, index) => {
          const value = found.values[index];
          return value != null && fits(slot, value);
        })
          ? {
              how: 'none' as const,
              unused: values,
              values: slots.map(() => null),
            }
          : found;
      for (const { line } of pairing.unused) leftOut.add(line, true, true);
      unused += pairing.unused.length;

      const pageDrafts: Draft[] = [];
      slots.forEach((slot, index) => {
        const value = pairing.values[index] ?? null;
        if (slot.kind === 'summary') {
          if (value !== null)
            summary.set(slot.key, signedHundredths(value.money));
          // Income that no movement shows: the holder must know of it.
          if (slot.key === 'yield' && (value === null || !isZero(value))) {
            leftOut.add(slot.line, true);
          }
          return;
        }
        if (slot.kind === 'heading') {
          const right = value === null || fits(slot, value);
          block = {
            date: slot.date ?? block?.date ?? null,
            // A total that denies its label leaves the direction open.
            direction: right ? slot.direction : null,
            rows: [],
            total: value === null || !right ? null : size(value),
          };
          blocks.push(block);
          return;
        }
        if (block === null) {
          block = { date: null, direction: null, rows: [], total: null };
          blocks.push(block);
        }
        const draft: Draft = {
          block,
          displaced: pairing.how === 'ordered',
          left: slot.left,
          page: page.number,
          sureTexts: true,
          texts: [],
          type: slot.type,
          value,
          y: slot.y,
        };
        block.rows.push(draft);
        pageDrafts.push(draft);
      });
      const previous = drafts.at(-1);
      attachTexts(
        pageDrafts,
        previous?.page === page.number - 1 ? previous : null,
        texts,
        height,
      );
      drafts.push(...pageDrafts);
    }
    if (drafts.length === 0) return null;

    const wrong = new Set<Draft>();
    let matched = 0;
    let missing = unused > 0;
    for (const { rows, total } of blocks) {
      const sum = rows.reduce<bigint | null>(
        (added, { value }) =>
          added === null || value === null ? null : added + size(value),
        0n,
      );
      if (sum !== null && sum === total) matched += 1;
      else if (rows.length === 0) missing = true;
      else for (const row of rows) wrong.add(row);
    }
    const totals = checkSummary(summary, blocks);
    if (totals === true) matched += 1;

    const periods = pages.flatMap(({ lines }) =>
      lines.flatMap((line) => readPeriods(lineText(line))),
    );
    const rows = drafts.map((draft) => {
      const { block: own, value } = draft;
      const issues: StagedRowErrorCode[] = [];
      const printed = value?.money.sign ?? null;
      if (own.direction === null) issues.push('ambiguous_sign');
      else if (
        printed !== null &&
        printed !== (own.direction === 'in' ? 'plus' : 'minus')
      ) {
        issues.push('conflicting_kind');
      }
      const unproven = draft.displaced && wrong.has(draft);
      const amount = value === null || unproven ? null : size(value);
      const row: TemplateRow = {
        amount: amount !== null && own.direction === 'out' ? -amount : amount,
        currency: 'BRL',
        date: own.date,
        datedByHeading: true,
        description: [draft.type, joinWrapped(draft.texts)]
          .filter((text) => text.length > 0)
          .join(' - '),
        displaced: draft.displaced,
        doubtful: !draft.sureTexts || wrong.has(draft),
        externalId: null,
        issues,
        left: draft.left,
        page: draft.page,
        y: draft.y,
      };
      return statementRow(row, periods);
    });
    return {
      check:
        wrong.size > 0 || missing || totals === false
          ? mismatchedAt(
              drafts.flatMap((draft, index) =>
                wrong.has(draft) ? [index + 1] : [],
              ),
            )
          : matched > 0
            ? { result: 'matched', rows: [] }
            : nothingToCheck,
      leftOut: leftOut.pages(),
      recognized: true,
      rows,
    };
  },
};

const isDetail =
  (typeLeft: number) =>
  (cell: PdfCell): boolean =>
    cell.left > typeLeft + TYPE_REACH;

/** The highlighted final balance, printed with `R$` beside the summary. */
const isSummaryBox = (line: PdfLine): boolean =>
  line.cells.every(({ text }) => {
    const money = readMoney(text);
    return money === null
      ? Object.hasOwn(summaryLabels, normalizeLabel(text))
      : true;
  });

/** What is right of the types, except the label of a block. */
function addText(
  texts: PlacedText[],
  line: PdfLine,
  cells: readonly PdfCell[],
  typeLeft: number,
): void {
  const text = cells
    .filter(isDetail(typeLeft))
    .filter((cell) => !Object.hasOwn(summaryLabels, normalizeLabel(cell.text)))
    .map((cell) => cell.text)
    .join(' ');
  if (text !== '') texts.push({ text, y: line.y });
}

function attachTexts(
  drafts: readonly Draft[],
  previous: Draft | null,
  texts: readonly PlacedText[],
  height: number,
): void {
  const groups = groupTexts(drafts, texts, height);
  if (!groups.sure && previous !== null) {
    // The last description of the previous page may end on this one.
    const [first] = drafts;
    const top = texts[0]?.y ?? 0;
    const withPrevious = groupTexts(
      [{ y: Math.min(top, (first?.y ?? top) - height) }, ...drafts],
      texts,
      height,
    );
    if (withPrevious.sure) {
      const [rest = [], ...own] = withPrevious.texts;
      previous.texts.push(...rest.map(({ text }) => text));
      previous.sureTexts = false;
      own.forEach((lines, index) => {
        drafts[index]?.texts.push(...lines.map(({ text }) => text));
      });
      return;
    }
  }
  drafts.forEach((draft, index) => {
    draft.texts.push(...(groups.texts[index] ?? []).map(({ text }) => text));
    draft.sureTexts = groups.sure;
  });
}

/** Null when the summary does not print everything needed. */
function checkSummary(
  summary: ReadonlyMap<SummaryKey, bigint>,
  blocks: readonly Block[],
): boolean | null {
  const income = summary.get('in');
  const expense = summary.get('out');
  const opening = summary.get('opening');
  const closing = summary.get('closing');
  if (
    income === undefined ||
    expense === undefined ||
    opening === undefined ||
    closing === undefined
  ) {
    return null;
  }
  const sum = (direction: Direction): bigint =>
    blocks.reduce(
      (added, block) =>
        block.direction === direction ? added + (block.total ?? 0n) : added,
      0n,
    );
  return (
    sum('in') === income &&
    sum('out') === -expense &&
    opening + (summary.get('yield') ?? 0n) + income + expense === closing
  );
}
