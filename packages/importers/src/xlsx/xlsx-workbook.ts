import type {
  TableCell,
  TableRow,
  TableSheet,
} from '../table/statement-table.js';
import { scanXml, XmlReadError, type XmlHandler } from '../xml/xml-events.js';
import {
  readZipDirectory,
  readZipEntry,
  ZIP_MAX_TOTAL_INFLATED_BYTES,
  type ZipDirectory,
} from './zip-archive.js';

export const SPREADSHEET_MAIN_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
export const XLSX_MAX_COLUMNS = 100;
export const XLSX_MAX_SHEETS = 50;
/** Longer cell text is cut while scanning; the domain flags long fields. */
export const XLSX_MAX_CELL_LENGTH = 4096;
/** `[Content_Types].xml`, the workbook and its relationships, each. */
export const XLSX_MAX_METADATA_BYTES = 1024 * 1024;
export const XLSX_MAX_SHARED_STRINGS_BYTES = 8 * 1024 * 1024;
/** Excel's grid: a reference past it is not a real worksheet. */
const EXCEL_MAX_COLUMNS = 16_384;
const EXCEL_MAX_ROWS = 1_048_576;
/** Wall-clock budget for opening and reading one workbook. */
export const XLSX_READ_BUDGET_MS = 2000;

const macroContent = /macroEnabled|vbaProject/iu;
const vbaProjectName = /(^|\/)vbaProject\.bin$/iu;

/** Milliseconds from any fixed origin; `performance.now` by default. */
export type XlsxClock = () => number;

export type XlsxOpenOptions = Readonly<{
  clock?: XlsxClock;
  budgetMs?: number;
}>;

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

export type SheetReference = Readonly<{ name: string; path: string }>;

type Deadline = Readonly<{ expired: () => boolean }>;

type PackageCheck =
  | Readonly<{ ok: true; directory: ZipDirectory; workbookPath: string }>
  | XlsxOpenFailure;

const unreadable: XlsxReadFailure = {
  ok: false,
  reason: 'unreadable_content',
};

function decodeUtf8(data: Uint8Array): string {
  return new TextDecoder('utf-8').decode(data);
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
  let column = 0;
  let index = 0;
  for (; index < reference.length && index < 4; index += 1) {
    const code = reference.charCodeAt(index);
    if (code < 65 || code > 90) break;
    column = column * 26 + (code - 64);
  }
  if (index === 0 || index > 3 || index === reference.length) return null;
  for (let digit = index; digit < reference.length; digit += 1) {
    const code = reference.charCodeAt(digit);
    if (code < 48 || code > 57) return null;
  }
  return column - 1;
}

/** Appends without ever holding more than the cell cap. */
function appendCapped(current: string, text: string): string {
  const room = XLSX_MAX_CELL_LENGTH - current.length;
  if (room <= 0) return current;
  return current + (text.length > room ? text.slice(0, room) : text);
}

function deadlineOf(options: XlsxOpenOptions): Deadline {
  const clock = options.clock ?? ((): number => performance.now());
  const endsAt = clock() + (options.budgetMs ?? XLSX_READ_BUDGET_MS);
  return { expired: () => clock() > endsAt };
}

/**
 * Inflates one part (capped at `maxBytes`) and scans it with `handler`.
 * Null when the package has no such part.
 */
function scanPart(
  bytes: Uint8Array,
  directory: ZipDirectory,
  budget: { remaining: number },
  path: string,
  maxBytes: number,
  handler: XmlHandler,
  deadline: Deadline,
): XlsxReadFailure | 'scanned' | null {
  const entry = directory.entries.get(path);
  if (entry === undefined) return null;
  const data = readZipEntry(bytes, directory, entry, budget, maxBytes);
  if (!data.ok) return data;
  if (deadline.expired()) return { ok: false, reason: 'unsafe_content' };
  try {
    scanXml(decodeUtf8(data.data), handler, deadline);
  } catch (error) {
    if (error instanceof XmlReadError) {
      return { ok: false, reason: error.reason };
    }
    throw error;
  }
  return 'scanned';
}

/**
 * Checks the ZIP directory, macro parts and `[Content_Types].xml` only: the
 * cheap test the file inspector needs before any sheet is inflated.
 */
