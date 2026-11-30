import { describe, expect, it } from 'vitest';

import {
  buildCreateBody,
  buildReviseBody,
  earliestChange,
  editInputOf,
  endText,
  formatAmount,
  frequencyText,
  horizonEnd,
  previewOccurrences,
  ruleStatus,
  type FormInput,
  type RecurrenceView,
  type ScheduleTerms,
} from './recurrence-presentation';

const monthly31: ScheduleTerms = {
  customUnit: null,
  endOn: null,
  frequency: 'monthly',
  intervalCount: 1,
  missingDayPolicy: 'last-valid-day',
  occurrenceCount: 3,
  startOn: '2027-01-31',
};

describe('previewOccurrences', () => {
  it('anchors on the start day and uses the last valid day in February', () => {
    expect(previewOccurrences(monthly31, '2026-11-30')).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
    ]);
  });

  it('omits the missing day when the policy is skip, still counting it', () => {
    expect(
      previewOccurrences(
        { ...monthly31, missingDayPolicy: 'skip' },
        '2026-11-30',
      ),
    ).toEqual(['2027-01-31', '2027-03-31']);
  });

  it('uses 29 February in a leap year and keeps only dates from today', () => {
    expect(
      previewOccurrences(
        { ...monthly31, occurrenceCount: null, startOn: '2028-01-31' },
        '2028-02-10',
      ),
    ).toEqual(['2028-02-29', '2028-03-31', '2028-04-30']);
  });

  it('treats the end date as inclusive and stops at the 12-month horizon', () => {
    expect(
      previewOccurrences(
        {
          ...monthly31,
          endOn: '2027-02-28',
          occurrenceCount: null,
        },
        '2026-11-30',
      ),
    ).toEqual(['2027-01-31', '2027-02-28']);
    expect(
      previewOccurrences(
        { ...monthly31, frequency: 'yearly', occurrenceCount: null },
        '2026-11-30',
      ),
    ).toEqual(['2027-01-31']);
    expect(horizonEnd('2028-02-29')).toBe('2029-02-28');
  });

  it('computes biweekly and custom steps from the start date', () => {
    expect(
      previewOccurrences(
        {
          ...monthly31,
          frequency: 'biweekly',
          occurrenceCount: null,
          startOn: '2026-12-01',
        },
        '2026-11-30',
      ),
    ).toEqual(['2026-12-01', '2026-12-15', '2026-12-29']);
    expect(
      previewOccurrences(
        {
          ...monthly31,
          customUnit: 'week',
          frequency: 'custom',
          intervalCount: 3,
          occurrenceCount: null,
          startOn: '2026-12-01',
        },
        '2026-11-30',
      ),
    ).toEqual(['2026-12-01', '2026-12-22', '2027-01-12']);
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
    const rule = {
      current: { effectiveFrom: '2027-02-28', status: 'paused' },
      endedOn: null,
      lifecycle: 'active',
    } as unknown as RecurrenceView;
    expect(ruleStatus(rule)).toEqual({
      detail: 'a partir de 28/02/2027',
      label: 'Pausada',
    });
    expect(ruleStatus({ ...rule, lifecycle: 'trashed' }).label).toBe(
      'Na lixeira',
    );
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
    });
    expect(body).not.toHaveProperty('frequency');
    expect(body).not.toHaveProperty('missingDayPolicy');
  });

  it('refuses a change effective before the earliest date', () => {
    expect(
      buildReviseBody(editInputOf(rule, '2026-12-01'), rule, '2027-01-31'),
    ).toBe('A alteração só pode valer a partir de 31/01/2027.');
  });

  it('defaults changes to today or later', () => {
    expect(earliestChange(rule, '2027-03-10')).toBe('2027-03-10');
    expect(earliestChange(rule, '2026-11-30')).toBe('2027-01-31');
  });
});
