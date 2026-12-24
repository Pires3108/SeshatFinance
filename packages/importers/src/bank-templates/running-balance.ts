/** A row and the balance printed beside it, in signed hundredths. */
export type BalancedRow = Readonly<{
  amount: bigint | null;
  balance: bigint | null;
}>;

/**
 * `sign`: the balance moved by the same value in the other direction.
 * `broken`: it moved by another value. `unknown`: nothing to compare with.
 */
export type BalanceStepResult = 'matched' | 'sign' | 'broken' | 'unknown';

/** `-1.234,56` read as `-1234.56`, in hundredths; never a number. */
export function hundredths(amount: string): bigint {
  return BigInt(amount.replace('.', ''));
}

/** Compares each balance with the one before it in time. */
export function followBalance(
  rows: readonly BalancedRow[],
  opening: bigint | null,
  newestFirst: boolean,
): BalanceStepResult[] {
  return rows.map((row, index): BalanceStepResult => {
    const earlier = newestFirst ? rows[index + 1] : rows[index - 1];
    const before = earlier === undefined ? opening : earlier.balance;
    if (row.amount === null || row.balance === null || before === null) {
      return 'unknown';
    }
    const change = row.balance - before;
    if (change === row.amount) return 'matched';
    return change === -row.amount ? 'sign' : 'broken';
  });
}

/**
 * Whether the file lists the newest row first. The dates tell; on a single
 * day only the balances can, and the usual order is kept in a tie.
 */
export function isNewestFirst(
  rows: readonly BalancedRow[],
  dates: readonly (string | null)[],
  opening: bigint | null,
): boolean {
  const known = dates.filter((date) => date !== null);
  const first = known[0] ?? '';
  const last = known.at(-1) ?? '';
  if (first !== last) return first > last;
  const failures = (newestFirst: boolean): number =>
    followBalance(rows, opening, newestFirst).filter(
      (step) => step === 'sign' || step === 'broken',
    ).length;
  return failures(true) < failures(false);
}
