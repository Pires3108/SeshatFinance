import type {
  TableCell,
  TableRow,
  TableSheet,
} from '../table/statement-table.js';
import {
  scanXml,
  XmlReadError,
  xmlEvents,
  type XmlEvent,
} from '../xml/xml-events.js';
import {
  readZipDirectory,
  readZipEntry,
  ZIP_MAX_TOTAL_INFLATED_BYTES,
  type ZipDirectory,
  type ZipEntry,
} from './zip-archive.js';

export const SPREADSHEET_MAIN_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
export const XLSX_MAX_COLUMNS = 100;
export const XLSX_MAX_SHEETS = 50;
/** Longer cell text is cut; the domain still flags over-long fields. */
export const XLSX_MAX_CELL_LENGTH = 4096;

const macroContent = /macroEnabled|vbaProject/iu;

export type XlsxOpenFailure = Readonly<{
  ok: false;
  reason:
    | 'unreadable_content'
    | 'unsafe_content'
    | 'macro_enabled'
    | 'not_spreadsheet';
}>;

export type XlsxReadFailure = Readonly<{
  ok: false;
  reason: 'unreadable_content' | 'unsafe_content';
}>;

type SheetReference = Readonly<{ name: string; path: string }>;

function decodeUtf8(data: Uint8Array): string {
  return new TextDecoder('utf-8').decode(data);
}

function events(xml: string): XmlEvent[] | XlsxReadFailure {
  try {
    return xmlEvents(xml);
  } catch (error) {
    if (error instanceof XmlReadError)
      return { ok: false, reason: error.reason };
    throw error;
  }
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/** Resolves a relationship target inside the package; null when unsafe. */
function resolveTarget(base: string, target: string): string | null {
  const path = target.startsWith('/')
    ? target.slice(1)
    : `${base === '' ? '' : `${base}/`}${target}`;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '..' || segment === '')) {
    return null;
  }
  return path;
}

/** `AB12` → column 27 (0-based); null when not a cell reference. */
export function columnOfReference(reference: string): number | null {
  const match = /^([A-Z]{1,3})\d+$/u.exec(reference);
  if (match === null) return null;
  let column = 0;
  for (const letter of match[1] ?? '') {
    column = column * 26 + (letter.charCodeAt(0) - 64);
  }
  return column - 1;
}

function capped(text: string): string {
  return text.length > XLSX_MAX_CELL_LENGTH
    ? text.slice(0, XLSX_MAX_CELL_LENGTH)
    : text;
}

/**
 * An XLSX workbook read in memory. Formulas are never evaluated: a formula
 * cell is marked and its cached value is not trusted by the mapping.
 */
export class XlsxWorkbook {
  private sharedStrings: readonly string[] | null = null;
  private readonly budget = { remaining: ZIP_MAX_TOTAL_INFLATED_BYTES };

  private constructor(
    private readonly bytes: Uint8Array,
    private readonly directory: ZipDirectory,
    public readonly sheets: readonly SheetReference[],
    public readonly date1904: boolean,
    private readonly sharedStringsPath: string | null,
  ) {}

