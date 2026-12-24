const NAME = 'IMPORT_PDF_MAX_CONCURRENT_READS';
const MAXIMUM = 16;

/**
 * How many PDFs one API process reads at once (ADR-056). Undefined keeps
 * the reader's own default; anything invalid stops the start.
 */
export function pdfConcurrentReads(
  value: string | undefined = process.env[NAME],
): number | undefined {
  if (value === undefined || value === '') return undefined;
  const reads = /^\d{1,2}$/u.test(value) ? Number.parseInt(value, 10) : 0;
  if (reads < 1 || reads > MAXIMUM) {
    throw new Error(
      `${NAME} must be a whole number from 1 to ${String(MAXIMUM)}.`,
    );
  }
  return reads;
}
