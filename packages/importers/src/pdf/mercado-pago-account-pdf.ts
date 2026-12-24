import {
  foundEvidence,
  mismatchedAt,
} from '../bank-templates/bank-template.js';
import { normalizeLabel } from '../table/column-mapping.js';
import {
  moneyColumns,
  readBalancedTable,
  type BalancedPage,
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
import { hasMoney, LeftOutLines, mayBeMovement } from './pdf-left-out-lines.js';
import { lineText, type PdfCell, type PdfLine } from './pdf-lines.js';
import { groupTexts, pairByPosition, type PlacedText } from './pdf-pairing.js';
import {
  readLeadingDate,
  readMoney,
  readPeriods,
  type PrintedDate,
} from './pdf-values.js';

const titles = {
  amount: 'valor',
  balance: 'saldo',
  date: 'data',
  description: 'descricao',
  id: 'id da operacao',
} as const;
type Titles = Readonly<Record<keyof typeof titles, PdfCell>>;

function columnTitles(line: PdfLine): Titles | null {
  const found: Partial<Record<keyof typeof titles, PdfCell>> = {};
  for (const key of Object.keys(titles) as (keyof typeof titles)[]) {
    const cell = line.cells.find(
      ({ text }) => normalizeLabel(text) === titles[key],
    );
    if (cell === undefined) return null;
    found[key] = cell;
  }
  return found as Titles;
}

function titlesOf(pages: PrintedPages): Titles | null {
  for (const { lines } of pages) {
    for (const line of lines) {
      const found = columnTitles(line);
      if (found !== null) return found;
    }
  }
  return null;
}

const totalLabels = {
  'saldo final': 'closing',
  'saldo inicial': 'opening',
  entradas: 'income',
  saidas: 'expense',
} as const;
type Totals = Partial<
  Record<(typeof totalLabels)[keyof typeof totalLabels], bigint>
>;

/** The box above the table: each label right before its value. */
function readTotals(line: PdfLine, totals: Totals): boolean {
  let found = false;
  line.cells.forEach((cell, index) => {
    const label = normalizeLabel(cell.text).replace(/ ?:$/u, '');
    const next = line.cells[index + 1];
    const money = next === undefined ? null : readMoney(next.text);
    if (money === null || !Object.hasOwn(totalLabels, label)) return;
    totals[totalLabels[label as keyof typeof totalLabels]] ??=
      signedHundredths(money);
    found = true;
  });
  return found;
}

const isEnd = (line: PdfLine): boolean =>
  /^data de geracao\b/u.test(normalizeLabel(lineText(line)));
const pageHeader = /^(?:extrato de conta|cpf\/cnpj|periodo)\b/u;

type Row = Readonly<{ y: number; left: number; date: PrintedDate }>;
type Identifier = Readonly<{ y: number; text: string }>;

/**
 * Mercado Pago, account (PDF): one row per date, with the operation, its
 * signed value and the balance after it. Descriptions wrap around the date.
 */
export const mercadoPagoAccountPdf: PdfBankTemplate = {
  detect(pages) {
    const texts = pages.flatMap(({ lines }) =>
      lines.map((line) => normalizeLabel(lineText(line))),
    );
    const named = texts.some((text) => /^mercado pago\b.*\bcnpj\b/u.test(text));
    if (!named) return null;
    const title = texts.includes('extrato de conta');
    const columns = titlesOf(pages) !== null;
    const totals: Totals = {};
    for (const { lines } of pages) {
      for (const line of lines) readTotals(line, totals);
    }
    const fields = Object.keys(totals).length === 4;
    return {
      confidence: 'high',
      evidence: foundEvidence({
        column_titles: columns,
        document_title: title,
        header_fields: fields,
        institution_name: true,
      }),
      known: title && columns && fields,
      template: 'mercado-pago-account',
      version: 1,
    };
  },

  read(pages) {
    const header = titlesOf(pages);
    if (header === null) return null;
    const height = lineHeight(pages);
    const leftOut = new LeftOutLines(pages.map(({ lines }) => lines));
    const totals: Totals = {};
    const values: PlacedMoney[] = [];
    let started = false;
    let ended = false;
    const balancedPages = pages.map((page): BalancedPage => {
      const rows: Row[] = [];
      const ids: Identifier[] = [];
      const texts: PlacedText[] = [];
      const pageValues: PlacedMoney[] = [];
      for (const line of page.lines) {
        if (columnTitles(line) !== null) {
          started = true;
          // Every page may print the end of the statement before its foot.
          ended = false;
          // Whatever was above the titles of a later page is its header.
          if (rows.length === 0 && pageValues.length === 0) texts.length = 0;
          continue;
        }
        ended ||= isEnd(line);
        if (!started) {
          if (!readTotals(line, totals)) leftOut.add(line, mayBeMovement(line));
          continue;
        }
        if (ended) {
          // The next page may repeat the box of totals.
          if (!readTotals(line, {})) leftOut.add(line, mayBeMovement(line));
          continue;
        }
        if (
          pageHeader.test(normalizeLabel(lineText(line))) &&
          !hasMoney(line)
        ) {
          continue;
        }
        const words: string[] = [];
        for (const cell of line.cells) {
          const money = placedMoney(cell, line);
          const date = readLeadingDate(cell.text);
          if (money !== null) pageValues.push(money);
          else if (
            date?.rest === '' &&
            cell.left <= header.date.right + 15 &&
            words.length === 0
          ) {
            rows.push({ date: date.date, left: cell.left, y: line.y });
          } else if (
            /^\d{6,}$/u.test(cell.text) &&
            cell.right >= header.id.left - 15 &&
            cell.left <= header.id.right + 40
          ) {
            ids.push({ text: cell.text, y: line.y });
          } else {
            // Close columns may come out as one text.
            const glued =
              cell.right > header.id.left
                ? /^(.*\S)\s(\d{9,})$/u.exec(cell.text)
                : null;
            if (glued === null) words.push(cell.text);
            else {
              words.push(glued[1] ?? '');
              ids.push({ text: glued[2] ?? '', y: line.y });
            }
          }
        }
        if (words.length > 0) texts.push({ text: words.join(' '), y: line.y });
      }
      values.push(...pageValues);
      const identifiers = pairByPosition(rows, ids, height);
      const descriptions = groupTexts(rows, texts, height);
      return {
        anchors: rows.map((row, index) => ({
          ...row,
          datedByHeading: false,
          description: joinWrapped(
            (descriptions.texts[index] ?? []).map(({ text }) => text),
          ),
          doubtfulText: !descriptions.sure || identifiers.how === 'none',
          externalId: identifiers.values[index]?.text ?? null,
          group: page.number,
        })),
        number: page.number,
        values: pageValues,
      };
    });

    const columns = moneyColumns(values, {
      after: header.balance.right,
      movement: header.amount.right,
    });
    if (columns === null) return null;
    const { closing, expense, income, opening } = totals;
    const table = readBalancedTable({
      closings: new Map(),
      columns,
      finalBalance: closing ?? null,
      height,
      opening: opening ?? null,
      pages: balancedPages,
      periods: pages.flatMap(({ lines }) =>
        lines.flatMap((line) => readPeriods(lineText(line))),
      ),
    });
    const sum = (wanted: (value: bigint) => boolean): bigint =>
      table.amounts.reduce<bigint>(
        (total, value) =>
          value !== null && wanted(value) ? total + value : total,
        0n,
      );
    const adds =
      (income === undefined || sum((value) => value > 0n) === income) &&
      (expense === undefined ||
        sum((value) => value < 0n) === (expense > 0n ? -expense : expense));
    // An empty statement prints zeros; anything else was not read.
    if (table.rows.length === 0 && (values.length > 0 || !adds)) return null;
    for (const { line } of table.unused) leftOut.add(line, true, true);
    return {
      check:
        adds || table.check.result === 'mismatched'
          ? table.check
          : mismatchedAt([]),
      leftOut: leftOut.pages(),
      recognized: true,
      rows: table.rows,
    };
  },
};
