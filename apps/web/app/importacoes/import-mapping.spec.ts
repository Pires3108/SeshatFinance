import { describe, expect, it } from 'vitest';

import {
  applyTemplateMapping,
  columnLetter,
  columnOptionLabel,
  draftFromMapping,
  validateDraft,
  type MappingDraft,
} from './import-mapping';

function draft(overrides: Partial<MappingDraft> = {}): MappingDraft {
  return {
    ...draftFromMapping(null, null),
    ...overrides,
  };
}

const columns = draftFromMapping(null, null).columns;

describe('column mapping draft', () => {
  it('starts empty with automatic conventions and header row 1', () => {
    expect(draftFromMapping(null, 'Extrato')).toEqual({
      amountMode: 'single',
      columns,
      dateFormat: 'auto',
      decimalConvention: 'auto',
      headerRow: '1',
      sheet: 'Extrato',
    });
  });

  it('prefills a suggested debit and credit mapping', () => {
    const value = draftFromMapping(
      {
        columns: { credit: 3, date: 0, debit: 2, description: 1 },
        dateFormat: 'dd/mm/yyyy',
        decimalConvention: 'pt-BR',
        headerRow: 2,
        sheet: 'Março',
        version: 1,
      },
      'Primeira',
    );
    expect(value.amountMode).toBe('split');
    expect(value.sheet).toBe('Março');
    expect(value.headerRow).toBe('2');
    expect(value.columns).toMatchObject({
      credit: '3',
      date: '0',
      debit: '2',
      description: '1',
      amount: '',
    });
  });

  it('builds a mapping v1 with only the fields of the chosen mode', () => {
    const result = validateDraft(
      draft({
        columns: {
          ...columns,
          amount: '2',
          credit: '5',
          date: '0',
          description: '1',
          externalId: '3',
        },
        dateFormat: 'dd/mm/yyyy',
        decimalConvention: 'pt-BR',
        headerRow: ' 1 ',
      }),
    );
    expect(result).toEqual({
      mapping: {
        columns: { amount: 2, date: 0, description: 1, externalId: 3 },
        dateFormat: 'dd/mm/yyyy',
        decimalConvention: 'pt-BR',
        headerRow: 1,
        version: 1,
      },
      ok: true,
    });
  });

  it('keeps the sheet name for XLSX', () => {
    const result = validateDraft(
      draft({
        columns: { ...columns, amount: '2', date: '0', description: '1' },
        sheet: 'Extrato',
      }),
    );
    expect(result.ok && result.mapping.sheet).toBe('Extrato');
  });

  it('requires date, description and an amount column', () => {
    const result = validateDraft(draft());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.field)).toEqual([
      'date',
      'description',
      'amount',
    ]);
    expect(result.issues[0]?.message).toBe('Escolha a coluna de Data.');
  });

  it('requires both debit and credit in the split mode', () => {
    const result = validateDraft(
      draft({
        amountMode: 'split',
        columns: {
          ...columns,
          amount: '4',
          date: '0',
          debit: '2',
          description: '1',
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toEqual([
      { field: 'credit', message: 'Escolha a coluna de Crédito.' },
    ]);
  });

  it('maps debit and credit without amount or kind', () => {
    const result = validateDraft(
      draft({
        amountMode: 'split',
        columns: {
          ...columns,
          amount: '4',
          credit: '3',
          date: '0',
          debit: '2',
          description: '1',
          kind: '5',
        },
      }),
    );
    expect(result.ok && result.mapping.columns).toEqual({
      credit: 3,
      date: 0,
      debit: 2,
      description: 1,
    });
  });

  it('refuses a column used twice and names the field that has it', () => {
    const result = validateDraft(
      draft({
        columns: {
          ...columns,
          amount: '1',
          date: '0',
          description: '1',
          counterparty: '0',
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toEqual([
      {
        field: 'amount',
        message:
          'Esta coluna já está em uso em Descrição. Use cada coluna uma única vez.',
      },
      {
        field: 'counterparty',
        message:
          'Esta coluna já está em uso em Data. Use cada coluna uma única vez.',
      },
    ]);
  });

  it('refuses a header row outside 1..100 and a column outside 0..99', () => {
    for (const headerRow of ['0', '101', '', '1.5', 'a']) {
      const result = validateDraft(
        draft({
          columns: { ...columns, amount: '2', date: '0', description: '1' },
          headerRow,
        }),
      );
      expect(result.ok, headerRow).toBe(false);
    }
    const result = validateDraft(
      draft({
        columns: { ...columns, amount: '100', date: '0', description: '1' },
      }),
    );
    expect(result.ok).toBe(false);
  });
});

describe('applying a saved template', () => {
  const withoutSheet = {
    columns: { amount: 2, date: 0, description: 1 },
    dateFormat: 'dd/mm/yyyy',
    decimalConvention: 'pt-BR',
    headerRow: 1,
    version: 1,
  } as const;
  const templateMapping = { ...withoutSheet, sheet: 'Lançamentos' } as const;

  it('applies an XLSX template whose sheet exists in the file', () => {
    const result = applyTemplateMapping(templateMapping, 'xlsx', [
      'Resumo',
      'Lançamentos',
    ]);
    expect(result).toEqual({
      draft: draftFromMapping(templateMapping, 'Resumo'),
      ok: true,
    });
    expect(result.ok && result.draft.sheet).toBe('Lançamentos');
  });

  it('refuses an XLSX template whose sheet this file does not have', () => {
    expect(
      applyTemplateMapping(templateMapping, 'xlsx', ['Resumo', 'Outra']),
    ).toEqual({
      message:
        'Este modelo usa a aba “Lançamentos”, que não existe neste arquivo. O mapeamento atual foi mantido.',
      ok: false,
    });
  });

  it('uses the first sheet when the XLSX template names none', () => {
    const result = applyTemplateMapping(withoutSheet, 'xlsx', [
      'Resumo',
      'Lançamentos',
    ]);
    expect(result.ok && result.draft.sheet).toBe('Resumo');
  });

  it('ignores sheets for a CSV template', () => {
    const result = applyTemplateMapping(withoutSheet, 'csv', []);
    expect(result).toEqual({
      draft: draftFromMapping(withoutSheet, null),
      ok: true,
    });
  });
});

describe('column labels', () => {
  it('names columns like a spreadsheet', () => {
    expect([0, 25, 26, 27, 51, 52, 99].map(columnLetter)).toEqual([
      'A',
      'Z',
      'AA',
      'AB',
      'AZ',
      'BA',
      'CV',
    ]);
  });

  it('adds the header text when there is one', () => {
    expect(columnOptionLabel(2, ' Quanto ')).toBe('Coluna C – Quanto');
    expect(columnOptionLabel(0, '')).toBe('Coluna A');
  });
});