  public static open(
    bytes: Uint8Array,
  ): Readonly<{ ok: true; workbook: XlsxWorkbook }> | XlsxOpenFailure {
    const directory = readZipDirectory(bytes);
    if (!directory.ok) return directory;
    for (const name of directory.entries.keys()) {
      if (/(^|\/)vbaProject\.bin$/iu.test(name)) {
        return { ok: false, reason: 'macro_enabled' };
      }
    }
    const budget = { remaining: ZIP_MAX_TOTAL_INFLATED_BYTES };
    const part = (path: string): XmlEvent[] | XlsxReadFailure | null => {
      const entry = directory.entries.get(path);
      if (entry === undefined) return null;
      const data = readZipEntry(bytes, directory, entry, budget);
      return data.ok ? events(decodeUtf8(data.data)) : data;
    };

    const types = part('[Content_Types].xml');
    if (types === null) return { ok: false, reason: 'not_spreadsheet' };
    if (!Array.isArray(types)) return types;
    let workbookPath: string | null = null;
    for (const event of types) {
      if (event.type !== 'open') continue;
      const contentType = event.attributes.ContentType ?? '';
      if (macroContent.test(contentType)) {
        return { ok: false, reason: 'macro_enabled' };
      }
      if (
        event.name === 'Override' &&
        contentType === SPREADSHEET_MAIN_CONTENT_TYPE
      ) {
        workbookPath = resolveTarget('', event.attributes.PartName ?? '');
      }
    }
    if (workbookPath === null) return { ok: false, reason: 'not_spreadsheet' };

    const workbook = part(workbookPath);
    if (workbook === null) return { ok: false, reason: 'unreadable_content' };
    if (!Array.isArray(workbook)) return workbook;
    let date1904 = false;
    const declared: { name: string; id: string }[] = [];
    for (const event of workbook) {
      if (event.type !== 'open') continue;
      if (event.name === 'workbookPr') {
        const flag = event.attributes.date1904 ?? '';
        date1904 = flag === '1' || flag === 'true';
      }
      if (event.name === 'sheet' && declared.length < XLSX_MAX_SHEETS) {
        declared.push({
          id: event.attributes.id ?? '',
          name: event.attributes.name ?? '',
        });
      }
    }

    const base = folderOf(workbookPath);
    const fileName = workbookPath.slice(
      base.length === 0 ? 0 : base.length + 1,
    );
    const relsPath = `${base === '' ? '' : `${base}/`}_rels/${fileName}.rels`;
    const rels = part(relsPath);
    if (rels === null) return { ok: false, reason: 'unreadable_content' };
    if (!Array.isArray(rels)) return rels;
    const targets = new Map<string, string>();
    let sharedStringsPath: string | null = null;
    for (const event of rels) {
      if (event.type !== 'open' || event.name !== 'Relationship') continue;
      const type = event.attributes.Type ?? '';
      const wanted =
        type.endsWith('/worksheet') || type.endsWith('/sharedStrings');
      if (!wanted || event.attributes.TargetMode === 'External') continue;
      const target = resolveTarget(base, event.attributes.Target ?? '');
      if (target === null) return { ok: false, reason: 'unsafe_content' };
      if (type.endsWith('/worksheet')) {
        targets.set(event.attributes.Id ?? '', target);
      } else if (type.endsWith('/sharedStrings')) {
        sharedStringsPath = target;
      }
    }
    const sheets: SheetReference[] = [];
    for (const sheet of declared) {
      const path = targets.get(sheet.id);
      // Chart sheets and dialog sheets have no worksheet target; skip them.
      if (path !== undefined && sheet.name.trim().length > 0) {
        sheets.push({ name: sheet.name, path });
      }
    }
    if (sheets.length === 0) return { ok: false, reason: 'unreadable_content' };
    const opened = new XlsxWorkbook(
      bytes,
      directory,
      sheets,
      date1904,
      sharedStringsPath,
    );
    opened.budget.remaining = budget.remaining;
    return { ok: true, workbook: opened };
  }

