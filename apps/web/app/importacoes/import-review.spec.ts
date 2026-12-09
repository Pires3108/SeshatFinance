import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  isBatchDetails,
  isConfirmation,
  isRowReview,
  type ImportBatch,
  type ImportRow,
  type ImportSummary,
} from './import-contract';
import { rowErrorMessage } from './import-messages';
import {
  confirmBlocker,
  confirmedImport,
  confirmKeyFor,
  editAmountText,
  editDraftFromRow,
  formatSignedAmount,
  importedMessage,
  leavesFilteredView,
  needsReview,
  parseEditAmount,
  reloadsAfter,
  remainingMessage,
  reviewControlIds,
  reviewErrorMessage,
  serverEditErrors,
  validateEditDraft,
  type EditDraft,
} from './import-review';

const batch: ImportBatch = {
  accountId: 'c15a5404-7f4e-4f4b-a2d8-cb00f406d63a',
  confirmedAt: null,
  createdAt: '2026-12-09T10:00:00.000Z',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  discardedAt: null,
  failureCode: null,
  fileName: 'extrato.csv',
  format: 'csv',
  id: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
  mapping: null,
  mappingTemplateId: null,
  status: 'preview',
  totals: { invalid: 1, rows: 3, valid: 2 },
  updatedAt: '2026-12-09T10:00:00.000Z',
  version: 4,
};

const row: ImportRow = {
  amount: null,
  counterpartyName: null,
  description: 'Linha com data ruim',
  edited: false,
  errors: [{ action: 'fix_format', code: 'invalid_date', field: 'date' }],
  excluded: false,
  externalId: 'A3',
  id: '7d1f8e0a-2c4b-4e6f-9a8b-1c2d3e4f5a6b',
  kind: 'income',
  occurredOn: null,
  rowNumber: 4,
};

const summary: ImportSummary = {
  effects: [
    {
      accountId: batch.accountId,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      expense: '45.90',
      income: '3000.00',
      net: '2954.10',
    },
  ],
  excluded: 0,
  invalid: 1,
  rows: 3,
  valid: 2,
};

const goodDraft: EditDraft = {
  amount: '10,00',
  counterpartyName: '  ',
  description: ' Linha corrigida ',
  kind: 'income',
  occurredOn: '2026-10-07',
};

describe('edit amount', () => {
  it.each([
    ['45,90', '45.90'],
    ['1.234,56', '1234.56'],
    ['1.234', '1234'],
    ['0012,5', '12.5'],
    [' 3000 ', '3000'],
  ])('parses %s as %s', (text, amount) => {
    expect(parseEditAmount(text, 2)).toEqual({ amount, ok: true });
  });

  it.each([
    ['', 'Informe o valor.'],
    ['-45,90', 'sem sinal'],
    ['+1', 'sem sinal'],
    ['45.90', 'formato 1.234,56'],
    ['12,3,4', 'formato 1.234,56'],
    ['1e3', 'formato 1.234,56'],
    ['1,234', 'no máximo 2 casas'],
    ['0,00', 'maior que zero'],
  ])('refuses %s', (text, message) => {
    const parsed = parseEditAmount(text, 2);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain(message);
  });

  it('refuses cents in a currency without them', () => {
    expect(parseEditAmount('10,5', 0)).toMatchObject({ ok: false });
    expect(parseEditAmount('10', 0)).toEqual({ amount: '10', ok: true });
  });

  it('shows a stored amount as the user types it', () => {
    expect(editAmountText('1234.5')).toBe('1.234,5');
    expect(editAmountText('3000')).toBe('3.000');
    expect(editAmountText(null)).toBe('');
    expect(parseEditAmount(editAmountText('1234567.89'), 2)).toEqual({
      amount: '1234567.89',
      ok: true,
    });
  });
});

