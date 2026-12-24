import type { ExportDocument, ExportManifest } from './build-export.js';
import {
  EXPORT_INCLUSION_FIELD,
  type ExportField,
  type ExportFilterName,
  type ExportPeriodDate,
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
import { xlsxTables, type XlsxColumn, type XlsxTable } from './xlsx-tables.js';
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
  maxRows: number = XLSX_MAX_ROWS,
): AsyncGenerator<Uint8Array> {
  const layout = options.layout ?? 'entities';
  assertRowsFit(document.manifest, layout, maxRows);
  const styles = new XlsxStyles();
  const zone = document.manifest.time_zone;
  const tables = xlsxTables(document.sets);
  const sheets: readonly Sheet[] = [
    {
      name: 'Resumo',
      rows: () => ready(summaryRows(document.manifest, layout, styles)),
    },
    { name: 'Campos', rows: () => ready(dictionaryRows(tables)) },
    ...(layout === 'entities'
      ? tables.map((table) => ({
          name: table.name,
          rows: () => entityRows(table, zone, styles),
        }))
      : [{ name: 'Dados', rows: () => singleRows(tables, zone, styles) }]),
  ];
  return writeZip(
    workbookParts(sheets, styles, maxRows),
    new Date(document.manifest.generated_at),
  );
}

/** Refuses before the first byte; the rows of lists are counted later. */
function assertRowsFit(
  manifest: ExportManifest,
  layout: XlsxLayout,
  maxRows: number,
): void {
  const records = manifest.sets.map((set) => set.records);
  const largest =
    layout === 'single'
      ? records.reduce((sum, count) => sum + count, 0)
      : Math.max(0, ...records);
  if (largest + 1 > maxRows) throw new XlsxLimitError('rows');
}

async function* entityRows(
  table: XlsxTable,
  zone: string,
  styles: XlsxStyles,
): AsyncGenerator<readonly XlsxCell[]> {
  const titles = [
    ...table.columns.flatMap((column) => columnTitles(column, 'entities')),
    xlsxFieldLabel(EXPORT_INCLUSION_FIELD),
  ];
  yield titles.map(headerCell);
  yield* tableRows(table, titles, 'entities', zone, styles);
}

/** Every table in one: the union of the columns, blank where unused. */
async function* singleRows(
  tables: readonly XlsxTable[],
  zone: string,
  styles: XlsxStyles,
): AsyncGenerator<readonly XlsxCell[]> {
  const titles = [
    ...new Set([
      'Conjunto',
      'Conjunto (código)',
      ...tables.flatMap(({ columns }) =>
        columns.flatMap((column) => columnTitles(column, 'single')),
      ),
    ]),
    xlsxFieldLabel(EXPORT_INCLUSION_FIELD),
  ];
  yield titles.map(headerCell);
  for (const table of tables)
    for await (const row of tableRows(table, titles, 'single', zone, styles)) {
      const cells = [...row];
      cells[0] = textCell(table.name);
      cells[1] = textCell(table.code);
      yield cells;
    }
}

/**
 * In one table the same money appears as an entry, a settlement and an
 * instalment, so there its amounts are text and no sum happens by accident.
 * A table that repeats its own money has no currencies in any layout.
 */
function currenciesOf(
  column: XlsxColumn,
  layout: XlsxLayout,
): readonly string[] | null {
  return layout === 'single' ? null : column.currencies;
}

function columnTitles(
  column: XlsxColumn,
  layout: XlsxLayout,
): readonly string[] {
  return fieldHeaders(
    column.field.kind,
    xlsxFieldLabel(column.field.name),
    currenciesOf(column, layout),
  );
}

async function* tableRows(
  table: XlsxTable,
  titles: readonly string[],
  layout: XlsxLayout,
  zone: string,
  styles: XlsxStyles,
): AsyncGenerator<readonly XlsxCell[]> {
  const position = new Map(titles.map((title, index) => [title, index]));
  const columns = table.columns.map((column) => ({
    currencies: currenciesOf(column, layout),
    field: column.field,
    // The columns of one field are always side by side.
    first: position.get(columnTitles(column, layout)[0] ?? '') ?? 0,
  }));
  for await (const { inclusion, values } of table.rows()) {
    const row = new Array<XlsxCell>(titles.length).fill(null);
    for (const { currencies, field, first } of columns)
      checkedCells(table.code, field, () =>
        fieldCells(field, values, zone, styles, currencies),
      ).forEach((cell, index) => {
        row[first + index] = cell;
      });
    row[titles.length - 1] = textCell(inclusion);
    yield row;
  }
}

