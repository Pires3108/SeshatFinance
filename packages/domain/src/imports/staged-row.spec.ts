import { describe, expect, it } from 'vitest';

import { Currency } from '../money/currency.js';
import {
  InvalidStagedRowError,
  isStagedRowValid,
  stageImportRow,
} from './staged-row.js';

const brl = Currency.create('BRL', 2);

describe('stageImportRow (RF-077, RN-038)', () => {
  it('normalizes a valid expense with the batch currency scale', () => {
    const row = stageImportRow(
      {
        amount: '-1234.5',
        counterpartyName: ' Synthetic Store ',
        date: '2026-11-30',
        description: ' Synthetic purchase ',
        externalId: 'ext-1',
        rowNumber: 1,
      },
      brl,
    );
    expect(row).toEqual({
      amount: '1234.50',
      counterpartyName: 'Synthetic Store',
      description: 'Synthetic purchase',
      errors: [],
      externalId: 'ext-1',
      kind: 'expense',
      occurredOn: '2026-11-30',
      rowNumber: 1,
    });
    expect(isStagedRowValid(row)).toBe(true);
  });

  it('treats a positive amount as income', () => {
    expect(
      stageImportRow(
        { amount: '10', date: '2026-01-02', description: 'x', rowNumber: 2 },
        brl,
      ),
    ).toMatchObject({ amount: '10.00', kind: 'income' });
  });

  it('reports each invalid field without keeping its raw value', () => {
    const row = stageImportRow(
      {
        amount: '=1+1',
        date: '31/02/2026',
        description: '   ',
        rowNumber: 3,
      },
      brl,
    );
    expect(row).toMatchObject({
      amount: null,
      description: null,
      kind: null,
      occurredOn: null,
    });
    expect(row.errors).toEqual([
      'invalid_date',
      'invalid_amount',
      'missing_description',
    ]);
  });

  it('rejects zero, missing and over-precise amounts', () => {
    const at = (amount: string | null): readonly string[] =>
      stageImportRow(
        { amount, date: '2026-01-02', description: 'x', rowNumber: 1 },
        brl,
      ).errors;
    expect(at('0.00')).toEqual(['zero_amount']);
    expect(at(null)).toEqual(['missing_amount']);
    expect(at('1.001')).toEqual(['invalid_amount']);
    expect(at('1e3')).toEqual(['invalid_amount']);
  });

  it('flags missing dates and over-long text', () => {
    const row = stageImportRow(
      {
        amount: '1',
        counterpartyName: 'c'.repeat(201),
        date: null,
        description: 'd'.repeat(501),
        externalId: 'e'.repeat(201),
        rowNumber: 1,
      },
      brl,
    );
    expect(row.errors).toEqual([
      'missing_date',
      'counterparty_name_too_long',
      'description_too_long',
      'external_id_too_long',
    ]);
  });

  it('collapses control whitespace in description and counterparty', () => {
    const row = stageImportRow(
      {
        amount: '1',
        counterpartyName: '\tSynthetic\u000b\u0000Payee\r\n',
        date: '2026-01-02',
        description: ' Synthetic\r\n\r\npurchase\t \fat\u2028store  two ',
        rowNumber: 1,
      },
      brl,
    );
    expect(row.description).toBe('Synthetic purchase at store  two');
    expect(row.counterpartyName).toBe('Synthetic Payee');
    expect(
      stageImportRow(
        {
          amount: '1',
          date: '2026-01-02',
          description: '\r\n\t',
          rowNumber: 1,
        },
        brl,
      ).errors,
    ).toEqual(['missing_description']);
  });

  it('keeps formula-like descriptions as plain text', () => {
    expect(
      stageImportRow(
        {
          amount: '1',
          date: '2026-01-02',
          description: '=HYPERLINK("x")',
          rowNumber: 1,
        },
        brl,
      ).description,
    ).toBe('=HYPERLINK("x")');
  });

  it('rejects row numbers outside the batch limit', () => {
    expect(() =>
      stageImportRow(
        { amount: '1', date: '2026-01-02', description: 'x', rowNumber: 0 },
        brl,
      ),
    ).toThrow(InvalidStagedRowError);
  });
});
