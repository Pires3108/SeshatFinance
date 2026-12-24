import type { StatementParseResult } from '@seshat/application';
import type { ImportDocumentNotice } from '@seshat/domain';

import { genericPdfLayout } from './generic-pdf-layout.js';
import type { PdfDocumentText, PdfPageText } from './pdf-document.js';
import type { PdfLayoutProfile } from './pdf-layout-profile.js';
import { PDF_RELEVANT_IMAGE_SHARE } from './pdf-limits.js';

/** US-079: institution profiles go here, before the generic one. */
export const pdfLayoutProfiles: readonly PdfLayoutProfile[] = [
  genericPdfLayout,
];

/**
 * ADR-052: every page that was not read, has no recognized row, or has rows
 * beside a relevant image is reported before the confirmation.
 */
function noticeFor(
  page: PdfPageText,
  pagesWithRows: ReadonlySet<number>,
): ImportDocumentNotice[] {
  if (page.unreadable) return [{ page: page.number, reason: 'unreadable' }];
  if (!pagesWithRows.has(page.number)) {
    return [{ page: page.number, reason: 'no_rows' }];
  }
  return page.imageShare >= PDF_RELEVANT_IMAGE_SHARE
    ? [{ page: page.number, reason: 'images' }]
    : [];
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
  return {
    document: {
      notices: document.pages.flatMap((page) => noticeFor(page, pagesWithRows)),
      pageCount: document.pages.length,
    },
    ok: true,
    rows: reading.rows.map((row, index) => ({ ...row, rowNumber: index + 1 })),
  };
}
