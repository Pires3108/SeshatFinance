import { foundEvidence } from '../bank-templates/bank-template.js';
import { normalizeLabel } from '../table/column-mapping.js';
import {
  moneyColumns,
  readBalancedTable,
  type BalancedAnchor,
  type BalancedPage,
  type ColumnEdges,
} from './pdf-balanced-table.js';
import {
  joinWrapped,
  lineHeight,
  placedMoney,
  signedHundredths,
  type PdfBankTemplate,
  type PlacedMoney,
  type PrintedPages,
} from './pdf-bank-template.js';
import { LeftOutLines, mayBeMovement } from './pdf-left-out-lines.js';
import { lineText, type PdfCell, type PdfLine } from './pdf-lines.js';
import {
  readLeadingDate,
  readMoney,
  readPeriods,
  type PrintedDate,
} from './pdf-values.js';

/** `Instituição: Banco Inter,` on a line of its own. */
const institution = /^\S+: banco inter,?$/u;
/** `Pix enviado: "Cp :00000000-Fulano"`: a type and its quoted details. */
const movement = /^\p{L}[\p{L}\s]*:\s?"/u;
const accountTotals =
  /^(?:saldo (?:total|disponivel|bloqueado)[ :]*|\(bloqueado \+ disponivel\)|\s)*$/u;
const MAX_WRAPPED_LINES = 4;

type DayHeading = Readonly<{
  date: PrintedDate;
  closing: bigint | null;
  /** Whatever else shares the line: titles, or values of the rows below. */
  rest: readonly PdfCell[];
}>;

/** `5 de Dezembro de 2026 Saldo do dia: R$ 10,00`. */
function dayHeading(line: PdfLine): DayHeading | null {
  const [first, label, value] = line.cells;
  const date = first === undefined ? null : readLeadingDate(first.text);
  if (
    date?.rest !== '' ||
    label === undefined ||
    !/^saldo do dia ?:?$/u.test(normalizeLabel(label.text))
  ) {
    return null;
  }
  const money = value === undefined ? null : readMoney(value.text);
  return {
    closing: money === null ? null : signedHundredths(money),
    date: date.date,
    rest: line.cells.slice(money === null ? 2 : 3),
  };
}

const titleOf = (cell: PdfCell): 'amount' | 'balance' | null => {
  const label = normalizeLabel(cell.text);
  if (label === 'valor') return 'amount';
  return label === 'saldo por transacao' ? 'balance' : null;
};

function columnTitles(pages: PrintedPages): ColumnEdges | null {
  for (const { lines } of pages) {
    for (const { cells } of lines) {
      const amount = cells.find((cell) => titleOf(cell) === 'amount');
      const balance = cells.find((cell) => titleOf(cell) === 'balance');
      if (amount !== undefined && balance !== undefined) {
        return { after: balance.right, movement: amount.right };
      }
    }
  }
  return null;
}

/**
 * Inter, checking account (PDF): a heading per day with its closing
 * balance, then one line per movement with its signed value and the balance
 * after it.
 */
export const interAccountPdf: PdfBankTemplate = {
  detect(pages) {
    const first = pages.find(({ unreadable }) => !unreadable)?.lines ?? [];
    const top = first.findIndex((line) => dayHeading(line) !== null);
    const named = (top < 0 ? first : first.slice(0, top)).some((line) =>
      institution.test(normalizeLabel(lineText(line))),
    );
    if (!named) return null;
    const headings = pages.some(({ lines }) =>
      lines.some((line) => dayHeading(line) !== null),
    );
    const titles = columnTitles(pages) !== null;
    return {
      confidence: 'high',
      evidence: foundEvidence({
        column_titles: titles,
        day_headings: headings,
        institution_name: true,
      }),
      known: headings && titles,
      template: 'inter-account',
      version: 1,
    };
  },

  read(pages) {
    const all = pages.flatMap(({ lines }) => lines);
    const leftOut = new LeftOutLines(pages.map(({ lines }) => lines));
    const closings = new Map<number, bigint>();
    const values: PlacedMoney[] = [];
    let started = false;
    let group = 0;
    let day: Readonly<{ date: PrintedDate; group: number }> | null = null;
    const balancedPages = pages.map((page): BalancedPage => {
      // The day in force at the end of a lost page is unknown.
      if (page.unreadable) day = null;
      const anchors: (BalancedAnchor & { texts: string[] })[] = [];
      const pageValues: PlacedMoney[] = [];
      let open: { anchor: { texts: string[] }; lines: number } | null = null;
      for (const line of page.lines) {
        const heading = dayHeading(line);
        if (heading !== null) {
          started = true;
          group += 1;
          day = { date: heading.date, group };
          if (heading.closing !== null) closings.set(group, heading.closing);
          open = null;
        }
        const cells = (heading?.rest ?? line.cells).filter(
          (cell) => titleOf(cell) === null,
        );
        if (!started) {
          const words = normalizeLabel(
            cells
              .filter(({ text }) => readMoney(text) === null)
              .map(({ text }) => text)
              .join(' '),
          );
          if (!accountTotals.test(words)) {
            leftOut.add(line, mayBeMovement(line));
          }
          continue;
        }
        const texts = cells.filter(({ text }) => readMoney(text) === null);
        pageValues.push(
          ...cells.flatMap((cell) => placedMoney(cell, line) ?? []),
        );
        const [start] = texts;
        if (start === undefined) continue;
        const text = texts.map((cell) => cell.text).join(' ');
        if (heading === null && movement.test(text)) {
          const anchor = {
            date: day?.date ?? null,
            datedByHeading: true,
            description: '',
            doubtfulText: false,
            externalId: null,
            group: day?.group ?? null,
            left: start.left,
            texts: [text],
            y: line.y,
          };
          anchors.push(anchor);
          open = text.endsWith('"') ? null : { anchor, lines: 1 };
        } else if (
          heading === null &&
          open !== null &&
          open.lines < MAX_WRAPPED_LINES
        ) {
          open.anchor.texts.push(text);
          open.lines += 1;
          if (text.endsWith('"')) open = null;
        } else leftOut.add(line, heading !== null || mayBeMovement(line));
      }
      values.push(...pageValues);
      return {
        anchors: anchors.map(({ texts, ...anchor }) => {
          const description = joinWrapped(texts);
          return {
            ...anchor,
            description,
            doubtfulText: !description.endsWith('"'),
          };
        }),
        number: page.number,
        values: pageValues,
      };
    });

    const columns = moneyColumns(values, columnTitles(pages));
    if (columns === null) return null;
    const table = readBalancedTable({
      closings,
      columns,
      finalBalance: null,
      height: lineHeight(pages),
      opening: null,
      pages: balancedPages,
      periods: all.flatMap((line) => readPeriods(lineText(line))),
    });
    if (table.rows.length === 0 && values.length > 0) return null;
    for (const { line } of table.unused) leftOut.add(line, true, true);
    return {
      check: table.check,
      leftOut: leftOut.pages(),
      recognized: true,
      rows: table.rows,
    };
  },
};
