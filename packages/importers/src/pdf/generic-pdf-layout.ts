import type {
  ImportExtractionConfidence,
  StagedRowErrorCode,
} from '@seshat/domain';

import { normalizeLabel } from '../table/column-mapping.js';
import {
  proveByBalance,
  type BalanceStep,
  type ReadingOrder,
} from './pdf-balance-check.js';
import {
  inferTable,
  readHeader,
  type PdfColumnKey,
  type PdfTable,
} from './pdf-columns.js';
import type { PdfDocumentText } from './pdf-document.js';
import type {
  PdfLayoutProfile,
  PdfLayoutReading,
  PdfLeftOutLines,
  PdfStatementRow,
} from './pdf-layout-profile.js';
import { lineText, linesOf, type PdfCell, type PdfLine } from './pdf-lines.js';
import { withoutFurniture } from './pdf-page-furniture.js';
import {
  currenciesIn,
  endsInNumber,
  hasDateAndNumber,
  readLeadingDate,
  readMoney,
  readPeriods,
  resolveDate,
  UNKNOWN_CURRENCY,
  withoutDates,
  type PrintedDate,
  type PrintedMoney,
  type PrintedPeriod,
} from './pdf-values.js';

type ValueKey = 'amount' | 'debit' | 'credit';
type ColumnValue = Readonly<{ key: ValueKey; money: PrintedMoney }>;

/** A line with each cell assigned to its column. */
type ReadLine = Readonly<{
  y: number;
  left: number;
  date: PrintedDate | null;
  values: readonly ColumnValue[];
  /** A number in the value column that is not readable money. */
  unreadValue: boolean;
  balance: PrintedMoney | null;
  externalId: string | null;
  texts: readonly PdfCell[];
  /** Money too far from every value column stayed among the texts. */
  strayMoney: boolean;
}>;

interface Movement {
  page: number;
  y: number;
  left: number;
  date: PrintedDate | null;
  values: readonly ColumnValue[];
  unreadValue: boolean;
  balance: PrintedMoney | null;
  /** The balance column was inferred: only arithmetic can confirm it. */
  inferredBalance: boolean;
  externalId: string | null;
  texts: { y: number; left: number; text: string }[];
  issues: Set<StagedRowErrorCode>;
  confidence: ImportExtractionConfidence;
  currency: string | null;
  /** The last line that belongs to it, for wrapped descriptions. */
  lastY: number;
  continuations: number;
}

/** What the page holds from top to bottom, movements and day headings. */
type Entry =
  | Readonly<{
      kind: 'movement';
      y: number;
      movement: Movement;
      dated: boolean;
    }>
  | Readonly<{ kind: 'heading'; y: number; date: PrintedDate }>
  | Readonly<{ kind: 'opening'; y: number; balance: PrintedMoney }>;

type Block = Readonly<{
  page: number;
  table: PdfTable;
  lines: readonly PdfLine[];
  heading: PrintedDate | null;
  /** The block starts right below its own header line. */
  belowHeader: boolean;
}>;

type Step = Readonly<{
  movement: Movement | null;
  balance: PrintedMoney | null;
}>;

const COLUMN_REACH = 40;
const MAX_CONTINUATIONS = 6;
/** Beyond any real page; a hostile page size must still fit the staging. */
const MAX_POSITION = 100_000;
/** Balances and totals are printed among the movements but move nothing. */
const summaryLabel =
  /^(?:saldo(?: (?:anterior|inicial|final|do|em|atual|disponivel|bloqueado|parcial|total|de|da|na|no)\b|[ :]*$)|(?:sub)?total(?: (?:de|do|da|das|dos|geral|no|na)\b|[ :]*$)|(?:opening|closing) balance\b)/u;
const openingLabel = /^(?:saldo (?:anterior|inicial)|opening balance)\b/u;

const hasMoney = (line: PdfLine): boolean =>
  line.cells.some((cell) => readMoney(cell.text) !== null);

/** A value without cents is not money, but the line is no page footer. */
const startsAsMovement = (line: PdfLine): boolean => {
  const text = lineText(line);
  return readLeadingDate(text) !== null && hasDateAndNumber(text);
};

const isDate = (text: string): boolean => readLeadingDate(text)?.rest === '';

