import type { ImportMapping } from '@seshat/domain';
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
