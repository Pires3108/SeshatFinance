import {
  IMPORT_TEMPLATE_CHECK_MAX_ROWS,
  type ImportBankTemplateConfidence,
  type ImportBankTemplateEvidence,
  type ImportBankTemplateId,
  type ImportBankTemplateReading,
  type RawStatementRow,
  type StagedRowIssue,
} from '@seshat/domain';

/**
 * What a file says about a template. `known`: every sign of the validated
 * layout is there. Otherwise the file only looks like the institution's.
 */
export type TemplateDetection = Readonly<{
  template: ImportBankTemplateId;
  /** Raised with each new layout of the same template (ADR-057). */
  version: number;
  known: boolean;
  confidence: ImportBankTemplateConfidence;
  evidence: readonly ImportBankTemplateEvidence[];
}>;

export type BalanceCheck = ImportBankTemplateReading['balanceCheck'];

export const nothingToCheck: BalanceCheck = { result: 'unavailable', rows: [] };

/** `rows`: 1-based numbers where the printed values stop matching. */
export function mismatchedAt(rows: Iterable<number>): BalanceCheck {
  return {
    result: 'mismatched',
    rows: [...new Set(rows)]
      .sort((one, other) => one - other)
      .slice(0, IMPORT_TEMPLATE_CHECK_MAX_ROWS),
  };
}

function reading(
  detection: TemplateDetection,
  status: ImportBankTemplateReading['status'],
  balanceCheck: BalanceCheck,
): ImportBankTemplateReading {
  const { confidence, evidence, template, version } = detection;
  return { balanceCheck, confidence, evidence, status, template, version };
}

export const appliedTemplate = (
  detection: TemplateDetection,
  check: BalanceCheck,
): ImportBankTemplateReading => reading(detection, 'applied', check);

/** The generic reader was used: the layout is new, or the holder said so. */
export const unusedTemplate = (
  detection: TemplateDetection,
): ImportBankTemplateReading =>
  reading(
    detection,
    detection.known ? 'refused' : 'layout_changed',
    nothingToCheck,
  );

/** The codes whose sign was found, in the given order. */
export function foundEvidence(
  signs: Readonly<Partial<Record<ImportBankTemplateEvidence, boolean>>>,
): ImportBankTemplateEvidence[] {
  return (Object.keys(signs) as ImportBankTemplateEvidence[]).filter(
    (sign) => signs[sign] === true,
  );
}

export function withIssue(
  row: RawStatementRow,
  issue: StagedRowIssue | null,
): RawStatementRow {
  return issue === null
    ? row
    : { ...row, issues: [...(row.issues ?? []), issue] };
}

/**
 * An invoice not read by its template, for its layout changed or the holder
 * refused it: the direction of its values is not known, so no row gets one
 * (ADR-057).
 */
export function withoutDirection(
  rows: readonly RawStatementRow[],
): readonly RawStatementRow[] {
  return rows.map((row) => withIssue(row, 'ambiguous_sign'));
}
