import {
  CivilDate,
  Currency,
  InvalidCivilDateError,
  InvalidForecastWindowError,
  InvalidRecurrenceRuleError,
  Money,
  RecurrenceRule,
  ForecastWindowTooLargeError,
  type ForecastWindow,
  type RecurrenceTerms,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import { ForecastCalendar } from './forecast-calendar.js';
import {
  ForecastSourceLimitError,
  ListForecastOccurrencesUseCase,
  MAX_PROJECTION_RULES,
  RecurrenceForecastSource,
  type RecurrenceProjectionReader,
  type ForecastSource,
} from './list-forecast-occurrences.js';
import {
  PreviewRecurrenceOccurrencesUseCase,
  type PreviewRecurrenceOccurrencesCommand,
} from './preview-recurrence-occurrences.js';

const ownerId = 'owner-id';
const otherId = 'other-owner';
const brl = Currency.create('BRL', 2);
const usd = Currency.create('USD', 2);
const created = new Date('2026-11-01T12:00:00.000Z');
const d = (value: string): CivilDate => CivilDate.parse(value);

const terms: RecurrenceTerms = {
  accountId: null,
  amount: Money.fromDecimal('50.00', brl),
  categoryId: null,
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: null,
  customUnit: null,
  description: 'Academia',
  endOn: null,
  frequency: 'monthly',
  intervalCount: 1,
  kind: 'expense',
  mandatory: true,
  missingDayPolicy: 'last-valid-day',
  occurrenceCount: null,
  subcategoryId: null,
};

function rule(
  id: string,
  owner: string,
  startOn: string,
  changes: Partial<RecurrenceTerms> = {},
): RecurrenceRule {
  return RecurrenceRule.create({
    createdAt: created,
    id,
    ownerId: owner,
    startOn: d(startOn),
    terms: { ...terms, ...changes },
    timeZone: 'America/Sao_Paulo',
  });
}

/** Same filter as the PostgreSQL query (active, or ended in the window). */
class MemoryRules implements RecurrenceProjectionReader {
  public readonly windows: ForecastWindow[] = [];
  public constructor(private readonly rules: readonly RecurrenceRule[]) {}

  public listForProjection(
    owner: string,
    window: ForecastWindow,
  ): Promise<readonly RecurrenceRule[]> {
    this.windows.push(window);
    return Promise.resolve(
      this.rules.filter((item) => {
        const endedOn = item.endedOn;
        return (
          item.ownerId === owner &&
          item.startOn.compare(window.toExclusive) < 0 &&
          (item.lifecycle === 'active' ||
            (item.lifecycle === 'ended' &&
              endedOn !== null &&
              endedOn.compare(window.from) >= 0))
        );
      }),
    );
  }
}

function calendar(
  instant: string,
  timeZone: string | null = null,
): ForecastCalendar {
  return new ForecastCalendar(
    {
      findById: (): Promise<never> =>
        Promise.resolve((timeZone === null ? null : { timeZone }) as never),
    },
    { now: (): Date => new Date(instant) },
  );
}

function useCase(
  rules: readonly RecurrenceRule[],
  instant = '2026-11-30T15:00:00.000Z',
  timeZone: string | null = null,
): ListForecastOccurrencesUseCase {
  return new ListForecastOccurrencesUseCase(
    [new RecurrenceForecastSource(new MemoryRules(rules))],
    calendar(instant, timeZone),
  );
}

describe('ListForecastOccurrencesUseCase (US-060)', () => {
  it('projects the holder rules over the full horizon by default', async () => {
    const view = await useCase([
      rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ownerId, '2026-12-05'),
      rule('dddddddd-dddd-4ddd-8ddd-dddddddddddd', otherId, '2026-12-05'),
    ]).execute({ actorId: ownerId });
    expect(view.window.from.toString()).toBe('2026-11-30');
    expect(view.window.toExclusive.toString()).toBe('2027-11-30');
    expect(view.horizon).toEqual(view.window);
    expect(view.occurrences).toHaveLength(12);
    expect(
      view.occurrences.every(
        (item) => item.ruleId === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    ).toBe(true);
    expect(
      view.totals.map((total) => ({
        code: total.currency.code,
        expense: total.expense.toDecimal(),
        income: total.income.toDecimal(),
      })),
    ).toEqual([{ code: 'BRL', expense: '600.00', income: '0.00' }]);
  });

  it('filters by [from, to) inside the horizon and keeps currencies apart', async () => {
    const view = await useCase([
      rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ownerId, '2026-12-05'),
      rule('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ownerId, '2026-12-05', {
        amount: Money.fromDecimal('10.00', usd),
        kind: 'income',
      }),
    ]).execute({ actorId: ownerId, from: '2027-01-05', to: '2027-03-05' });
    expect(view.occurrences.map((item) => item.id)).toEqual([
      'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.1.2027-01-05',
      'r.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.1.2027-01-05',
      'r.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.1.2027-02-05',
      'r.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.1.2027-02-05',
    ]);
    expect(
      view.totals.map((total) => [
        total.currency.code,
        total.income.toDecimal(),
        total.expense.toDecimal(),
      ]),
    ).toEqual([
      ['BRL', '0.00', '100.00'],
      ['USD', '20.00', '0.00'],
    ]);
  });

  it('accepts a window ending exactly at the horizon end and refuses one day more', async () => {
    const target = useCase([
      rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ownerId, '2026-12-05'),
    ]);
    await expect(
      target.execute({ actorId: ownerId, to: '2027-11-30' }),
    ).resolves.toBeDefined();
    await expect(
      target.execute({ actorId: ownerId, to: '2027-12-01' }),
    ).rejects.toEqual(new InvalidForecastWindowError('beyond-horizon'));
  });

  it('refuses a start before today and an empty window', async () => {
    const target = useCase([]);
    await expect(
      target.execute({ actorId: ownerId, from: '2026-11-29' }),
    ).rejects.toEqual(new InvalidForecastWindowError('before-horizon'));
    await expect(
      target.execute({
        actorId: ownerId,
        from: '2027-01-01',
        to: '2027-01-01',
      }),
    ).rejects.toEqual(new InvalidForecastWindowError('empty'));
    await expect(
      target.execute({ actorId: ownerId, from: '2027-02-30' }),
    ).rejects.toBeInstanceOf(InvalidCivilDateError);
  });

  it('uses today in the holder zone across a DST change', async () => {
    // 2027-03-14 03:30 UTC is still 2027-03-13 in New York (DST starts that day).
    const view = await useCase(
      [
        rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ownerId, '2027-03-13', {
          frequency: 'daily',
        }),
      ],
      '2027-03-14T03:30:00.000Z',
      'America/New_York',
    ).execute({ actorId: ownerId, to: '2027-03-16' });
    expect(view.horizon.from.toString()).toBe('2027-03-13');
    expect(view.horizon.toExclusive.toString()).toBe('2028-03-13');
    expect(view.occurrences.map((item) => item.scheduledOn.toString())).toEqual(
      ['2027-03-13', '2027-03-14', '2027-03-15'],
    );
  });

  it('ends the horizon on 28/02 when today is 29/02', async () => {
    const view = await useCase([], '2028-02-29T15:00:00.000Z').execute({
      actorId: ownerId,
    });
    expect(view.horizon.toExclusive.toString()).toBe('2029-02-28');
    await expect(
      useCase([], '2028-02-29T15:00:00.000Z').execute({
        actorId: ownerId,
        to: '2029-03-01',
      }),
    ).rejects.toBeInstanceOf(InvalidForecastWindowError);
  });

  it('includes ended rules up to their end and skips trashed ones', async () => {
    const ended = rule(
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      ownerId,
      '2026-11-30',
      {
        frequency: 'weekly',
      },
    );
    ended.end(d('2026-12-07'), created);
    const trashed = rule(
      '11111111-1111-4111-8111-111111111111',
      ownerId,
      '2026-12-01',
    );
    trashed.trash(created);
    const view = await useCase([ended, trashed]).execute({ actorId: ownerId });
    expect(view.occurrences.map((item) => item.id)).toEqual([
      'r.eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.1.2026-11-30',
      'r.eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.1.2026-12-07',
    ]);
  });

  it('is deterministic: reprocessing yields each occurrence once', async () => {
    const target = useCase([
      rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ownerId, '2026-12-05'),
      rule('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ownerId, '2026-11-30', {
        frequency: 'weekly',
      }),
    ]);
    const first = await target.execute({ actorId: ownerId });
    const second = await target.execute({ actorId: ownerId });
    expect(second).toEqual(first);
    expect(new Set(first.occurrences.map((item) => item.id)).size).toBe(
      first.occurrences.length,
    );
  });

  it('merges several sources in date then id order', async () => {
    const extra: ForecastSource = {
      occurrencesFor: async (owner, window, limit) =>
        new RecurrenceForecastSource(
          new MemoryRules([
            rule('00000000-0000-4000-8000-000000000000', ownerId, '2026-12-05'),
          ]),
        ).occurrencesFor(owner, window, limit),
    };
    const view = await new ListForecastOccurrencesUseCase(
      [
        new RecurrenceForecastSource(
          new MemoryRules([
            rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ownerId, '2026-12-05'),
          ]),
        ),
        extra,
      ],
      calendar('2026-11-30T15:00:00.000Z'),
    ).execute({ actorId: ownerId, to: '2026-12-06' });
    expect(view.occurrences.map((item) => item.ruleId)).toEqual([
      '00000000-0000-4000-8000-000000000000',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    ]);
  });
});

