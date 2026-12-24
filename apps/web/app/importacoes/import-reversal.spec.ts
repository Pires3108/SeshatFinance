import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FORECAST_CONFLICT_HINT,
  FORECAST_UNDO_GUIDANCE,
} from '../previsoes/realization-presentation';
import type { Transaction } from '../transactions/transaction-contract';
import { STORED_ADJUSTMENT_DESCRIPTION } from '../transactions/transaction-description';
import type {
  ImportBatch,
  ImportReversalDependency,
  ImportReversalDependencyKind,
  ImportReversalImpact,
} from './import-contract';
import {
  canReverse,
  closedMessage,
  countError,
  dependencyGroups,
  dependencyLink,
  dependencyText,
  editedMessage,
  impactMessage,
  PERMANENT_NOTE,
  readRecords,
  readReversal,
  RECORDS_ONLY_NOTE,
  requestReversal,
  reversalFailure,
  reversedMessage,
  trashMessage,
  truncatedMessage,
  typedCount,
} from './import-reversal';
import { canChangeMapping, ledgerNotice } from './import-review';

const batch: ImportBatch = {
  accountId: 'c15a5404-7f4e-4f4b-a2d8-cb00f406d63a',
  confirmedAt: '2026-12-09T11:00:00.000Z',
  createdAt: '2026-12-09T10:00:00.000Z',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  discardedAt: null,
  document: null,
  failureCode: null,
  fileName: 'extrato.csv',
  format: 'csv',
  id: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
  mapping: null,
  mappingTemplateId: null,
  reversedAt: null,
  status: 'confirmed',
  totals: { invalid: 0, rows: 3, valid: 3 },
  updatedAt: '2026-12-09T11:00:00.000Z',
  version: 4,
};
const reversed: ImportBatch = {
  ...batch,
  reversedAt: '2026-12-10T11:00:00.000Z',
  status: 'reversed',
  version: 5,
};
const outcome = {
  alreadyEliminatedCount: 0,
  batch: reversed,
  reversedCount: 3,
};
const entryId = '7d1f8e0a-2c4b-4e6f-9a8b-1c2d3e4f5a6b';
const goalId = '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90';
const key = '5b1a3f77-1f0f-4f0e-8a55-0d4a0f3c9a11';

const dependentId = '9a1d5c7e-3b2f-4a6d-8c0e-7f5b4a3c2d1e';
const otherAccountId = '3e9b7a51-6c2d-4f80-9b1a-2d4c6e8f0a13';
const refundRecord: Transaction = {
  accountId: otherAccountId,
  amount: '20.00',
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Reembolso da loja',
  id: dependentId,
  kind: 'income',
  lifecycle: 'active',
  observations: null,
  occurredAt: '2026-10-09T12:00:00.000Z',
  subcategoryId: null,
  tagIds: [],
  version: 1,
};

function dependency(
  kind: ImportReversalDependencyKind,
  wholeAccount = false,
): ImportReversalDependency {
  return {
    dependentEntry:
      kind === 'refund' || kind === 'reconciliation'
        ? { id: dependentId, occurredOn: '2026-10-09' }
        : null,
    entry: wholeAccount
      ? null
      : { description: 'Mercado', id: entryId, occurredOn: '2026-10-05' },
    kind,
    resourceId: goalId,
  };
}

function impactOf(
  items: readonly ImportReversalDependency[] = [],
  trashed = 0,
): ImportReversalImpact {
  return {
    batch,
    dependencies: { items, totalCount: items.length },
    entries: {
      active: 3 - trashed,
      archived: 0,
      editedCount: 0,
      eliminated: 0,
      toReverse: 3,
      totalCount: 3,
      trashed,
    },
    reversible: items.length === 0,
  };
}

const details = (value: ImportBatch): unknown => ({
  batch: value,
  rows: { items: [], limit: 1, offset: 0, totalCount: 0 },
  summary: {
    duplicates: { exact: 0, keptExisting: 0, suspected: 0, undecided: 0 },
    effects: [],
    excluded: 0,
    invalid: 0,
    rows: 3,
    valid: 3,
  },
});

afterEach(() => vi.unstubAllGlobals());

