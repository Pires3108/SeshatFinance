import { describe, expect, it } from 'vitest';

import {
  buildCreateBody,
  buildReviseBody,
  earliestChange,
  editInputOf,
  endText,
  formatAmount,
  frequencyText,
  isRecurrencePreview,
  errorField,
  LINKED_CURRENCY,
  ruleStatus,
  scheduledChanges,
  versionInEffect,
  type FormInput,
  type RecurrenceView,
} from './recurrence-presentation';

describe('isRecurrencePreview', () => {
  it('accepts the API preview and refuses malformed or oversized lists', () => {
    expect(
      isRecurrencePreview({
        horizonEnd: '2027-12-01',
        occurrences: ['2027-01-31', '2027-02-28'],
      }),
    ).toBe(true);
    expect(
      isRecurrencePreview({ horizonEnd: '2027-12-01', occurrences: [1] }),
    ).toBe(false);
    expect(
      isRecurrencePreview({
        horizonEnd: '2027-12-01',
        occurrences: Array.from({ length: 13 }, () => '2027-01-01'),
      }),
    ).toBe(false);
    expect(isRecurrencePreview(null)).toBe(false);
  });
});

describe('texts', () => {
  it('describes frequency, limits and amounts in pt-BR', () => {
    expect(
      frequencyText({
        customUnit: 'month',
        frequency: 'custom',
        intervalCount: 2,
      }),
    ).toBe('A cada 2 meses');
    expect(
      frequencyText({
        customUnit: null,
        frequency: 'monthly',
        intervalCount: 1,
      }),
    ).toBe('Mensal');
    expect(endText({ endOn: null, occurrenceCount: 3 })).toBe('3 ocorrências');
    expect(endText({ endOn: '2027-02-28', occurrenceCount: null })).toBe(
      'Até 28/02/2027 (inclusive)',
    );
    expect(formatAmount('1500.50', 'BRL')).toBe('1.500,50 BRL');
  });

  it('states the rule status in words', () => {
    const paused = {
      amount: '80.00',
      currencyCode: 'BRL',
      effectiveFrom: '2027-02-28',
      number: 1,
      status: 'paused',
    };
    const rule = {
      current: paused,
      endedOn: null,
      lifecycle: 'active',
      versions: [paused],
    } as unknown as RecurrenceView;
    expect(ruleStatus(rule, '2027-03-01')).toEqual({
      detail: 'a partir de 28/02/2027',
      label: 'Pausada',
    });
    expect(
      ruleStatus({ ...rule, lifecycle: 'trashed' }, '2027-03-01').label,
    ).toBe('Na lixeira');
  });
});

describe('versions in effect', () => {
  const base = {
    amount: '80.00',
    counterpartyName: null,
    currencyCode: 'BRL',
    description: 'Academia',
    endOn: null,
    mandatory: true,
    occurrenceCount: null,
  };
  const v1 = {
    ...base,
    effectiveFrom: '2026-11-05',
    number: 1,
    status: 'active',
  };
  const v2 = {
    ...base,
    amount: '90.00',
    effectiveFrom: '2027-01-01',
    number: 2,
    status: 'active',
  };
  const v3 = {
    ...base,
    amount: '90.00',
    effectiveFrom: '2027-02-01',
    number: 3,
    status: 'paused',
  };
  const rule = {
    current: v3,
    endedOn: null,
    lifecycle: 'active',
    startOn: '2026-11-05',
    versions: [v3, v1, v2],
  } as unknown as RecurrenceView;

  it('uses the version whose effectiveFrom is the latest not after today', () => {
    expect(versionInEffect(rule, '2026-12-01').number).toBe(1);
    expect(versionInEffect(rule, '2027-01-01').number).toBe(2);
    expect(versionInEffect(rule, '2027-03-01').number).toBe(3);
    expect(versionInEffect(rule, '2026-01-01').number).toBe(1);
  });

  it('lists scheduled changes separately, in date order', () => {
    expect(scheduledChanges(rule, '2026-12-01')).toEqual([
      'A partir de 01/01/2027: 90,00 BRL',
      'Pausa a partir de 01/02/2027',
    ]);
    expect(scheduledChanges(rule, '2027-03-01')).toEqual([]);
  });

  it('shows only the winning version of a date and skips no-op saves', () => {
    const v4 = { ...v2, number: 4 };
    const v5 = { ...v2, amount: '95.00', number: 5 };
    const v6 = { ...v5, effectiveFrom: '2027-03-01', number: 6 };
    const tied = {
      ...rule,
      versions: [v1, v2, v4, v5, v6],
    } as unknown as RecurrenceView;
    expect(scheduledChanges(tied, '2026-12-01')).toEqual([
      'A partir de 01/01/2027: 95,00 BRL',
    ]);
  });

  it('does not list the first version as a change before the rule starts', () => {
    expect(scheduledChanges(rule, '2026-11-01')).toEqual([
      'A partir de 01/01/2027: 90,00 BRL',
      'Pausa a partir de 01/02/2027',
    ]);
  });

  it('is active with a scheduled pause until the pause takes effect', () => {
    expect(ruleStatus(rule, '2026-12-01')).toEqual({
      detail: null,
      label: 'Ativa · pausa agendada para 01/02/2027',
    });
    expect(ruleStatus(rule, '2027-02-01').label).toBe('Pausada');
  });
});