  /**
   * Reads one sheet up to `rowLimit` non-empty rows; `overflow` tells that
   * more existed. Only the first 100 columns are kept.
   */
  public readSheet(
    sheet: SheetReference,
    rowLimit: number,
  ): Readonly<{ ok: true; sheet: TableSheet }> | XlsxReadFailure {
    const strings = this.loadSharedStrings();
    if (!Array.isArray(strings)) return strings as XlsxReadFailure;
    const xml = this.inflate(sheet.path);
    if (typeof xml !== 'string') return xml;
    const rows: TableRow[] = [];
    let overflow = false;
    let rowNumber = 0;
    let cells: (TableCell | undefined)[] = [];
    let column = -1;
    let cell: {
      type: string;
      formula: boolean;
      value: string;
      inline: string;
    } | null = null;
    let capture: 'value' | 'inline' | null = null;
    let phonetic = 0;
    try {
      scanXml(xml, {
        close: (name) => {
          if (name === 'v' || name === 't') capture = null;
          else if (name === 'rPh') phonetic = Math.max(0, phonetic - 1);
          else if (name === 'c') {
            if (cell !== null && column >= 0 && column < XLSX_MAX_COLUMNS) {
              const resolved = resolveCell(cell, strings);
              if (resolved.text !== '' || resolved.formula) {
                cells[column] = resolved;
              }
            }
            cell = null;
            capture = null;
          } else if (name === 'row') {
            if (cells.some((item) => item !== undefined)) {
              if (rows.length >= rowLimit) {
                overflow = true;
                return true;
              }
              rows.push({ cells, number: rowNumber });
            }
            cells = [];
          }
          return undefined;
        },
        open: (name, attributes, selfClosing) => {
          if (name === 'row') {
            const declaredRow = Number.parseInt(attributes.r ?? '', 10);
            rowNumber =
              Number.isSafeInteger(declaredRow) && declaredRow > rowNumber
                ? declaredRow
                : rowNumber + 1;
            cells = [];
            column = -1;
          } else if (name === 'c') {
            column = columnOfReference(attributes.r ?? '') ?? column + 1;
            cell = {
              formula: false,
              inline: '',
              type: attributes.t ?? 'n',
              value: '',
            };
          } else if (cell !== null && name === 'f') {
            cell.formula = true;
          } else if (cell !== null && name === 'v' && !selfClosing) {
            capture = 'value';
          } else if (name === 'rPh' && !selfClosing) {
            phonetic += 1;
          } else if (
            cell !== null &&
            name === 't' &&
            phonetic === 0 &&
            !selfClosing
          ) {
            capture = 'inline';
          }
          return undefined;
        },
        text: (text) => {
          if (cell === null || capture === null) return undefined;
          if (capture === 'value') cell.value = capped(cell.value + text);
          else cell.inline = capped(cell.inline + text);
          return undefined;
        },
      });
    } catch (error) {
      if (error instanceof XmlReadError) {
        return { ok: false, reason: error.reason };
      }
      throw error;
    }
    return { ok: true, sheet: { name: sheet.name, overflow, rows } };
  }

  private inflate(path: string): string | XlsxReadFailure {
    const entry: ZipEntry | undefined = this.directory.entries.get(path);
    if (entry === undefined) return { ok: false, reason: 'unreadable_content' };
    const data = readZipEntry(this.bytes, this.directory, entry, this.budget);
    return data.ok ? decodeUtf8(data.data) : data;
  }

  private loadSharedStrings(): readonly string[] | XlsxReadFailure {
    if (this.sharedStrings !== null) return this.sharedStrings;
    if (
      this.sharedStringsPath === null ||
      !this.directory.entries.has(this.sharedStringsPath)
    ) {
      this.sharedStrings = [];
      return this.sharedStrings;
    }
    const xml = this.inflate(this.sharedStringsPath);
    if (typeof xml !== 'string') return xml;
    const strings: string[] = [];
    let current: string | null = null;
    let capture = false;
    let phonetic = 0;
    try {
      scanXml(xml, {
        close: (name) => {
          if (name === 't') capture = false;
          else if (name === 'rPh') phonetic = Math.max(0, phonetic - 1);
          else if (name === 'si' && current !== null) {
            strings.push(current);
            current = null;
          }
          return undefined;
        },
        open: (name, _attributes, selfClosing) => {
          if (name === 'si') current = '';
          else if (name === 'rPh' && !selfClosing) phonetic += 1;
          else if (name === 't' && phonetic === 0 && !selfClosing) {
            capture = current !== null;
          }
          return undefined;
        },
        text: (text) => {
          if (capture && current !== null) current = capped(current + text);
          return undefined;
        },
      });
    } catch (error) {
      if (error instanceof XmlReadError) {
        return { ok: false, reason: error.reason };
      }
      throw error;
    }
    this.sharedStrings = strings;
    return strings;
  }
}

function resolveCell(
  cell: Readonly<{
    type: string;
    formula: boolean;
    value: string;
    inline: string;
  }>,
  strings: readonly string[],
): TableCell {
  switch (cell.type) {
    case 's': {
      const index = Number.parseInt(cell.value, 10);
      return {
        formula: cell.formula,
        numeric: false,
        text: Number.isSafeInteger(index) ? (strings[index] ?? '') : '',
      };
    }
    case 'inlineStr':
      return { formula: cell.formula, numeric: false, text: cell.inline };
    case 'n':
      return { formula: cell.formula, numeric: true, text: cell.value.trim() };
    default:
      // str (formula text), b (boolean), e (error), d (ISO date text).
      return { formula: cell.formula, numeric: false, text: cell.value };
  }
}
