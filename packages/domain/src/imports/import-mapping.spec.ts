import { describe, expect, it } from 'vitest';

import {
  canonicalImportMappingJson,
  InvalidImportMappingError,
  parseImportMapping,
} from './import-mapping.js';

const valid = {
  columns: { amount: 2, date: 0, description: 1 },
  dateFormat: 'auto',
  decimalConvention: 'auto',
  headerRow: 1,
  version: 1,
};

describe('parseImportMapping (US-073, RF-076)', () => {
  it('accepts amount or debit and credit forms', () => {
    expect(parseImportMapping(valid)).toEqual(valid);
    expect(
      parseImportMapping({
        ...valid,
        columns: {
          counterparty: 5,
          credit: 3,
          date: 0,
          debit: 2,
          description: 1,
        },
        sheet: ' Extrato ',
      }),
    ).toMatchObject({
      columns: { counterparty: 5, credit: 3, debit: 2 },
      sheet: 'Extrato',
    });
  });

  it.each([
    ['a non-object', 'x'],
    ['an unknown version', { ...valid, version: 2 }],
    ['an unknown key', { ...valid, values: ['1'] }],
    ['a missing date', { ...valid, columns: { amount: 2, description: 1 } }],
    ['amount and debit', { ...valid, columns: { ...valid.columns, debit: 3 } }],
    [
      'debit without credit',
      { ...valid, columns: { date: 0, debit: 2, description: 1 } },
    ],
    [
      'a repeated column',
      { ...valid, columns: { amount: 1, date: 0, description: 1 } },
    ],
    ['a negative index', { ...valid, columns: { ...valid.columns, kind: -1 } }],
    [
      'an index past 99',
      { ...valid, columns: { ...valid.columns, kind: 100 } },
    ],
    ['a zero header row', { ...valid, headerRow: 0 }],
    ['a bad convention', { ...valid, decimalConvention: 'comma' }],
    ['a bad date format', { ...valid, dateFormat: 'dd-mm-yy' }],
    ['an empty sheet', { ...valid, sheet: '  ' }],
  ])('rejects %s', (_, value) => {
    expect(() => parseImportMapping(value)).toThrow(InvalidImportMappingError);
  });

  it('serializes with sorted keys', () => {
    expect(canonicalImportMappingJson(parseImportMapping(valid))).toBe(
      '{"columns":{"amount":2,"date":0,"description":1},"dateFormat":"auto","decimalConvention":"auto","headerRow":1,"version":1}',
    );
  });
});