const wordsOf = (line: PdfLine): string =>
  normalizeLabel(
    line.cells
      .filter(
        ({ text }) =>
          readMoney(text) === null &&
          !/^[-+\d.,R$\s]*$/u.test(text) &&
          !isDate(text),
      )
      .map(({ text }) => text)
      .join(' '),
  );

/**
 * The words of a balance or a total and nothing else, whatever date they
 * name. Others under `summaryLabel` ("Total da Construção") may be the
 * description of a movement.
 */
const certainSummary =
  /^(?:saldo(?: (?:anterior|inicial|final|atual|disponivel|bloqueado|parcial|total|(?:do|no) (?:dia|mes|periodo)|em conta(?: corrente)?))?|(?:sub)?total(?: (?:geral|(?:do|no) (?:dia|mes|periodo)|d(?:e|as|os) (?:entradas|saidas|creditos|debitos|lancamentos)))?|(?:opening|closing) balance)(?: (?:em|de|do dia|ate))?[ :]*$/u;
const bareSummary = /^(?:saldo|(?:sub)?total)$/u;

/**
 * Only a balance or a total: its label is certain and it prints no value
 * but its own. On a line with its own date, "Total" alone may be a shop.
 */
function isCertainSummary(line: PdfLine): boolean {
  const label = normalizeLabel(
    withoutDates(wordsOf(line)).replace(/[/.,:-]+/gu, ' '),
  );
  const values = line.cells.filter(
    ({ text }) =>
      readMoney(text) !== null ||
      (/^[-+\d.,R$\s]*\d[-+\d.,\s]*$/u.test(text) && !isDate(text)),
  );
  return (
    certainSummary.test(label) &&
    values.length <= 1 &&
    !(bareSummary.test(label) && line.cells.some(({ text }) => isDate(text)))
  );
}

/** The box of an account's totals, such as "Entradas 10,00 Saídas 5,00". */
const isTotalsBox = (line: PdfLine): boolean =>
  /^[^\p{L}]*$/u.test(
    wordsOf(line).replace(
      /\b(?:total d(?:e|as|os) )?(?:entradas|saidas|creditos|debitos|saldo(?: (?:anterior|inicial|final|atual))?)\b/gu,
      ' ',
    ),
  );

const isTextWithMoney = (line: PdfLine): boolean =>
  hasMoney(line) && !isTotalsBox(line);

/** Where, on each page, the lines that became no row are. Never the text. */
class LeftOutLines {
  private readonly pagesByNumber = new Map<
    number,
    { summary: Set<number>; unmatched: Set<number> }
  >();
  private readonly positions = new Map<string, number>();

  /** `pages`: every printed line, to number them from the top. */
  public constructor(pages: readonly (readonly PdfLine[])[]) {
    for (const lines of pages) {
      lines.forEach((line, index) => {
        this.positions.set(keyOf(line), index + 1);
      });
    }
  }

  /**
   * `movesMoney`: its value is in a movement column although the table has
   * one for balances.
   */
  public add(line: PdfLine, mayBeMovement: boolean, movesMoney = false): void {
    if (!movesMoney && isCertainSummary(line)) return;
    const isSummary =
      summaryLabel.test(wordsOf(line)) &&
      line.cells.some(({ text }) => endsInNumber(text));
    const position = this.positions.get(keyOf(line));
    if ((!isSummary && !mayBeMovement) || position === undefined) return;
    const found = this.pagesByNumber.get(line.page) ?? {
      summary: new Set(),
      unmatched: new Set(),
    };
    (isSummary ? found.summary : found.unmatched).add(position);
    this.pagesByNumber.set(line.page, found);
  }

  public pages(): PdfLeftOutLines[] {
    const sorted = (lines: ReadonlySet<number>): number[] =>
      [...lines].sort((one, other) => one - other);
    return [...this.pagesByNumber]
      .sort(([one], [other]) => one - other)
      .map(([page, { summary, unmatched }]) => ({
        page,
        summary: sorted(summary),
        unmatched: sorted(unmatched),
      }));
  }
}

/** Halves of a line, one per table side by side, share its key. */
function keyOf(line: PdfLine): string {
  return `${String(line.page)}:${String(line.y)}`;
}

function positionOf(points: number): number {
  return Math.min(Math.max(0, Math.round(points)), MAX_POSITION) || 0;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((first, second) => first - second);
  return sorted[Math.floor(sorted.length / 2)] ?? 10;
}

