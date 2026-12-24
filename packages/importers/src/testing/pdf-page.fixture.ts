import type {
  PdfDocumentText,
  PdfPageText,
  PdfTextItem,
} from '../pdf/pdf-document.js';
import {
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type PdfTextFixture,
} from './pdf-builder.fixture.js';

/** Text with an average Helvetica width; `right` aligns its right edge. */
export type PrintedText = Omit<PdfTextFixture, 'x'> &
  Readonly<{ x?: number; right?: number }>;

const widthOf = (text: string, size: number): number =>
  text.length * size * 0.5;

export function itemOf(printed: PrintedText): PdfTextItem {
  const height = printed.size ?? 10;
  const width = widthOf(printed.text, height);
  return {
    height,
    text: printed.text,
    width,
    x: printed.x ?? (printed.right ?? 0) - width,
    y: printed.y,
  };
}

/** Pages of positioned text, as the PDF library would report them. */
export function documentOf(
  ...pages: readonly (readonly PrintedText[])[]
): PdfDocumentText {
  return {
    pages: pages.map(
      (texts, index): PdfPageText => ({
        height: PAGE_HEIGHT,
        imageShare: 0,
        items: texts.map(itemOf),
        number: index + 1,
        unreadable: false,
        width: PAGE_WIDTH,
      }),
    ),
  };
}
