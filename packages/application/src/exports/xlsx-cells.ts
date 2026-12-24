import type { ExportRow } from './build-export.js';
import type { ExportField } from './export-contract.js';
import { XlsxLimitError } from './export-errors.js';
import {
  brazilianDate,
  exportZoneOf,
  localTimeAt,
} from './export-local-time.js';
import {
  isExportMoney,
  type ExportFieldKind,
  type ExportValue,
} from './export-values.js';

/** Longest text of one Excel cell, in UTF-16 code units. */
export const XLSX_MAX_CELL_TEXT = 32_767;
/** Decimal digits an Excel number keeps; it is an IEEE 754 double. */
const EXCEL_DIGITS = 15;
/** Excel accepts 200 to 250 custom formats, depending on its language. */
const MAX_CUSTOM_FORMATS = 200;
const FIRST_CUSTOM_FORMAT = 164;
/** Before 1 March 1900 Excel serials are off by one or do not exist. */
const FIRST_SERIAL = 61;
/** 31 December 9999, the last date of Excel. */
const LAST_SERIAL = 2_958_465;
const UNIX_EPOCH_SERIAL = 25_569;
const DAY_IN_SECONDS = 86_400;

const DATE_FORMAT = 'dd\\/mm\\/yyyy';
const MONTH_FORMAT = 'mm\\/yyyy';
const INSTANT_FORMAT = 'dd\\/mm\\/yyyy\\ hh:mm:ss';

/** Everything of a `<c>` after its reference, or null for no cell. */
export type XlsxCell = string | null;

const TEXT_STYLE = 1;
const HEADER_STYLE = 2;
const FIXED_STYLES = 3;

/** Cell styles in use; known only after the last sheet is written. */
export class XlsxStyles {
  private readonly formats = new Map<string, number>();

  /** Dates come first: without a format they would show as plain numbers. */
  public constructor() {
    for (const format of [DATE_FORMAT, MONTH_FORMAT, INSTANT_FORMAT])
      this.of(format);
  }

  /** Style of a number format; the general one when Excel's room is over. */
  public of(format: string): number {
    const known = this.formats.get(format);
    if (known !== undefined) return known;
    if (this.formats.size >= MAX_CUSTOM_FORMATS) return 0;
    const style = FIXED_STYLES + this.formats.size;
    this.formats.set(format, style);
    return style;
  }

