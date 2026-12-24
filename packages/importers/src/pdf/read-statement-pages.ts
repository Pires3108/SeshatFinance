import type { StatementParseResult } from '@seshat/application';
import type { ImportDocumentNotice } from '@seshat/domain';

import { genericPdfLayout } from './generic-pdf-layout.js';
import type { PdfDocumentText, PdfPageText } from './pdf-document.js';
import type {
  PdfLayoutProfile,
  PdfLeftOutLines,
} from './pdf-layout-profile.js';
import { PDF_RELEVANT_IMAGE_SHARE } from './pdf-limits.js';

/** US-079: institution profiles go here, before the generic one. */
export const pdfLayoutProfiles: readonly PdfLayoutProfile[] = [
  genericPdfLayout,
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

/** Text and positions into raw rows, through the first matching profile. */
export function readStatementPages(
  document: PdfDocumentText,
  maxRows: number,
  profiles: readonly PdfLayoutProfile[] = pdfLayoutProfiles,
): StatementParseResult {
  const profile = profiles.find((candidate) => candidate.matches(document));
  const reading = profile?.read(document);
  if (reading === undefined || reading.rows.length === 0) {
    // The movements may be on the page that failed.
    if (document.pages.some((page) => page.unreadable)) {
      return { ok: false, reason: 'unreadable_content' };
    }
    return {
      ok: false,
      reason: reading?.recognized === true ? 'no_rows' : 'unrecognized_layout',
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
