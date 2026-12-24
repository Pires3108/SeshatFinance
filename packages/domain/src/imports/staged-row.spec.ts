import { describe, expect, it } from 'vitest';

import { Currency } from '../money/currency.js';
import {
  editStagedRow,
  InvalidStagedRowError,
  isStagedRowValid,
  stagedRowError,
  stageImportRow,
  type StagedRowErrorCode,
} from './staged-row.js';

const brl = Currency.create('BRL', 2);
const codesOf = (row: {
  errors: readonly { code: StagedRowErrorCode }[];
}): readonly StagedRowErrorCode[] => row.errors.map((error) => error.code);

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
      { action: 'fix_format', code: 'invalid_date', field: 'date' },
      { action: 'fix_format', code: 'invalid_amount', field: 'amount' },
      {
        action: 'provide_value',
        code: 'missing_description',
        field: 'description',
      },
    ]);
  });

  it('rejects zero, missing and over-precise amounts', () => {
    const at = (amount: string | null): readonly string[] =>
      codesOf(
        stageImportRow(
          { amount, date: '2026-01-02', description: 'x', rowNumber: 1 },
          brl,
        ),
      );
    expect(at('0.00')).toEqual(['zero_amount']);
    expect(at(null)).toEqual(['missing_amount']);
    expect(at('1.001')).toEqual(['invalid_amount']);
    expect(at('1e3')).toEqual(['invalid_amount']);
  });

  it('measures text the way a transaction does, so confirm never refuses it', () => {
    // 101 emoji are 101 code points but 202 UTF-16 units: over the 200 limit.
    const name = '😀'.repeat(101);
    const staged = stageImportRow(
      {
        amount: '1',
        counterpartyName: name,
        date: '2026-01-02',
        description: 'x',
        rowNumber: 1,
      },
      brl,
    );
    expect(codesOf(staged)).toEqual(['counterparty_name_too_long']);
    expect(
      codesOf(
        editStagedRow(
          staged,
          {
            amount: '1',
            counterpartyName: name,
            description: 'x',
            kind: 'income',
            occurredOn: '2026-01-02',
          },
          brl,
        ),
      ),
    ).toEqual(['counterparty_name_too_long']);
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
    expect(codesOf(row)).toEqual([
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
    ).toEqual([stagedRowError('missing_description')]);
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

  it('flags every row whose declared currency differs from the batch', () => {
    const row = stageImportRow(
      {
        amount: '-10.00',
        currency: 'usd',
        date: '2026-01-02',
        description: 'x',
        rowNumber: 1,
      },
      brl,
    );
    expect(row.errors).toEqual([
      {
        action: 'choose_matching_account',
        code: 'currency_mismatch',
        field: 'currency',
      },
    ]);
    expect(isStagedRowValid(row)).toBe(false);
    expect(
      stageImportRow(
        {
          amount: '1',
          currency: 'BRL',
          date: '2026-01-02',
          description: 'x',
          rowNumber: 1,
        },
        brl,
      ).errors,
    ).toEqual([]);
  });

  it('keeps parser issues and stages nothing for the fields they name', () => {
    const row = stageImportRow(
      {
        amount: '10',
        date: '2026-01-02',
        description: 'x',
        issues: ['amount_must_be_string', 'invalid_kind'],
        rowNumber: 1,
      },
      brl,
    );
    expect(row).toMatchObject({ amount: null, kind: null });
    expect(row.errors).toEqual([
      {
        action: 'quote_amount',
        code: 'amount_must_be_string',
        field: 'amount',
      },
      { action: 'fix_value', code: 'invalid_kind', field: 'kind' },
    ]);
  });

  it('stages no kind when the parser found a contradicting sign', () => {
    const row = stageImportRow(
      {
        amount: '-5.00',
        date: '2026-01-02',
        description: 'x',
        issues: ['conflicting_kind'],
        rowNumber: 1,
      },
      brl,
    );
    expect(row).toMatchObject({ amount: '5.00', kind: null });
    expect(row.errors).toEqual([
      { action: 'fix_value', code: 'conflicting_kind', field: 'kind' },
    ]);
  });

  it('names the mapped field of a formula cell and stages nothing there', () => {
    const row = stageImportRow(
      {
        amount: '999',
        date: '2026-01-02',
        description: 'x',
        issues: [{ code: 'formula_cell', field: 'amount' }],
        rowNumber: 1,
      },
      brl,
    );
    expect(row).toMatchObject({
      amount: null,
      kind: null,
      occurredOn: '2026-01-02',
    });
    expect(row.errors).toEqual([
      {
        action: 'replace_formula_with_value',
        code: 'formula_cell',
        field: 'amount',
      },
    ]);
  });

  it('stages nothing from a row the parser could not read', () => {
    const row = stageImportRow(
      {
        amount: null,
        date: null,
        description: null,
        issues: ['invalid_row'],
        rowNumber: 4,
      },
      brl,
    );
    expect(codesOf(row)).toEqual(['invalid_row']);
    expect(row.occurredOn).toBeNull();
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

describe('editStagedRow (US-074, RF-077)', () => {
  const staged = stageImportRow(
    {
      amount: '-10.50',
      currency: 'USD',
      date: '31/12/2026',
      description: 'Mercado',
      externalId: 'fit-1',
      rowNumber: 7,
    },
    brl,
  );
  const edit = {
    amount: '12.3',
    counterpartyName: '  Loja\nCentro ',
    description: ' Mercado do bairro ',
    kind: 'expense',
    occurredOn: '2026-12-31',
  };

  it('replaces the editable values and revalidates them', () => {
    expect(codesOf(staged)).toEqual(['invalid_date', 'currency_mismatch']);
    const row = editStagedRow(staged, edit, brl);
    expect(row).toMatchObject({
      amount: '12.30',
      counterpartyName: 'Loja Centro',
      description: 'Mercado do bairro',
      externalId: 'fit-1',
      kind: 'expense',
      occurredOn: '2026-12-31',
      rowNumber: 7,
    });
    // The declared currency cannot be edited: its error stays.
    expect(codesOf(row)).toEqual(['currency_mismatch']);
  });

  it('fixes a bad date and makes a row valid', () => {
    const bad = stageImportRow(
      { amount: '-5', date: '2026-02-30', description: 'Taxa', rowNumber: 1 },
      brl,
    );
    expect(isStagedRowValid(bad)).toBe(false);
    const fixed = editStagedRow(
      bad,
      { ...edit, counterpartyName: null, occurredOn: '2026-02-28' },
      brl,
    );
    expect(fixed.errors).toEqual([]);
    expect(isStagedRowValid(fixed)).toBe(true);
  });

  it('leaves what a printed statement does not say to the holder (US-077)', () => {
    const extraction = { confidence: 'low', page: 2, x: 40, y: 120 } as const;
    const unclear = stageImportRow(
      {
        amount: '10.00',
        currency: null,
        date: null,
        description: 'Mercado',
        extraction,
        issues: ['ambiguous_date', 'ambiguous_sign', 'ambiguous_currency'],
        rowNumber: 1,
      },
      brl,
    );
    // No direction is suggested: the form starts without one.
    expect(unclear).toMatchObject({
      amount: '10.00',
      extraction,
      kind: null,
      occurredOn: null,
    });
    expect(codesOf(unclear)).toEqual([
      'ambiguous_date',
      'ambiguous_sign',
      'ambiguous_currency',
    ]);
    const settled = editStagedRow(unclear, edit, brl);
    expect(settled.errors).toEqual([]);
    expect(settled.extraction).toEqual(extraction);
  });

  it('reports each invalid edited field by code, with null values', () => {
    const row = editStagedRow(
      staged,
      {
        amount: '-1',
        counterpartyName: 'x'.repeat(201),
        description: '   ',
        kind: 'transfer',
        occurredOn: '2026-13-01',
      },
      brl,
    );
    expect(codesOf(row)).toEqual([
      'currency_mismatch',
      'invalid_date',
      'invalid_kind',
      'invalid_amount',
      'missing_description',
      'counterparty_name_too_long',
    ]);
    expect(row).toMatchObject({
      amount: null,
      counterpartyName: null,
      description: null,
      kind: null,
      occurredOn: null,
    });
    expect(
      codesOf(
        editStagedRow(
          staged,
          { ...edit, amount: '0.00', kind: null, occurredOn: null },
          brl,
        ),
      ),
    ).toEqual([
      'currency_mismatch',
      'missing_date',
      'missing_kind',
      'zero_amount',
    ]);
    expect(
      codesOf(
        editStagedRow(
          staged,
          { ...edit, amount: '1.234', description: 'd'.repeat(501) },
          brl,
        ),
      ),
    ).toEqual(['currency_mismatch', 'invalid_amount', 'description_too_long']);
    expect(
      codesOf(editStagedRow(staged, { ...edit, amount: null }, brl)),
    ).toEqual(['currency_mismatch', 'missing_amount']);
  });
});