function lowerConfidence(
  movement: Movement,
  level: ImportExtractionConfidence,
): void {
  if (movement.confidence !== 'low') movement.confidence = level;
}

function assignCells(line: PdfLine, table: PdfTable): ReadLine {
  const { columns } = table;
  const numeric = (['amount', 'debit', 'credit', 'balance'] as const).flatMap(
    (key) => {
      const span = columns[key];
      return span === undefined ? [] : [{ key, span }];
    },
  );
  const columnOf = (cell: PdfCell): (typeof numeric)[number]['key'] | null => {
    const [nearest] = numeric
      .map(({ key, span }) => ({
        distance: Math.max(span.left - cell.right, cell.left - span.right, 0),
        // Values are right-aligned; long ones may touch two columns.
        edge: Math.abs(span.right - cell.right),
        key,
      }))
      .filter(({ distance }) => distance <= COLUMN_REACH)
      .sort(
        (one, other) => one.distance - other.distance || one.edge - other.edge,
      );
    return nearest?.key ?? null;
  };
  const overlaps = (cell: PdfCell, key: PdfColumnKey): boolean => {
    const span = columns[key];
    return (
      span !== undefined &&
      cell.left <= span.right + 15 &&
      cell.right >= span.left - 15
    );
  };

  let date: PrintedDate | null = null;
  let balance: PrintedMoney | null = null;
  let externalId: string | null = null;
  let unreadValue = false;
  const values: ColumnValue[] = [];
  const texts: PdfCell[] = [];
  line.cells.forEach((cell, index) => {
    const money = readMoney(cell.text);
    const key = money === null ? null : columnOf(cell);
    if (money !== null && key !== null) {
      if (key === 'balance') balance ??= money;
      else values.push({ key, money });
      return;
    }
    const leading = index === 0 ? readLeadingDate(cell.text) : null;
    if (
      leading?.rest === '' &&
      (columns.date === undefined || overlaps(cell, 'date'))
    ) {
      date = leading.date;
      return;
    }
    if (
      externalId === null &&
      overlaps(cell, 'externalId') &&
      /^[\w./-]{4,200}$/u.test(cell.text)
    ) {
      externalId = cell.text;
      return;
    }
    if (
      /^[-+\d.,R$\s]*\d[-+\d.,\s]*$/u.test(cell.text) &&
      (['amount', 'debit', 'credit'] as const).some((value) =>
        overlaps(cell, value),
      )
    ) {
      unreadValue = true;
      return;
    }
    texts.push(cell);
  });
  return {
    balance,
    date,
    externalId,
    left: line.cells[0]?.left ?? 0,
    strayMoney: texts.some(({ text }) => readMoney(text) !== null),
    texts,
    unreadValue,
    values,
    y: line.y,
  };
}

/** The tables of the document, page by page; columns carry over pages. */
function blocksOf(pages: readonly (readonly PdfLine[])[]): Readonly<{
  blocks: Block[];
  /** Lines above the first header and headers that carry a value. */
  outside: PdfLine[];
  recognized: boolean;
}> {
  const blocks: Block[] = [];
  const outside: PdfLine[] = [];
  const hasHeader = pages.some((lines) =>
    lines.some((line) => readHeader(line) !== null),
  );
  const inferred = hasHeader ? null : inferTable(pages.flat());
  let tables: readonly PdfTable[] = inferred === null ? [] : [inferred];
  for (const lines of pages) {
    let pending: PdfLine[] = [];
    let heading: PrintedDate | null = null;
    let belowHeader = false;
    const flush = (): void => {
      if (tables.length === 0) outside.push(...pending);
      for (const table of tables) {
        const inside = pending.flatMap((line) => {
          const cells = line.cells.filter(
            (cell) => cell.left >= table.left && cell.left < table.right,
          );
          return cells.length === 0 ? [] : [{ ...line, cells }];
        });
        const [first] = inside;
        if (first !== undefined) {
          blocks.push({
            belowHeader,
            heading,
            lines: inside,
            page: first.page,
            table,
          });
        }
      }
      pending = [];
    };
    for (const line of lines) {
      const header = readHeader(line);
      if (header === null) {
        pending.push(line);
        continue;
      }
      flush();
      if (hasMoney(line)) outside.push(line);
      tables = header.tables;
      heading = header.heading;
      belowHeader = true;
    }
    flush();
  }
  return { blocks, outside, recognized: tables.length > 0 };
}