describe('errorField', () => {
  it('maps validation messages to the field they refer to', () => {
    expect(errorField('Informe a descrição da recorrência.')).toBe(
      'description',
    );
    expect(errorField('O valor aceita no máximo duas casas decimais.')).toBe(
      'amount',
    );
    expect(errorField(LINKED_CURRENCY)).toBe('currency');
    expect(
      errorField('A alteração só pode valer a partir de 01/01/2027.'),
    ).toBe('from');
    expect(errorField('Algo inesperado')).toBeNull();
  });
});

describe('buildCreateBody', () => {
  const input: FormInput = {
    accountId: '',
    amount: '1.500,00',
    categoryId: '',
    costCenterId: '',
    counterpartyName: '',
    currencyCode: 'BRL',
    customUnit: 'day',
    description: ' Aluguel ',
    endMode: 'count',
    endOn: '',
    frequency: 'monthly',
    intervalCount: '1',
    kind: 'expense',
    mandatory: true,
    missingDayPolicy: 'last-valid-day',
    occurrenceCount: '3',
    startOn: '2027-01-31',
    subcategoryId: '',
    subscription: true,
  };

  it('builds the API body with a decimal string and one limit', () => {
    expect(buildCreateBody(input)).toEqual({
      accountId: null,
      amount: '1500.00',
      categoryId: null,
      costCenterId: null,
      counterpartyName: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      customUnit: null,
      description: 'Aluguel',
      endOn: null,
      frequency: 'monthly',
      intervalCount: 1,
      kind: 'expense',
      mandatory: true,
      missingDayPolicy: 'last-valid-day',
      occurrenceCount: 3,
      startOn: '2027-01-31',
      subcategoryId: null,
      subscription: true,
    });
  });

  it('refuses impossible combinations before sending', () => {
    expect(
      buildCreateBody({ ...input, endMode: 'date', endOn: '2027-01-01' }),
    ).toBe('A data final não pode ser anterior à data de início.');
    expect(buildCreateBody({ ...input, occurrenceCount: '0' })).toBe(
      'Informe a quantidade de ocorrências (de 1 a 9999).',
    );
    expect(buildCreateBody({ ...input, amount: '0' })).toContain(
      'maior que zero',
    );
    expect(
      buildCreateBody({ ...input, frequency: 'custom', intervalCount: '0' }),
    ).toContain('de 1 a 999');
  });
});

describe('buildReviseBody', () => {
  const rule = {
    current: {
      amount: '1500.00',
      counterpartyName: null,
      currencyCode: 'BRL',
      description: 'Aluguel',
      effectiveFrom: '2027-01-31',
      endOn: null,
      mandatory: true,
      occurrenceCount: 3,
      status: 'active',
    },
    startOn: '2027-01-31',
  } as unknown as RecurrenceView;

  it('sends the amount with the currency and never the frequency', () => {
    const body = buildReviseBody(
      { ...editInputOf(rule, '2027-02-01'), amount: '1.600,00' },
      rule,
      '2027-02-01',
    );
    expect(body).toEqual({
      amount: '1600.00',
      counterpartyName: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Aluguel',
      effectiveFrom: '2027-02-01',
      endOn: null,
      mandatory: true,
      occurrenceCount: 3,
      subscription: false,
    });
    expect(body).not.toHaveProperty('frequency');
    expect(body).not.toHaveProperty('missingDayPolicy');
  });

  it('keeps the subscription marker of the terms in effect', () => {
    const marked = {
      ...rule,
      current: { ...rule.current, subscription: true },
    } as unknown as RecurrenceView;
    expect(editInputOf(marked, '2027-02-01').subscription).toBe(true);
    expect(editInputOf(rule, '2027-02-01').subscription).toBe(false);
    expect(
      buildReviseBody(
        { ...editInputOf(marked, '2027-02-01'), subscription: false },
        marked,
        '2027-02-01',
      ),
    ).toMatchObject({ subscription: false });
  });

  it('refuses a change effective before the earliest date', () => {
    expect(
      buildReviseBody(editInputOf(rule, '2026-12-01'), rule, '2027-01-31'),
    ).toBe('A alteração só pode valer a partir de 31/01/2027.');
  });

  it('refuses a currency different from the linked account', () => {
    const linked = {
      ...rule,
      current: {
        ...rule.current,
        accountId: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
      },
    } as unknown as RecurrenceView;
    expect(
      buildReviseBody(
        { ...editInputOf(linked, '2027-02-01'), currencyCode: 'USD' },
        linked,
        '2027-02-01',
      ),
    ).toBe(LINKED_CURRENCY);
  });

  it('defaults changes to today or later', () => {
    expect(earliestChange(rule, '2027-03-10')).toBe('2027-03-10');
    expect(earliestChange(rule, '2026-11-30')).toBe('2027-01-31');
  });
});
