import { describe, expect, it } from 'vitest';

import { Currency } from '../money/currency.js';
import {
  isCardBankTemplate,
  requiresCardAccount,
  validImportBankTemplate,
  type ImportBankTemplateReading,
} from './import-bank-template.js';
import {
  ImportBatch,
  InvalidImportBatchError,
  type ImportFormat,
} from './import-batch.js';
import { stageImportRow } from './staged-row.js';

const at = new Date('2026-12-24T10:00:00.000Z');
const brl = Currency.create('BRL', 2);
const applied: ImportBankTemplateReading = {
  balanceCheck: { result: 'mismatched', rows: [2, 5] },
  confidence: 'high',
  evidence: ['institution_name', 'column_titles'],
  status: 'applied',
  template: 'inter-account',
  version: 1,
};

describe('bank template of an import (US-079, ADR-057)', () => {
  it('keeps codes and row numbers only', () => {
    expect(
      validImportBankTemplate({ ...applied, title: 'synthetic secret' }),
    ).toEqual(applied);
  });

  it.each<[string, unknown]>([
    ['nothing', null],
    ['an unknown template', { ...applied, template: 'other-account' }],
    ['no version', { ...applied, version: 0 }],
    ['no evidence', { ...applied, evidence: [] }],
    ['text as evidence', { ...applied, evidence: ['Banco Sintetico'] }],
    [
      'rows out of order',
      { ...applied, balanceCheck: { result: 'mismatched', rows: [5, 2] } },
    ],
    [
      'rows of a check that matched',
      { ...applied, balanceCheck: { result: 'matched', rows: [1] } },
    ],
    ['a check by a template not used', { ...applied, status: 'refused' }],
  ])('refuses %s', (_name, value) => {
    expect(validImportBankTemplate(value)).toBeNull();
  });

  const present = (
    format: ImportFormat,
    reading: ImportBankTemplateReading,
  ): ImportBatch => {
    const batch = ImportBatch.receive({
      accountId: 'account-1',
      contentSha256: 'a'.repeat(64),
      currency: brl,
      fileName: `extrato.${format}`,
      format,
      id: 'batch-1',
      ownerId: 'owner-1',
      receivedAt: at,
    });
    batch.startValidation(at);
    batch.presentPreview({ invalid: 0, rows: 1, valid: 1 }, at, null, reading);
    return batch;
  };

  it('belongs only to the formats the template covers', () => {
    expect(present('csv', applied).toSnapshot().bankTemplate).toEqual(applied);
    expect(() => present('ofx', applied)).toThrow(InvalidImportBatchError);
  });

  it('tells an invoice from an account', () => {
    expect(isCardBankTemplate('nubank-card')).toBe(true);
    expect(isCardBankTemplate('nubank-account')).toBe(false);
  });

  it.each([
    ['ofx', 'nubank-card', 'applied', true],
    ['ofx', 'nubank-card', 'refused', true],
    ['ofx', 'nubank-card', 'layout_changed', true],
    ['csv', 'nubank-card', 'applied', true],
    ['csv', 'nubank-card', 'refused', false],
    ['csv', 'nubank-card', 'layout_changed', false],
    ['ofx', 'nubank-account', 'applied', false],
  ] as const)(
    'requires a card account for %s %s %s: %s',
    (format, template, status, required) => {
      expect(
        requiresCardAccount({ ...applied, status, template }, format),
      ).toBe(required);
    },
  );
});

describe('entries of a card invoice (US-079, INV-014)', () => {
  it.each([
    ['card_payment', 'exclude_row'],
    ['card_credit', 'provide_value'],
    ['card_entry_unclear', 'provide_value'],
  ] as const)('blocks %s and gives it no kind', (code, action) => {
    const row = stageImportRow(
      {
        amount: '82.35',
        currency: 'BRL',
        date: '2026-12-05',
        description: 'Synthetic entry',
        issues: [code],
        rowNumber: 1,
      },
      brl,
    );
    expect(row).toMatchObject({
      amount: '82.35',
      errors: [{ action, code, field: 'kind' }],
      kind: null,
    });
  });
});