/**
 * Reads any statement printed as a table, or as dated lines ending in
 * money, from positions alone. No institution is special here (US-079).
 */
class GenericReader {
  private readonly steps: Step[] = [];
  private currentDate: PrintedDate | null = null;
  /** Descriptions are centered on the date instead of starting beside it. */
  private centered: boolean | null = null;
  /** The movement at the bottom of the previous page, still open. */
  private open: Movement | null = null;

  public constructor(
    private readonly periods: readonly PrintedPeriod[],
    private readonly currencies: ReadonlySet<string>,
    private readonly leftOut: LeftOutLines,
  ) {}

  public readBlock(block: Block): void {
    const pitch = median(block.lines.map((line) => line.height)) * 1.2;
    const lines = block.lines.map((line) => assignCells(line, block.table));
    if (block.heading !== null) this.currentDate = block.heading;
    const { entries, loose, used } = this.entriesOf(block, lines, pitch);
    for (const line of this.attachTexts(block, entries, loose, pitch)) {
      used.add(line);
    }
    this.countLeftOut(block, lines, entries, used, pitch);
    for (const entry of entries) this.dateEntry(entry, pitch);
    const last = entries.at(-1);
    this.open = last?.kind === 'movement' ? last.movement : null;
  }

  /**
   * Lines no table holds: nothing in them became a row. Below a day, a text
   * with money may be one of its movements; a period is not a day.
   */
  public leaveOut(lines: readonly PdfLine[]): void {
    let belowDay = false;
    for (const line of lines) {
      const text = lineText(line);
      this.leftOut.add(
        line,
        hasDateAndNumber(text) || (belowDay && isTextWithMoney(line)),
      );
      belowDay ||=
        readLeadingDate(text) !== null && readPeriods(text).length === 0;
    }
  }

  public leftOutLines(): PdfLeftOutLines[] {
    return this.leftOut.pages();
  }

  public rows(): PdfStatementRow[] {
    const steps = this.steps;
    const inputs = steps.map(({ balance, movement }): BalanceStep => ({
      balance,
      moved: movement === null ? null : (single(movement)?.money ?? null),
      sign: movement === null ? null : printedSign(single(movement)),
    }));
    const proof = proveByBalance(inputs, this.readingOrder());
    const minusIsUnclear = this.minusIsUnclear(proof.signs);
    return steps.flatMap(({ movement }, index) =>
      movement === null
        ? []
        : [
            this.rowOf(
              movement,
              proof.signs.get(index) ?? null,
              proof.contradicted.has(index) ||
                (movement.inferredBalance && proof.signs.size === 0),
              minusIsUnclear,
            ),
          ],
    );
  }

  /**
   * A minus beside values without any sign may mean money out (an account)
   * or a payment and a refund (a card invoice). Only a printed plus or a
   * proven balance settles it.
   */
  private minusIsUnclear(
    proven: ReadonlyMap<number, 'plus' | 'minus'>,
  ): boolean {
    if (proven.size > 0) return false;
    const values = this.steps.flatMap(({ movement }) =>
      movement === null ? [] : (single(movement) ?? []),
    );
    return (
      values.some((value) => printedSign(value) === null) &&
      !values.some((value) => printedSign(value) === 'plus')
    );
  }

  /** An opening balance line or the first and last dates tell the order. */
  private readingOrder(): ReadingOrder {
    const opening = this.steps.findIndex(({ movement }) => movement === null);
    if (opening === 0) return 'oldest-first';
    if (opening > 0 && opening === this.steps.length - 1) {
      return 'newest-first';
    }
    const dates = this.steps.flatMap(({ movement }) => {
      if (movement?.date == null) return [];
      return resolveDate(movement.date, this.periods)?.iso ?? [];
    });
    const first = dates[0] ?? '';
    const last = dates.at(-1) ?? '';
    if (first === last) return null;
    return first < last ? 'oldest-first' : 'newest-first';
  }

