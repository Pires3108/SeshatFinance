import { describe, expect, it } from 'vitest';

import { Currency } from '../money/currency.js';
import { ImportBatch, InvalidImportBatchError } from './import-batch.js';
import {
  isImportExtractionConfidence,
  validImportDocument,
} from './import-document.js';

const at = new Date('2026-12-22T10:00:00.000Z');

function batch(format: 'csv' | 'pdf'): ImportBatch {
  const value = ImportBatch.receive({
    accountId: 'account-1',
    contentSha256: 'a'.repeat(64),
    currency: Currency.create('BRL', 2),
    fileName: `extrato.${format}`,
    format,
    id: 'batch-1',
    ownerId: 'owner-1',
    receivedAt: at,
  });
  value.startValidation(at);
  return value;
}

describe('pages of an imported document (US-077, ADR-052)', () => {
  it('keeps page numbers and codes only', () => {
    expect(
      validImportDocument({
        notices: [
          { page: 2, reason: 'no_rows', text: 'synthetic secret' },
          { page: 3, reason: 'images' },
          { lines: [2, 14], page: 3, reason: 'summary_lines' },
        ],
        pageCount: 3,
        title: 'synthetic secret',
      }),
    ).toEqual({
      notices: [
        { page: 2, reason: 'no_rows' },
        { page: 3, reason: 'images' },
        { lines: [2, 14], page: 3, reason: 'summary_lines' },
      ],
      pageCount: 3,
    });
  });

  it.each<[string, unknown]>([
    ['nothing', null],
    ['no pages', { notices: [], pageCount: 0 }],
    ['too many pages', { notices: [], pageCount: 1001 }],
    ['no notices', { pageCount: 1 }],
    [
      'a page past the end',
      { notices: [{ page: 2, reason: 'images' }], pageCount: 1 },
    ],
    [
      'an unknown reason',
      { notices: [{ page: 1, reason: 'other' }], pageCount: 1 },
    ],
    [
      'reasons of a page out of order',
      {
        notices: [
          { page: 1, reason: 'images' },
          { page: 1, reason: 'no_rows' },
        ],
        pageCount: 1,
      },
    ],
    [
      'a repeated reason',
      {
        notices: [
          { page: 1, reason: 'images' },
          { page: 1, reason: 'images' },
        ],
        pageCount: 1,
      },
    ],
    [
      'missing lines',
      { notices: [{ page: 1, reason: 'unmatched_lines' }], pageCount: 1 },
    ],
    [
      'no lines',
      {
        notices: [{ lines: [], page: 1, reason: 'summary_lines' }],
        pageCount: 1,
      },
    ],
    [
      'lines out of order',
      {
        notices: [{ lines: [3, 2], page: 1, reason: 'summary_lines' }],
        pageCount: 1,
      },
    ],
    [
      'lines where none belong',
      {
        notices: [{ lines: [1], page: 1, reason: 'no_rows' }],
        pageCount: 1,
      },
    ],
  ])('refuses %s', (_name, value) => {
    expect(validImportDocument(value)).toBeNull();
  });

  it('belongs to a PDF batch only', () => {
    const document = { notices: [], pageCount: 1 };
    const totals = { invalid: 0, rows: 1, valid: 1 };
    const pdf = batch('pdf');
    pdf.presentPreview(totals, at, document);
    expect(pdf.toSnapshot().document).toEqual(document);
    expect(() => {
      batch('csv').presentPreview(totals, at, document);
    }).toThrow(InvalidImportBatchError);
  });

  it('knows its confidence levels', () => {
    expect(['high', 'medium', 'low'].every(isImportExtractionConfidence)).toBe(
      true,
    );
    expect(isImportExtractionConfidence('certain')).toBe(false);
  });
});
