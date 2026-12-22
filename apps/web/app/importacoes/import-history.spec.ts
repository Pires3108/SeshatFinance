import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { isBatchPage } from './import-contract';
import {
  historyAction,
  historyRange,
  lastPageOffset,
  PREVIEW_RETENTION_DAYS,
  PREVIEW_RETENTION_NOTE,
  rowCountsText,
} from './import-history';

describe('import history', () => {
  it('offers to resume a preview and to reverse a confirmed batch only', () => {
    expect(historyAction('preview')).toBe('resume');
    expect(historyAction('confirmed')).toBe('reverse');
    for (const status of [
      'received',
      'validating',
      'reversed',
      'failed',
      'discarded',
    ] as const)
      expect(historyAction(status)).toBeNull();
  });

  it('describes the row counts', () => {
    expect(rowCountsText({ invalid: 0, rows: 0, valid: 0 })).toBe(
      'Nenhuma linha',
    );
    expect(rowCountsText({ invalid: 0, rows: 1, valid: 1 })).toBe(
      '1 linha: 1 válida',
    );
    expect(rowCountsText({ invalid: 1, rows: 3, valid: 2 })).toBe(
      '3 linhas: 2 válidas, 1 com problemas',
    );
  });

  it('describes the page and finds the last one', () => {
    expect(historyRange(0, 1, 1)).toBe('Mostrando 1 importação.');
    expect(historyRange(10, 10, 23)).toContain(
      'Mostrando 11–20 de 23 importações',
    );
    expect(lastPageOffset(0)).toBe(0);
    expect(lastPageOffset(10)).toBe(0);
    expect(lastPageOffset(11)).toBe(10);
  });

  it('states the retention the domain applies', () => {
    const source = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../packages/domain/src/imports/import-limits.ts',
          import.meta.url,
        ),
      ),
      'utf8',
    );
    expect(source).toContain(
      `IMPORT_STAGING_RETENTION_DAYS = ${String(PREVIEW_RETENTION_DAYS)};`,
    );
    expect(PREVIEW_RETENTION_NOTE).toContain('por 7 dias');
  });

  it('refuses a malformed page', () => {
    expect(isBatchPage({ items: [], totalCount: 0 })).toBe(true);
    expect(isBatchPage({ items: [{}], totalCount: 1 })).toBe(false);
    expect(isBatchPage({ items: [], totalCount: '0' })).toBe(false);
    expect(isBatchPage(null)).toBe(false);
  });
});
