import type { ImportMapping } from './import-contract';

/** Canonical fields a CSV or XLSX column can be mapped to (US-073). */
export type MappingField =
  | 'date'
  | 'description'
  | 'amount'
  | 'debit'
  | 'credit'
  | 'kind'
  | 'externalId'
  | 'counterparty';

export type AmountMode = 'single' | 'split';
export type DecimalConvention = ImportMapping['decimalConvention'];
export type DateFormat = ImportMapping['dateFormat'];

export const MAX_COLUMNS = 100;
export const MAX_HEADER_ROW = 100;

export const fieldLabels: Readonly<Record<MappingField, string>> = {
  amount: 'Valor',
  counterparty: 'Contraparte',
  credit: 'Crédito',
  date: 'Data',
  debit: 'Débito',
  description: 'Descrição',
  externalId: 'Identificador externo',
  kind: 'Tipo (receita ou despesa)',
};

export const decimalConventionLabels: Readonly<
  Record<DecimalConvention, string>
> = {
  auto: 'Detectar automaticamente',
  'pt-BR': 'Vírgula decimal (1.234,56)',
  dot: 'Ponto decimal (1,234.56)',
};

export const dateFormatLabels: Readonly<Record<DateFormat, string>> = {
  auto: 'Detectar automaticamente',
  'dd/mm/yyyy': 'dd/mm/aaaa',
  'yyyy-mm-dd': 'aaaa-mm-dd',
  'mm/dd/yyyy': 'mm/dd/aaaa',
};

/**
 * Editable form state. Column values are the select values: '' when the
 * field is not mapped, otherwise the 0-based column index as text.
 */
export type MappingDraft = Readonly<{
  sheet: string | null;
  headerRow: string;
  amountMode: AmountMode;
  columns: Readonly<Record<MappingField, string>>;
  decimalConvention: DecimalConvention;
  dateFormat: DateFormat;
}>;

export type MappingIssue = Readonly<{
  field: MappingField | 'headerRow';
  message: string;
}>;

export type MappingValidation =
  | Readonly<{ ok: true; mapping: ImportMapping }>
  | Readonly<{ ok: false; issues: readonly MappingIssue[] }>;

const allFields: readonly MappingField[] = [
  'date',
  'description',
  'amount',
  'debit',
  'credit',
  'kind',
  'externalId',
  'counterparty',
];

/** The fields shown for an amount mode, in display order. */
export function fieldsFor(mode: AmountMode): readonly MappingField[] {
  return mode === 'single'
    ? ['date', 'description', 'amount', 'kind', 'externalId', 'counterparty']
    : ['date', 'description', 'debit', 'credit', 'externalId', 'counterparty'];
}

export function requiredFieldsFor(mode: AmountMode): readonly MappingField[] {
  return mode === 'single'
    ? ['date', 'description', 'amount']
    : ['date', 'description', 'debit', 'credit'];
}

function emptyColumns(): Record<MappingField, string> {
  return Object.fromEntries(allFields.map((field) => [field, ''])) as Record<
    MappingField,
    string
  >;
}

/** A draft prefilled from a mapping (suggested or from a template). */
export function draftFromMapping(
  mapping: ImportMapping | null,
  defaultSheet: string | null,
): MappingDraft {
  const columns = emptyColumns();
  if (mapping !== null)
    for (const field of allFields) {
      const index = mapping.columns[field];
      if (index !== undefined) columns[field] = String(index);
    }
  return {
    amountMode:
      mapping !== null &&
      mapping.columns.amount === undefined &&
      mapping.columns.debit !== undefined
        ? 'split'
        : 'single',
    columns,
    dateFormat: mapping?.dateFormat ?? 'auto',
    decimalConvention: mapping?.decimalConvention ?? 'auto',
    headerRow: String(mapping?.headerRow ?? 1),
    sheet: mapping?.sheet ?? defaultSheet,
  };
}

export type TemplateApplication =
  | Readonly<{ ok: true; draft: MappingDraft }>
  | Readonly<{ ok: false; message: string }>;

/**
 * The draft a saved template gives for the inspected file, or why it cannot
 * be applied. A template is sent by id, so a sheet this XLSX file lacks
 * would fail on the server: it is refused here and the current mapping kept.
 * With no sheet in the template, the first sheet of the file is used.
 */
export function applyTemplateMapping(
  mapping: ImportMapping,
  format: string,
  sheetNames: readonly string[],
): TemplateApplication {
  if (format !== 'xlsx')
    return { draft: draftFromMapping(mapping, null), ok: true };
  if (mapping.sheet !== undefined && !sheetNames.includes(mapping.sheet))
    return {
      message: `Este modelo usa a aba “${mapping.sheet}”, que não existe neste arquivo. O mapeamento atual foi mantido.`,
      ok: false,
    };
  return { draft: draftFromMapping(mapping, sheetNames[0] ?? null), ok: true };
}

