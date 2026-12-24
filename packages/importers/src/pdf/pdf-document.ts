/**
 * Text of a digital PDF with its position, as read by the PDF library.
 * Coordinates are points from the top-left corner of the page as shown
 * (page rotation applied); `y` is the text baseline.
 */
export type PdfTextItem = Readonly<{
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}>;

export type PdfPageText = Readonly<{
  /** 1-based page number. */
  number: number;
  width: number;
  height: number;
  items: readonly PdfTextItem[];
  /** Share of the page area covered by images, from 0 to 1. */
  imageShare: number;
  /** Text drawn at an angle, which the reader leaves out. */
  slantedText: boolean;
  /** The page could not be read; its items are then empty. */
  unreadable: boolean;
}>;

export type PdfDocumentText = Readonly<{ pages: readonly PdfPageText[] }>;