describe('reading the impact', () => {
  it('returns a valid impact', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(impactOf()));
    vi.stubGlobal('fetch', fetch);
    expect(await readReversal(batch.id)).toEqual({
      impact: impactOf(),
      kind: 'impact',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `/api/imports/${batch.id}/reversal-impact`,
      { cache: 'no-store' },
    );
  });

  it('reads each blocking entry once and tolerates one it cannot read', async () => {
    const impact = impactOf([
      dependency('refund'),
      dependency('refund'),
      dependency('goal-contribution'),
    ]);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(refundRecord))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    expect(await readRecords(impact, signal)).toEqual(
      new Map([[dependentId, refundRecord]]),
    );
    expect(fetch).toHaveBeenLastCalledWith(`/api/transactions/${dependentId}`, {
      cache: 'no-store',
      signal,
    });
    expect(await readRecords(impact, signal)).toEqual(new Map());
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('shows the impact without waiting for the names, and gives up on them', async () => {
    const impact = impactOf([dependency('refund')]);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(impact))
      .mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          }),
      );
    vi.stubGlobal('fetch', fetch);
    expect(await readReversal(batch.id)).toEqual({ impact, kind: 'impact' });
    expect(fetch).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const records = readRecords(impact, controller.signal);
    controller.abort();
    expect(await records).toEqual(new Map());
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'missing'],
    [400, 'missing'],
    [503, 'unavailable'],
  ])('maps %i to %s', async (status, kind) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({}, { status })),
    );
    expect(await readReversal(batch.id)).toEqual({ kind });
  });

  it('treats a malformed answer and a network failure as recoverable', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            ...impactOf(),
            dependencies: {
              items: [
                {
                  dependentEntry: null,
                  entry: null,
                  kind: 'unknown',
                  resourceId: goalId,
                },
              ],
              totalCount: 1,
            },
          }),
        )
        .mockRejectedValueOnce(new Error('down')),
    );
    expect(await readReversal(batch.id)).toEqual({ kind: 'unavailable' });
    expect(await readReversal(batch.id)).toEqual({ kind: 'unavailable' });
  });

  it.each([
    [reversed, { batch: reversed, kind: 'reversed', outcome: null }],
    [
      { ...batch, confirmedAt: null, status: 'preview' as const },
      {
        batch: { ...batch, confirmedAt: null, status: 'preview' },
        kind: 'closed',
      },
    ],
    [batch, { kind: 'unavailable' }],
  ])('reads the batch when it is not reversible', async (current, view) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json(
            { code: 'IMPORT_BATCH_NOT_REVERSIBLE' },
            { status: 422 },
          ),
        )
        .mockResolvedValueOnce(Response.json(details(current))),
    );
    expect(await readReversal(batch.id)).toEqual(view);
  });
});