function checkPackage(
  bytes: Uint8Array,
  budget: { remaining: number },
  deadline: Deadline,
): PackageCheck {
  const directory = readZipDirectory(bytes);
  if (!directory.ok) return directory;
  for (const name of directory.entries.keys()) {
    if (vbaProjectName.test(name)) {
      return { ok: false, reason: 'macro_enabled' };
    }
  }
  // Written from the scan callback, so a mutable record keeps the narrowing honest.
  const found: { macro: boolean; workbookPath: string | null } = {
    macro: false,
    workbookPath: null,
  };
  const scanned = scanPart(
    bytes,
    directory,
    budget,
    '[Content_Types].xml',
    XLSX_MAX_METADATA_BYTES,
    {
      open: (_name, attributes) => {
        const contentType = attributes.ContentType ?? '';
        if (macroContent.test(contentType)) {
          found.macro = true;
          return true;
        }
        if (contentType === SPREADSHEET_MAIN_CONTENT_TYPE) {
          found.workbookPath = resolveTarget('', attributes.PartName ?? '');
        }
        return undefined;
      },
    },
    deadline,
  );
  if (scanned === null) return { ok: false, reason: 'not_spreadsheet' };
  if (scanned !== 'scanned') return scanned;
  if (found.macro) return { ok: false, reason: 'macro_enabled' };
  if (found.workbookPath === null) {
    return { ok: false, reason: 'not_spreadsheet' };
  }
  return { directory, ok: true, workbookPath: found.workbookPath };
}

/**
 * An XLSX workbook read in memory. Formulas are never evaluated: a formula
 * cell is marked and its cached value is not trusted by the mapping. Every
 * part is inflated with a cap and scanned under one wall-clock budget.
 */
export class XlsxWorkbook {
  private sharedStrings: readonly string[] | null = null;

  private constructor(
    private readonly bytes: Uint8Array,
    private readonly directory: ZipDirectory,
    private readonly budget: { remaining: number },
    private readonly deadline: Deadline,
    public readonly sheets: readonly SheetReference[],
    public readonly date1904: boolean,
    private readonly sharedStringsPath: string | null,
  ) {}

  /** ZIP limits, macro content and the spreadsheetml main part only. */
  public static inspect(
    bytes: Uint8Array,
    options: XlsxOpenOptions = {},
  ): Readonly<{ ok: true }> | XlsxOpenFailure {
    const checked = checkPackage(
      bytes,
      { remaining: ZIP_MAX_TOTAL_INFLATED_BYTES },
      deadlineOf(options),
    );
    return checked.ok ? { ok: true } : checked;
  }

