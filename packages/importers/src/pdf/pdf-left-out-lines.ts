import { normalizeLabel } from '../table/column-mapping.js';
import type { PdfLeftOutLines } from './pdf-layout-profile.js';
import { lineText, type PdfLine } from './pdf-lines.js';
import {
  endsInNumber,
  hasDateAndNumber,
  readLeadingDate,
  readMoney,
  withoutDates,
} from './pdf-values.js';

/** Balances and totals are printed among the movements but move nothing. */
export const summaryLabel =
  /^(?:saldo(?: (?:anterior|inicial|final|do|em|atual|disponivel|bloqueado|parcial|total|de|da|na|no)\b|[ :]*$)|(?:sub)?total(?: (?:de|do|da|das|dos|geral|no|na)\b|[ :]*$)|(?:opening|closing) balance\b)/u;

export const hasMoney = (line: PdfLine): boolean =>
  line.cells.some((cell) => readMoney(cell.text) !== null);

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

export const isTextWithMoney = (line: PdfLine): boolean =>
  hasMoney(line) && !isTotalsBox(line);

/** Where, on each page, the lines that became no row are. Never the text. */
export class LeftOutLines {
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

/** A line that may be a movement: dated with a number, or text with money. */
export const mayBeMovement = (line: PdfLine): boolean =>
  hasDateAndNumber(lineText(line)) || isTextWithMoney(line);
