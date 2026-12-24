import type { StagedRowErrorCode } from '@seshat/domain';

import {
  mismatchedAt,
  nothingToCheck,
  type BalanceCheck,
} from '../bank-templates/bank-template.js';
import {
  followBalance,
  isNewestFirst,
} from '../bank-templates/running-balance.js';
import {
  median,
  signedHundredths,
  statementRow,
  type PlacedMoney,
} from './pdf-bank-template.js';
import type { PdfStatementRow } from './pdf-layout-profile.js';
import { pairByPosition } from './pdf-pairing.js';
import {
  resolveDate,
  type PrintedDate,
  type PrintedPeriod,
} from './pdf-values.js';

/** Right edges of the value and balance columns, which are right-aligned. */
export type ColumnEdges = Readonly<{ movement: number; after: number }>;

/** Values further than this from both columns belong to neither. */
const COLUMN_REACH = 60;

/**
 * Lines with exactly two values show where the columns end; without any,
 * the titles do.
 */
export function moneyColumns(
  values: readonly PlacedMoney[],
  titles: ColumnEdges | null,
): ColumnEdges | null {
  const byLine = new Map<object, PlacedMoney[]>();
  for (const value of values) {
    byLine.set(value.line, [...(byLine.get(value.line) ?? []), value]);
  }
  const pairs = [...byLine.values()].filter((line) => line.length === 2);
  const movement = median(pairs.map(([first]) => first?.right ?? 0));
  const after = median(pairs.map(([, second]) => second?.right ?? 0));
  return movement === null || after === null || movement >= after
    ? titles
    : { after, movement };
}

export type BalancedAnchor = Readonly<{
  y: number;
  left: number;
  date: PrintedDate | null;
  datedByHeading: boolean;
  description: string;
  /** The description may not be all its own. */
  doubtfulText: boolean;
  externalId: string | null;
  /** Rows of one group share a printed closing balance. */
  group: number | null;
}>;

export type BalancedPage = Readonly<{
  number: number;
  anchors: readonly BalancedAnchor[];
  values: readonly PlacedMoney[];
}>;

export type BalancedTable = Readonly<{
  rows: PdfStatementRow[];
  check: BalanceCheck;
  /** Values that are in no row. */
  unused: PlacedMoney[];
  /** Signed values of the rows, null when one is unknown. */
  amounts: readonly (bigint | null)[];
}>;

/**
 * Rows with a value and the balance after it. Values drawn off their lines
 * are only accepted when the running balance and the printed closing prove
 * that none is missing; otherwise the holder fills them in.
 */
