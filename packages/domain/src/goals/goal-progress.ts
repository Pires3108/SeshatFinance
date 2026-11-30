import type { CivilDate } from '../calendar/civil-date.js';
import { Money } from '../money/money.js';
import {
  convertForPresentation,
  type PresentationConversion,
  type PresentationQuote,
} from '../money/presentation-conversion.js';
import type { Goal, GoalAccountShare } from './goal.js';

/** Lifecycle of a linked account, as exposed by the Accounts module. */
export type GoalAccountLifecycle = 'active' | 'archived' | 'trashed';

/**
 * What the goal needs to know about one linked account: its current
 * balance and the sum of every amount share declared on it by the holder's
 * non-archived goals, including this one.
 */
export type GoalAccountPosition = Readonly<{
  accountId: string;
  balance: Money;
  lifecycle: GoalAccountLifecycle;
  declaredAmountShares: Money;
}>;

export type { PresentationQuote };

export type GoalConversion = PresentationConversion;

export type GoalAccountProgressLine = Readonly<{
  accountId: string;
  share: GoalAccountShare;
  /** Value counted for the goal, in the account currency (original). */
  counted: Money;
  /** The balance no longer covers every declared share on the account. */
  belowDeclaredShares: boolean;
  /** Trashed accounts count zero until restored. */
  excluded: boolean;
  conversion: GoalConversion;
}>;

/**
 * One contribution line of this goal (US-050): the part of an eligible
 * entry the holder assigned to it, with the current facts of the entry.
 */
export type GoalContributionPosition = Readonly<{
  sourceTransactionId: string;
  /** Account where the entry was recorded. */
  accountId: string;
  /** The part assigned to this goal, in the entry currency. */
  amount: Money;
  /** Current amount of the entry. */
  sourceAmount: Money;
  /** Sum of every line on the entry, this one included. */
  allocatedTotal: Money;
  sourceLifecycle: GoalAccountLifecycle;
}>;

export type GoalContributionProgressLine = Readonly<{
  sourceTransactionId: string;
  accountId: string;
  declared: Money;
  /** Value counted for the goal, in the entry currency (original). */
  counted: Money;
  /** A trashed entry counts zero until restored; the link is kept. */
  excluded: boolean;
  /**
   * The entry is in an account linked to this goal: its value already
   * counts through the account share, so it is not added again.
   */
  coveredByAccount: boolean;
  /** The entry was edited below the sum of its lines. */
  belowDeclared: boolean;
  conversion: GoalConversion;
}>;

export const goalStatuses = [
  'in-progress',
  'completed',
  'overdue',
  'indeterminate',
  'paused',
  'archived',
] as const;
export type GoalStatus = (typeof goalStatuses)[number];

export type GoalProgress = Readonly<{
  lines: readonly GoalAccountProgressLine[];
  contributions: readonly GoalContributionProgressLine[];
  /** Initial amount plus counted values, or null when a quote is missing. */
  accumulated: Money | null;
  remaining: Money | null;
  /** Percentage of the target with two decimals, truncated; may pass 100. */
  percent: string | null;
  status: GoalStatus;
}>;

export class GoalProgressInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'GoalProgressInputError';
  }
}

/**
 * Derives the progress of a goal (RF-049, RN-069, RN-070, INV-047). It is a
 * read model only: conversions are presentation values with their quote,
 * and nothing here changes a balance, a transaction or net worth.
 */
export function calculateGoalProgress(
  input: Readonly<{
    goal: Goal;
    positions: ReadonlyMap<string, GoalAccountPosition>;
    quotes: readonly PresentationQuote[];
    today: CivilDate;
    now: Date;
    contributions?: readonly GoalContributionPosition[];
  }>,
): GoalProgress {
  const target = input.goal.target;
  const lines = input.goal.links.map((link) => {
    const position = input.positions.get(link.accountId);
    if (position === undefined) {
      throw new GoalProgressInputError(
        'Every linked account needs a position.',
      );
    }
    const counted = countedValue(link.share, position);
    return {
      accountId: link.accountId,
      belowDeclaredShares: counted.belowDeclaredShares,
      conversion: convertForPresentation(
        counted.value,
        target.currency,
        input.quotes,
        input.now,
      ),
      counted: counted.value,
      excluded: position.lifecycle === 'trashed',
      share: link.share,
    };
  });

  const linked = new Set(input.goal.links.map((link) => link.accountId));
  const contributions = (input.contributions ?? []).map((position) => {
    const counted = contributionValue(position, linked);
    return {
      ...counted,
      accountId: position.accountId,
      conversion: convertForPresentation(
        counted.counted,
        target.currency,
        input.quotes,
        input.now,
      ),
      declared: position.amount,
      sourceTransactionId: position.sourceTransactionId,
    };
  });

  let accumulated: Money | null = input.goal.initialAmount;
  for (const line of [...lines, ...contributions]) {
    if (accumulated === null) break;
    if (line.counted.isZero()) continue;
    if (line.conversion.status === 'unavailable') accumulated = null;
    else if (line.conversion.status === 'available')
      accumulated = accumulated.add(line.conversion.amount);
    else accumulated = accumulated.add(line.counted);
  }

  return {
    accumulated,
    contributions,
    lines,
    percent: accumulated === null ? null : percentOf(accumulated, target),
    remaining: accumulated === null ? null : remainingOf(accumulated, target),
    status: statusOf(input.goal, accumulated, input.today),
  };
}

