import { describe, expect, it } from 'vitest';

import {
  availableClassification,
  buildRealizationBody,
  defaultOccurredOn,
  eligibleAccounts,
  isOccurrenceDetail,
  realizationEffectText,
  amountWithScaleOf,
  realizationErrorOf,
  realizationLoadErrorOf,
  realizationInputOf,
  realizationPrefix,
  realizedText,
  recordedText,
  todayIn,
  undoErrorOf,
  type OccurrenceDetail,
  type RealizationInput,
} from './realization-presentation';

const accountId = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
const otherAccountId = '7a2e3d4c-5b6f-4071-9b8c-0d1e2f3a4b5c';
const categoryId = 'c722103a-e28a-482c-b6e9-e3320d8a44e3';

function detail(overrides: Partial<OccurrenceDetail> = {}): OccurrenceDetail {
  return {
    accountId: null,
    amount: '50.00',
    categoryId: null,
    costCenterId: null,
    counterpartyId: null,
    counterpartyName: null,
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    description: 'Bônus esperado',
    dueAt: null,
    eventId: '1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b',
    id: 'e.1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b',
    kind: 'income',
    mandatory: true,
    decision: null,
    realization: null,
    ruleId: null,
    ruleVersion: null,
    rescheduledFrom: null,
    scheduledOn: '2026-12-10',
    source: 'event',
    state: 'projected',
    subcategoryId: null,
    timeZone: 'America/Sao_Paulo',
    ...overrides,
  };
}

function input(overrides: Partial<RealizationInput> = {}): RealizationInput {
  return {
    accountId,
    amount: '55,00',
    categoryId: '',
    costCenterId: '',
    counterpartyName: '',
    description: 'Bônus esperado',
    occurredOn: '2026-12-02',
    subcategoryId: '',
    ...overrides,
  };
}

