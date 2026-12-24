import type { PdfPageText } from './pdf-document.js';
import { lineText, type PdfLine } from './pdf-lines.js';

const EDGE_SHARE = 0.15;

/** Page numbers and dates change between pages; the rest must repeat. */
function printKey(line: PdfLine): string {
  return `${String(Math.round(line.y / 3))}:${lineText(line).replace(/\d+/gu, '9')}`;
}

/**
 * Removes headers and footers: lines near the top or bottom edge repeated
 * at the same height of another page. Column titles and lines with values
 * are kept, so no movement is ever mistaken for a footer.
 */
export function withoutFurniture(
  pages: readonly Readonly<{ page: PdfPageText; lines: readonly PdfLine[] }>[],
  isKept: (line: PdfLine) => boolean,
): PdfLine[][] {
  const candidates = pages.map(({ lines, page }) =>
    lines.filter(
      (line) =>
        (line.y <= page.height * EDGE_SHARE ||
          line.y >= page.height * (1 - EDGE_SHARE)) &&
        !isKept(line),
    ),
  );
  const seen = new Map<string, number>();
  for (const lines of candidates) {
    for (const key of new Set(lines.map(printKey))) {
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  return pages.map(({ lines }, index) => {
    const repeated = new Set(
      candidates[index]?.filter((line) => (seen.get(printKey(line)) ?? 0) > 1),
    );
    return lines.filter((line) => !repeated.has(line));
  });
}