describe('sending the reversal', () => {
  it('sends the version, the typed count and the key', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(outcome));
    vi.stubGlobal('fetch', fetch);
    expect(await requestReversal(batch.id, 4, 3, key)).toEqual({
      kind: 'reversed',
      outcome,
    });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/imports/${batch.id}/reverse`);
    expect(init.body).toBe('{"confirmedCount":3,"version":4}');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    });
  });

  it('keeps a lost, failed or malformed answer retryable', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce(Response.json({}, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ ...outcome, batch })),
    );
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await requestReversal(batch.id, 4, 3, key);
      expect(result).toMatchObject({
        failure: { reload: false },
        kind: 'failed',
      });
      if (result.kind === 'failed')
        expect(result.failure.message).toContain('não será feita duas vezes');
    }
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'missing'],
  ])('reports %i as %s', async (status, refusal) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({}, { status })),
    );
    expect(await requestReversal(batch.id, 4, 3, key)).toEqual({
      kind: 'refused',
      refusal,
    });
  });

  it.each([
    [422, 'IMPORT_BATCH_HAS_DEPENDENCIES', true, 'depende destes lançamentos'],
    [409, 'IMPORT_BATCH_VERSION_CONFLICT', true, 'mudou em outra aba'],
    [422, 'IMPORT_BATCH_COUNT_MISMATCH', true, 'quantidade digitada'],
    [422, 'IMPORT_BATCH_NOT_REVERSIBLE', true, 'não pode mais ser revertida'],
    [409, undefined, false, 'já está em andamento'],
    [400, undefined, false, 'pedido é inválido'],
    [429, undefined, false, 'Aguarde um pouco'],
  ])('explains %i %s', async (status, code, reload, text) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code }, { status })),
    );
    const result = await requestReversal(batch.id, 4, 3, key);
    expect(result).toEqual({
      failure: reversalFailure(status, code),
      kind: 'failed',
    });
    if (result.kind !== 'failed') return;
    expect(result.failure.reload).toBe(reload);
    expect(result.failure.message).toContain(text);
  });
});

describe('impact and outcome copy', () => {
  it('counts what is reversed and names archived and trashed entries', () => {
    const { entries } = impactOf();
    expect(impactMessage(entries)).toBe(
      'Serão revertidos 3 lançamentos desta importação. Isso inclui os arquivados e os que estão na lixeira.',
    );
    expect(impactMessage({ ...entries, toReverse: 1 })).toContain(
      'Será revertido 1 lançamento',
    );
    expect(impactMessage({ ...entries, toReverse: 0 })).toContain(
      'já foram eliminados',
    );
    for (const trashed of [0, 1, 2])
      expect(trashMessage(trashed)).toMatch(/mais ser restaurados?\.$/u);
  });

  it('says it is permanent and only changes Seshat records', () => {
    expect(PERMANENT_NOTE).toContain('definitiva');
    expect(PERMANENT_NOTE).toContain('não tem restauração em 30 dias');
    expect(PERMANENT_NOTE).toContain('importar o arquivo de novo');
    expect(RECORDS_ONLY_NOTE).toContain('Nada é desfeito no banco');
  });

  it('says how many edited entries go too, only when there are any', () => {
    expect(editedMessage(0)).toBeNull();
    expect(editedMessage(1)).toMatch(
      /^1 lançamento foi editado .* também será revertido\./u,
    );
    expect(editedMessage(2)).toMatch(
      /^2 lançamentos foram editados .* também serão revertidos\./u,
    );
  });

  it('accepts only the exact number of entries', () => {
    expect(typedCount('12', 12)).toBe(12);
    expect(typedCount(' 12 ', 12)).toBe(12);
    expect(typedCount('0', 0)).toBe(0);
    for (const typed of ['', '1', '13', '012', '12.0', '1.2', 'doze'])
      expect(typedCount(typed, 12)).toBeNull();
    expect(typedCount('', 0)).toBeNull();
    expect(typedCount('1.000', 1000)).toBeNull();
  });

  it('explains a wrong count without interrupting one being typed', () => {
    for (const typed of ['', '1', '12'])
      expect(countError(typed, 12, false)).toBeNull();
    expect(countError('12', 12, true)).toBeNull();
    expect(countError('2', 12, false)).toContain('12 lançamentos');
    expect(countError('1', 12, true)).toContain('não confere');
    expect(countError('5', 1, false)).toContain('1 lançamento.');
    expect(countError('', 12, true)).toContain('Digite a quantidade');
    expect(countError('1.000', 1000, false)).toContain('só algarismos');
  });

  it('asks for the count again only when it did not match', () => {
    expect(reversalFailure(422, 'IMPORT_BATCH_COUNT_MISMATCH').askAgain).toBe(
      true,
    );
    expect(
      reversalFailure(422, 'IMPORT_BATCH_HAS_DEPENDENCIES').askAgain,
    ).toBeUndefined();
  });

  it('describes the outcome', () => {
    expect(reversedMessage(outcome)).toBe('3 lançamentos revertidos.');
    expect(
      reversedMessage({
        ...outcome,
        alreadyEliminatedCount: 2,
        reversedCount: 1,
      }),
    ).toBe('1 lançamento revertido. 2 já tinham sido eliminados antes.');
    expect(
      reversedMessage({
        ...outcome,
        alreadyEliminatedCount: 1,
        reversedCount: 0,
      }),
    ).toBe(
      'Nenhum lançamento precisou ser revertido. 1 já tinha sido eliminado antes.',
    );
    expect(closedMessage({ ...batch, status: 'discarded' })).toContain(
      'Descartada',
    );
  });
});

describe('dependencies', () => {
  const kinds: readonly ImportReversalDependencyKind[] = [
    'reconciliation',
    'transfer',
    'refund',
    'card-settlement',
    'goal-contribution',
    'investment-event',
    'forecast-realization',
  ];

  it('offers the reversal only with nothing in the way', () => {
    expect(canReverse(impactOf())).toBe(true);
    expect(canReverse({ ...impactOf(), reversible: false })).toBe(false);
    expect(
      canReverse({ ...impactOf([dependency('refund')]), reversible: true }),
    ).toBe(false);
  });

  it('groups them by reason and explains every kind', () => {
    const groups = dependencyGroups(
      impactOf([
        ...kinds.map((kind) => dependency(kind)),
        dependency('reconciliation', true),
      ]),
    );
    expect(groups.map((group) => group.kind)).toEqual(kinds);
    expect(groups[0]?.items).toHaveLength(2);
    for (const group of groups) {
      expect(group.reason).not.toBe('');
      expect(group.resolution).not.toBe('');
      expect(group.whenTrashed).toBeNull();
    }
  });

  it('says where to undo a forecast record and what to trash first', () => {
    const [forecast, refund, transfer] = dependencyGroups(
      impactOf([
        dependency('forecast-realization'),
        dependency('refund'),
        dependency('transfer'),
      ]),
    );
    expect(forecast?.resolution).toContain(FORECAST_UNDO_GUIDANCE);
    expect(FORECAST_CONFLICT_HINT).toContain(FORECAST_UNDO_GUIDANCE);
    expect(refund?.resolution).toContain('da conta em que foi registrado');
    expect(refund?.resolution).toContain('mova a compensação antes');
    expect(transfer?.resolution).toContain('não podem ser separados');
    expect(transfer?.resolution).not.toContain('não pode ser revertida');
  });

  it('says how to clear a refund whose expense is in the trash', () => {
    const [goal, refund, transfer] = dependencyGroups(
      impactOf(
        [
          dependency('goal-contribution'),
          dependency('refund'),
          dependency('transfer'),
        ],
        1,
      ),
    );
    // The contribution of a trashed entry does not block (ADR-055).
    expect(goal?.whenTrashed).toBeNull();
    expect(refund?.whenTrashed).toContain('lançamento do reembolso');
    expect(transfer?.whenTrashed).toBeNull();
  });

  it('links to the closest screen', () => {
    const journal = `/contas/${batch.accountId}/movimentacoes`;
    const href = (item: ImportReversalDependency): string =>
      dependencyLink(item, batch.accountId, new Map()).href;
    expect(href(dependency('transfer'))).toBe(`${journal}#${entryId}`);
    expect(href(dependency('goal-contribution'))).toBe(`/metas#${goalId}`);
    expect(href(dependency('card-settlement'))).toBe('/cartoes');
    expect(href(dependency('investment-event'))).toBe('/investimentos');
    expect(href(dependency('forecast-realization'))).toBe('/previsoes/eventos');
  });

  it('names a blocking entry as the journal does and links to its account', () => {
    const journal = `/contas/${batch.accountId}/movimentacoes`;
    const refund = dependency('refund');
    const records = new Map([[dependentId, refundRecord]]);
    expect(dependencyText(refund, records)).toBe(
      'Receita · 20,00 BRL · Reembolso da loja (09/10/2026), ligado a Mercado (05/10/2026)',
    );
    expect(dependencyLink(refund, batch.accountId, records).href).toBe(
      `/contas/${otherAccountId}/movimentacoes#${dependentId}`,
    );
    // Its account is unknown: never a link to an entry that is not there.
    expect(dependencyText(refund, new Map())).toBe(
      'Reembolso ou compensação (09/10/2026), ligado a Mercado (05/10/2026)',
    );
    expect(dependencyLink(refund, batch.accountId, new Map()).href).toBe(
      journal,
    );

    const adjustment = dependency('reconciliation', true);
    expect(dependencyText(adjustment, new Map())).toBe(
      'Ajuste de saldo (09/10/2026)',
    );
    expect(dependencyLink(adjustment, batch.accountId, new Map()).href).toBe(
      `${journal}#${dependentId}`,
    );
    expect(
      dependencyText(
        adjustment,
        new Map([
          [
            dependentId,
            {
              ...refundRecord,
              description: STORED_ADJUSTMENT_DESCRIPTION,
              kind: 'expense' as const,
            },
          ],
        ]),
      ),
    ).toBe('Despesa · 20,00 BRL · Ajuste de saldo (09/10/2026)');
    expect(dependencyGroups(impactOf([adjustment]))[0]?.resolution).toContain(
      'Isso muda o saldo da conta',
    );
  });

  it('says when the list is cut', () => {
    const items = [dependency('refund')];
    expect(truncatedMessage({ items, totalCount: 1 })).toBeNull();
    expect(truncatedMessage({ items, totalCount: 130 })).toContain(
      'Mostrando 1 de 130 vínculos.',
    );
  });
});

describe('a reversed batch in the import preview', () => {
  it('never says that nothing was posted', () => {
    expect(ledgerNotice('preview')).toContain('Nada foi lançado ainda');
    expect(ledgerNotice('confirmed')).toBeNull();
    expect(ledgerNotice('reversed')).toContain('depois revertida');
    expect(ledgerNotice('reversed')).not.toContain('Nada foi lançado');
  });

  it('does not offer to change the mapping', () => {
    expect(canChangeMapping('preview')).toBe(true);
    expect(canChangeMapping('failed')).toBe(true);
    expect(canChangeMapping('confirmed')).toBe(false);
    expect(canChangeMapping('reversed')).toBe(false);
  });
});