/**
 * Checks what the API checks: header row 1..100, date, description and
 * either an amount or both debit and credit, each column used once. Returns
 * the mapping v1 to send, or one pt-BR message per offending field.
 */
export function validateDraft(draft: MappingDraft): MappingValidation {
  const issues: MappingIssue[] = [];
  const headerRow = /^\d{1,3}$/u.test(draft.headerRow.trim())
    ? Number(draft.headerRow.trim())
    : NaN;
  if (
    !Number.isInteger(headerRow) ||
    headerRow < 1 ||
    headerRow > MAX_HEADER_ROW
  )
    issues.push({
      field: 'headerRow',
      message: `Informe a linha do cabeçalho, de 1 a ${String(MAX_HEADER_ROW)}.`,
    });
  const fields = fieldsFor(draft.amountMode);
  const required = requiredFieldsFor(draft.amountMode);
  const columns: Partial<Record<MappingField, number>> = {};
  const usedBy = new Map<number, MappingField>();
  for (const field of fields) {
    const value = draft.columns[field];
    if (value === '') {
      if (required.includes(field))
        issues.push({
          field,
          message: `Escolha a coluna de ${fieldLabels[field]}.`,
        });
      continue;
    }
    const index = /^\d{1,2}$/u.test(value) ? Number(value) : NaN;
    if (!Number.isInteger(index) || index < 0 || index >= MAX_COLUMNS) {
      issues.push({ field, message: 'Escolha uma coluna da lista.' });
      continue;
    }
    const owner = usedBy.get(index);
    if (owner !== undefined) {
      issues.push({
        field,
        message: `Esta coluna já está em uso em ${fieldLabels[owner]}. Use cada coluna uma única vez.`,
      });
      continue;
    }
    usedBy.set(index, field);
    columns[field] = index;
  }
  if (issues.length > 0) return { ok: false, issues };
  const { date, description } = columns;
  if (date === undefined || description === undefined)
    return { ok: false, issues };
  const sheet = draft.sheet?.trim();
  return {
    mapping: {
      columns: { ...columns, date, description },
      dateFormat: draft.dateFormat,
      decimalConvention: draft.decimalConvention,
      headerRow,
      ...(sheet === undefined || sheet === '' ? {} : { sheet }),
      version: 1,
    },
    ok: true,
  };
}

/** Spreadsheet-style column name: 0 → A, 25 → Z, 26 → AA. */
export function columnLetter(index: number): string {
  let rest = index;
  let name = '';
  do {
    name = String.fromCharCode(65 + (rest % 26)) + name;
    rest = Math.floor(rest / 26) - 1;
  } while (rest >= 0);
  return name;
}

/** Option label for a column: its letter and the header text, if any. */
export function columnOptionLabel(index: number, header: string): string {
  const label = header.trim();
  return `Coluna ${columnLetter(index)}${label === '' ? '' : ` – ${label}`}`;
}

export type AppliedColumn = Readonly<{
  field: MappingField;
  fieldLabel: string;
  columnLabel: string;
}>;

/**
 * The column → field pairs of a staged mapping, in display order, for the
 * read-only summary on the preview (CA-015). Header names come from the
 * inspected sheet when known; otherwise only the column letter is shown.
 */
export function appliedColumns(
  mapping: ImportMapping,
  columnNames: readonly string[],
): readonly AppliedColumn[] {
  const pairs: AppliedColumn[] = [];
  for (const field of allFields) {
    const index = mapping.columns[field];
    if (index === undefined) continue;
    pairs.push({
      columnLabel: columnOptionLabel(index, columnNames[index] ?? ''),
      field,
      fieldLabel: fieldLabels[field],
    });
  }
  return pairs;
}

/**
 * The DOM ids of every control, label target and note on the mapping step,
 * derived from one `useId` base. Each id has its own suffix family so a
 * canonical field such as `date` can never share an id with another control
 * such as the date format (GuardianGate B-01).
 */
export type MappingControlIds = Readonly<{
  template: string;
  templateName: string;
  sheet: string;
  headerRow: string;
  headerRowNote: string;
  headerRowError: string;
  amountMode: string;
  column: (field: MappingField) => string;
  columnError: (field: MappingField) => string;
  decimalConvention: string;
  dateFormat: string;
  sample: string;
}>;

export function mappingControlIds(base: string): MappingControlIds {
  return {
    template: `${base}-template`,
    templateName: `${base}-template-name`,
    sheet: `${base}-sheet`,
    headerRow: `${base}-header-row`,
    headerRowNote: `${base}-header-row-note`,
    headerRowError: `${base}-header-row-error`,
    amountMode: `${base}-amount-mode`,
    column: (field: MappingField) => `${base}-column-${field}`,
    columnError: (field: MappingField) => `${base}-column-${field}-error`,
    decimalConvention: `${base}-decimal-convention`,
    dateFormat: `${base}-date-format`,
    sample: `${base}-sample-caption`,
  };
}
