/**
 * Common table model for tabular statements (CSV, XLSX). Cells are text as
 * written; nothing is evaluated. `numeric` marks a spreadsheet number cell
 * (its text is the stored value), `formula` a cell computed by a formula.
 */
export type TableCell = Readonly<{
  text: string;
  numeric: boolean;
  formula: boolean;
}>;

export type TableRow = Readonly<{
  /** 1-based row number in the sheet (or record number in a CSV). */
  number: number;
  /** Cells by 0-based column; missing cells are empty. */
  cells: readonly (TableCell | undefined)[];
}>;

export type TableSheet = Readonly<{
  name: string;
  /** Non-empty rows in ascending order. */
  rows: readonly TableRow[];
  /** More non-empty rows existed than were read. */
  overflow: boolean;
}>;

export type StatementTable = Readonly<{
  sheets: readonly TableSheet[];
  /** Workbook dates count from 1904 (XLSX `date1904`). */
  date1904: boolean;
  /** Comma-separated text: a dot decimal is the default convention. */
  commaSeparated: boolean;
}>;

export function textCell(text: string): TableCell {
  return { formula: false, numeric: false, text };
}

export function cellText(cell: TableCell | undefined): string {
  return cell?.text ?? '';
}

export function isBlankRow(row: TableRow): boolean {
  return row.cells.every(
    (cell) => cell === undefined || (cell.text.trim() === '' && !cell.formula),
  );
}