describe('realization (Registrar que aconteceu)', () => {
  it('accepts a projected or confirmed occurrence and rejects inconsistent ones', () => {
    expect(isOccurrenceDetail(detail())).toBe(true);
    const realization = {
      confirmedAt: '2026-12-02T15:00:00.000Z',
      resolutionId: '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90',
      transactionId: '3c4d5e6f-7081-4293-a4b5-c6d7e8f9a0b1',
      version: 1,
    };
    expect(
      isOccurrenceDetail(detail({ realization, state: 'confirmed' })),
    ).toBe(true);
    // The state and the realization must agree.
    expect(isOccurrenceDetail(detail({ realization }))).toBe(false);
    expect(isOccurrenceDetail(detail({ state: 'confirmed' }))).toBe(false);
    // Money is never a number.
    expect(
      isOccurrenceDetail({ ...detail(), amount: 50 as unknown as string }),
    ).toBe(false);
    expect(isOccurrenceDetail({ ...detail(), id: '../contas' })).toBe(false);
  });

  it('accepts a discarded or rescheduled occurrence with its decision (US-063)', () => {
    const decision = {
      decidedAt: '2026-12-02T15:00:00.000Z',
      rescheduledOn: null,
      resolutionId: '0b6f4b1c-8a52-4c43-9d8e-2f3a1c5e7b90',
      state: 'discarded' as const,
      version: 1,
    };
    expect(isOccurrenceDetail(detail({ decision, state: 'discarded' }))).toBe(
      true,
    );
    expect(
      isOccurrenceDetail(
        detail({
          decision: {
            ...decision,
            rescheduledOn: '2026-12-20',
            state: 'rescheduled',
          },
          rescheduledFrom: '2026-12-10',
          scheduledOn: '2026-12-20',
          state: 'rescheduled',
        }),
      ),
    ).toBe(true);
    // The state needs its decision, and they must agree.
    expect(isOccurrenceDetail(detail({ state: 'discarded' }))).toBe(false);
    expect(isOccurrenceDetail(detail({ decision, state: 'rescheduled' }))).toBe(
      false,
    );
    // A reschedule names its new date; a discard has none.
    expect(
      isOccurrenceDetail(
        detail({
          decision: { ...decision, state: 'rescheduled' },
          state: 'rescheduled',
        }),
      ),
    ).toBe(false);
    expect(
      isOccurrenceDetail(
        detail({
          decision: { ...decision, version: 0 },
          state: 'discarded',
        }),
      ),
    ).toBe(false);
  });

  it('prefills the form, never with a date after today', () => {
    expect(defaultOccurredOn('2026-12-10', '2026-12-02')).toBe('2026-12-02');
    expect(defaultOccurredOn('2026-11-30', '2026-12-02')).toBe('2026-11-30');
    expect(realizationInputOf(detail(), '2026-12-02', [])).toEqual(
      input({ accountId: '', amount: '50,00' }),
    );
    // The projected account only when it is eligible; a sole account is chosen.
    expect(
      realizationInputOf(detail({ accountId }), '2026-12-02', [
        otherAccountId,
        accountId,
      ]).accountId,
    ).toBe(accountId);
    expect(
      realizationInputOf(detail({ accountId }), '2026-12-02', [otherAccountId])
        .accountId,
    ).toBe(otherAccountId);
    expect(
      realizationInputOf(detail(), '2026-12-02', [otherAccountId, accountId])
        .accountId,
    ).toBe('');
  });

  it('offers only active accounts in the occurrence currency', () => {
    expect(
      eligibleAccounts(
        [
          { currencyCode: 'BRL', id: 'a', lifecycle: 'active' },
          { currencyCode: 'USD', id: 'b', lifecycle: 'active' },
          { currencyCode: 'BRL', id: 'c', lifecycle: 'archived' },
        ],
        'BRL',
      ).map((account) => account.id),
    ).toEqual(['a']);
  });

  it('builds the strict body with a decimal string amount', () => {
    expect(buildRealizationBody(input(), detail(), '2026-12-02')).toEqual({
      body: {
        accountId,
        amount: '55.00',
        categoryId: null,
        costCenterId: null,
        counterpartyName: null,
        description: 'Bônus esperado',
        occurredOn: '2026-12-02',
        subcategoryId: null,
      },
      ok: true,
    });
    // A registered counterparty is kept by leaving the fields out.
    const kept = buildRealizationBody(
      input({ categoryId, subcategoryId: '' }),
      detail({ counterpartyId: categoryId }),
      '2026-12-02',
    );
    expect(kept.ok && 'counterpartyName' in kept.body).toBe(false);
    expect(kept.ok ? kept.body.categoryId : null).toBe(categoryId);
  });

  it('names the wrong field: account, amount or a future date', () => {
    expect(
      buildRealizationBody(input({ accountId: '' }), detail(), '2026-12-02'),
    ).toMatchObject({ field: 'account', ok: false });
    for (const amount of ['0', '', 'abc', '1,234', '-5'])
      expect(
        buildRealizationBody(input({ amount }), detail(), '2026-12-02'),
      ).toMatchObject({ field: 'amount', ok: false });
    expect(
      buildRealizationBody(
        input({ amount: '10,5' }),
        detail({ currencyMinorUnitScale: 0 }),
        '2026-12-02',
      ),
    ).toMatchObject({
      field: 'amount',
      text: 'Informe um valor maior que zero, sem casas decimais.',
    });
    expect(
      buildRealizationBody(
        input({ occurredOn: '2026-12-03' }),
        detail(),
        '2026-12-02',
      ),
    ).toEqual({
      field: 'occurred-on',
      ok: false,
      text: 'Informe 02/12/2026 ou uma data anterior: registre só o que já aconteceu.',
    });
    expect(
      buildRealizationBody(
        input({ occurredOn: '2026-02-30' }),
        detail(),
        '2026-12-02',
      ),
    ).toMatchObject({ field: 'occurred-on', ok: false });
  });

  it('explains the effect and that the Seshat never pays or receives', () => {
    const effect = realizationEffectText({
      accountName: 'Conta corrente',
      amount: '55.00',
      currencyCode: 'BRL',
      kind: 'income',
      occurredOn: '2026-12-02',
    });
    expect(effect).toContain('receita efetivada de 55,00 BRL');
    expect(effect).toContain('em Conta corrente em 02/12/2026');
    expect(effect).toContain(
      'A Seshat não realiza pagamentos nem recebimentos.',
    );
    expect(
      recordedText({
        accountName: 'Conta corrente',
        amount: '1234.5',
        currencyCode: 'BRL',
        description: 'Aluguel',
        kind: 'expense',
        occurredOn: '2026-12-01',
      }),
    ).toBe(
      'Registrado que aconteceu: Aluguel. Despesa de 1.234,5 BRL lançada em Conta corrente em 01/12/2026; a ocorrência saiu da previsão.',
    );
  });

  it('maps failures to the field, a reload or a retry', () => {
    expect(
      realizationErrorOf(422, 'FORECAST_REALIZATION_FUTURE_DATE'),
    ).toMatchObject({ field: 'occurred-on' });
    expect(
      realizationErrorOf(422, 'FORECAST_REALIZATION_REFERENCE_UNAVAILABLE'),
    ).toMatchObject({ field: 'account' });
    expect(
      realizationErrorOf(409, 'FORECAST_OCCURRENCE_ALREADY_RESOLVED'),
    ).toMatchObject({ reload: true });
    expect(realizationErrorOf(404, undefined)).toMatchObject({ reload: true });
    expect(realizationErrorOf(401, undefined)).toMatchObject({
      unauthorized: true,
    });
    expect(realizationErrorOf(503, undefined)).toEqual({
      retry: true,
      text: 'Não foi possível registrar agora. Tente novamente.',
    });
    expect(undoErrorOf(404, 'FORECAST_OCCURRENCE_NOT_REALIZED')).toEqual({
      reload: true,
      text: 'Este registro já foi desfeito.',
    });
    for (const status of [409, 428])
      expect(undoErrorOf(status, undefined)).toMatchObject({ reload: true });
    expect(undoErrorOf(500, undefined)).toMatchObject({ retry: true });
  });

  it('reads today and the realized day in the occurrence zone', () => {
    const lateNight = new Date('2026-12-03T01:30:00.000Z');
    expect(todayIn('America/Sao_Paulo', lateNight)).toBe('2026-12-02');
    expect(todayIn('Asia/Tokyo', lateNight)).toBe('2026-12-03');
    expect(realizedText('2026-12-03T01:30:00.000Z', 'America/Sao_Paulo')).toBe(
      'Realizado declarado em 02/12/2026',
    );
    expect(realizedText('not a date', 'America/Sao_Paulo')).toBe(
      'Realizado declarado',
    );
  });

  it('derives safe element ids from the opaque occurrence id', () => {
    expect(
      realizationPrefix('r.c722103a-e28a-482c-b6e9-e3320d8a44e3.1.2026-12-01'),
    ).toBe('realize-r-c722103a-e28a-482c-b6e9-e3320d8a44e3-1-2026-12-01');
  });

  it('clears a projected classification that is no longer available', () => {
    const subcategoryId = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
    const costCenterId = '2b3c4d5e-6f70-4182-93a4-b5c6d7e8f9a0';
    const projected = input({ categoryId, costCenterId, subcategoryId });
    const categories = [
      { id: categoryId, parentCategoryId: null },
      { id: subcategoryId, parentCategoryId: categoryId },
    ];
    const costCenters = [{ id: costCenterId }];

    expect(availableClassification(projected, categories, costCenters)).toEqual(
      { cleared: false, input: projected },
    );
    // Without any classification there is nothing to clear.
    expect(availableClassification(input(), [], [])).toEqual({
      cleared: false,
      input: input(),
    });
    // Options that failed to load count as empty: everything is cleared.
    expect(availableClassification(projected, [], [])).toEqual({
      cleared: true,
      input: input(),
    });
    // A gone category takes its subcategory along; the cost center stays.
    expect(
      availableClassification(
        projected,
        [{ id: subcategoryId, parentCategoryId: categoryId }],
        costCenters,
      ),
    ).toEqual({ cleared: true, input: input({ costCenterId }) });
    // A subcategory that moved to another category is cleared alone.
    expect(
      availableClassification(
        projected,
        [
          { id: categoryId, parentCategoryId: null },
          { id: subcategoryId, parentCategoryId: costCenterId },
        ],
        costCenters,
      ),
    ).toEqual({
      cleared: true,
      input: input({ categoryId, costCenterId }),
    });
    // A subcategory id is never accepted as the category.
    expect(
      availableClassification(
        input({ categoryId: subcategoryId }),
        categories,
        [],
      ),
    ).toEqual({ cleared: true, input: input() });
  });
});

describe('realization presentation details (GuardianGate R-05, R-06)', () => {
  it('shows the recorded amount with the projected scale', () => {
    expect(amountWithScaleOf('55', '50.00')).toBe('55.00');
    expect(amountWithScaleOf('55.5', '50.00')).toBe('55.50');
    expect(amountWithScaleOf('55.25', '50.00')).toBe('55.25');
    expect(amountWithScaleOf('1200', '1000')).toBe('1200');
  });

  it('speaks of loading, not recording, when the form cannot open', () => {
    expect(realizationLoadErrorOf(503, undefined)).toEqual({
      retry: true,
      text: 'Não foi possível carregar a previsão. Tente novamente.',
    });
    expect(realizationLoadErrorOf(404, undefined)).toEqual(
      realizationErrorOf(404, undefined),
    );
  });
});
