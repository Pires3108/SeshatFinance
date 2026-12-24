import type {
  ImportBankTemplateChoice,
  StatementParseResult,
} from '@seshat/application';
import type {
  ImportBankTemplateReading,
  ImportDocumentNotice,
} from '@seshat/domain';

import {
  appliedTemplate,
  unusedTemplate,
} from '../bank-templates/bank-template.js';
import { genericPdfLayout } from './generic-pdf-layout.js';
import { interAccountPdf } from './inter-account-pdf.js';
import { mercadoPagoAccountPdf } from './mercado-pago-account-pdf.js';
import { nubankAccountPdf } from './nubank-account-pdf.js';
import { printedPages, type PdfBankTemplate } from './pdf-bank-template.js';
import type { PdfDocumentText, PdfPageText } from './pdf-document.js';
import type {
  PdfLayoutReading,
  PdfLeftOutLines,
} from './pdf-layout-profile.js';
import { PDF_RELEVANT_IMAGE_SHARE } from './pdf-limits.js';

/** One per institution (US-079); a document is from one of them at most. */
const pdfBankTemplates: readonly PdfBankTemplate[] = [
  interAccountPdf,
  mercadoPagoAccountPdf,
  nubankAccountPdf,
];

type LeftOutByPage = ReadonlyMap<number, PdfLeftOutLines>;

/**
 * ADR-052: every page that was not read, has no recognized row, or has rows
 * beside a relevant image is reported before the confirmation, and so is
 * whatever was printed on it and became no row.
 */
function noticesFor(
  page: PdfPageText,
  pagesWithRows: ReadonlySet<number>,
  leftOut: LeftOutByPage,
): ImportDocumentNotice[] {
  if (page.unreadable) return [{ page: page.number, reason: 'unreadable' }];
  const notices: ImportDocumentNotice[] = [];
  const { number } = page;
  if (!pagesWithRows.has(number)) {
    notices.push({ page: number, reason: 'no_rows' });
  } else if (page.imageShare >= PDF_RELEVANT_IMAGE_SHARE) {
    notices.push({ page: number, reason: 'images' });
  }
  if (page.slantedText) notices.push({ page: number, reason: 'slanted_text' });
  const { summary = [], unmatched = [] } = leftOut.get(number) ?? {};
  if (summary.length > 0) {
    notices.push({ lines: summary, page: number, reason: 'summary_lines' });
  }
  if (unmatched.length > 0) {
    notices.push({ lines: unmatched, page: number, reason: 'unmatched_lines' });
  }
  return notices;
}

/**
 * The bank template of the document when there is exactly one, its layout is
 * the known one and the holder accepts it; the generic profile otherwise.
 */
function readLayout(
  document: PdfDocumentText,
  choice: ImportBankTemplateChoice,
): Readonly<{
  reading: PdfLayoutReading;
  bankTemplate?: ImportBankTemplateReading;
}> {
  const pages = printedPages(document);
  const found = pdfBankTemplates.flatMap((template) => {
    const detection = template.detect(pages);
    return detection === null ? [] : [{ detection, template }];
  });
  const [match] = found;
  if (match === undefined || found.length > 1) {
    return { reading: genericPdfLayout.read(document) };
  }
  const { detection, template } = match;
  if (detection.known && choice === 'auto') {
    const reading = template.read(pages);
    if (reading !== null) {
      return {
        bankTemplate: appliedTemplate(detection, reading.check),
        reading,
      };
    }
    return {
      bankTemplate: unusedTemplate({ ...detection, known: false }),
      reading: genericPdfLayout.read(document),
    };
  }
  return {
    bankTemplate: unusedTemplate(detection),
    reading: genericPdfLayout.read(document),
  };
}

/** Text and positions into raw rows (ADR-056, ADR-057). */
export function readStatementPages(
  document: PdfDocumentText,
  maxRows: number,
  choice: ImportBankTemplateChoice = 'auto',
): StatementParseResult {
  const { bankTemplate, reading } = readLayout(document, choice);
  const template = bankTemplate === undefined ? {} : { bankTemplate };
  if (reading.rows.length === 0) {
    // The movements may be on the page that failed.
    if (document.pages.some((page) => page.unreadable)) {
      return { ok: false, reason: 'unreadable_content', ...template };
    }
    return {
      ok: false,
      reason: reading.recognized ? 'no_rows' : 'unrecognized_layout',
      ...template,
    };
  }
  if (reading.rows.length > maxRows) {
    return { ok: false, reason: 'too_many_rows' };
  }
  const pagesWithRows = new Set(
    reading.rows.flatMap((row) => row.extraction?.page ?? []),
  );
  const leftOut: LeftOutByPage = new Map(
    reading.leftOut.map((lines) => [lines.page, lines]),
  );
  return {
    ...template,
    document: {
      notices: document.pages.flatMap((page) =>
        noticesFor(page, pagesWithRows, leftOut),
      ),
      pageCount: document.pages.length,
    },
    ok: true,
    rows: reading.rows.map((row, index) => ({ ...row, rowNumber: index + 1 })),
  };
}
