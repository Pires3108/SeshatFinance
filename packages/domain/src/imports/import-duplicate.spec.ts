import { describe, expect, it } from 'vitest';

import {
  decideImportDuplicate,
  detectImportDuplicates,
  IMPORT_DUPLICATE_RULE_VERSION,
  importsStagedRow,
  InvalidImportDuplicateError,
  isUndecidedImportDuplicate,
  normalizeDuplicateText,
  parseImportDuplicateEvidence,
  reconcileImportDuplicate,
  type DuplicateProbeRow,
  type DuplicateTransactionRecord,
} from './import-duplicate.js';

function row(
  rowNumber: number,
  values: Partial<DuplicateProbeRow> = {},
): DuplicateProbeRow {
  return {
    amount: '82.35',
    counterpartyName: null,
    description: 'Synthetic market',
    externalId: null,
    kind: 'expense',
    occurredOn: '2026-11-30',
    rowNumber,
    ...values,
  };
}

function recorded(
  values: Partial<DuplicateTransactionRecord> = {},
): DuplicateTransactionRecord {
  return {
    amount: '82.35',
    counterpartyName: null,
    currencyCode: 'BRL',
    description: 'Synthetic market',
    externalId: null,
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'expense',
    occurredOn: '2026-11-30',
    updatedAt: '2026-11-30T12:00:00.000Z',
    version: 1,
    ...values,
  };
}

describe('duplicate text normalization (US-075)', () => {
  it('ignores case, accents and repeated whitespace', () => {
    expect(normalizeDuplicateText('  Padaria   SÃO  João\t')).toBe(
      'padaria sao joao',
    );
    expect(normalizeDuplicateText('Café')).toBe(normalizeDuplicateText('CAFÉ'));
    expect(normalizeDuplicateText('   ')).toBeNull();
    expect(normalizeDuplicateText(null)).toBeNull();
  });
});

describe('duplicate detection rule v1 (US-075, RF-078)', () => {
  it('flags the same external id as exact, whatever the other values', () => {
    const evidence = detectImportDuplicates(
      [row(1, { amount: '10.00', externalId: 'FIT-1' })],
      [recorded({ externalId: 'FIT-1' })],
      'BRL',
    ).get(1);
    expect(evidence).toEqual({
      candidate: {
        amount: '82.35',
        counterpartyName: null,
        currencyCode: 'BRL',
        description: 'Synthetic market',
        entryKind: 'expense',
        id: '00000000-0000-4000-8000-000000000001',
        kind: 'transaction',
        occurredOn: '2026-11-30',
        updatedAt: '2026-11-30T12:00:00.000Z',
        version: 1,
      },
      matchedFields: [
        'externalId',
        'occurredOn',
        'kind',
        'currency',
        'description',
      ],
      ruleVersion: IMPORT_DUPLICATE_RULE_VERSION,
      status: 'exact',
    });
  });

  it('suspects the same date, direction, amount, currency and normalized description', () => {
    const evidence = detectImportDuplicates(
      [row(1, { description: '  SYNTHETIC   márket ' })],
      [recorded({ description: 'synthetic market' })],
      'BRL',
    ).get(1);
    expect(evidence?.status).toBe('suspected');
    expect(evidence?.matchedFields).toEqual([
      'occurredOn',
      'kind',
      'amount',
      'currency',
      'description',
    ]);
  });

  it.each([
    ['another date', { occurredOn: '2026-12-01' }],
    ['another amount', { amount: '82.36' }],
    ['another direction', { kind: 'income' as const }],
    ['another description', { description: 'Synthetic pharmacy' }],
    ['no description', { description: null }],
  ])('does not suspect %s', (_, values) => {
    expect(
      detectImportDuplicates([row(1, values)], [recorded()], 'BRL').size,
    ).toBe(0);
  });

  it('does not suspect another currency', () => {
    expect(
      detectImportDuplicates(
        [row(1)],
        [recorded({ currencyCode: 'USD' })],
        'BRL',
      ).size,
    ).toBe(0);
  });

  it('compares counterparties only when both sides have one', () => {
    const entry = recorded({ counterpartyName: 'Mercado Sintético' });
    expect(
      detectImportDuplicates([row(1)], [entry], 'BRL').get(1)?.status,
    ).toBe('suspected');
    expect(
      detectImportDuplicates(
        [row(1, { counterpartyName: 'MERCADO sintetico' })],
        [entry],
        'BRL',
      )
        .get(1)
        ?.matchedFields.includes('counterpartyName'),
    ).toBe(true);
    expect(
      detectImportDuplicates(
        [row(1, { counterpartyName: 'Other store' })],
        [entry],
        'BRL',
      ).size,
    ).toBe(0);
  });

  it('finds duplicates inside the same file and keeps the first occurrence', () => {
    const evidence = detectImportDuplicates(
      [
        row(3, { externalId: 'FIT-9' }),
        row(1),
        row(2),
        row(4, { amount: '1.00', externalId: 'FIT-9' }),
      ],
      [],
      'BRL',
    );
    expect(evidence.has(1)).toBe(false);
    expect(evidence.get(2)).toMatchObject({
      candidate: { kind: 'staged_row', rowNumber: 1 },
      status: 'suspected',
    });
    expect(evidence.get(3)).toMatchObject({
      candidate: { kind: 'staged_row', rowNumber: 1 },
      status: 'suspected',
    });
    expect(evidence.get(4)).toMatchObject({
      candidate: { kind: 'staged_row', rowNumber: 3 },
      status: 'exact',
    });
  });

  it('never uses a row that will not be recorded as the existing record', () => {
    const identical = [row(1), row(2), row(3)];
    const skipped = new Set([1]);
    const evidence = detectImportDuplicates(identical, [], 'BRL', {
      recordable: (rowNumber) => !skipped.has(rowNumber),
    });
    expect(evidence.has(1)).toBe(false);
    expect(evidence.has(2)).toBe(false);
    expect(evidence.get(3)?.candidate).toMatchObject({
      kind: 'staged_row',
      rowNumber: 2,
    });
    const recordedIs = detectImportDuplicates(identical, [], 'BRL', {
      recordable: (_, found) => found === null,
    });
    expect(recordedIs.get(2)?.candidate).toMatchObject({ rowNumber: 1 });
    expect(recordedIs.get(3)?.candidate).toMatchObject({ rowNumber: 1 });
  });

  it('prefers exact over suspected and recorded entries over file rows', () => {
    const evidence = detectImportDuplicates(
      [row(1), row(2, { externalId: 'FIT-2' })],
      [
        recorded({ id: '00000000-0000-4000-8000-000000000002' }),
        recorded({
          amount: '5.00',
          externalId: 'FIT-2',
          id: '00000000-0000-4000-8000-000000000003',
        }),
      ],
      'BRL',
    );
    expect(evidence.get(1)?.candidate).toMatchObject({
      id: '00000000-0000-4000-8000-000000000002',
      kind: 'transaction',
    });
    expect(evidence.get(2)).toMatchObject({
      candidate: { id: '00000000-0000-4000-8000-000000000003' },
      status: 'exact',
    });
  });
});

