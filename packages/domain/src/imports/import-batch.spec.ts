import { describe, expect, it } from 'vitest';

import { Currency } from '../money/currency.js';
import {
  ImportBatch,
  ImportBatchStateError,
  InvalidImportBatchError,
  minimizeImportFileName,
} from './import-batch.js';

const receivedAt = new Date('2026-12-08T10:00:00.000Z');
const later = new Date('2026-12-08T10:00:01.000Z');
const digest = 'a'.repeat(64);

function batch(fileName = 'extrato.csv'): ImportBatch {
  return ImportBatch.receive({
    accountId: 'account-1',
    contentSha256: digest,
    currency: Currency.create('BRL', 2),
    fileName,
    format: 'csv',
    id: 'batch-1',
    ownerId: 'owner-1',
    receivedAt,
  });
}

describe('ImportBatch (RF-079, ADR-051)', () => {
  it('starts received and moves to preview with consistent totals', () => {
    const value = batch();
    expect(value.status).toBe('received');
    value.startValidation(receivedAt);
    value.presentPreview({ invalid: 1, rows: 3, valid: 2 }, later);
    expect(value.toSnapshot()).toMatchObject({
      failureCode: null,
      status: 'preview',
      totals: { invalid: 1, rows: 3, valid: 2 },
      updatedAt: later,
      version: 3,
    });
  });

  it('records a failure code only on failed batches', () => {
    const value = batch();
    value.startValidation(receivedAt);
    value.fail('unrecognized_layout', later);
    expect(value.toSnapshot()).toMatchObject({
      failureCode: 'unrecognized_layout',
      status: 'failed',
      totals: { invalid: 0, rows: 0, valid: 0 },
    });
    expect(() =>
      ImportBatch.restore({ ...batch().toSnapshot(), failureCode: 'no_rows' }),
    ).toThrow(InvalidImportBatchError);
  });

  it('rejects totals that do not add up', () => {
    const value = batch();
    value.startValidation(receivedAt);
    expect(() => {
      value.presentPreview({ invalid: 1, rows: 1, valid: 1 }, later);
    }).toThrow(InvalidImportBatchError);
  });

  it('allows discard before confirmation and forbids it afterwards', () => {
    const discarded = batch();
    discarded.startValidation(receivedAt);
    discarded.presentPreview({ invalid: 0, rows: 1, valid: 1 }, later);
    discarded.discard(later);
    expect(discarded.toSnapshot()).toMatchObject({
      discardedAt: later,
      status: 'discarded',
    });
    expect(() => {
      discarded.discard(later);
    }).toThrow(ImportBatchStateError);

    const confirmed = batch();
    confirmed.startValidation(receivedAt);
    confirmed.presentPreview({ invalid: 0, rows: 1, valid: 1 }, later);
    confirmed.confirm(later);
    expect(() => {
      confirmed.discard(later);
    }).toThrow(ImportBatchStateError);
  });

  it('cannot skip validation or confirm a failed batch', () => {
    const value = batch();
    expect(() => {
      value.presentPreview({ invalid: 0, rows: 0, valid: 0 }, later);
    }).toThrow(ImportBatchStateError);
    value.startValidation(receivedAt);
    value.fail('no_rows', later);
    expect(() => {
      value.confirm(later);
    }).toThrow(ImportBatchStateError);
  });

  it('keeps the mapping and template id it was staged with (US-073)', () => {
    const mapping = {
      columns: { amount: 2, date: 0, description: 1 },
      dateFormat: 'auto',
      decimalConvention: 'auto',
      headerRow: 1,
      version: 1,
    } as const;
    const value = ImportBatch.receive({
      accountId: 'account-1',
      contentSha256: digest,
      currency: Currency.create('BRL', 2),
      fileName: 'extrato.xlsx',
      format: 'xlsx',
      id: 'batch-1',
      mapping,
      mappingTemplateId: 'template-1',
      ownerId: 'owner-1',
      receivedAt,
    });
    expect(value.toSnapshot()).toMatchObject({
      mapping,
      mappingTemplateId: 'template-1',
    });
    expect(batch().toSnapshot()).toMatchObject({
      mapping: null,
      mappingTemplateId: null,
    });
    expect(() =>
      ImportBatch.restore({ ...batch().toSnapshot(), mappingTemplateId: 't' }),
    ).toThrow(InvalidImportBatchError);
  });

  it('requires a SHA-256 content digest', () => {
    expect(() =>
      ImportBatch.restore({ ...batch().toSnapshot(), contentSha256: 'x' }),
    ).toThrow(InvalidImportBatchError);
  });

  it('minimizes the file name to a bounded base name', () => {
    expect(
      batch('C:\\Users\\someone\\Downloads\\extrato.csv').toSnapshot(),
    ).toMatchObject({ fileName: 'extrato.csv' });
    expect(minimizeImportFileName('/tmp/a/b/extrato\u0000\u0007.csv')).toBe(
      'extrato.csv',
    );
    expect(minimizeImportFileName('  ')).toBe('arquivo');
    const long = minimizeImportFileName(`${'x'.repeat(300)}.csv`);
    expect(long).toHaveLength(120);
    expect(long.endsWith('.csv')).toBe(true);
  });

  it('revises the staging in preview with a new version (US-074)', () => {
    const value = batch();
    value.startValidation(receivedAt);
    value.presentPreview({ invalid: 1, rows: 3, valid: 2 }, receivedAt);
    value.reviseStaging({ invalid: 0, rows: 3, valid: 3 }, later);
    expect(value.toSnapshot()).toMatchObject({
      status: 'preview',
      totals: { invalid: 0, rows: 3, valid: 3 },
      updatedAt: later,
      version: 4,
    });
    expect(() => {
      value.reviseStaging({ invalid: 0, rows: 3, valid: 2 }, later);
    }).toThrow(InvalidImportBatchError);
    value.confirm(later);
    expect(() => {
      value.reviseStaging({ invalid: 0, rows: 3, valid: 3 }, later);
    }).toThrow(ImportBatchStateError);
  });

  it('records the confirmation instant only on a confirmed batch', () => {
    const value = batch();
    value.startValidation(receivedAt);
    value.presentPreview({ invalid: 0, rows: 1, valid: 1 }, receivedAt);
    expect(value.toSnapshot().confirmedAt).toBeNull();
    value.confirm(later);
    expect(value.toSnapshot()).toMatchObject({
      confirmedAt: later,
      status: 'confirmed',
      version: 4,
    });
    expect(() => {
      value.confirm(later);
    }).toThrow(ImportBatchStateError);
    expect(() =>
      ImportBatch.restore({ ...batch().toSnapshot(), confirmedAt: later }),
    ).toThrow(InvalidImportBatchError);
    expect(() =>
      ImportBatch.restore({ ...value.toSnapshot(), confirmedAt: null }),
    ).toThrow(InvalidImportBatchError);
  });

  it('reverses only a confirmed batch, once, and keeps its history (US-080)', () => {
    const reversedAt = new Date('2026-12-22T10:00:00.000Z');
    const value = batch();
    value.startValidation(receivedAt);
    value.presentPreview({ invalid: 0, rows: 1, valid: 1 }, receivedAt);
    expect(() => {
      value.reverse(later);
    }).toThrow(ImportBatchStateError);
    value.confirm(later);
    const confirmed = value.toSnapshot();
    value.reverse(reversedAt);
    expect(value.toSnapshot()).toEqual({
      ...confirmed,
      reversedAt,
      status: 'reversed',
      updatedAt: reversedAt,
      version: confirmed.version + 1,
    });
    expect(ImportBatch.restore(value.toSnapshot()).status).toBe('reversed');
    for (const change of [
      (): void => {
        value.reverse(reversedAt);
      },
      (): void => {
        value.confirm(reversedAt);
      },
      (): void => {
        value.discard(reversedAt);
      },
    ]) {
      expect(change).toThrow(ImportBatchStateError);
    }
    expect(() => ImportBatch.restore({ ...confirmed, reversedAt })).toThrow(
      InvalidImportBatchError,
    );
    expect(() =>
      ImportBatch.restore({ ...value.toSnapshot(), reversedAt: null }),
    ).toThrow(InvalidImportBatchError);
    expect(() =>
      ImportBatch.restore({ ...value.toSnapshot(), confirmedAt: null }),
    ).toThrow(InvalidImportBatchError);
  });
});