  /**
   * Compares what is printed with what was read, so that no line that may
   * be a movement disappears without a notice: one with a date and a
   * number, or one with a text and money in the table. The table starts at
   * its header, or at the first date without one, and goes on while lines
   * follow each other closely.
   */
  private countLeftOut(
    block: Block,
    lines: readonly ReadLine[],
    entries: readonly Entry[],
    used: ReadonlySet<ReadLine>,
    pitch: number,
  ): void {
    const heights = entries.flatMap((entry) =>
      entry.kind === 'movement' ? [entry.y] : [],
    );
    // Without movements, a table carried over from another page may be over.
    const carried = !block.belowHeader && !block.table.inferred;
    const dates = lines.flatMap((line) => (line.date === null ? [] : line.y));
    const top = block.table.inferred
      ? Math.min(...heights, ...dates)
      : carried && heights.length === 0
        ? Number.POSITIVE_INFINITY
        : (lines[0]?.y ?? 0);
    let bottom = Math.max(top, ...heights) + pitch * 6;
    lines.forEach((line, index) => {
      const source = block.lines[index];
      if (source === undefined || used.has(line)) return;
      const inTable =
        line.y >= top && line.y <= bottom && isTextWithMoney(source);
      if (inTable) bottom = Math.max(bottom, line.y + pitch * 6);
      this.leftOut.add(
        source,
        inTable || hasDateAndNumber(lineText(source)),
        block.table.columns.balance !== undefined &&
          (line.values.length > 0 || line.unreadValue),
      );
    });
  }

  /** Finds the movements and pairs values printed off their line. */
  private entriesOf(
    block: Block,
    lines: readonly ReadLine[],
    pitch: number,
  ): { entries: Entry[]; loose: ReadLine[]; used: Set<ReadLine> } {
    const entries: Entry[] = [];
    const loose: ReadLine[] = [];
    const floating: ReadLine[] = [];
    const dated: Movement[] = [];
    const sources = new Map<Movement, ReadLine>();
    const { columns, currency, inferred } = block.table;
    const movementOf = (line: ReadLine): Movement => ({
      balance: line.balance,
      confidence: inferred ? 'medium' : 'high',
      continuations: 0,
      currency,
      date: line.date,
      externalId: line.externalId,
      inferredBalance: inferred && columns.balance !== undefined,
      issues: new Set(),
      lastY: line.y,
      left: line.left,
      page: block.page,
      texts: line.texts.map((cell) => ({
        left: cell.left,
        text: cell.text,
        y: line.y,
      })),
      unreadValue: line.unreadValue,
      values: line.values,
      y: line.y,
    });
    const add = (line: ReadLine): Movement => {
      const movement = movementOf(line);
      sources.set(movement, line);
      entries.push({
        dated: line.date !== null,
        kind: 'movement',
        movement,
        y: line.y,
      });
      return movement;
    };

    lines.forEach((line, index) => {
      const label = normalizeLabel(
        line.texts.map(({ text }) => text).join(' '),
      );
      const source = block.lines[index];
      if (summaryLabel.test(label)) {
        if (line.date !== null) {
          entries.push({ date: line.date, kind: 'heading', y: line.y });
        }
        const balance = line.balance ?? line.values[0]?.money ?? null;
        if (openingLabel.test(label) && balance !== null) {
          entries.push({ balance, kind: 'opening', y: line.y });
        }
        return;
      }
      if (
        line.date !== null &&
        line.values.length === 0 &&
        source !== undefined &&
        readPeriods(lineText(source)).length > 0
      ) {
        return;
      }
      const hasValue = line.values.length > 0 || line.unreadValue;
      if (line.date !== null) {
        if (hasValue || columns.date !== undefined) {
          const movement = add(line);
          if (!hasValue) dated.push(movement);
        } else if (
          !inferred ||
          (line.texts.length === 0 && line.balance === null)
        ) {
          entries.push({ date: line.date, kind: 'heading', y: line.y });
        } else dated.push(add(line));
      } else if (hasValue && line.texts.length > 0) {
        // Beside a dated line without a value, it is that line's value.
        const near = lines.some(
          (other) =>
            columns.date !== undefined &&
            other.date !== null &&
            other.values.length === 0 &&
            !other.unreadValue &&
            Math.abs(other.y - line.y) <= pitch * 0.8,
        );
        if (near) {
          floating.push(line);
          // Its value has a movement, so its text goes along.
          loose.push({ ...line, balance: null, strayMoney: false, values: [] });
        } else add(line);
      } else if (hasValue || line.balance !== null) floating.push(line);
      else if (line.texts.length > 0) loose.push(line);
    });

    const unpaired = pairFloating(floating, dated, pitch);
    for (const line of unpaired) if (line.values.length > 0) add(line);
    if (inferred) {
      // The only value is in the last column, which was taken for a balance
      // without a header to say so: it may be the credits column.
      for (const movement of dated) {
        if (movement.values.length === 0 && movement.balance !== null) {
          movement.issues.add('ambiguous_amount');
        }
      }
    }
    const isText = (movement: Movement): boolean =>
      inferred &&
      dated.includes(movement) &&
      movement.values.length === 0 &&
      !movement.unreadValue &&
      movement.issues.size === 0 &&
      !endsInNumber(movement.texts.at(-1)?.text ?? '');
    const ordered = entries
      .filter((entry) => entry.kind !== 'movement' || !isText(entry.movement))
      .sort((first, second) => first.y - second.y);
    const kept = ordered.map((entry, index): Entry => {
      // A date alone in its column heads the undated lines below it.
      const following = ordered[index + 1];
      if (
        following?.kind !== 'movement' ||
        following.dated ||
        entry.kind !== 'movement' ||
        entry.movement.date === null ||
        entry.movement.values.length > 0 ||
        entry.movement.unreadValue ||
        entry.movement.issues.size > 0 ||
        entry.movement.texts.length > 0 ||
        entry.movement.externalId !== null
      ) {
        return entry;
      }
      return { date: entry.movement.date, kind: 'heading', y: entry.y };
    });
    const used = new Set(
      floating.filter(
        (line) => !unpaired.includes(line) || line.values.length > 0,
      ),
    );
    for (const entry of kept) {
      const source =
        entry.kind === 'movement' ? sources.get(entry.movement) : undefined;
      if (source !== undefined) used.add(source);
    }
    return { entries: kept, loose, used };
  }