  public xml(): string {
    const formats = [...this.formats.keys()];
    const numberFormats = formats
      .map(
        (format, index) =>
          `<numFmt numFmtId="${String(FIRST_CUSTOM_FORMAT + index)}" formatCode="${escapeXml(format)}"/>`,
      )
      .join('');
    const styles = formats
      .map(
        (_, index) =>
          `<xf numFmtId="${String(FIRST_CUSTOM_FORMAT + index)}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`,
      )
      .join('');
    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      (formats.length === 0
        ? ''
        : `<numFmts count="${String(formats.length)}">${numberFormats}</numFmts>`) +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      `<cellXfs count="${String(FIXED_STYLES + formats.length)}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
      // Format 49 is "Text": editing the cell does not turn it into a formula.
      '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      `<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>${styles}</cellXfs>` +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
    );
  }
}

/** Most cells are ids, dates and codes, which need no escape. */
const NEEDS_ESCAPE = /[&<>"_\p{Cc}\p{Cs}\uFFFE\uFFFF]/u;

/**
 * XML text of a value. What XML 1.0 forbids, plus the carriage return that a
 * parser would drop, uses the `_xHHHH_` form of ECMA-376. A literal `_xHHHH`
 * has its underscore escaped even without the last one, because the escape of
 * the next character would complete the form.
 */
export function escapeXml(value: string): string {
  if (!NEEDS_ESCAPE.test(value)) return value;
  return value
    .replace(/_(?=x[0-9a-f]{4})/giu, '_x005F_')
    .replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, (character) =>
      character === '\t' || character === '\n'
        ? character
        : `_x${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`,
    )
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** An inline string: Excel shows it as it is and never evaluates it. */
export function textCell(value: string, style: number = TEXT_STYLE): XlsxCell {
  if (value.length > XLSX_MAX_CELL_TEXT) throw new XlsxLimitError('cell_text');
  return ` t="inlineStr" s="${String(style)}"><is><t xml:space="preserve">${escapeXml(value)}</t></is>`;
}

export const headerCell = (value: string): XlsxCell =>
  textCell(value, HEADER_STYLE);

export function booleanCell(value: boolean): XlsxCell {
  return ` t="b"><v>${value ? '1' : '0'}</v>`;
}

export function integerCell(value: number, styles: XlsxStyles): XlsxCell {
  return decimalCell(String(value), styles);
}

/** Civil date `YYYY-MM-DD` as an Excel date shown as `DD/MM/YYYY`. */
export function dateCell(date: string, styles: XlsxStyles): XlsxCell {
  return (
    serialCell(date, 0, DATE_FORMAT, styles) ?? textCell(brazilianDate(date))
  );
}

/** Instant as the local date and time of the zone, down to the second. */
export function instantCell(
  instant: string,
  zone: string,
  styles: XlsxStyles,
): XlsxCell {
  const { date, time } = localTimeAt(instant, zone);
  const [hours = 0, minutes = 0, seconds = 0] = time.split(':').map(Number);
  return (
    serialCell(
      date,
      hours * 3600 + minutes * 60 + seconds,
      INSTANT_FORMAT,
      styles,
    ) ?? textCell(`${brazilianDate(date)} ${time}`)
  );
}

/**
 * Column titles of a field: the pt-BR form first, then the exact one. Money
 * has a number column per currency, so a sum never mixes them; without a list
 * of currencies its first column is text.
 */
export function fieldHeaders(
  kind: ExportFieldKind,
  label: string,
  currencies: readonly string[] | null = null,
): readonly string[] {
  switch (kind) {
    case 'money':
      return [
        ...(currencies?.map((currency) => `${label} (${currency})`) ?? [label]),
        `${label} (moeda)`,
        `${label} (valor exato)`,
      ];
    case 'decimal':
      return [label, `${label} (valor exato)`];
    case 'date':
    case 'month':
      return [label, `${label} (ISO)`];
    case 'instant':
      return [label, `${label} (UTC)`];
    default:
      return [label];
  }
}

const NO_CELLS: readonly XlsxCell[] = [];

/** Cells of a field, in the order of `fieldHeaders`; none for null. */
export function fieldCells(
  field: ExportField,
  values: ExportRow['values'],
  exportZone: string,
  styles: XlsxStyles,
  currencies: readonly string[] | null = null,
): readonly XlsxCell[] {
  const value: ExportValue = values[field.name] ?? null;
  if (value === null) return NO_CELLS;
  if (typeof value === 'boolean') return [booleanCell(value)];
  if (typeof value === 'number') return [integerCell(value, styles)];
  if (typeof value === 'string')
    switch (field.kind) {
      case 'decimal':
        return [decimalCell(value, styles), textCell(value)];
      case 'date':
        return [dateCell(value, styles), textCell(value)];
      case 'month':
        return [monthCell(value, styles), textCell(value)];
      case 'instant':
        return [
          instantCell(value, exportZoneOf(field, values, exportZone), styles),
          textCell(value),
        ];
      default:
        return [textCell(value)];
    }
  if (field.kind === 'money' && isExportMoney(value))
    return [
      ...(currencies?.map((currency) =>
        currency === value.currency
          ? decimalCell(value.amount, styles, currency)
          : null,
      ) ?? [textCell(brazilianDecimal(value.amount, value.currency))]),
      textCell(value.currency),
      textCell(value.amount),
    ];
  return [
    textCell(
      field.kind !== 'document' && Array.isArray(value)
        ? value.join(', ')
        : JSON.stringify(value),
    ),
  ];
}

/**
 * The decimal digits go to the file as they are, never through a JavaScript
 * number. Excel reads them as a double, so an amount with more digits than a
 * double keeps is shown as pt-BR text instead of a rounded number.
 */
function decimalCell(
  value: string,
  styles: XlsxStyles,
  currency: string | null = null,
): XlsxCell {
  const [, fraction = ''] = value.split('.');
  const digits = value.replace(/[-.]/gu, '').replace(/^0+|0+$/gu, '');
  if (digits.length > EXCEL_DIGITS)
    return textCell(brazilianDecimal(value, currency));
  const unit =
    currency === null
      ? ''
      : `${currency === 'BRL' ? '[$R$-416]' : `[$${currency}]`}\\ `;
  const grouped = currency === null && fraction === '' ? '0' : '#,##0';
  const format = `${unit}${grouped}${fraction === '' ? '' : `.${'0'.repeat(Math.min(fraction.length, 30))}`}`;
  return ` s="${String(styles.of(format))}"><v>${value}</v>`;
}

function brazilianDecimal(value: string, currency: string | null): string {
  const negative = value.startsWith('-');
  const [whole = '', fraction] = value.slice(negative ? 1 : 0).split('.');
  const unit =
    currency === null ? '' : `${currency === 'BRL' ? 'R$' : currency} `;
  return `${negative ? '-' : ''}${unit}${whole.replace(/\B(?=(?:\d{3})+$)/gu, '.')}${fraction === undefined ? '' : `,${fraction}`}`;
}

function monthCell(month: string, styles: XlsxStyles): XlsxCell {
  const [year = '', number = ''] = month.split('-');
  return (
    serialCell(`${month}-01`, 0, MONTH_FORMAT, styles) ??
    textCell(`${number}/${year}`)
  );
}

function serialCell(
  date: string,
  seconds: number,
  format: string,
  styles: XlsxStyles,
): XlsxCell {
  const days =
    Date.parse(`${date}T00:00:00.000Z`) / (DAY_IN_SECONDS * 1000) +
    UNIX_EPOCH_SERIAL;
  // Not a number for a year of five digits, reached only by a time zone.
  if (!(days >= FIRST_SERIAL && days < LAST_SERIAL + 1)) return null;
  return ` s="${String(styles.of(format))}"><v>${String(days + seconds / DAY_IN_SECONDS)}</v>`;
}
