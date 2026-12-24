/** Page ceiling of a stored reading; the reader has its own lower limit. */
const MAX_PAGES = 1000;

/**
 * Why a page needs a look before the confirmation (ADR-052):
 * `unreadable`: it could not be read; `no_rows`: no entry was recognized on
 * it; `images`: images cover a relevant part beside the recognized rows.
 */
export const importDocumentNoticeReasons = [
  'unreadable',
  'no_rows',
  'images',
] as const;
export type ImportDocumentNoticeReason =
  (typeof importDocumentNoticeReasons)[number];

export type ImportDocumentNotice = Readonly<{
  /** 1-based page number. */
  page: number;
  reason: ImportDocumentNoticeReason;
}>;

/** The pages of an imported document: numbers and codes, never content. */
export type ImportDocumentReading = Readonly<{
  pageCount: number;
  notices: readonly ImportDocumentNotice[];
}>;

/**
 * How surely a printed row was read. `high`: every value was printed on its
 * line; `medium`: something came from the layout (a day heading, a value off
 * its line); `low`: check it against the statement.
 */
export const importExtractionConfidences = ['high', 'medium', 'low'] as const;
export type ImportExtractionConfidence =
  (typeof importExtractionConfidences)[number];

/** Where a row was read: page and points from its top-left corner. */
export type StagedRowExtraction = Readonly<{
  page: number;
  x: number;
  y: number;
  confidence: ImportExtractionConfidence;
}>;

export function isImportExtractionConfidence(
  value: unknown,
): value is ImportExtractionConfidence {
  return importExtractionConfidences.some((level) => level === value);
}

function isPage(value: unknown, last: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= last
  );
}

/** The reading with only its known fields, or null when it is malformed. */
export function validImportDocument(
  value: unknown,
): ImportDocumentReading | null {
  if (typeof value !== 'object' || value === null) return null;
  const { notices, pageCount } = value as Partial<
    Record<keyof ImportDocumentReading, unknown>
  >;
  if (!isPage(pageCount, MAX_PAGES) || !Array.isArray(notices)) return null;
  const valid: ImportDocumentNotice[] = [];
  let previous = 0;
  for (const notice of notices as readonly unknown[]) {
    if (typeof notice !== 'object' || notice === null) return null;
    const { page, reason } = notice as Partial<
      Record<keyof ImportDocumentNotice, unknown>
    >;
    const known = importDocumentNoticeReasons.find((code) => code === reason);
    // One notice per page, in page order.
    if (!isPage(page, pageCount) || page <= previous || known === undefined) {
      return null;
    }
    previous = page;
    valid.push({ page, reason: known });
  }
  return { notices: valid, pageCount };
}