  /**
   * Gives each line of text without values to the movement it wraps, and
   * returns the lines that found one. A line with money that no column took
   * may be a movement of its own: it wraps nothing and leaves the movement
   * beside it in doubt.
   */
  private attachTexts(
    block: Block,
    entries: readonly Entry[],
    looseLines: readonly ReadLine[],
    pitch: number,
  ): ReadLine[] {
    const attached: ReadLine[] = [];
    const loose = looseLines.filter((line) => !line.strayMoney);
    const movements = entries.flatMap((entry) =>
      entry.kind === 'movement' ? [entry.movement] : [],
    );
    const lefts = movements.flatMap((movement) =>
      movement.texts.map((text) => text.left),
    );
    const { amount, credit, debit, description } = block.table.columns;
    const left = Math.min(
      ...lefts,
      description?.left ?? Number.POSITIVE_INFINITY,
    );
    const valueEdge = Math.min(
      ...[amount, credit, debit].flatMap((span) =>
        span === undefined ? [] : [span.left],
      ),
    );
    const inColumn = (line: ReadLine): boolean => {
      const start = line.texts[0]?.left ?? 0;
      return start >= left - 4 && start < valueEdge;
    };
    for (const line of looseLines) {
      if (!line.strayMoney) continue;
      const beside = movements.filter(
        (movement) =>
          Math.min(
            Math.abs(movement.y - line.y),
            Math.abs(movement.lastY - line.y),
          ) <=
          pitch * 2.5,
      );
      for (const movement of beside) lowerConfidence(movement, 'low');
      if (
        movements.every((movement) => movement.y > line.y) &&
        this.open !== null &&
        this.open.page !== block.page
      ) {
        lowerConfidence(this.open, 'low');
      }
    }
    const first = movements[0];
    if (this.centered === null && first !== undefined && block.belowHeader) {
      this.centered = loose.some(
        (line) =>
          line.y < first.y && first.y - line.y <= pitch * 2.5 && inColumn(line),
      );
    }
    let expected = block.lines[0]?.y ?? 0;
    for (const line of loose) {
      if (!inColumn(line)) continue;
      if (this.centered === true) {
        const [nearest, next] = movements
          .map((movement) => ({
            distance: Math.abs(movement.y - line.y),
            movement,
          }))
          .sort((one, other) => one.distance - other.distance);
        if (nearest === undefined || nearest.distance > pitch * 2.5) continue;
        if (
          next !== undefined &&
          next.distance - nearest.distance < pitch * 0.25
        ) {
          lowerConfidence(nearest.movement, 'low');
        }
        attach(nearest.movement, line);
        attached.push(line);
        continue;
      }
      const above = movements.filter((movement) => movement.y <= line.y).at(-1);
      if (above !== undefined) {
        const blocked = entries.some(
          (entry) =>
            entry.kind !== 'movement' && entry.y > above.y && entry.y <= line.y,
        );
        if (
          !blocked &&
          line.y - above.lastY <= pitch * 1.6 &&
          above.continuations < MAX_CONTINUATIONS
        ) {
          attach(above, line);
          attached.push(line);
        }
      } else if (
        this.open !== null &&
        this.open.page !== block.page &&
        line.y - expected <= pitch * 1.6
      ) {
        // The description went on after the page break.
        this.open.texts.push(
          ...line.texts.map((cell) => ({
            left: cell.left,
            text: cell.text,
            y: line.y + 100_000,
          })),
        );
        lowerConfidence(this.open, 'low');
        expected = line.y;
        attached.push(line);
      }
    }
    return attached;
  }

