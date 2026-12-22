import type {
  ExportDocument,
  ExportDocumentSet,
  ExportManifest,
} from './build-export.js';
import {
  EXPORT_CONTRACT,
  EXPORT_INCLUSION_FIELD,
  type ExportField,
  type ExportFilterName,
  type ExportSetName,
} from './export-contract.js';
import { XlsxLimitError } from './export-errors.js';
import type { ExportRelationCount } from './export-plan.js';
import type { ExportRecordState } from './export-selection.js';
import {
  booleanCell,
  dateCell,
  escapeXml,
  fieldCells,
  fieldHeaders,
  headerCell,
  instantCell,
  integerCell,
  textCell,
  XlsxStyles,
  type XlsxCell,
} from './xlsx-cells.js';
import { XLSX_SHEET_NAMES, xlsxFieldLabel } from './xlsx-labels.js';
import { writeZip, type ZipPart } from './zip-writer.js';

/** One sheet per set, or every set in one table (RF-084, ADR-061). */
export const xlsxLayouts = ['entities', 'single'] as const;
export type XlsxLayout = (typeof xlsxLayouts)[number];
export type XlsxExportOptions = Readonly<{ layout?: XlsxLayout }>;

/** Rows of one Excel sheet, counting the header. */
export const XLSX_MAX_ROWS = 1_048_576;
const CHUNK_LENGTH = 64 * 1024;
const COLUMN_WIDTH = 22;

type Sheet = Readonly<{
  name: string;
  /** Rows of the sheet, header first; a cell may be missing. */
  rows(): AsyncIterable<readonly XlsxCell[]>;
}>;

/**
 * The XLSX form of an export (US-083, ADR-061): a view of the same document
 * as the JSON, with a summary, a field dictionary and the records. It yields
 * the file in small chunks and reads one page at a time, so a slow sink stops
 * the reading. The chunks are a valid file only after the last one: discard
 * them when an error is thrown, as the limits are checked while writing.
 */
export function serializeExportXlsx(
  document: ExportDocument,
  options: XlsxExportOptions = {},
): AsyncGenerator<Uint8Array> {
  const layout = options.layout ?? 'entities';
  assertRowsFit(document.manifest, layout);
  const styles = new XlsxStyles();
  const zone = document.manifest.time_zone;
  const names = document.sets.map((set) => set.name);
  const sheets: readonly Sheet[] = [
    {
      name: 'Resumo',
      rows: () => ready(summaryRows(document.manifest, layout, styles)),
    },
    { name: 'Campos', rows: () => ready(dictionaryRows(names)) },
    ...(layout === 'entities'
      ? document.sets.map((set) => ({
          name: XLSX_SHEET_NAMES[set.name],
          rows: () => entityRows(set, zone, styles),
        }))
      : [
          {
            name: 'Dados',
            rows: () => singleRows(document.sets, zone, styles),
          },
        ]),
  ];
  return writeZip(
    workbookParts(sheets, styles),
    new Date(document.manifest.generated_at),
  );
}

/** Refuses before the first byte; every set has at most one row a record. */
function assertRowsFit(manifest: ExportManifest, layout: XlsxLayout): void {
  const records = manifest.sets.map((set) => set.records);
  const largest =
    layout === 'single'
      ? records.reduce((sum, count) => sum + count, 0)
      : Math.max(0, ...records);
  if (largest + 1 > XLSX_MAX_ROWS) throw new XlsxLimitError('rows');
}

async function* entityRows(
  set: ExportDocumentSet,
  zone: string,
  styles: XlsxStyles,
): AsyncGenerator<readonly XlsxCell[]> {
  const headers = setHeaders(set.name);
  yield headers.map(headerCell);
  yield* recordRows(set, headers, zone, styles);
}

/** Every set in one table: the union of the columns, blank where unused. */
async function* singleRows(
  sets: readonly ExportDocumentSet[],
  zone: string,
  styles: XlsxStyles,
): AsyncGenerator<readonly XlsxCell[]> {
  const inclusion = xlsxFieldLabel(EXPORT_INCLUSION_FIELD);
  const headers = new Set([
    'Conjunto',
    'Conjunto (código)',
    ...sets.flatMap((set) => setHeaders(set.name)),
  ]);
  headers.delete(inclusion);
  const columns = [...headers, inclusion];
  yield columns.map(headerCell);
  for (const set of sets)
    for await (const row of recordRows(set, columns, zone, styles)) {
      const cells = [...row];
      cells[0] = textCell(XLSX_SHEET_NAMES[set.name]);
      cells[1] = textCell(set.name);
      yield cells;
    }
}

/** Titles of a set: the contract fields in order and then the inclusion. */
function setHeaders(set: ExportSetName): readonly string[] {
  return [
    ...EXPORT_CONTRACT[set].fields.flatMap(({ kind, name }) =>
      fieldHeaders(kind, xlsxFieldLabel(name)),
    ),
    xlsxFieldLabel(EXPORT_INCLUSION_FIELD),
  ];
}