describe('duplicate decisions (US-075, RN-039, INV-031)', () => {
  const evidence = detectImportDuplicates([row(1)], [recorded()], 'BRL').get(1);
  if (evidence === undefined) throw new Error('Evidence missing.');
  const fresh = reconcileImportDuplicate(null, evidence);
  if (fresh === null) throw new Error('Duplicate missing.');
  const at = new Date('2026-12-01T10:00:00.000Z');

  it('starts undecided and is never skipped without a decision', () => {
    expect(isUndecidedImportDuplicate(fresh)).toBe(true);
    expect(importsStagedRow(fresh)).toBe(true);
    expect(isUndecidedImportDuplicate(null)).toBe(false);
  });

  it('records the decision with author, instant and optional reason', () => {
    const kept = decideImportDuplicate(fresh, {
      decidedAt: at,
      decidedBy: 'owner',
      decision: 'keep_existing',
      reason: '  Already  recorded\n by hand ',
    });
    expect(kept).toMatchObject({
      decidedAt: at,
      decidedBy: 'owner',
      decision: 'keep_existing',
      reason: 'Already recorded by hand',
    });
    expect(importsStagedRow(kept)).toBe(false);
    const revised = decideImportDuplicate(kept, {
      decidedAt: at,
      decidedBy: 'owner',
      decision: 'keep_both',
    });
    expect(importsStagedRow(revised)).toBe(true);
    expect(revised.reason).toBeNull();
    expect(() =>
      decideImportDuplicate(fresh, {
        decidedAt: at,
        decidedBy: 'owner',
        decision: 'replace' as never,
      }),
    ).toThrow(InvalidImportDuplicateError);
    expect(() =>
      decideImportDuplicate(fresh, {
        decidedAt: at,
        decidedBy: 'owner',
        decision: 'keep_both',
        reason: 'x'.repeat(201),
      }),
    ).toThrow(InvalidImportDuplicateError);
  });

  it('keeps the decision for the same evidence and resets it when the candidate changed', () => {
    const decided = decideImportDuplicate(fresh, {
      decidedAt: at,
      decidedBy: 'owner',
      decision: 'keep_both',
    });
    expect(reconcileImportDuplicate(decided, { ...evidence })).toBe(decided);
    const changed = detectImportDuplicates(
      [row(1)],
      [recorded({ updatedAt: '2026-12-01T09:00:00.000Z', version: 2 })],
      'BRL',
    ).get(1);
    expect(
      reconcileImportDuplicate(decided, changed ?? null)?.decision,
    ).toBeNull();
    expect(reconcileImportDuplicate(decided, null)).toBeNull();
  });

  it('round-trips stored evidence and refuses malformed evidence', () => {
    expect(
      parseImportDuplicateEvidence(JSON.parse(JSON.stringify(evidence))),
    ).toEqual(evidence);
    for (const bad of [
      null,
      { ...evidence, status: 'maybe' },
      { ...evidence, ruleVersion: 0 },
      { ...evidence, matchedFields: ['iban'] },
      { ...evidence, candidate: { ...evidence.candidate, kind: 'card' } },
    ]) {
      expect(() => parseImportDuplicateEvidence(bad)).toThrow(
        InvalidImportDuplicateError,
      );
    }
  });
});