  private dateEntry(entry: Entry, pitch: number): void {
    if (entry.kind === 'heading') {
      this.currentDate = entry.date;
      return;
    }
    if (entry.kind === 'opening') {
      this.steps.push({ balance: entry.balance, movement: null });
      return;
    }
    const { movement } = entry;
    this.steps.push({ balance: movement.balance, movement });
    if (movement.date !== null) {
      this.currentDate = movement.date;
      return;
    }
    // A blank date repeats the day above, but only for a complete line that
    // follows the table; anything else asks the holder.
    const previous = this.steps.at(-2)?.movement;
    const detached =
      previous?.page === movement.page &&
      movement.y - previous.lastY > pitch * 6;
    if (movement.texts.length > 0 && !detached) {
      movement.date = this.currentDate;
      lowerConfidence(movement, 'medium');
    }
  }

  private rowOf(
    movement: Movement,
    provenSign: 'plus' | 'minus' | null,
    contradicted: boolean,
    minusIsUnclear: boolean,
  ): PdfStatementRow {
    const { issues } = movement;
    if (contradicted) lowerConfidence(movement, 'low');

    let date: string | null = null;
    if (movement.date !== null) {
      const resolved = resolveDate(movement.date, this.periods);
      if (resolved === null) issues.add('ambiguous_date');
      else {
        date = resolved.iso;
        if (resolved.derived) lowerConfidence(movement, 'medium');
      }
    }

    const present = presentValues(movement);
    const [value] = present;
    if (present.length > 1) {
      issues.add(
        new Set(present.map(({ key }) => key)).size > 1
          ? 'conflicting_amount'
          : 'ambiguous_amount',
      );
    } else if (value === undefined && movement.unreadValue) {
      issues.add('invalid_amount');
    }

    let amount: string | null = null;
    if (value !== undefined && present.length === 1) {
      const printed = printedSign(value);
      // A sign that denies its own column is never settled by either.
      if (
        (value.key === 'credit' && value.money.sign === 'minus') ||
        (value.key === 'debit' && value.money.sign === 'plus')
      ) {
        issues.add('conflicting_kind');
      }
      const sign = printed ?? provenSign;
      if (
        sign === null ||
        (minusIsUnclear && value.key === 'amount' && printed === 'minus')
      ) {
        issues.add('ambiguous_sign');
      }
      amount = `${sign === 'minus' ? '-' : ''}${value.money.digits}`;
      if (contradicted && movement.inferredBalance)
        issues.add('ambiguous_amount');
      this.checkCurrency(value.money, movement);
    }
    const currency =
      value === undefined ? null : this.currencyOf(value.money, movement);
    if (issues.size > 0) lowerConfidence(movement, 'low');
    return {
      amount,
      currency: currency === UNKNOWN_CURRENCY ? null : currency,
      date,
      description: descriptionOf(movement),
      externalId: movement.externalId,
      extraction: {
        confidence: movement.confidence,
        page: movement.page,
        x: positionOf(movement.left),
        y: positionOf(movement.y),
      },
      ...(issues.size === 0 ? {} : { issues: [...issues] }),
    };
  }

  /** The mark beside the value, its header, or the only one in the file. */
  private currencyOf(money: PrintedMoney, movement: Movement): string | null {
    const [only] = this.currencies;
    return (
      money.currency ??
      movement.currency ??
      (this.currencies.size === 1 ? (only ?? null) : null)
    );
  }

