import type { ImportMapping } from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import { CsvStatementParser } from '../csv/csv-statement-parser.js';
import {
  normalizeMappedDate,
  normalizeSpreadsheetNumber,
  spreadsheetSerialToCivilDate,
  suggestMapping,
} from './column-mapping.js';

const csv = new CsvStatementParser();
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function mapping(overrides: Partial<ImportMapping>): ImportMapping {
  return {
    columns: { amount: 2, date: 0, description: 1 },
    dateFormat: 'auto',
    decimalConvention: 'auto',
    headerRow: 1,
    version: 1,
    ...overrides,
  };
}

describe('column mapping (US-073, RF-076)', () => {
  it('reads spreadsheet numbers exactly, without float artefacts', () => {
    expect(normalizeSpreadsheetNumber('82.349999999999994')).toBe('82.35');
    expect(normalizeSpreadsheetNumber('-0.10000000000000001')).toBe('-0.1');
    expect(normalizeSpreadsheetNumber('1500')).toBe('1500');
    expect(normalizeSpreadsheetNumber('1.5E3')).toBe('1500');
    expect(normalizeSpreadsheetNumber('1.2345E-2')).toBe('0.012345');
    expect(normalizeSpreadsheetNumber('9.9999999999999999E2')).toBe('1000');
    expect(normalizeSpreadsheetNumber('0')).toBe('0');
    expect(normalizeSpreadsheetNumber('1E400')).toBeNull();
    expect(normalizeSpreadsheetNumber('abc')).toBeNull();
  });

  it('converts 1900 and 1904 serials with integer day arithmetic', () => {
    expect(spreadsheetSerialToCivilDate('1', false)).toBe('1900-01-01');
    expect(spreadsheetSerialToCivilDate('59', false)).toBe('1900-02-28');
    expect(spreadsheetSerialToCivilDate('60', false)).toBeNull();
    expect(spreadsheetSerialToCivilDate('61', false)).toBe('1900-03-01');
    expect(spreadsheetSerialToCivilDate('45658', false)).toBe('2025-01-01');
    expect(spreadsheetSerialToCivilDate('45658.99999', false)).toBe(
      '2025-01-01',
    );
    expect(spreadsheetSerialToCivilDate('0', true)).toBe('1904-01-01');
    expect(spreadsheetSerialToCivilDate('44196', true)).toBe('2025-01-01');
    expect(spreadsheetSerialToCivilDate('0', false)).toBeNull();
    expect(spreadsheetSerialToCivilDate('2958466', false)).toBeNull();
  });

  it('reads text dates under the chosen format', () => {
    expect(normalizeMappedDate('3/7/2026', 'dd/mm/yyyy')).toBe('2026-07-03');
    expect(normalizeMappedDate('3/7/2026', 'mm/dd/yyyy')).toBe('2026-03-07');
    expect(normalizeMappedDate('2026/7/3', 'yyyy-mm-dd')).toBe('2026-07-03');
    expect(normalizeMappedDate('30/11/2026', 'auto')).toBe('2026-11-30');
    expect(normalizeMappedDate('junk', 'dd/mm/yyyy')).toBe('junk');
  });

  it('suggests a mapping from header aliases only when it is complete', () => {
    expect(suggestMapping(['Data', 'Histórico', 'Débito', 'Crédito'])).toEqual(
      mapping({ columns: { credit: 3, date: 0, debit: 2, description: 1 } }),
    );
    expect(suggestMapping(['Data', 'Descrição', 'Débito'])).toBeNull();
    expect(suggestMapping(['a', 'b', 'c'])).toBeNull();
  });

  it('stages a CSV with unknown headers once the columns are mapped', () => {
    const bytes = encode(
      'Quando;O quê;Quanto;Ref\n01/11/2026;Synthetic rent;-1.234,56;R-1\n02/11/2026;"=HYPERLINK(""x"")";10,00;R-2\n',
    );
    expect(csv.parse({ bytes, maxRows: 10 })).toEqual({
      ok: false,
      reason: 'unknown_columns',
    });
    expect(
      csv.parse({
        bytes,
        mapping: mapping({
          columns: { amount: 2, date: 0, description: 1, externalId: 3 },
        }),
        maxRows: 10,
      }),
    ).toEqual({
      ok: true,
      rows: [
        {
          amount: '-1234.56',
          counterpartyName: null,
          date: '2026-11-01',
          description: 'Synthetic rent',
          externalId: 'R-1',
          rowNumber: 1,
        },
        {
          amount: '10.00',
          counterpartyName: null,
          date: '2026-11-02',
          description: '=HYPERLINK("x")',
          externalId: 'R-2',
          rowNumber: 2,
        },
      ],
    });
  });

  it('maps CSV debit and credit with an explicit convention and header row', () => {
    const bytes = encode(
      'Synthetic bank export\nDia,Texto,Saída,Entrada\n11/02/2026,Synthetic fee,"1,234.50",\n11/03/2026,Synthetic refund,,-3.00\n',
    );
    const result = csv.parse({
      bytes,
      mapping: mapping({
        columns: { credit: 3, date: 0, debit: 2, description: 1 },
        dateFormat: 'mm/dd/yyyy',
        decimalConvention: 'dot',
        headerRow: 2,
      }),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [
        { amount: '-1234.50', date: '2026-11-02' },
        { amount: null, date: '2026-11-03', issues: ['invalid_amount'] },
      ],
    });
  });

  it('fails a mapping that points past the header', () => {
    expect(
      csv.parse({
        bytes: encode('a;b\n1;2\n'),
        mapping: mapping({}),
        maxRows: 10,
      }),
    ).toEqual({ ok: false, reason: 'unknown_columns' });
  });

  it('previews a CSV with its labels, samples and suggestion', () => {
    expect(
      csv.preview({
        bytes: encode(
          'Data;Descrição;Valor\n01/11/2026;A;1,00\n02/11/2026;B;2,00\n',
        ),
      }),
    ).toEqual({
      ok: true,
      sheets: [
        {
          columns: ['Data', 'Descrição', 'Valor'],
          name: 'CSV',
          sampleRows: [
            ['01/11/2026', 'A', '1,00'],
            ['02/11/2026', 'B', '2,00'],
          ],
        },
      ],
      suggestedMapping: mapping({}),
    });
  });
});