describe('edit form', () => {
  it('starts from the row values', () => {
    expect(editDraftFromRow(row)).toEqual({
      amount: '',
      counterpartyName: '',
      description: 'Linha com data ruim',
      kind: 'income',
      occurredOn: '',
    });
  });

  it('builds the full edit body with trimmed text and null blanks', () => {
    expect(validateEditDraft(goodDraft, 2)).toEqual({
      ok: true,
      values: {
        amount: '10.00',
        counterpartyName: null,
        description: 'Linha corrigida',
        kind: 'income',
        occurredOn: '2026-10-07',
      },
    });
  });

  it('reports every invalid field', () => {
    const checked = validateEditDraft(
      {
        amount: 'abc',
        counterpartyName: 'x'.repeat(201),
        description: '',
        kind: '',
        occurredOn: '2026-02-30',
      },
      2,
    );
    expect(checked).toEqual({
      errors: {
        amount: 'Informe o valor no formato 1.234,56.',
        counterpartyName: 'Use no máximo 200 caracteres.',
        description: 'Informe a descrição.',
        kind: 'Escolha receita ou despesa.',
        occurredOn: 'Informe uma data válida.',
      },
      ok: false,
    });
    expect(
      validateEditDraft({ ...goodDraft, occurredOn: '2028-02-29' }, 2).ok,
    ).toBe(true);
    expect(
      validateEditDraft({ ...goodDraft, occurredOn: '' }, 2),
    ).toMatchObject({ errors: { occurredOn: 'Informe a data.' } });
  });

  it('maps the API row errors to inline field messages', () => {
    expect(
      serverEditErrors([
        { action: 'fix_format', code: 'invalid_date', field: 'date' },
        { action: 'fix_value', code: 'zero_amount', field: 'amount' },
        {
          action: 'shorten_text',
          code: 'external_id_too_long',
          field: 'externalId',
        },
      ]),
    ).toEqual({
      amount: 'O valor deve ser maior que zero.',
      occurredOn: 'Informe uma data válida.',
    });
  });

  it('points editable problems at the in-place correction while reviewing', () => {
    const error = row.errors[0];
    if (error === undefined) throw new Error('fixture');
    expect(rowErrorMessage(error, true)).toBe(
      'Data: data inválida. Use “Corrigir” nesta linha.',
    );
    expect(rowErrorMessage(error)).toBe(
      'Data: data inválida. Corrija o formato no arquivo.',
    );
    expect(
      rowErrorMessage(
        {
          action: 'shorten_text',
          code: 'external_id_too_long',
          field: 'externalId',
        },
        true,
      ),
    ).toBe(
      'Identificador externo: identificador muito longo. Encurte o texto no arquivo.',
    );
  });
});

describe('review state', () => {
  it('counts only included rows with errors as pending', () => {
    expect(needsReview(row)).toBe(true);
    expect(needsReview({ ...row, excluded: true })).toBe(false);
    expect(needsReview({ ...row, errors: [] })).toBe(false);
  });

  it('never allows confirming with invalid rows, nothing included or another status', () => {
    expect(confirmBlocker(batch, summary)).toContain('1 linha com problemas');
    expect(confirmBlocker(batch, { ...summary, invalid: 3 })).toContain(
      '3 linhas com problemas',
    );
    expect(
      confirmBlocker(batch, { ...summary, invalid: 0, valid: 0 }),
    ).toContain('Não há linhas incluídas');
    expect(confirmBlocker({ ...batch, status: 'confirmed' }, summary)).toBe(
      'Esta importação já foi confirmada.',
    );
    expect(
      confirmBlocker({ ...batch, status: 'discarded' }, summary),
    ).toContain('em prévia');
    expect(confirmBlocker(batch, { ...summary, invalid: 0 })).toBeNull();
  });

  it('describes what is left across all pages', () => {
    expect(remainingMessage(0)).toBe('Nenhuma linha incluída tem problemas.');
    expect(remainingMessage(1)).toContain('1 linha incluída');
    expect(remainingMessage(12)).toContain('12 linhas incluídas');
    expect(importedMessage(1)).toBe('1 lançamento importado.');
    expect(importedMessage(2)).toBe('2 lançamentos importados.');
  });

  it('formats signed effects with the currency, never as numbers', () => {
    expect(formatSignedAmount('2954.10', 'BRL', 2)).toBe('+2.954,10 BRL');
    expect(formatSignedAmount('-45.9', 'BRL', 2)).toBe('−45,90 BRL');
    expect(formatSignedAmount('0.00', 'BRL', 2)).toBe('0,00 BRL');
    expect(formatSignedAmount('12345678901234567.89', 'USD', 2)).toBe(
      '+12.345.678.901.234.567,89 USD',
    );
  });

  it('keeps one idempotency key per batch version', () => {
    let next = 0;
    const newKey = (): string => `key-${String(++next)}`;
    const first = confirmKeyFor(null, batch.id, 4, newKey);
    expect(confirmKeyFor(first, batch.id, 4, newKey)).toBe(first);
    const bumped = confirmKeyFor(first, batch.id, 5, newKey);
    expect(bumped).toEqual({ batchId: batch.id, key: 'key-2', version: 5 });
  });

  it('never reuses a key for another batch at the same version', () => {
    let next = 0;
    const newKey = (): string => `key-${String(++next)}`;
    const first = confirmKeyFor(null, batch.id, 4, newKey);
    const other = confirmKeyFor(first, 'another-batch', 4, newKey);
    expect(other).toEqual({
      batchId: 'another-batch',
      key: 'key-2',
      version: 4,
    });
  });

  it('moves focus to the message only when the filter hides the reviewed row', () => {
    const excluded = { ...row, excluded: true };
    const fixed = { ...row, edited: true, errors: [] };
    expect(leavesFilteredView(excluded, true)).toBe(true);
    expect(leavesFilteredView(fixed, true)).toBe(true);
    expect(leavesFilteredView(row, true)).toBe(false);
    expect(leavesFilteredView(excluded, false)).toBe(false);
    expect(leavesFilteredView({ ...row, excluded: false }, false)).toBe(false);
  });

  it('shows the outcome when a reload finds the batch confirmed', () => {
    const page = {
      batch,
      rows: { items: [row], limit: 50, offset: 0, totalCount: 1 },
      summary: { ...summary, invalid: 0 },
    };
    expect(confirmedImport(page)).toBeNull();
    expect(
      confirmedImport({ ...page, batch: { ...batch, status: 'discarded' } }),
    ).toBeNull();
    expect(
      confirmedImport({ ...page, batch: { ...batch, status: 'confirmed' } }),
    ).toEqual({ accountId: batch.accountId, count: 2 });
  });

  it('explains review failures in pt-BR and reloads stale batches', () => {
    expect(
      reviewErrorMessage('edit', 409, 'IMPORT_BATCH_VERSION_CONFLICT'),
    ).toContain('foi recarregada');
    expect(reviewErrorMessage('confirm', 409)).toContain('foi recarregada');
    expect(
      reviewErrorMessage('confirm', 422, 'IMPORT_BATCH_HAS_INVALID_ROWS'),
    ).toContain('Corrija ou exclua');
    expect(
      reviewErrorMessage(
        'confirm',
        422,
        'IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES',
      ),
    ).toContain('duplicados');
    expect(
      reviewErrorMessage('confirm', 422, 'IMPORT_BATCH_NOTHING_TO_CONFIRM'),
    ).toContain('Inclua ao menos');
    expect(
      reviewErrorMessage('confirm', 422, 'IMPORT_ACCOUNT_UNAVAILABLE'),
    ).toContain('Nada foi lançado');
    expect(reviewErrorMessage('confirm', 503)).toContain('não será duplicada');
    expect(reviewErrorMessage('edit', 400)).toContain('Confira os campos');
    expect(reloadsAfter(409)).toBe(true);
    expect(reloadsAfter(422)).toBe(true);
    expect(reloadsAfter(503)).toBe(false);
  });
});