describe('ListForecastOccurrencesUseCase limits (US-060)', () => {
  const daily = (index: number): RecurrenceRule =>
    rule(
      `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`,
      ownerId,
      '2026-11-30',
      { frequency: 'daily' },
    );

  it('asks the reader only for the query window', async () => {
    const reader = new MemoryRules([]);
    await new ListForecastOccurrencesUseCase(
      [new RecurrenceForecastSource(reader)],
      calendar('2026-11-30T15:00:00.000Z'),
    ).execute({ actorId: ownerId, from: '2027-01-01', to: '2027-02-01' });
    expect(
      reader.windows.map((w) => [w.from.toString(), w.toExclusive.toString()]),
    ).toEqual([['2027-01-01', '2027-02-01']]);
  });

  it('refuses more than 5000 occurrences and accepts a narrower window', async () => {
    const target = useCase(Array.from({ length: 14 }, (_, i) => daily(i)));
    await expect(target.execute({ actorId: ownerId })).rejects.toBeInstanceOf(
      ForecastWindowTooLargeError,
    );
    const narrow = await target.execute({
      actorId: ownerId,
      to: '2027-01-30',
    });
    expect(narrow.occurrences).toHaveLength(14 * 61);
    expect(narrow.totals[0]?.expense.toDecimal()).toBe('42700.00');
  });

  it('refuses more than 5000 occurrences summed across sources', async () => {
    const half = (offset: number): RecurrenceForecastSource =>
      new RecurrenceForecastSource(
        new MemoryRules(Array.from({ length: 7 }, (_, i) => daily(i + offset))),
      );
    await expect(
      new ListForecastOccurrencesUseCase(
        [half(0), half(7)],
        calendar('2026-11-30T15:00:00.000Z'),
      ).execute({ actorId: ownerId }),
    ).rejects.toBeInstanceOf(ForecastWindowTooLargeError);
  });

  it('refuses rather than truncates when the reader returns too many rules', async () => {
    const many: RecurrenceProjectionReader = {
      listForProjection: () =>
        Promise.resolve(
          Array.from({ length: MAX_PROJECTION_RULES + 1 }, () =>
            rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ownerId, '2030-01-01'),
          ),
        ),
    };
    await expect(
      new ListForecastOccurrencesUseCase(
        [new RecurrenceForecastSource(many)],
        calendar('2026-11-30T15:00:00.000Z'),
      ).execute({ actorId: ownerId }),
    ).rejects.toBeInstanceOf(ForecastSourceLimitError);
  });
});

