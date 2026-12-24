import { IMPORT_MAX_ROWS } from './import-limits.js';

/**
 * Initial bank templates (US-079, ADR-057): one per institution and product
 * whose layout was validated, with the formats it covers. Anything else is
 * read by the generic readers.
 */
const catalog = {
  'inter-account': {
    formats: ['csv', 'pdf'],
    institution: 'inter',
    product: 'account',
  },
  'mercado-pago-account': {
    formats: ['pdf'],
    institution: 'mercado-pago',
    product: 'account',
  },
  'nubank-account': {
    formats: ['ofx', 'pdf'],
    institution: 'nubank',
    product: 'account',
  },
  'nubank-card': {
    formats: ['csv', 'ofx'],
    institution: 'nubank',
    product: 'card',
  },
} as const;

export type ImportBankTemplateId = keyof typeof catalog;
export const importBankTemplateIds = Object.keys(
  catalog,
) as readonly ImportBankTemplateId[];

/**
 * `applied`: the template read the rows. `layout_changed`: the file looks
 * like the institution's but is not the known layout, so the generic reader
 * was used. `refused`: the holder chose not to use the template.
 */
export const importBankTemplateStatuses = [
  'applied',
  'layout_changed',
  'refused',
] as const;
export type ImportBankTemplateStatus =
  (typeof importBankTemplateStatuses)[number];

/** What in the file identified the layout: codes, never its text. */
export const importBankTemplateEvidences = [
  'institution_name',
  'document_title',
  'header_fields',
  'column_titles',
  'day_headings',
  'statement_type',
  'value_format',
] as const;
export type ImportBankTemplateEvidence =
  (typeof importBankTemplateEvidences)[number];

/** `medium`: the file does not name the institution, only its layout does. */
export const importBankTemplateConfidences = ['high', 'medium'] as const;
export type ImportBankTemplateConfidence =
  (typeof importBankTemplateConfidences)[number];

/** Printed balances and totals against the rows read. */
export const importBankTemplateChecks = [
  'matched',
  'mismatched',
  'unavailable',
] as const;
export type ImportBankTemplateCheck = (typeof importBankTemplateChecks)[number];

export const IMPORT_TEMPLATE_CHECK_MAX_ROWS = 50;

export type ImportBankTemplateReading = Readonly<{
  template: ImportBankTemplateId;
  version: number;
  status: ImportBankTemplateStatus;
  confidence: ImportBankTemplateConfidence;
  evidence: readonly ImportBankTemplateEvidence[];
  balanceCheck: Readonly<{
    result: ImportBankTemplateCheck;
    /** Rows where the printed values stop matching; may be empty. */
    rows: readonly number[];
  }>;
}>;

/** A card invoice; its entries are not movements of a bank account. */
export function isCardBankTemplate(template: ImportBankTemplateId): boolean {
  return catalog[template].product === 'card';
}

/**
 * An OFX invoice says itself that it is one, whatever the holder chose. A
 * CSV only resembles an invoice, so it is one only when its template read it.
 */
export function requiresCardAccount(
  reading: ImportBankTemplateReading,
  format: string,
): boolean {
  return (
    isCardBankTemplate(reading.template) &&
    (reading.status === 'applied' || format === 'ofx')
  );
}

export function bankTemplateCovers(
  template: ImportBankTemplateId,
  format: string,
): boolean {
  return (catalog[template].formats as readonly string[]).includes(format);
}

function oneOf<Value extends string>(
  values: readonly Value[],
  value: unknown,
): Value | null {
  return values.find((item) => item === value) ?? null;
}

function validRows(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length > IMPORT_TEMPLATE_CHECK_MAX_ROWS) {
    return null;
  }
  const rows: number[] = [];
  for (const row of value as readonly unknown[]) {
    if (
      typeof row !== 'number' ||
      !Number.isSafeInteger(row) ||
      row <= (rows.at(-1) ?? 0) ||
      row > IMPORT_MAX_ROWS
    ) {
      return null;
    }
    rows.push(row);
  }
  return rows;
}

/** The reading with only its known fields, or null when it is malformed. */
export function validImportBankTemplate(
  value: unknown,
): ImportBankTemplateReading | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Partial<
    Record<keyof ImportBankTemplateReading, unknown>
  >;
  const template = oneOf(importBankTemplateIds, raw.template);
  const status = oneOf(importBankTemplateStatuses, raw.status);
  const confidence = oneOf(importBankTemplateConfidences, raw.confidence);
  if (template === null || status === null || confidence === null) return null;
  if (
    typeof raw.version !== 'number' ||
    !Number.isSafeInteger(raw.version) ||
    raw.version < 1 ||
    !Array.isArray(raw.evidence) ||
    typeof raw.balanceCheck !== 'object' ||
    raw.balanceCheck === null
  ) {
    return null;
  }
  const evidence: ImportBankTemplateEvidence[] = [];
  for (const item of raw.evidence as readonly unknown[]) {
    const known = oneOf(importBankTemplateEvidences, item);
    if (known === null || evidence.includes(known)) return null;
    evidence.push(known);
  }
  const check = raw.balanceCheck as Readonly<Record<string, unknown>>;
  const result = oneOf(importBankTemplateChecks, check.result);
  const rows = validRows(check.rows);
  if (
    evidence.length === 0 ||
    result === null ||
    rows === null ||
    (result !== 'mismatched' && rows.length > 0) ||
    // Only the template knows which printed values to compare.
    (status !== 'applied' && result !== 'unavailable')
  ) {
    return null;
  }
  return {
    balanceCheck: { result, rows },
    confidence,
    evidence,
    status,
    template,
    version: raw.version,
  };
}
