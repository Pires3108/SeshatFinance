import type { PrintedMoney } from './pdf-values.js';

/** One step of the running balance, in reading order. */
export type BalanceStep = Readonly<{
  /** Null for an opening balance line, which moves nothing. */
  moved: PrintedMoney | null;
  /** The balance printed beside it; null when there is none. */
  balance: PrintedMoney | null;
  /** The printed direction, when there is one. */
  sign: 'plus' | 'minus' | null;
}>;

/** The order the rows are printed in, when dates or labels tell it. */
export type ReadingOrder = 'oldest-first' | 'newest-first' | null;

export type BalanceProof = Readonly<{
  /** Direction proven by the balance, by step index. */
  signs: ReadonlyMap<number, 'plus' | 'minus'>;
  /** Steps whose value does not explain the change of the balance. */
  contradicted: ReadonlySet<number>;
}>;

const nothing: BalanceProof = { contradicted: new Set(), signs: new Map() };

function hundredths(money: PrintedMoney): bigint {
  return BigInt(money.digits.replace('.', ''));
}

function signedBalance(money: PrintedMoney): bigint {
  return money.sign === 'minus' ? -hundredths(money) : hundredths(money);
}

/** Compares each step with the balance before it, in the given direction. */
function follow(
  steps: readonly BalanceStep[],
  direction: 1 | -1,
): BalanceProof {
  const signs = new Map<number, 'plus' | 'minus'>();
  const contradicted = new Set<number>();
  steps.forEach((step, index) => {
    const before = steps[index - direction]?.balance ?? null;
    if (step.moved === null || step.balance === null || before === null) return;
    const change = signedBalance(step.balance) - signedBalance(before);
    const sign = change < 0n ? 'minus' : 'plus';
    const size = change < 0n ? -change : change;
    if (
      size !== hundredths(step.moved) ||
      (step.sign !== null && step.sign !== sign)
    ) {
      contradicted.add(index);
    } else if (size !== 0n) signs.set(index, sign);
  });
  return { contradicted, signs };
}

/**
 * The running balance is the only evidence accepted for the direction of a
 * value printed without a sign (exact integer arithmetic). With an unknown
 * order, oldest-first and newest-first are both tried; when both fit, or
 * neither clearly does, the balance proves nothing.
 */
export function proveByBalance(
  steps: readonly BalanceStep[],
  order: ReadingOrder,
): BalanceProof {
  const readings = [
    ...(order === 'newest-first' ? [] : [follow(steps, 1)]),
    ...(order === 'oldest-first' ? [] : [follow(steps, -1)]),
  ].filter(
    ({ contradicted, signs }) => signs.size > contradicted.size * 3,
  );
  const [first, second] = readings.sort(
    (one, other) =>
      one.contradicted.size - other.contradicted.size ||
      other.signs.size - one.signs.size,
  );
  if (first === undefined) return nothing;
  if (
    second !== undefined &&
    second.contradicted.size === first.contradicted.size
  ) {
    return nothing;
  }
  return first;
}
