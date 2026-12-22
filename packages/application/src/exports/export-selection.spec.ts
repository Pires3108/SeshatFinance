import { describe, expect, it } from 'vitest';

import {
  activeExportFilters,
  InvalidExportSelectionError,
  MAX_EXPORT_FILTER_IDS,
  parseExportSelection,
  type ExportSelectionInput,
} from './export-selection.js';

const id = (value: number): string =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const base = { sets: ['transactions'], timeZone: 'America/Sao_Paulo' };

describe('export selection', () => {
  it('returns a canonical selection without the trash by default', () => {
    const selection = parseExportSelection({
      ...base,
      accountIds: [id(2), id(1), id(2)],
      from: '2026-01-01',
      sets: ['transactions', 'accounts', 'transactions'],
      toExclusive: '2026-02-01',
    });
    expect(selection).toMatchObject({
      accountIds: [id(1), id(2)],
      sets: ['accounts', 'transactions'],
      states: ['active', 'archived'],
    });
    expect(selection.from?.toString()).toBe('2026-01-01');
    expect(activeExportFilters(selection)).toEqual(['period', 'accounts']);
  });

  it('selects the trash only when it is named', () => {
    expect(
      parseExportSelection({ ...base, states: ['trashed', 'active'] }).states,
    ).toEqual(['active', 'trashed']);
  });

  it.each<[string, ExportSelectionInput]>([
    ['no set', { ...base, sets: [] }],
    ['a missing set list', { timeZone: 'UTC' }],
    ['an unknown set', { ...base, sets: ['audit'] }],
    ['an unknown field', { ...base, ownerId: id(1) } as ExportSelectionInput],
    ['an impossible date', { ...base, from: '2026-02-30' }],
    ['a date with time', { ...base, from: '2026-02-01T00:00:00Z' }],
    [
      'an empty period',
      { ...base, from: '2026-02-01', toExclusive: '2026-02-01' },
    ],
    ['a text id', { ...base, accountIds: ['1 OR 1=1'] }],
    ['an empty id list', { ...base, categoryIds: [] }],
    [
      'too many ids',
      {
        ...base,
        accountIds: Array.from({ length: MAX_EXPORT_FILTER_IDS + 1 }, (_, n) =>
          id(n),
        ),
      },
    ],
    ['an unknown state', { ...base, states: ['eliminated'] }],
    ['no state', { ...base, states: [] }],
    ['no zone', { sets: ['accounts'] }],
    ['an offset as zone', { ...base, timeZone: '-03:00' }],
    ['an unknown zone', { ...base, timeZone: 'Mars/Olympus' }],
  ])('rejects %s', (_, input) => {
    expect(() => parseExportSelection(input)).toThrow(
      InvalidExportSelectionError,
    );
  });
});