async function* recordRows(
  set: ExportDocumentSet,
  columns: readonly string[],
  zone: string,
  styles: XlsxStyles,
): AsyncGenerator<readonly XlsxCell[]> {
  const position = new Map(columns.map((title, index) => [title, index]));
  const fields = EXPORT_CONTRACT[set.name].fields.map((field) => ({
    // The columns of one field are always side by side.
    first: position.get(xlsxFieldLabel(field.name)) ?? 0,
    field,
  }));
  for await (const page of set.pages())
    for (const { inclusion, values } of page) {
      const row = new Array<XlsxCell>(columns.length).fill(null);
      for (const { field, first } of fields)
        checkedCells(set.name, field, () =>
          fieldCells(field, values, zone, styles),
        ).forEach((cell, index) => {
          row[first + index] = cell;
        });
      row[columns.length - 1] = textCell(inclusion);
      yield row;
    }
}

/** Names the set and the field of a cell over the limit, never its text. */
function checkedCells(
  set: ExportSetName,
  field: ExportField,
  cells: () => readonly XlsxCell[],
): readonly XlsxCell[] {
  try {
    return cells();
  } catch (error) {
    if (error instanceof XlsxLimitError)
      throw new XlsxLimitError(error.limit, set, field.name);
    throw error;
  }
}

const layoutLabels: Readonly<Record<XlsxLayout, string>> = {
  entities: 'Abas por conjunto',
  single: 'Tabela única',
};
const stateLabels: Readonly<Record<ExportRecordState, string>> = {
  active: 'ativos',
  archived: 'arquivados',
  trashed: 'na lixeira',
};
const filterLabels: Readonly<Record<ExportFilterName, string>> = {
  accounts: 'contas',
  categories: 'categorias',
  counterparties: 'entidades',
  period: 'período',
};

/** Everything here comes from the manifest, the same one of the JSON. */
function summaryRows(
  manifest: ExportManifest,
  layout: XlsxLayout,
  styles: XlsxStyles,
): readonly (readonly XlsxCell[])[] {
  const { filters } = manifest;
  const bound = (title: string, date: string | null): readonly XlsxCell[] => [
    textCell(title),
    date === null ? textCell('Sem limite') : dateCell(date, styles),
    date === null ? null : textCell(date),
  ];
  const ids = (title: string, list: readonly string[]): readonly XlsxCell[] => [
    textCell(title),
    textCell(list.length === 0 ? 'Sem filtro' : String(list.length)),
    list.length === 0 ? null : textCell(list.join(', ')),
  ];
  return [
    ['Informação', 'Valor', 'Valor técnico'].map(headerCell),
    [
      textCell('Versão do contrato'),
      textCell(manifest.schema_version),
      textCell(manifest.schema),
    ],
    [
      textCell('Gerado em'),
      instantCell(manifest.generated_at, manifest.time_zone, styles),
      textCell(manifest.generated_at),
    ],
    [textCell('Fuso da exportação (IANA)'), textCell(manifest.time_zone)],
    [textCell('Disposição'), textCell(layoutLabels[layout]), textCell(layout)],
    [
      textCell('Conjuntos pedidos'),
      textCell(filters.sets.map((set) => XLSX_SHEET_NAMES[set]).join(', ')),
      textCell(filters.sets.join(', ')),
    ],
    bound('Período: primeiro dia', filters.from),
    bound('Período: dia seguinte ao último', filters.to_exclusive),
    ids('Contas filtradas', filters.account_ids),
    ids('Categorias filtradas', filters.category_ids),
    ids('Entidades filtradas', filters.counterparty_ids),
    [
      textCell('Estados'),
      textCell(filters.states.map((state) => stateLabels[state]).join(', ')),
      textCell(filters.states.join(', ')),
    ],
    [
      textCell('Valores'),
      textCell(
        'A coluna "valor exato" é a referência. A coluna de valor é um número do Excel, para leitura e soma; acima de 15 dígitos ela é texto e não entra em somas.',
      ),
    ],
    [
      textCell('Datas'),
      textCell(
        'Data e hora aparecem no fuso do registro ou, sem ele, no fuso da exportação. A coluna UTC traz o instante exato.',
      ),
    ],
    [
      textCell('Inclusão'),
      textCell(
        'selected: atende aos filtros. reference: está no arquivo só porque outro registro aponta para ele; não some junto.',
      ),
    ],
    [],
    [
      'Conjunto',
      'Conjunto (código)',
      'Pedido',
      'Registros',
      'Selecionados',
      'Por referência',
      'Filtros não aplicados',
      'Registros omitidos',
      'Relações retiradas',
    ].map(headerCell),
    ...manifest.sets.map((set) => [
      textCell(XLSX_SHEET_NAMES[set.name]),
      textCell(set.name),
      booleanCell(set.requested),
      integerCell(set.records, styles),
      integerCell(set.selected, styles),
      integerCell(set.referenced, styles),
      textCell(
        set.filters_not_applied.map((name) => filterLabels[name]).join(', '),
      ),
      textCell(relationCounts(set.omitted)),
      textCell(relationCounts(set.cleared)),
    ]),
  ];
}