describe('review contract guards', () => {
  const details = {
    batch,
    rows: { items: [row], limit: 50, offset: 0, totalCount: 1 },
    summary,
  };

  it('accepts the US-074 shapes', () => {
    expect(isBatchDetails(details)).toBe(true);
    expect(isRowReview({ batch, row, summary })).toBe(true);
    expect(isConfirmation({ batch, importedCount: 2 })).toBe(true);
  });

  it('refuses missing summaries, numeric amounts and odd counts', () => {
    expect(isBatchDetails({ ...details, summary: undefined })).toBe(false);
    expect(
      isBatchDetails({
        ...details,
        summary: {
          ...summary,
          effects: [{ ...summary.effects[0], net: 2954.1 }],
        },
      }),
    ).toBe(false);
    expect(
      isBatchDetails({
        ...details,
        rows: { ...details.rows, items: [{ ...row, excluded: 'no' }] },
      }),
    ).toBe(false);
    expect(isConfirmation({ batch, importedCount: -1 })).toBe(false);
    expect(isConfirmation({ batch, importedCount: 1.5 })).toBe(false);
  });
});

describe('review control ids', () => {
  const fields = [
    'occurredOn',
    'kind',
    'amount',
    'description',
    'counterpartyName',
  ] as const;

  it('derives a distinct id for every control, error and caption', () => {
    const ids = reviewControlIds(':r1:-review');
    const values = [
      ids.filter,
      ids.remaining,
      ids.summaryHeading,
      ids.effectsCaption,
      ids.confirmEffectsCaption,
      ids.editHeading,
      ids.editStatus,
      ids.confirmHeading,
      ids.confirmError,
      ids.confirmBlocker,
      ids.confirmStepBlocker,
      ids.rowsCaption,
      ...fields.flatMap((field) => [
        ids.editField(field),
        ids.editError(field),
      ]),
    ];
    expect(new Set(values).size).toBe(values.length);
  });

  it.each([
    'row-edit-form.tsx',
    'batch-preview.tsx',
    'confirm-step.tsx',
    'import-effects.tsx',
  ])('%s takes every id and label target from props or the helper', (file) => {
    const source = readFileSync(
      fileURLToPath(new URL(`./${file}`, import.meta.url)),
      'utf8',
    );
    expect(source).not.toMatch(/\$\{id\}/u);
    const ids = [...source.matchAll(/\bid=\{([^}]+)\}/gu)].map(
      (match) => match[1],
    );
    const labels = [...source.matchAll(/htmlFor=\{([^}]+)\}/gu)].map(
      (match) => match[1],
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(labels).size).toBe(labels.length);
    for (const label of labels) expect(ids).toContain(label);
  });

  it('labels each edit field with its own control', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./row-edit-form.tsx', import.meta.url)),
      'utf8',
    );
    for (const field of fields)
      expect(source).toContain(`htmlFor={ids.editField('${field}')}`);
  });
});