  private checkCurrency(money: PrintedMoney, movement: Movement): void {
    const currency = this.currencyOf(money, movement);
    if (currency === null || currency === UNKNOWN_CURRENCY) {
      movement.issues.add('ambiguous_currency');
    }
  }
}

/** `0,00` in the other column of a debit and credit pair is empty. */
function presentValues(movement: Movement): readonly ColumnValue[] {
  return movement.values.length > 1
    ? movement.values.filter(({ money }) => /[1-9]/u.test(money.digits))
    : movement.values;
}

function single(movement: Movement): ColumnValue | undefined {
  const present = presentValues(movement);
  return present.length === 1 ? present[0] : undefined;
}

function printedSign(value: ColumnValue | undefined): 'plus' | 'minus' | null {
  if (value === undefined) return null;
  if (value.key === 'debit') return 'minus';
  if (value.key === 'credit') return 'plus';
  return value.money.sign;
}

function attach(movement: Movement, line: ReadLine): void {
  movement.texts.push(
    ...line.texts.map((cell) => ({
      left: cell.left,
      text: cell.text,
      y: line.y,
    })),
  );
  movement.externalId ??= line.externalId;
  movement.lastY = Math.max(movement.lastY, line.y);
  movement.continuations += 1;
}

function descriptionOf(movement: Movement): string | null {
  const text = [...movement.texts]
    .sort((one, other) => one.y - other.y || one.left - other.left)
    .map((part) => part.text)
    .join(' ');
  return text.length === 0 ? null : text;
}

/**
 * Pairs values printed off their line with the dated lines that lack one.
 * A pair must be mutual and clearly the nearest; otherwise the movement is
 * flagged and keeps no value. Returns the lines that belong to nobody.
 */
function pairFloating(
  floating: readonly ReadLine[],
  dated: readonly Movement[],
  pitch: number,
): ReadLine[] {
  const claims = new Map<Movement, ReadLine[]>();
  const unpaired: ReadLine[] = [];
  for (const line of floating) {
    const [nearest, next] = dated
      .map((movement) => ({
        distance: Math.abs(movement.y - line.y),
        movement,
      }))
      .filter(({ distance }) => distance <= pitch * 2.5)
      .sort((one, other) => one.distance - other.distance);
    if (nearest === undefined) {
      unpaired.push(line);
      continue;
    }
    if (next !== undefined && next.distance - nearest.distance < pitch * 0.4) {
      nearest.movement.issues.add('ambiguous_amount');
      next.movement.issues.add('ambiguous_amount');
      continue;
    }
    claims.set(nearest.movement, [
      ...(claims.get(nearest.movement) ?? []),
      line,
    ]);
  }
  for (const [movement, lines] of claims) {
    const values = lines.flatMap((line) => line.values);
    if (values.length > 1) {
      movement.issues.add('ambiguous_amount');
      continue;
    }
    if (movement.issues.size > 0) continue;
    movement.values = values;
    movement.unreadValue ||= lines.some((line) => line.unreadValue);
    movement.balance ??=
      lines.find((line) => line.balance !== null)?.balance ?? null;
    lowerConfidence(movement, 'medium');
  }
  return unpaired;
}

function readGeneric(document: PdfDocumentText): PdfLayoutReading {
  const pages = document.pages.map((page) => ({ lines: linesOf(page), page }));
  const all = pages.flatMap(({ lines }) => lines);
  const texts = all.map(lineText);
  const periods = texts.flatMap(readPeriods);
  const currencies = new Set(texts.flatMap(currenciesIn));
  if (texts.some((text) => /\bem reais\b/iu.test(text))) currencies.add('BRL');
  const { blocks, outside, recognized } = blocksOf(
    withoutFurniture(
      pages,
      (line) =>
        readHeader(line) !== null || hasMoney(line) || startsAsMovement(line),
    ),
  );
  const reader = new GenericReader(
    periods,
    currencies,
    new LeftOutLines(pages.map(({ lines }) => lines)),
  );
  for (const block of blocks) reader.readBlock(block);
  reader.leaveOut(outside);
  return { leftOut: reader.leftOutLines(), recognized, rows: reader.rows() };
}

export const genericPdfLayout: PdfLayoutProfile = {
  id: 'generic',
  matches: () => true,
  read: readGeneric,
};
