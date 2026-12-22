/**
 * Why PostgreSQL or Prisma gave up on a transaction that was only competing
 * with others. Either way it was rolled back whole, so repeating the request
 * is safe:
 * - `conflict`: deadlock victim or serialization failure (40P01, 40001).
 * - `timeout`: it waited for a connection or for locks past its deadline.
 * Any other failure, including a misused transaction (also P2028), is null.
 */
export type DatabaseContention = 'conflict' | 'timeout';

export function databaseContention(error: unknown): DatabaseContention | null {
  const facts = describe(error);
  if (
    ['P2034', '40001', '40P01', 'TransactionWriteConflict'].some((code) =>
      facts.codes.has(code),
    )
  ) {
    return 'conflict';
  }
  return facts.codes.has('P2028') &&
    /unable to start a transaction in the given time|expired transaction/iu.test(
      facts.message,
    )
    ? 'timeout'
    : null;
}

/** Codes of the error and of the driver errors nested in it. */
function describe(error: unknown): { codes: Set<string>; message: string } {
  const codes = new Set<string>();
  let current = [error];
  for (let depth = 0; depth < 5 && current.length > 0; depth += 1) {
    const next: unknown[] = [];
    for (const value of current) {
      if (typeof value !== 'object' || value === null) continue;
      const record = value as Record<string, unknown>;
      for (const key of ['code', 'originalCode', 'kind']) {
        if (typeof record[key] === 'string') codes.add(record[key]);
      }
      next.push(record.cause, record.meta, record.driverAdapterError);
    }
    current = next;
  }
  return { codes, message: error instanceof Error ? error.message : '' };
}
