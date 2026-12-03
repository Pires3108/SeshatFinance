import { CivilDate, InvalidCivilDateError } from '../calendar/civil-date.js';
import {
  Money,
  InvalidMoneyAmountError,
  type MoneySnapshot,
} from '../money/money.js';
import {
  forecastTotals,
  ForecastWindowTooLargeError,
  MAX_PROJECTED_OCCURRENCES,
  type ForecastTotal,
  type ProjectedOccurrence,
} from './projection.js';
import {
  assertWithinHorizon,
  type ForecastWindow,
} from './forecast-horizon.js';

export const scenarioRecurrences = [
  'none',
  'weekly',
  'monthly',
  'yearly',
] as const;
export type ScenarioRecurrence = (typeof scenarioRecurrences)[number];

export type ScenarioHypothesis = Readonly<
  Omit<ProjectedOccurrence, 'amount' | 'scheduledOn' | 'dueAt'> & {
    amount: MoneySnapshot;
    scheduledOn: string;
    dueAt: string | null;
    present: boolean;
    recurrence: ScenarioRecurrence;
  }
>;

export type ScenarioHypothesisChange = Readonly<{
  amount?: string | undefined;
  scheduledOn?: string | undefined;
  present?: boolean | undefined;
  recurrence?: ScenarioRecurrence | undefined;
}>;

export function copyScenarioHypotheses(
  occurrences: readonly ProjectedOccurrence[],
): readonly ScenarioHypothesis[] {
  return occurrences.map((item) => ({
    ...item,
    amount: item.amount.toSnapshot(),
    scheduledOn: item.scheduledOn.toString(),
    dueAt: item.dueAt?.toISOString() ?? null,
    present: true,
    recurrence: 'none',
  }));
}

export function reviseScenarioHypothesis(
  hypothesis: ScenarioHypothesis,
  change: ScenarioHypothesisChange,
  window: ForecastWindow,
): ScenarioHypothesis {
  const date = CivilDate.parse(change.scheduledOn ?? hypothesis.scheduledOn);
  assertWithinHorizon({ from: date, toExclusive: date.addDays(1) }, window);
  const existing = Money.restore(hypothesis.amount);
  const amount =
    change.amount === undefined
      ? existing
      : Money.fromDecimal(change.amount, existing.currency);
  if (
    amount.toMinorUnits() <= 0n ||
    amount.toMinorUnits().toString().length > 1000
  ) {
    throw new InvalidMoneyAmountError(
      'A hypothesis requires a positive amount within the maximum precision.',
    );
  }
  return {
    ...hypothesis,
    amount: amount.toSnapshot(),
    scheduledOn: date.toString(),
    dueAt: date.toString() === hypothesis.scheduledOn ? hypothesis.dueAt : null,
    present: change.present ?? hypothesis.present,
    recurrence: change.recurrence ?? hypothesis.recurrence,
  };
}

export function restoreScenarioOccurrence(
  hypothesis: ScenarioHypothesis,
): ProjectedOccurrence {
  return {
    ...hypothesis,
    scheduledOn: CivilDate.parse(hypothesis.scheduledOn),
    dueAt: hypothesis.dueAt === null ? null : new Date(hypothesis.dueAt),
    amount: Money.restore(hypothesis.amount),
  };
}

/** Hypotheses copy S10's bounded occurrences. A custom cadence adds dates
 * from the selected occurrence and stays inside the copied window. */
export function projectScenario(
  hypotheses: readonly ScenarioHypothesis[],
  window: ForecastWindow,
): Readonly<{
  occurrences: readonly ScenarioHypothesis[];
  totals: readonly ForecastTotal[];
}> {
  const occurrences: ScenarioHypothesis[] = [];
  for (const hypothesis of hypotheses) {
    if (!hypothesis.present) continue;
    occurrences.push(hypothesis);
    if (hypothesis.recurrence !== 'none') {
      const anchor = CivilDate.parse(hypothesis.scheduledOn);
      for (let index = 1; ; index += 1) {
        const date = nextScenarioDate(anchor, hypothesis.recurrence, index);
        if (date === null || date.compare(window.toExclusive) >= 0) break;
        occurrences.push({
          ...hypothesis,
          scheduledOn: date.toString(),
          dueAt: null,
        });
      }
    }
    if (occurrences.length > MAX_PROJECTED_OCCURRENCES) {
      throw new ForecastWindowTooLargeError(MAX_PROJECTED_OCCURRENCES);
    }
  }
  occurrences.sort((left, right) => {
    if (left.scheduledOn !== right.scheduledOn)
      return left.scheduledOn < right.scheduledOn ? -1 : 1;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });
  return {
    occurrences,
    totals: forecastTotals(occurrences.map(restoreScenarioOccurrence)),
  };
}

function nextScenarioDate(
  anchor: CivilDate,
  recurrence: Exclude<ScenarioRecurrence, 'none'>,
  index: number,
): CivilDate | null {
  // There are no valid dates beyond 9999 in the civil-date model.
  try {
    return recurrence === 'weekly'
      ? anchor.addDays(index * 7)
      : anchor.addMonthsClamped(
          index * (recurrence === 'monthly' ? 1 : 12),
          anchor.day,
        );
  } catch (error) {
    if (error instanceof InvalidCivilDateError) return null;
    throw error;
  }
}
