import { crc32, deflateRawSync } from 'node:zlib';

/** Synthetic ZIP and XLSX bytes for tests only; never shipped in dist. */
export type ZipFixtureEntry = Readonly<{
  name: string;
  data: string | Uint8Array;
  /** Default: deflate. */
  method?: 'store' | 'deflate';
  /** Overrides the sizes written in the headers (to fake a lying entry). */
  declaredSize?: number;
  flags?: number;
  /** Overrides the CRC-32 written in both headers. */
  crc?: number;
  /** Overrides the name written in the local header only. */
  localName?: string;
}>;

function bytesOf(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

/** A plain ZIP (no ZIP64) with real CRC-32 values unless overridden. */
export function zipFixture(entries: readonly ZipFixtureEntry[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = bytesOf(entry.data);
    const stored = entry.method === 'store';
    const body = stored ? Buffer.from(raw) : deflateRawSync(raw);
    const name = Buffer.from(entry.name, 'utf8');
    const localName = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const checksum = entry.crc ?? crc32(raw);
    const size = entry.declaredSize ?? raw.byteLength;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(localName.byteLength, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.flags ?? 0, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, localName, body);
    centrals.push(central, name);
    offset += local.byteLength + localName.byteLength + body.byteLength;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

export type XlsxFixtureSheet = Readonly<{
  name: string;
  /** `<row>` elements of `<sheetData>`. */
  rows: string;
}>;

export type XlsxFixtureOptions = Readonly<{
  sheets: readonly XlsxFixtureSheet[];
  sharedStrings?: readonly string[];
  date1904?: boolean;
  mainContentType?: string;
  extraEntries?: readonly ZipFixtureEntry[];
}>;

const escape = (text: string): string =>
  text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

export const SPREADSHEET_MAIN =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';

/** The ZIP entries of a minimal workbook, before zipping. */
export function xlsxEntries(options: XlsxFixtureOptions): ZipFixtureEntry[] {
  const sheetOverrides = options.sheets
    .map(
      (_, index) =>
        `<Override PartName="/xl/worksheets/sheet${String(index + 1)}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join('');
  const entries: ZipFixtureEntry[] = [
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${options.mainContentType ?? SPREADSHEET_MAIN}"/>${sheetOverrides}</Types>`,
      name: '[Content_Types].xml',
    },
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      name: '_rels/.rels',
    },
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${options.date1904 === true ? '<workbookPr date1904="1"/>' : '<workbookPr/>'}<sheets>${options.sheets
        .map(
          (sheet, index) =>
            `<sheet name="${escape(sheet.name)}" sheetId="${String(index + 1)}" r:id="rId${String(index + 1)}"/>`,
        )
        .join('')}</sheets></workbook>`,
      name: 'xl/workbook.xml',
    },
    {
      data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${options.sheets
        .map(
          (_, index) =>
            `<Relationship Id="rId${String(index + 1)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${String(index + 1)}.xml"/>`,
        )
        .join(
          '',
        )}<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
      name: 'xl/_rels/workbook.xml.rels',
    },
    ...options.sheets.map((sheet, index) => ({
      data: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet.rows}</sheetData></worksheet>`,
      name: `xl/worksheets/sheet${String(index + 1)}.xml`,
    })),
  ];
  if (options.sharedStrings !== undefined) {
    entries.push({
      data: `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${String(options.sharedStrings.length)}">${options.sharedStrings
        .map((text) => `<si><t xml:space="preserve">${escape(text)}</t></si>`)
        .join('')}</sst>`,
      name: 'xl/sharedStrings.xml',
    });
  }
  return [...entries, ...(options.extraEntries ?? [])];
}

export function xlsxFixture(options: XlsxFixtureOptions): Uint8Array {
  return zipFixture(xlsxEntries(options));
}

/** Shared-string cell. */
export const s = (reference: string, index: number): string =>
  `<c r="${reference}" t="s"><v>${String(index)}</v></c>`;
/** Number cell. */
export const n = (reference: string, value: string): string =>
  `<c r="${reference}"><v>${value}</v></c>`;
/** Inline string cell. */
export const inline = (reference: string, text: string): string =>
  `<c r="${reference}" t="inlineStr"><is><t>${escape(text)}</t></is></c>`;
/** Formula cell with a cached value. */
export const formula = (
  reference: string,
  expression: string,
  cached: string,
): string =>
  `<c r="${reference}"><f>${escape(expression)}</f><v>${cached}</v></c>`;
export const row = (number: number, cells: readonly string[]): string =>
  `<row r="${String(number)}">${cells.join('')}</row>`;
