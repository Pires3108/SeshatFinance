import { describe, expect, it } from 'vitest';

import { parseExportList, type ExportItem } from './export-contract';

const item: ExportItem = {
  completedAt: null,
  expiresAt: null,
  failureCode: null,
  format: 'csv',
  id: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
  recordsTotal: null,
  recordsWritten: 0,
  requestedAt: '2026-12-24T12:00:00.000Z',
  selection: {
    from: null,
    sets: ['tags'],
    states: ['active', 'archived'],
    timeZone: 'America/Sao_Paulo',
    toExclusive: null,
  },
  sizeBytes: null,
  status: 'queued',
};

describe('export list contract', () => {
  it('accepts the list of the API', () => {
    expect(parseExportList({ items: [] })).toEqual([]);
    const done = {
      ...item,
      completedAt: '2026-12-24T12:01:00.000Z',
      expiresAt: '2026-12-25T12:01:00.000Z',
      recordsTotal: 3,
      recordsWritten: 3,
      sizeBytes: 900,
      status: 'done',
    };
    expect(parseExportList({ items: [item, done] })).toEqual([item, done]);
  });

  it.each([
    null,
    [],
    { items: {} },
    { items: [{ ...item, id: 'x' }] },
    { items: [{ ...item, status: 'toString' }] },
    { items: [{ ...item, failureCode: 'other' }] },
    { items: [{ ...item, recordsWritten: -1 }] },
    { items: [{ ...item, requestedAt: 'ontem' }] },
    { items: [{ ...item, selection: { ...item.selection, sets: ['x'] } }] },
  ])('refuses an unexpected response %#', (value) => {
    expect(parseExportList(value)).toBeNull();
  });
});