export function readBalancedTable(
  input: Readonly<{
    pages: readonly BalancedPage[];
    columns: ColumnEdges;
    height: number;
    opening: bigint | null;
    /** Printed closing balance of each group. */
    closings: ReadonlyMap<number, bigint>;
    /** Printed balance after the latest row of all. */
    finalBalance: bigint | null;
    periods: readonly PrintedPeriod[];
  }>,
): BalancedTable {
  const { closings, columns, finalBalance, height, opening, periods } = input;
  const unused: PlacedMoney[] = [];
  const entries = input.pages.flatMap(({ anchors, number, values }) => {
    const amounts: PlacedMoney[] = [];
    const balances: PlacedMoney[] = [];
    for (const value of values) {
      const toAmount = Math.abs(value.right - columns.movement);
      const toBalance = Math.abs(value.right - columns.after);
      if (Math.min(toAmount, toBalance) > COLUMN_REACH) unused.push(value);
      else (toAmount <= toBalance ? amounts : balances).push(value);
    }
    const byAmount = pairByPosition(anchors, amounts, height);
    const byBalance = pairByPosition(anchors, balances, height);
    unused.push(...byAmount.unused, ...byBalance.unused);
    return anchors.map((anchor, index) => ({
      anchor,
      balance: byBalance.values[index] ?? null,
      withoutBalance: byBalance.how === 'none',
      displaced: byAmount.how === 'ordered' || byBalance.how === 'ordered',
      page: number,
      value: byAmount.values[index] ?? null,
    }));
  });

  const balanced = entries.map(({ balance, value }) => ({
    amount: value === null ? null : signedHundredths(value.money),
    balance: balance === null ? null : signedHundredths(balance.money),
  }));
  const newestFirst = isNewestFirst(
    balanced,
    entries.map(({ anchor }) =>
      anchor.date === null
        ? null
        : (resolveDate(anchor.date, periods)?.iso ?? null),
    ),
    opening,
  );
  const steps = followBalance(balanced, opening, newestFirst);
  const wrong = new Set(
    steps.flatMap((step, index) =>
      step === 'sign' || step === 'broken' ? [index] : [],
    ),
  );

  const groups = new Map<number, number[]>();
  entries.forEach(({ anchor }, index) => {
    if (anchor.group === null) return;
    groups.set(anchor.group, [...(groups.get(anchor.group) ?? []), index]);
  });
  const proven = new Set<number>();
  let closed = 0;
  let emptyGroup = false;
  for (const [group, closing] of closings) {
    const members = groups.get(group) ?? [];
    const last = newestFirst ? members[0] : members.at(-1);
    if (last === undefined) emptyGroup = true;
    else if (balanced[last]?.balance === closing) {
      closed += 1;
      proven.add(group);
    } else wrong.add(last);
  }
  const latest = newestFirst ? 0 : entries.length - 1;
  const endsRight =
    finalBalance === null || balanced[latest]?.balance === finalBalance;
  if (endsRight && finalBalance !== null) closed += 1;
  else if (!endsRight && entries.length > 0) wrong.add(latest);
  const oldest = newestFirst ? entries.length - 1 : 0;
  for (const [group, members] of groups) {
    // Only the oldest row may have nothing to be compared with.
    const follows = members.every(
      (index) =>
        steps[index] === 'matched' ||
        (steps[index] === 'unknown' &&
          index === oldest &&
          opening === null &&
          balanced[index]?.amount != null),
    );
    if (
      !follows ||
      (closings.has(group) && !proven.has(group)) ||
      (!endsRight && members.includes(latest))
    ) {
      proven.delete(group);
    } else proven.add(group);
  }

  // Nothing printed before the oldest row checks its value. Off its line, it
  // is only its own when every other value of the page is proven.
  const isProven = (index: number): boolean => {
    const group = entries[index]?.anchor.group ?? null;
    return group !== null && proven.has(group);
  };
  const others = entries.flatMap(({ page }, index) =>
    index !== oldest && page === entries[oldest]?.page ? [index] : [],
  );
  const oldestProven =
    steps[oldest] === 'matched' ||
    (others.length > 0 &&
      others.every((index) => steps[index] === 'matched' && isProven(index)));

  const unpairedBalances = entries.some(({ withoutBalance }) => withoutBalance);
  const amounts: (bigint | null)[] = [];
  const rows = entries.map(({ anchor, displaced, page, value }, index) => {
    const unproven =
      displaced && (!isProven(index) || (index === oldest && !oldestProven));
    const amount = unproven ? null : (balanced[index]?.amount ?? null);
    amounts.push(amount);
    if (amount === null) wrong.add(index);
    const issues: StagedRowErrorCode[] =
      amount !== null && steps[index] === 'sign' ? ['ambiguous_sign'] : [];
    return statementRow(
      {
        amount,
        currency: value?.money.currency ?? null,
        date: anchor.date,
        datedByHeading: anchor.datedByHeading,
        description: anchor.description,
        displaced,
        doubtful: anchor.doubtfulText || wrong.has(index),
        externalId: anchor.externalId,
        issues,
        left: anchor.left,
        page,
        y: anchor.y,
      },
      periods,
    );
  });
  return {
    amounts,
    check:
      wrong.size > 0 || emptyGroup || unpairedBalances || unused.length > 0
        ? mismatchedAt([...wrong].map((index) => index + 1))
        : closed > 0 || steps.includes('matched')
          ? { result: 'matched', rows: [] }
          : nothingToCheck,
    rows,
    unused,
  };
}