describe('PreviewRecurrenceOccurrencesUseCase (US-060)', () => {
  const draft: PreviewRecurrenceOccurrencesCommand = {
    actorId: ownerId,
    amount: '50.00',
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    description: 'Academia',
    frequency: 'monthly',
    kind: 'expense',
    mandatory: true,
    startOn: '2027-01-31',
  };
  const preview = (
    instant = '2026-11-30T15:00:00.000Z',
  ): PreviewRecurrenceOccurrencesUseCase =>
    new PreviewRecurrenceOccurrencesUseCase(calendar(instant), {
      now: (): Date => new Date(instant),
    });

  it('returns the next dates of a draft within the horizon, at most 12', async () => {
    const result = await preview().execute(draft);
    expect(result.horizon.toExclusive.toString()).toBe('2027-11-30');
    expect(result.occurrences.map((date) => date.toString())).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
      '2027-05-31',
      '2027-06-30',
      '2027-07-31',
      '2027-08-31',
      '2027-09-30',
      '2027-10-31',
    ]);
    const daily = await preview().execute({ ...draft, frequency: 'daily' });
    expect(daily.occurrences).toHaveLength(12);
  });

  it('starts at today for a rule that began in the past and honours the count', async () => {
    const result = await preview().execute({
      ...draft,
      occurrenceCount: 3,
      startOn: '2026-10-15',
    });
    expect(result.occurrences.map((date) => date.toString())).toEqual([
      '2026-12-15',
    ]);
  });

  it('applies the creation validation', async () => {
    await expect(
      preview().execute({ ...draft, endOn: '2027-12-31', occurrenceCount: 2 }),
    ).rejects.toBeInstanceOf(InvalidRecurrenceRuleError);
    await expect(
      preview().execute({ ...draft, amount: '0.00' }),
    ).rejects.toBeInstanceOf(InvalidRecurrenceRuleError);
    await expect(
      preview().execute({ ...draft, intervalCount: 2 }),
    ).rejects.toBeInstanceOf(InvalidRecurrenceRuleError);
    await expect(
      preview().execute({ ...draft, startOn: '2027-02-30' }),
    ).rejects.toBeInstanceOf(InvalidCivilDateError);
  });
});