/** Names the table and the field of a cell over the limit, never its text. */
function checkedCells(
  table: string,
  field: ExportField,
  cells: () => readonly XlsxCell[],
): readonly XlsxCell[] {
  try {
    return cells();
  } catch (error) {
    if (error instanceof XlsxLimitError)
      throw new XlsxLimitError(error.limit, table, field.name);
    throw error;
  }
}

const layoutLabels: Readonly<Record<XlsxLayout, string>> = {
  entities: 'Abas por conjunto',
  single: 'Tabela única',
};
const moneyNotes: Readonly<Record<XlsxLayout, string>> = {
  entities:
    'A coluna "valor exato" é a referência. Cada moeda tem a própria coluna numérica. Antes de somar, filtre "Inclusão" por selected e separe os tipos de registro, como receita e despesa. Acima de 15 dígitos o valor é texto e não entra em somas.',
  single:
    'Os valores são texto, para que uma soma não misture moedas nem conte o mesmo dinheiro mais de uma vez: uma quitação também aparece como movimentação. Para somar, filtre um só "Conjunto", uma só moeda e "Inclusão" por selected, e converta o "valor exato" em número. As abas por conjunto já trazem colunas numéricas por moeda.',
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
    [textCell('Valores'), textCell(moneyNotes[layout])],
    [
      textCell('Valores de cenários'),
      textCell(
        'Em "Hipóteses de cenários" e "Totais de cenários" os valores são só texto, porque o mesmo dinheiro se repete: a versão atual de um cenário também é uma revisão, e cenários diferentes podem copiar as mesmas previsões. Uma hipótese com "Repetição" diferente de none aparece uma só vez, na primeira data; as datas seguintes não estão no arquivo, e a soma não as inclui. Os totais já são somas da previsão copiada na criação do cenário. Para somar hipóteses, filtre um só "ID do cenário", uma só "Versão do cenário", um só "Conjunto de origem (código)", um só "Tipo de registro", "Presente" verdadeiro e uma só moeda, e converta o "valor exato" em número.',
      ),
    ],
    [
      textCell('Listas'),
      textCell(
        'As hipóteses e os totais de um cenário e os valores declarados de um empréstimo têm uma linha por item. O registro principal indica a quantidade e onde estão.',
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
      'Data usada pelo período',
      'Filtros não aplicados',
      'Vazio por causa dos filtros',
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
      set.period_date === null ? null : textCell(periodDate(set.period_date)),
      textCell(filterNames(set.filters_not_applied)),
      textCell(filterNames(set.skipped_by_filters)),
      textCell(relationCounts(set.omitted)),
      textCell(relationCounts(set.cleared)),
    ]),
  ];
}

function filterNames(filters: readonly ExportFilterName[]): string {
  return filters.map((name) => filterLabels[name]).join(', ');
}

/** `purchase_id.occurred_at` as `ID da compra → Ocorrido em`. */
function periodDate({ fields, match }: ExportPeriodDate): string {
  return fields
    .map((path) => path.split('.').map(xlsxFieldLabel).join(' → '))
    .join(match === 'any' ? ' ou ' : '; sem ela, ');
}

const reasonLabels: Readonly<Record<ExportRelationCount['reason'], string>> = {
  relation_unavailable: 'registro relacionado na lixeira ou eliminado',
};

function relationCounts(counts: readonly ExportRelationCount[]): string {
  return counts
    .map(
      ({ field, reason, records }) =>
        `${xlsxFieldLabel(field)}: ${String(records)} (${reasonLabels[reason]})`,
    )
    .join('; ');
}

/** Ties every column to its contract field, type and related set. */
function dictionaryRows(
  tables: readonly XlsxTable[],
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
    ...tables.flatMap(({ code, columns, name }) =>
      columns.map(({ field, kind, target }) => [
        textCell(name),
        textCell(xlsxFieldLabel(field.name)),
        textCell(code),
        textCell(field.name),
        textCell(kind),
        booleanCell(field.nullable),
        target === null ? null : textCell(target),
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
  maxRows: number,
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
    yield { chunks: () => sheetXml(sheet, maxRows), name: `xl/${file}` };
  yield { chunks: () => ready([styles.xml()]), name: 'xl/styles.xml' };
}

function part(name: string, body: string): ZipPart {
  return { chunks: () => ready([`${XML}${body}`]), name };
}

async function* sheetXml(
  sheet: Sheet,
  maxRows: number,
): AsyncGenerator<string> {
  let chunk = `${XML}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultColWidth="${String(COLUMN_WIDTH)}" defaultRowHeight="15"/><sheetData>`;
  const letters: string[] = [];
  let number = 0;
  for await (const cells of sheet.rows()) {
    number += 1;
    if (number > maxRows) throw new XlsxLimitError('rows');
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
