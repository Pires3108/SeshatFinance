import type { PdfPageText, PdfTextItem } from './pdf-document.js';
import {
  isMoneyPrefix,
  plainText,
  readLeadingDate,
  readMoney,
  splitTrailingMoney,
} from './pdf-values.js';

/** Text printed as one piece: a column value or part of a description. */
export type PdfCell = Readonly<{ text: string; left: number; right: number }>;

/** Cells sharing a baseline, left to right. */
export type PdfLine = Readonly<{
  page: number;
  /** Baseline from the top of the page. */
  y: number;
  height: number;
  cells: readonly PdfCell[];
}>;

type Piece = PdfCell & Readonly<{ height: number }>;

/** Part of a cell, its position estimated from the character count. */
function sliceCell(cell: PdfCell, start: number, end: number): PdfCell {
  const width = (cell.right - cell.left) / Math.max(cell.text.length, 1);
  return {
    left: cell.left + width * start,
    right: cell.left + width * end,
    text: cell.text.slice(start, end),
  };
}

/** Cuts text drawn as one string where two or more spaces make a column. */
function piecesOf(item: PdfTextItem): Piece[] {
  const whole: PdfCell = {
    left: item.x,
    right: item.x + item.width,
    text: item.text,
  };
  return [...item.text.matchAll(/\S+(?:\s\S+)*/gu)].map((match) => ({
    ...sliceCell(whole, match.index, match.index + match[0].length),
    height: item.height,
  }));
}

/** Joins neighbours into cells; a gap wider than the text is a column. */
function cellsOf(pieces: readonly Piece[]): PdfCell[] {
  const cells: PdfCell[] = [];
  for (const piece of pieces) {
    const text = plainText(piece.text);
    if (text.length === 0) continue;
    const previous = cells.at(-1);
    const gap = previous === undefined ? 0 : piece.left - previous.right;
    const joined =
      previous !== undefined &&
      (isMoneyPrefix(previous.text)
        ? // `R$` may sit at the left edge of its column, far from the value.
          readMoney(text) !== null && gap <= piece.height * 8
        : gap <= piece.height &&
          (readMoney(text) === null && !isMoneyPrefix(text)
            ? readMoney(previous.text) === null ||
              /^[CD+-]$/u.test(text) ||
              gap <= piece.height * 0.05
            : gap <= piece.height * 0.05));
    if (!joined) {
      cells.push({ left: piece.left, right: piece.right, text });
      continue;
    }
    const space = gap > piece.height * 0.15 ? ' ' : '';
    cells[cells.length - 1] = {
      left: previous.left,
      right: Math.max(previous.right, piece.right),
      text: `${previous.text}${space}${text}`,
    };
  }
  return cells.flatMap(separateValues);
}

/** Splits a date before, and money after, text drawn in the same string. */
function separateValues(cell: PdfCell): PdfCell[] {
  if (readMoney(cell.text) !== null) return [cell];
  const values: PdfCell[] = [];
  let rest = cell;
  for (;;) {
    const split = splitTrailingMoney(rest.text);
    if (split === null) break;
    const cut = rest.text.length - split.money.length;
    values.unshift(sliceCell(rest, cut, rest.text.length));
    rest = sliceCell(rest, 0, split.text.length);
    if (readMoney(rest.text) !== null) break;
  }
  const date = readLeadingDate(rest.text);
  if (date !== null && date.rest.length > 0) {
    values.unshift(
      sliceCell(rest, 0, date.length),
      sliceCell(rest, rest.text.length - date.rest.length, rest.text.length),
    );
  } else values.unshift(rest);
  return values;
}

/** Some PDFs draw the same text twice, a hair apart, to look bold. */
function withoutOverprint(items: readonly PdfTextItem[]): PdfTextItem[] {
  const seen = new Map<string, PdfTextItem[]>();
  return items.filter((item) => {
    const same = seen.get(item.text) ?? [];
    if (
      same.some(
        (other) =>
          Math.abs(other.x - item.x) < 1 && Math.abs(other.y - item.y) < 1,
      )
    ) {
      return false;
    }
    // Only the latest few can overlap in practice; keeps this linear.
    seen.set(item.text, [...same.slice(-7), item]);
    return true;
  });
}

/** The lines of a page from top to bottom, whatever the drawing order. */
export function linesOf(page: PdfPageText): PdfLine[] {
  const sorted = withoutOverprint(page.items).sort(
    (first, second) => first.y - second.y || first.x - second.x,
  );
  const groups: { y: number; height: number; items: PdfTextItem[] }[] = [];
  for (const item of sorted) {
    const group = groups.at(-1);
    if (
      group !== undefined &&
      item.y - group.y <= Math.min(group.height, item.height) * 0.4
    ) {
      group.items.push(item);
    } else groups.push({ height: item.height, items: [item], y: item.y });
  }
  return groups.map((group) => ({
    cells: cellsOf(
      group.items.flatMap(piecesOf).sort((a, b) => a.left - b.left),
    ),
    height: group.height,
    page: page.number,
    y: group.y,
  }));
}

export function lineText(line: PdfLine): string {
  return line.cells.map((cell) => cell.text).join(' ');
}