  public static open(
    bytes: Uint8Array,
    options: XlsxOpenOptions = {},
  ): Readonly<{ ok: true; workbook: XlsxWorkbook }> | XlsxOpenFailure {
    const deadline = deadlineOf(options);
    const budget = { remaining: ZIP_MAX_TOTAL_INFLATED_BYTES };
    const checked = checkPackage(bytes, budget, deadline);
    if (!checked.ok) return checked;
    const { directory, workbookPath } = checked;
    const metadata = (
      path: string,
      handler: XmlHandler,
    ): XlsxReadFailure | 'scanned' =>
      scanPart(
        bytes,
        directory,
        budget,
        path,
        XLSX_MAX_METADATA_BYTES,
        handler,
        deadline,
      ) ?? unreadable;

    let date1904 = false;
    const declared: { name: string; id: string }[] = [];
    const workbook = metadata(workbookPath, {
      open: (name, attributes) => {
        if (name === 'workbookPr') {
          const flag = attributes.date1904 ?? '';
          date1904 = flag === '1' || flag === 'true';
        } else if (name === 'sheet' && declared.length < XLSX_MAX_SHEETS) {
          declared.push({
            id: attributes.id ?? '',
            name: attributes.name ?? '',
          });
        }
        return undefined;
      },
    });
    if (workbook !== 'scanned') return workbook;

    const base = folderOf(workbookPath);
    const fileName = workbookPath.slice(
      base.length === 0 ? 0 : base.length + 1,
    );
    const targets = new Map<string, string>();
    const relations: { sharedStringsPath: string | null; unsafe: boolean } = {
      sharedStringsPath: null,
      unsafe: false,
    };
    const rels = metadata(
      `${base === '' ? '' : `${base}/`}_rels/${fileName}.rels`,
      {
        open: (name, attributes) => {
          if (name !== 'Relationship') return undefined;
          const type = attributes.Type ?? '';
          const worksheet = type.endsWith('/worksheet');
          const strings = type.endsWith('/sharedStrings');
          if (
            (!worksheet && !strings) ||
            attributes.TargetMode === 'External'
          ) {
            return undefined;
          }
          const target = resolveTarget(base, attributes.Target ?? '');
          if (target === null) {
            relations.unsafe = true;
            return true;
          }
          if (worksheet) targets.set(attributes.Id ?? '', target);
          else relations.sharedStringsPath = target;
          return undefined;
        },
      },
    );
    if (rels !== 'scanned') return rels;
    if (relations.unsafe) return { ok: false, reason: 'unsafe_content' };
    const sheets: SheetReference[] = [];
    for (const sheet of declared) {
      const path = targets.get(sheet.id);
      // Chart sheets and dialog sheets have no worksheet target; skip them.
      if (path !== undefined && sheet.name.trim().length > 0) {
        sheets.push({ name: sheet.name, path });
      }
    }
    if (sheets.length === 0) return unreadable;
    return {
      ok: true,
      workbook: new XlsxWorkbook(
        bytes,
        directory,
        budget,
        deadline,
        sheets,
        date1904,
        relations.sharedStringsPath,
      ),
    };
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
    let inRow = false;
    const scanned = this.scan(sheet.path, ZIP_MAX_TOTAL_INFLATED_BYTES, {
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
          inRow = false;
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
          // Rows and cells never nest: stop at the first impossible tag.
          if (inRow || cell !== null) {
            throw new XmlReadError('unreadable_content');
          }
          inRow = !selfClosing;
          const declaredRow = Number.parseInt(attributes.r ?? '', 10);
          rowNumber =
            Number.isSafeInteger(declaredRow) && declaredRow > rowNumber
              ? declaredRow
              : rowNumber + 1;
          if (rowNumber > EXCEL_MAX_ROWS) {
            throw new XmlReadError('unreadable_content');
          }
          cells = [];
          column = -1;
        } else if (name === 'c') {
          if (cell !== null) throw new XmlReadError('unreadable_content');
          const declaredColumn = columnOfReference(attributes.r ?? '');
          // Cells of a row go left to right, inside Excel's 16 384 columns.
          if (declaredColumn !== null && declaredColumn <= column) {
            throw new XmlReadError('unreadable_content');
          }
          column = declaredColumn ?? column + 1;
          if (column >= EXCEL_MAX_COLUMNS) {
            throw new XmlReadError('unreadable_content');
          }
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
        if (capture === 'value') cell.value = appendCapped(cell.value, text);
        else cell.inline = appendCapped(cell.inline, text);
        return undefined;
      },
    });
    if (scanned !== 'scanned') return scanned;
    return { ok: true, sheet: { name: sheet.name, overflow, rows } };
  }

  private scan(
    path: string,
    maxBytes: number,
    handler: XmlHandler,
  ): XlsxReadFailure | 'scanned' {
    return (
      scanPart(
        this.bytes,
        this.directory,
        this.budget,
        path,
        maxBytes,
        handler,
        this.deadline,
      ) ?? unreadable
    );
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
    const strings: string[] = [];
    let current: string | null = null;
    let capture = false;
    let phonetic = 0;
    const scanned = this.scan(
      this.sharedStringsPath,
      XLSX_MAX_SHARED_STRINGS_BYTES,
      {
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
          if (capture && current !== null) {
            current = appendCapped(current, text);
          }
          return undefined;
        },
      },
    );
    if (scanned !== 'scanned') return scanned;
    this.sharedStrings = strings;
    return strings;
  }
}

/**
 * The cell as text. A shared-string index outside the table makes the
 * workbook unreadable; a boolean is the text `TRUE`/`FALSE`, never a number,
 * so it can never become an amount or a date serial.
 */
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
      const raw = cell.value.trim();
      const index = /^\d{1,9}$/u.test(raw) ? Number(raw) : -1;
      const text = strings[index];
      if (text === undefined) throw new XmlReadError('unreadable_content');
      return { formula: cell.formula, numeric: false, text };
    }
    case 'inlineStr':
      return { formula: cell.formula, numeric: false, text: cell.inline };
    case 'n':
      return { formula: cell.formula, numeric: true, text: cell.value.trim() };
    case 'b': {
      const raw = cell.value.trim();
      return {
        formula: cell.formula,
        numeric: false,
        text: raw === '' ? '' : raw === '0' ? 'FALSE' : 'TRUE',
      };
    }
    default:
      // str (formula text), e (error such as #N/A), d (ISO date text).
      return { formula: cell.formula, numeric: false, text: cell.value };
  }
}
