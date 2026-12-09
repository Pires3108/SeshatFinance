import { Currency, stageImportRow, type ImportMapping } from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import {
  formula,
  inline,
  n,
  row,
  s,
  xlsxEntries,
  xlsxFixture,
  zipFixture,
} from '../testing/xlsx-builder.fixture.js';
import { XlsxStatementParser } from './xlsx-statement-parser.js';
import { XlsxWorkbook } from './xlsx-workbook.js';

const parser = new XlsxStatementParser();
const strings = [
  'Data',
  'Histórico',
  'Valor',
  'Synthetic salary',
  'Synthetic market',
];
const statement =
  row(1, [s('A1', 0), s('B1', 1), s('C1', 2)]) +
  row(2, [n('A2', '46326'), s('B2', 3), n('C2', '1500')]) +
  row(3, [
    inline('A3', '30/11/2026'),
    s('B3', 4),
    n('C3', '-82.349999999999994'),
  ]);

/**
 * About `target` characters of `unit` runs split by comments of
 * pseudo-random hex, so the part deflates well but stays under a ratio of
 * 100 (the shape of the code-review bombs).
 */
function fragmented(unit: string, runs: number, target: number): string {
  const parts: string[] = [];
  let size = 0;
  let seed = 7;
  while (size < target) {
    let noise = '';
    for (let index = 0; index < 220; index += 1) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      noise += (seed >> 16).toString(16).slice(-1);
    }
    const chunk = `${unit.repeat(runs)}<!--${noise}-->`;
    parts.push(chunk);
    size += chunk.length;
  }
  return parts.join('');
}

function replacing(
  sheets: Parameters<typeof xlsxEntries>[0]['sheets'],
  name: string,
  data: string,
): Uint8Array {
  return zipFixture(
    xlsxEntries({ sheets }).map((entry) =>
      entry.name === name ? { ...entry, data } : entry,
    ),
  );
}

function mapping(overrides: Partial<ImportMapping> = {}): ImportMapping {
  return {
    columns: { amount: 2, date: 0, description: 1 },
    dateFormat: 'auto',
    decimalConvention: 'auto',
    headerRow: 1,
    version: 1,
    ...overrides,
  };
}