function contributionValue(
  position: GoalContributionPosition,
  linkedAccounts: ReadonlySet<string>,
): Readonly<{
  counted: Money;
  excluded: boolean;
  coveredByAccount: boolean;
  belowDeclared: boolean;
}> {
  const currency = position.amount.currency;
  if (
    !position.sourceAmount.currency.equals(currency) ||
    !position.allocatedTotal.currency.equals(currency)
  ) {
    throw new GoalProgressInputError('A contribution uses the entry currency.');
  }
  const zero = Money.fromMinorUnits(0n, currency);
  const excluded = position.sourceLifecycle === 'trashed';
  const coveredByAccount = linkedAccounts.has(position.accountId);
  const available =
    position.sourceAmount.compare(zero) > 0 ? position.sourceAmount : zero;
  const belowDeclared = available.compare(position.allocatedTotal) < 0;
  if (excluded || coveredByAccount) {
    return { belowDeclared, counted: zero, coveredByAccount, excluded };
  }
  if (!belowDeclared) {
    return {
      belowDeclared,
      counted: position.amount,
      coveredByAccount,
      excluded,
    };
  }
  // INV-025: an entry edited below its lines keeps their proportions.
  const minor =
    (position.amount.toMinorUnits() * available.toMinorUnits()) /
    position.allocatedTotal.toMinorUnits();
  return {
    belowDeclared,
    counted: Money.fromMinorUnits(minor, currency),
    coveredByAccount,
    excluded,
  };
}

function countedValue(
  share: GoalAccountShare,
  position: GoalAccountPosition,
): Readonly<{ value: Money; belowDeclaredShares: boolean }> {
  const zero = Money.fromMinorUnits(0n, position.balance.currency);
  if (position.lifecycle === 'trashed') {
    return { belowDeclaredShares: false, value: zero };
  }
  const available =
    position.balance.compare(zero) > 0 ? position.balance : zero;
  if (share.kind === 'full') {
    return { belowDeclaredShares: false, value: available };
  }
  if (!share.amount.currency.equals(position.balance.currency)) {
    throw new GoalProgressInputError(
      'An account share must use the account currency.',
    );
  }
  const declared = position.declaredAmountShares;
  if (declared.compare(share.amount) < 0) {
    throw new GoalProgressInputError(
      'Declared shares must include this share.',
    );
  }
  if (available.compare(declared) >= 0) {
    return { belowDeclaredShares: false, value: share.amount };
  }
  // RN-069: every share keeps its proportion of what is left, truncated.
  const minor =
    (share.amount.toMinorUnits() * available.toMinorUnits()) /
    declared.toMinorUnits();
  return {
    belowDeclaredShares: true,
    value: Money.fromMinorUnits(minor, position.balance.currency),
  };
}

function statusOf(
  goal: Goal,
  accumulated: Money | null,
  today: CivilDate,
): GoalStatus {
  if (goal.lifecycle === 'archived') return 'archived';
  if (goal.lifecycle === 'paused') return 'paused';
  if (accumulated === null) return 'indeterminate';
  if (accumulated.compare(goal.target) >= 0) return 'completed';
  const deadline = goal.deadline;
  if (deadline !== null && today.compare(deadline) > 0) return 'overdue';
  return 'in-progress';
}

function remainingOf(accumulated: Money, target: Money): Money {
  const remaining = target.subtract(accumulated);
  return remaining.compare(Money.fromMinorUnits(0n, target.currency)) > 0
    ? remaining
    : Money.fromMinorUnits(0n, target.currency);
}

function percentOf(accumulated: Money, target: Money): string {
  const basisPoints =
    (accumulated.toMinorUnits() * 10_000n) / target.toMinorUnits();
  const whole = basisPoints / 100n;
  const fraction = (basisPoints % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${fraction}`;
}