function relationCounts(counts: readonly ExportRelationCount[]): string {
  return counts
    .map(({ field, records }) => `${xlsxFieldLabel(field)}: ${String(records)}`)
    .join('; ');
}

/** Ties every column to its contract field, type and related set. */
function dictionaryRows(
  sets: readonly ExportSetName[],
): readonly (readonly XlsxCell[])[] {
  return [
    [
      'Conjunto',
      'Coluna',
      'Conjunto (código)',
      'Campo (código)',
      'Tipo (código)',
      'Aceita vazio',
      'Aponta para',
    ].map(headerCell),
    ...sets.flatMap((set) =>
      EXPORT_CONTRACT[set].fields.map((field) => [
        textCell(XLSX_SHEET_NAMES[set]),
        textCell(xlsxFieldLabel(field.name)),
        textCell(set),
        textCell(field.name),
        textCell(field.kind),
        booleanCell(field.nullable),
        field.references === null
          ? null
          : textCell(XLSX_SHEET_NAMES[field.references]),
      ]),
    ),
  ];
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';
const OFFICE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const SPREADSHEET =
  'application/vnd.openxmlformats-officedocument.spreadsheetml';

/** The styles go last: only then every number format is known. */
function* workbookParts(
  sheets: readonly Sheet[],
  styles: XlsxStyles,
): Generator<ZipPart> {
  const numbered = sheets.map((sheet, index) => ({
    file: `worksheets/sheet${String(index + 1)}.xml`,
    number: String(index + 1),
    sheet,
  }));
  const stylesId = `rId${String(sheets.length + 1)}`;
  yield part(
    '[Content_Types].xml',
    `<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${SPREADSHEET}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${SPREADSHEET}.styles+xml"/>${numbered
      .map(
        ({ file }) =>
          `<Override PartName="/xl/${file}" ContentType="${SPREADSHEET}.worksheet+xml"/>`,
      )
      .join('')}</Types>`,
  );
  yield part(
    '_rels/.rels',
    `<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  );
  yield part(
    'xl/workbook.xml',
    `<workbook xmlns="${MAIN}" xmlns:r="${OFFICE}"><bookViews><workbookView/></bookViews><sheets>${numbered
      .map(
        ({ number, sheet }) =>
          `<sheet name="${escapeXml(sheet.name)}" sheetId="${number}" r:id="rId${number}"/>`,
      )
      .join('')}</sheets></workbook>`,
  );
  yield part(
    'xl/_rels/workbook.xml.rels',
    `<Relationships xmlns="${PACKAGE}/relationships">${numbered
      .map(
        ({ file, number }) =>
          `<Relationship Id="rId${number}" Type="${OFFICE}/worksheet" Target="${file}"/>`,
      )
      .join(
        '',
      )}<Relationship Id="${stylesId}" Type="${OFFICE}/styles" Target="styles.xml"/></Relationships>`,
  );
  for (const { file, sheet } of numbered)
    yield { chunks: () => sheetXml(sheet), name: `xl/${file}` };
  yield { chunks: () => ready([styles.xml()]), name: 'xl/styles.xml' };
}

function part(name: string, body: string): ZipPart {
  return { chunks: () => ready([`${XML}${body}`]), name };
}

async function* sheetXml(sheet: Sheet): AsyncGenerator<string> {
  let chunk = `${XML}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultColWidth="${String(COLUMN_WIDTH)}" defaultRowHeight="15"/><sheetData>`;
  const letters: string[] = [];
  let number = 0;
  for await (const cells of sheet.rows()) {
    number += 1;
    const row = String(number);
    chunk += `<row r="${row}">`;
    cells.forEach((cell, index) => {
      if (cell === null) return;
      const letter = (letters[index] ??= columnLetters(index));
      chunk += `<c r="${letter}${row}"${cell}</c>`;
    });
    chunk += '</row>';
    if (chunk.length >= CHUNK_LENGTH) {
      yield chunk;
      chunk = '';
    }
  }
  yield `${chunk}</sheetData></worksheet>`;
}

/** 0 is `A`, 25 is `Z` and 26 is `AA`. */
function columnLetters(index: number): string {
  let letters = '';
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26))
    letters = String.fromCharCode(65 + ((rest - 1) % 26)) + letters;
  return letters;
}

// eslint-disable-next-line @typescript-eslint/require-await -- ready items
async function* ready<Item>(items: Iterable<Item>): AsyncGenerator<Item> {
  yield* items;
}