describe('XlsxStatementParser (US-073)', () => {
  it('reads shared strings, inline strings, date serials and exact numbers', () => {
    const bytes = xlsxFixture({
      sharedStrings: strings,
      sheets: [{ name: 'Extrato', rows: statement }],
    });
    const expected = {
      ok: true,
      rows: [
        {
          amount: '1500',
          counterpartyName: null,
          date: '2026-10-31',
          description: 'Synthetic salary',
          externalId: null,
          rowNumber: 1,
        },
        {
          amount: '-82.35',
          counterpartyName: null,
          date: '2026-11-30',
          description: 'Synthetic market',
          externalId: null,
          rowNumber: 2,
        },
      ],
    };
    expect(parser.parse({ bytes, maxRows: 10 })).toEqual(expected);
    expect(parser.parse({ bytes, mapping: mapping(), maxRows: 10 })).toEqual(
      expected,
    );
  });

  it('previews every sheet with labels, samples and a suggested mapping', () => {
    const bytes = xlsxFixture({
      sharedStrings: strings,
      sheets: [
        { name: 'Extrato', rows: statement },
        { name: 'Notas', rows: row(1, [inline('A1', 'Synthetic note')]) },
      ],
    });
    expect(parser.preview({ bytes })).toEqual({
      ok: true,
      sheets: [
        {
          columns: ['Data', 'Histórico', 'Valor'],
          name: 'Extrato',
          sampleRows: [
            ['46326', 'Synthetic salary', '1500'],
            ['30/11/2026', 'Synthetic market', '-82.349999999999994'],
          ],
        },
        { columns: ['Synthetic note'], name: 'Notas', sampleRows: [] },
      ],
      suggestedMapping: { ...mapping(), sheet: 'Extrato' },
    });
  });

  it('counts dates from 1904 when the workbook says so', () => {
    const bytes = xlsxFixture({
      date1904: true,
      sheets: [
        {
          name: 'Plan1',
          rows:
            row(1, [
              inline('A1', 'Date'),
              inline('B1', 'Memo'),
              inline('C1', 'Amount'),
            ]) +
            row(2, [n('A2', '0'), inline('B2', 'x'), n('C2', '1')]) +
            row(3, [n('A3', '44864'), inline('B3', 'y'), n('C3', '2')]),
        },
      ],
    });
    expect(parser.parse({ bytes, maxRows: 10 })).toMatchObject({
      ok: true,
      rows: [{ date: '1904-01-01' }, { date: '2026-10-31' }],
    });
  });

  it('never evaluates formulas and flags them on the mapped field', () => {
    const bytes = xlsxFixture({
      sharedStrings: strings,
      sheets: [
        {
          name: 'Extrato',
          rows:
            row(1, [s('A1', 0), s('B1', 1), s('C1', 2)]) +
            row(2, [
              n('A2', '46326'),
              s('B2', 3),
              formula('C2', 'SUM(C3:C9)', '999'),
            ]),
        },
      ],
    });
    expect(parser.parse({ bytes, maxRows: 10 })).toMatchObject({
      ok: true,
      rows: [{ issues: [{ code: 'formula_cell', field: 'amount' }] }],
    });
  });

  it('maps debit and credit columns on a chosen sheet and header row', () => {
    const bytes = xlsxFixture({
      sheets: [
        { name: 'Capa', rows: row(1, [inline('A1', 'Synthetic cover')]) },
        {
          name: 'Movimentos',
          rows:
            row(1, [inline('A1', 'Synthetic bank')]) +
            row(3, [
              inline('A3', 'Quando'),
              inline('B3', 'O quê'),
              inline('C3', 'Saída'),
              inline('D3', 'Entrada'),
            ]) +
            row(4, [
              inline('A4', '2026-11-01'),
              inline('B4', 'Synthetic rent'),
              n('C4', '1234.56'),
            ]) +
            row(5, [
              inline('A5', '2026-11-02'),
              inline('B5', 'Synthetic refund'),
              inline('D5', '10,50'),
            ]),
        },
      ],
    });
    const result = parser.parse({
      bytes,
      mapping: mapping({
        columns: { credit: 3, date: 0, debit: 2, description: 1 },
        dateFormat: 'yyyy-mm-dd',
        decimalConvention: 'pt-BR',
        headerRow: 3,
        sheet: 'Movimentos',
      }),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [
        { amount: '-1234.56', date: '2026-11-01', rowNumber: 1 },
        { amount: '10.50', date: '2026-11-02', rowNumber: 2 },
      ],
    });
  });

  it('reports unknown columns, a missing sheet and too many rows', () => {
    const bytes = xlsxFixture({
      sheets: [
        {
          name: 'Plan1',
          rows:
            row(1, [inline('A1', 'a'), inline('B1', 'b')]) +
            row(2, [inline('A2', '1')]) +
            row(3, [inline('A3', '2')]),
        },
      ],
    });
    expect(parser.parse({ bytes, maxRows: 10 })).toEqual({
      ok: false,
      reason: 'unknown_columns',
    });
    expect(
      parser.parse({
        bytes,
        mapping: mapping({ sheet: 'Outra' }),
        maxRows: 10,
      }),
    ).toEqual({ ok: false, reason: 'unknown_columns' });
    expect(
      parser.parse({
        bytes,
        mapping: mapping({ columns: { amount: 0, date: 1, description: 5 } }),
        maxRows: 10,
      }),
    ).toEqual({ ok: false, reason: 'unknown_columns' });
    expect(
      parser.parse({
        bytes,
        mapping: mapping({ columns: { amount: 1, date: 0, description: 1 } }),
        maxRows: 1,
      }),
    ).toEqual({ ok: false, reason: 'too_many_rows' });
  });

  describe('archive safety', () => {
    const sheets = [{ name: 'Plan1', rows: row(1, [inline('A1', 'x')]) }];
    const read = (bytes: Uint8Array): unknown =>
      parser.parse({ bytes, maxRows: 10 });

    it('refuses a zip bomb by compression ratio', () => {
      const entries = xlsxEntries({ sheets });
      const bomb = zipFixture([
        ...entries,
        { data: new Uint8Array(2 * 1024 * 1024), name: 'xl/media/zeros.bin' },
      ]);
      expect(read(bomb)).toEqual({ ok: false, reason: 'unsafe_content' });
    });

    it('caps inflation at the declared size', () => {
      const entries = xlsxEntries({ sheets }).map((entry) =>
        entry.name === 'xl/worksheets/sheet1.xml'
          ? {
              ...entry,
              data: `<worksheet><sheetData>${'<row r="1"></row>'.repeat(5000)}</sheetData></worksheet>`,
              declaredSize: 2048,
            }
          : entry,
      );
      expect(read(zipFixture(entries))).toEqual({
        ok: false,
        reason: 'unsafe_content',
      });
    });

    it('refuses too many entries, traversal, encryption and macros', () => {
      const entries = xlsxEntries({ sheets });
      const many = Array.from({ length: 200 }, (_, index) => ({
        data: 'x',
        name: `xl/media/f${String(index)}.txt`,
      }));
      expect(read(zipFixture([...entries, ...many]))).toEqual({
        ok: false,
        reason: 'unsafe_content',
      });
      expect(
        read(
          zipFixture([...entries, { data: 'x', name: 'xl/../../evil.xml' }]),
        ),
      ).toEqual({ ok: false, reason: 'unsafe_content' });
      expect(
        read(
          zipFixture([
            ...entries,
            { data: 'x', flags: 1, name: 'xl/secret.xml' },
          ]),
        ),
      ).toEqual({ ok: false, reason: 'unsafe_content' });
      expect(
        read(
          xlsxFixture({
            extraEntries: [{ data: 'vba', name: 'xl/vbaProject.bin' }],
            sheets,
          }),
        ),
      ).toEqual({ ok: false, reason: 'unsafe_content' });
      expect(
        read(
          xlsxFixture({
            mainContentType:
              'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
            sheets,
          }),
        ),
      ).toEqual({ ok: false, reason: 'unsafe_content' });
    });

    it('reads an OLE file and a truncated ZIP as unreadable', () => {
      const ole = Uint8Array.from([
        0xd0,
        0xcf,
        0x11,
        0xe0,
        0xa1,
        0xb1,
        0x1a,
        0xe1,
        ...new Uint8Array(64),
      ]);
      expect(read(ole)).toEqual({ ok: false, reason: 'unreadable_content' });
      const whole = xlsxFixture({ sheets });
      expect(read(whole.subarray(0, whole.byteLength - 30))).toEqual({
        ok: false,
        reason: 'unreadable_content',
      });
    });

    it('refuses a DOCTYPE inside a part', () => {
      const entries = xlsxEntries({ sheets }).map((entry) =>
        entry.name === 'xl/worksheets/sheet1.xml'
          ? {
              ...entry,
              data: '<!DOCTYPE x [<!ENTITY a "b">]><worksheet><sheetData/></worksheet>',
            }
          : entry,
      );
      expect(
        parser.parse({
          bytes: zipFixture(entries),
          mapping: mapping(),
          maxRows: 10,
        }),
      ).toEqual({ ok: false, reason: 'unsafe_content' });
    });

    it('handles 5 MiB of adversarial input in well under a second', () => {
      const size = 5 * 1024 * 1024;
      const unclosed = '<c r="A1"><v>'.repeat(Math.floor(size / 13));
      const sheet = zipFixture(
        xlsxEntries({ sheets }).map((entry) =>
          entry.name === 'xl/worksheets/sheet1.xml'
            ? { ...entry, data: unclosed, method: 'store' as const }
            : entry,
        ),
      );
      const signatures = new Uint8Array(size);
      for (let index = 0; index + 4 <= size; index += 4) {
        signatures.set([0x50, 0x4b, 0x05, 0x06], index);
      }
      for (const bytes of [sheet, signatures]) {
        const started = performance.now();
        parser.parse({ bytes, mapping: mapping(), maxRows: 10 });
        parser.preview({ bytes });
        expect(performance.now() - started).toBeLessThan(1000);
      }
    });
  });

  describe('bounded work on hostile parts (code review)', () => {
    const sheets = [{ name: 'Plan1', rows: row(1, [inline('A1', 'x')]) }];
    const timed = <T>(work: () => T): Readonly<{ result: T; ms: number }> => {
      const started = performance.now();
      const result = work();
      return { ms: performance.now() - started, result };
    };

    it('refuses a 45 MiB metadata part without inflating it', () => {
      const bytes = replacing(
        sheets,
        '[Content_Types].xml',
        `<Types>${fragmented('<a/>', 2000, 45 * 1024 * 1024)}</Types>`,
      );
      expect(bytes.byteLength).toBeLessThan(5 * 1024 * 1024);
      const { ms, result } = timed(() => parser.preview({ bytes }));
      expect(result).toEqual({ ok: false, reason: 'unsafe_content' });
      expect(ms).toBeLessThan(500);
    });

    it('caps each metadata part at 1 MiB', () => {
      const bytes = replacing(
        sheets,
        '[Content_Types].xml',
        `<Types>${fragmented('<a/>', 2000, 2 * 1024 * 1024)}</Types>`,
      );
      const { ms, result } = timed(() => parser.preview({ bytes }));
      expect(result).toEqual({ ok: false, reason: 'unsafe_content' });
      expect(ms).toBeLessThan(500);
    });

    it('stops a compressed sheet of endless cells at the Excel grid', () => {
      const bytes = replacing(
        sheets,
        'xl/worksheets/sheet1.xml',
        `<worksheet><sheetData><row r="1">${fragmented('<c t="inlineStr"><is><t>0</t></is></c>', 60, 12 * 1024 * 1024)}</row></sheetData></worksheet>`,
      );
      expect(bytes.byteLength).toBeLessThan(5 * 1024 * 1024);
      const heapBefore = process.memoryUsage().heapUsed;
      const { ms, result } = timed(() => parser.preview({ bytes }));
      expect(result).toEqual({ ok: false, reason: 'unreadable_content' });
      expect(ms).toBeLessThan(1000);
      expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(
        256 * 1024 * 1024,
      );
    });

    it('keeps a huge fragmented value at the cell cap', () => {
      const bytes = replacing(
        sheets,
        'xl/worksheets/sheet1.xml',
        `<worksheet><sheetData><row r="1"><c r="A1"><v>${'9'.repeat(5000)}${fragmented('1<!---->', 300, 8 * 1024 * 1024)}</v></c></row></sheetData></worksheet>`,
      );
      const { ms, result } = timed(() => parser.preview({ bytes }));
      expect(ms).toBeLessThan(1000);
      expect(result).toMatchObject({ ok: true });
      const columns = result.ok ? result.sheets[0]?.columns : [];
      expect(columns?.[0]).toHaveLength(4096);
    });

    it('stops at the wall-clock budget as unsafe content', () => {
      let now = 0;
      const opened = XlsxWorkbook.open(
        xlsxFixture({
          sheets: [
            {
              name: 'Plan1',
              rows: Array.from({ length: 5000 }, (_, index) =>
                row(index + 1, [inline(`A${String(index + 1)}`, 'x')]),
              ).join(''),
            },
          ],
        }),
        { budgetMs: 10, clock: () => (now += 1) },
      );
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const sheet = opened.workbook.sheets[0];
      if (sheet === undefined) throw new Error('No sheet.');
      expect(opened.workbook.readSheet(sheet, 10_000)).toEqual({
        ok: false,
        reason: 'unsafe_content',
      });
    });

    it('reads a wrong CRC-32 or local name as unreadable', () => {
      const corrupt = (change: Record<string, unknown>): unknown =>
        parser.parse({
          bytes: zipFixture(
            xlsxEntries({
              sharedStrings: strings,
              sheets: [{ name: 'E', rows: statement }],
            }).map((entry) =>
              entry.name === 'xl/worksheets/sheet1.xml'
                ? { ...entry, ...change }
                : entry,
            ),
          ),
          maxRows: 10,
        });
      expect(corrupt({ crc: 1 })).toEqual({
        ok: false,
        reason: 'unreadable_content',
      });
      expect(corrupt({ localName: 'xl/worksheets/sheet9.xml' })).toEqual({
        ok: false,
        reason: 'unreadable_content',
      });
    });
  });

  it('never reads a boolean as an amount or a date', () => {
    const bytes = xlsxFixture({
      sharedStrings: strings,
      sheets: [
        {
          name: 'E',
          rows:
            row(1, [s('A1', 0), s('B1', 1), s('C1', 2)]) +
            row(2, [
              '<c r="A2" t="b"><v>1</v></c>',
              s('B2', 3),
              '<c r="C2" t="b"><v>0</v></c>',
            ]),
        },
      ],
    });
    const result = parser.parse({ bytes, maxRows: 10 });
    expect(result).toMatchObject({
      ok: true,
      rows: [{ amount: 'FALSE', date: 'TRUE' }],
    });
    const raw = result.ok ? result.rows[0] : undefined;
    if (raw === undefined) throw new Error('No row.');
    const staged = stageImportRow(raw, Currency.create('BRL', 2));
    expect(staged).toMatchObject({ amount: null, occurredOn: null });
    expect(staged.errors.map((error) => error.code)).toEqual(
      expect.arrayContaining(['invalid_amount', 'invalid_date']),
    );
  });

  it('reads a shared-string index outside the table as unreadable', () => {
    const bytes = xlsxFixture({
      sharedStrings: strings,
      sheets: [{ name: 'E', rows: statement + row(4, [s('A4', 99)]) }],
    });
    expect(parser.parse({ bytes, maxRows: 10 })).toEqual({
      ok: false,
      reason: 'unreadable_content',
    });
  });

  it('maps and previews a data column whose header cell is blank', () => {
    const bytes = xlsxFixture({
      sheets: [
        {
          name: 'E',
          rows:
            row(1, [inline('A1', 'Quando'), inline('B1', 'O quê')]) +
            row(2, [n('A2', '46326'), inline('B2', 'x'), n('C2', '10')]),
        },
      ],
    });
    expect(parser.preview({ bytes })).toMatchObject({
      sheets: [{ columns: ['Quando', 'O quê', ''] }],
    });
    expect(
      parser.parse({ bytes, mapping: mapping(), maxRows: 10 }),
    ).toMatchObject({
      ok: true,
      rows: [{ amount: '10', date: '2026-10-31' }],
    });
  });

  it('produces the same rows for the same bytes', () => {
    const bytes = xlsxFixture({
      sharedStrings: strings,
      sheets: [{ name: 'Extrato', rows: statement }],
    });
    expect(
      parser.parse({ bytes: Uint8Array.from(bytes), maxRows: 10 }),
    ).toEqual(parser.parse({ bytes, maxRows: 10 }));
  });
});
