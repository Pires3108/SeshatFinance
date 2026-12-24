/** Page ceiling of a stored reading; the reader has its own lower limit. */
const MAX_PAGES = 1000;
/** Ceiling of the printed lines of a page; none has as many. */
const MAX_PAGE_LINES = 20_000;

/**
 * Why a page needs a look before the confirmation (ADR-052):
 * `unreadable`: it could not be read; `no_rows`: no entry was recognized on
 * it; `images`: images cover a relevant part beside the recognized rows;
 * `slanted_text`: text drawn at an angle was left out; `summary_lines`:
 * lines labelled like a balance or a total, which may be movements, were
 * left out; `unmatched_lines`: other lines that look like movements became
 * no row. The last two say which lines of the page.
 */
export const importDocumentNoticeReasons = [
  'unreadable',
  'no_rows',
  'images',
  'slanted_text',
  'summary_lines',
  'unmatched_lines',
] as const;
export type ImportDocumentNoticeReason =
  (typeof importDocumentNoticeReasons)[number];

type LineNoticeReason = 'summary_lines' | 'unmatched_lines';

export type ImportDocumentNotice = Readonly<
  {
    /** 1-based page number. */
    page: number;
  } & (
    | {
        reason: Exclude<ImportDocumentNoticeReason, LineNoticeReason>;
        lines?: never;
      }
    | {
        reason: LineNoticeReason;
        /** The printed lines left out, counted from the top of the page. */
        lines: readonly number[];
      }
  )
>;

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

function namesLines(
  reason: ImportDocumentNoticeReason,
): reason is LineNoticeReason {
  return reason === 'summary_lines' || reason === 'unmatched_lines';
}

function isUpTo(value: unknown, last: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= last
  );
}

/** At least one line, in order and without repetition. */
function validLines(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const lines: number[] = [];
  for (const line of value as readonly unknown[]) {
    if (!isUpTo(line, MAX_PAGE_LINES) || line <= (lines.at(-1) ?? 0)) {
      return null;
    }
    lines.push(line);
  }
  return lines;
}

/** The reading with only its known fields, or null when it is malformed. */
export function validImportDocument(
  value: unknown,
): ImportDocumentReading | null {
  if (typeof value !== 'object' || value === null) return null;
  const { notices, pageCount } = value as Partial<
    Record<keyof ImportDocumentReading, unknown>
  >;
  if (!isUpTo(pageCount, MAX_PAGES) || !Array.isArray(notices)) return null;
  const valid: ImportDocumentNotice[] = [];
  // Page order, then the order of the reasons; no notice twice.
  let previous = 0;
  for (const notice of notices as readonly unknown[]) {
    if (typeof notice !== 'object' || notice === null) return null;
    const { lines, page, reason } = notice as Partial<
      Record<keyof ImportDocumentNotice, unknown>
    >;
    const known = importDocumentNoticeReasons.find((code) => code === reason);
    if (!isUpTo(page, pageCount) || known === undefined) return null;
    const position =
      page * importDocumentNoticeReasons.length +
      importDocumentNoticeReasons.indexOf(known);
    if (position <= previous) return null;
    previous = position;
    if (namesLines(known)) {
      const positions = validLines(lines);
      if (positions === null) return null;
      valid.push({ lines: positions, page, reason: known });
    } else {
      if (lines !== undefined) return null;
      valid.push({ page, reason: known });
    }
  }
  return { notices: valid, pageCount };
}
