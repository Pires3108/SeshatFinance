import { describe, expect, it } from 'vitest';

import { groupOfSet, type ExportItem } from './export-contract';
import {
  buildExportRequest,
  canRepeat,
  initialDraft,
  isUnknownOutcome,
  MAX_FILTER_IDS,
  POLL_INTERVAL_MS,
  pollDelay,
  repeatRequest,
  requestKeyFor,
} from './export-request';

const zone = 'America/Sao_Paulo';
const accountId = 'c15a5404-7f4e-4f4b-a2d8-cb00f406d63a';

const failed: ExportItem = {
  completedAt: '2026-12-24T12:01:00.000Z',
  expiresAt: null,
  failureCode: 'generation_failed',
  format: 'json',
  id: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
  recordsTotal: null,
  recordsWritten: 0,
  requestedAt: '2026-12-24T12:00:00.000Z',
  selection: {
    accountIds: [accountId],
    from: '2026-01-01',
    sets: ['transactions'],
    states: ['active'],
    timeZone: zone,
    toExclusive: null,
  },
  sizeBytes: null,
  status: 'failed',
};

describe('export request', () => {
  it('asks for everything with the archived and without the trash', () => {
    expect(buildExportRequest(initialDraft, zone)).toEqual({
      body: {
        format: 'csv',
        from: null,
        sets: Object.keys(groupOfSet),
        states: ['active', 'archived'],
        timeZone: zone,
        toExclusive: null,
      },
      ok: true,
    });
  });

  it('sends the chosen filters, with the last day included', () => {
    const request = buildExportRequest(
      {
        ...initialDraft,
        accountIds: [accountId],
        format: 'json',
        from: '2026-12-01',
        groups: new Set(['budgets']),
        includeArchived: false,
        includeTrash: true,
        to: '2026-12-31',
      },
      zone,
    );
    expect(request).toEqual({
      body: {
        accountIds: [accountId],
        format: 'json',
        from: '2026-12-01',
        sets: ['budgets', 'budget_limits'],
        states: ['active', 'trashed'],
        timeZone: zone,
        toExclusive: '2027-01-01',
      },
      ok: true,
    });
  });

  it.each([
    ['2026-12-02', '2026-12-01'],
    ['2026-02-30', ''],
    ['', '9999-12-31'],
  ])('refuses the period from %s to %s', (from, to) => {
    const request = buildExportRequest({ ...initialDraft, from, to }, zone);
    expect(request).toMatchObject({ issues: [{ field: 'period' }], ok: false });
  });

  it('names every field to correct', () => {
    const request = buildExportRequest(
      {
        ...initialDraft,
        categoryIds: Array.from({ length: MAX_FILTER_IDS + 1 }, () => 'id'),
        groups: new Set(),
      },
      zone,
    );
    expect(request).toMatchObject({
      issues: [{ field: 'groups' }, { field: 'categoryIds' }],
      ok: false,
    });
  });

  it('repeats the same scope only when it may work', () => {
    expect(repeatRequest(failed)).toEqual({
      ...failed.selection,
      format: 'json',
    });
    expect(canRepeat(failed)).toBe(true);
    expect(canRepeat({ ...failed, failureCode: null, status: 'expired' })).toBe(
      true,
    );
    expect(canRepeat({ ...failed, failureCode: 'too_many_records' })).toBe(
      false,
    );
    expect(canRepeat({ ...failed, failureCode: null, status: 'done' })).toBe(
      false,
    );
  });
});

describe('request key', () => {
  it('is reused only for the same request with an unknown outcome', () => {
    let next = 0;
    const newKey = (): string => {
      next += 1;
      return `key-${String(next)}`;
    };
    const first = requestKeyFor(null, 'a', newKey);
    expect(first.key).toBe('key-1');
    expect(requestKeyFor(first, 'a', newKey)).toBe(first);
    expect(requestKeyFor(first, 'b', newKey).key).toBe('key-2');
    // An answered or deleted request leaves nothing to repeat.
    expect(requestKeyFor(null, 'a', newKey).key).toBe('key-3');
    expect([202, 409, 422, 429].map(isUnknownOutcome)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(isUnknownOutcome(503)).toBe(true);
  });
});

describe('list refresh', () => {
  const state = { active: true, elapsedMs: 0, failures: 0, hidden: false };

  it('stops with nothing in progress or a hidden page', () => {
    expect(pollDelay({ ...state, active: false })).toBeNull();
    expect(pollDelay({ ...state, hidden: true })).toBeNull();
  });

  it('waits, slows down after failures and catches up when shown again', () => {
    expect(pollDelay(state)).toBe(POLL_INTERVAL_MS);
    expect(pollDelay({ ...state, failures: 1 })).toBe(2 * POLL_INTERVAL_MS);
    expect(pollDelay({ ...state, failures: 30 })).toBe(60_000);
    expect(pollDelay({ ...state, elapsedMs: 4_000 })).toBe(6_000);
    expect(pollDelay({ ...state, elapsedMs: 3_600_000 })).toBe(0);
    expect(pollDelay({ ...state, elapsedMs: -5_000 })).toBe(POLL_INTERVAL_MS);
  });
});
