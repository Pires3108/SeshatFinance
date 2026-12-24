import {
  AnnotationMode,
  getDocument,
  VerbosityLevel,
  type PDFPageProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';

import type {
  PdfDocumentText,
  PdfPageText,
  PdfTextItem,
} from './pdf-document.js';
import { imageShareOf } from './pdf-image-share.js';
import {
  damagedPages,
  InflatedSizeError,
  watchDecompression,
} from './pdf-stream-integrity.js';
import {
  PDF_MAX_CHARACTERS,
  PDF_MAX_IMAGE_PIXELS,
  PDF_MAX_ITEMS,
  PDF_MAX_ITEMS_PER_PAGE,
  PDF_MAX_PAGES,
} from './pdf-limits.js';

export type PdfExtractionFailure =
  | 'password_protected'
  | 'unreadable_content'
  | 'resource_limit_exceeded'
  | 'no_extractable_text';

export type PdfExtraction =
  | Readonly<{ ok: true; document: PdfDocumentText }>
  | Readonly<{ ok: false; reason: PdfExtractionFailure }>;

class PdfLimitError extends Error {}
class DamagedPageError extends Error {}

interface Budget {
  items: number;
  characters: number;
  sawText: boolean;
}

type LibraryTextItem = Readonly<{
  str: string;
  transform: readonly number[];
  width: number;
  height: number;
}>;

/** Text of one page, stopped as soon as a ceiling is passed. */
async function readItems(
  page: PDFPageProxy,
  budget: Budget,
): Promise<Readonly<{ items: PdfTextItem[]; slanted: boolean }>> {
  const viewport = page.getViewport({ scale: 1 });
  const items: PdfTextItem[] = [];
  let slanted = false;
  let pageItems = 0;
  const reader = (
    page.streamTextContent() as ReadableStream<
      Readonly<{ items: readonly unknown[] }>
    >
  ).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const raw of value.items) {
      const item = raw as LibraryTextItem;
      if (typeof item.str !== 'string') continue;
      pageItems += 1;
      budget.items += 1;
      budget.characters += item.str.length;
      if (
        pageItems > PDF_MAX_ITEMS_PER_PAGE ||
        budget.items > PDF_MAX_ITEMS ||
        budget.characters > PDF_MAX_CHARACTERS
      ) {
        throw new PdfLimitError();
      }
      if (item.str.trim().length === 0) continue;
      budget.sawText = true;
      const [a = 0, b = 0, , , e = 0, f = 0] = item.transform;
      const [x = 0, y = 0] = viewport.convertToViewportPoint(e, f) as number[];
      const [endX = 0, endY = 0] = viewport.convertToViewportPoint(
        e + a,
        f + b,
      ) as number[];
      // Text outside the page is not on the statement the holder sees.
      if (x < 0 || y < 0 || x > viewport.width || y > viewport.height) continue;
      // Text not written left to right (a vertical side note) is no row.
      if (endX - x <= 0 || Math.abs(endY - y) > (endX - x) * 0.1) {
        slanted = true;
        continue;
      }
      items.push({
        height: item.height > 0 ? item.height : Math.hypot(a, b),
        text: item.str,
        width: item.width,
        x,
        y,
      });
    }
  }
  return { items, slanted };
}

/** The one internal of the pinned library this reader depends on. */
interface OperatorChunks {
  _renderPageChunk: (
    chunk: Readonly<{ lastChunk?: boolean }>,
    state: unknown,
  ) => void;
}

/**
 * Images are never drawn. One the library refuses to read (too many pixels,
 * a broken stream) counts as covering the page: a warning, never silence.
 * The library then answers with the operations read so far, as if they were
 * all, so only the arrival of the last chunk shows that nothing is missing.
 * If a new version drops this method, every page is reported.
 */
async function readImageShare(page: PDFPageProxy): Promise<number> {
  const chunks = page as unknown as OperatorChunks;
  const receive = chunks._renderPageChunk.bind(page);
  const received = { all: false };
  chunks._renderPageChunk = (chunk, state): void => {
    received.all ||= chunk.lastChunk === true;
    receive(chunk, state);
  };
  try {
    const operators = await page.getOperatorList({
      annotationMode: AnnotationMode.DISABLE,
    });
    if (!received.all) return 1;
    return imageShareOf(
      operators,
      page.view as [number, number, number, number],
    );
  } catch {
    return 1;
  }
}

/**
 * Reads the text and positions of a PDF with pdfjs-dist. Runs only inside
 * the reading thread. Scripts, forms, annotations, attachments and links
 * are never read, no URL is ever fetched and no font reaches the system.
 */
export async function extractPdfText(
  bytes: Uint8Array,
): Promise<PdfExtraction> {
  let damage: ReturnType<typeof damagedPages>;
  try {
    damage = damagedPages(bytes);
  } catch (error) {
    if (!(error instanceof InflatedSizeError)) throw error;
    return { ok: false, reason: 'resource_limit_exceeded' };
  }
  const decompression = watchDecompression();
  const task = getDocument({
    data: bytes,
    disableFontFace: true,
    enableXfa: false,
    isImageDecoderSupported: false,
    isOffscreenCanvasSupported: false,
    maxImageSize: PDF_MAX_IMAGE_PIXELS,
    stopAtErrors: true,
    useSystemFonts: false,
    useWasm: false,
    useWorkerFetch: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    const document = await task.promise;
    if (document.numPages > PDF_MAX_PAGES) {
      return { ok: false, reason: 'resource_limit_exceeded' };
    }
    const budget: Budget = { characters: 0, items: 0, sawText: false };
    const pages: PdfPageText[] = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      pages.push(await readPage(number));
    }
    async function readPage(number: number): Promise<PdfPageText> {
      try {
        decompression.reset();
        const page = await document.getPage(number);
        const { items, slanted } = await readItems(page, budget);
        // The library hands over what came before the damage as if it were
        // the whole page.
        if (
          decompression.sawDamage() ||
          damage.everyPage ||
          damage.pages.has(page.ref?.num ?? -1)
        ) {
          throw new DamagedPageError();
        }
        // Without text the page is reported anyway; its scan is not decoded.
        const imageShare = items.length === 0 ? 0 : await readImageShare(page);
        const { height, width } = page.getViewport({ scale: 1 });
        page.cleanup();
        return {
          height,
          imageShare: decompression.sawDamage() ? 1 : imageShare,
          items,
          number,
          slantedText: slanted,
          unreadable: false,
          width,
        };
      } catch (error) {
        if (error instanceof PdfLimitError) throw error;
        return {
          height: 0,
          imageShare: 0,
          items: [],
          number,
          slantedText: false,
          unreadable: true,
          width: 0,
        };
      }
    }
    if (pages.every((page) => page.unreadable)) {
      return { ok: false, reason: 'unreadable_content' };
    }
    if (!budget.sawText) {
      // A page that failed may hold text, so the file is not a scan yet.
      return {
        ok: false,
        reason: pages.some((page) => page.unreadable)
          ? 'unreadable_content'
          : 'no_extractable_text',
      };
    }
    return { document: { pages }, ok: true };
  } catch (error) {
    if (error instanceof PdfLimitError) {
      return { ok: false, reason: 'resource_limit_exceeded' };
    }
    return {
      ok: false,
      reason:
        error instanceof Error && error.name === 'PasswordException'
          ? 'password_protected'
          : 'unreadable_content',
    };
  } finally {
    await task.destroy();
  }
}
