/**
 * Maps PostgreSQL refusals of a forecast write to domain errors (422 path):
 * a broken composite foreign key (23503 / P2003) is an unavailable
 * reference; a CHECK violation (23514 / P2004) or an invalid parameter such
 * as a zone PostgreSQL cannot read (22023) is a rejected write. Anything
 * else is rethrown unchanged.
 */
export async function forecastWriteGuard<T>(
  write: Promise<T>,
  errors: Readonly<{
    reference: () => Error;
    rejected: () => Error;
  }>,
): Promise<T> {
  try {
    return await write;
  } catch (error) {
    const codes = errorCodes(error);
    const text = messages(error);
    if (
      codes.has('P2003') ||
      codes.has('23503') ||
      text.includes('23503') ||
      /foreign key constraint/iu.test(text)
    ) {
      throw errors.reference();
    }
    if (
      codes.has('P2004') ||
      codes.has('23514') ||
      codes.has('22023') ||
      text.includes('23514') ||
      text.includes('22023') ||
      /violates check constraint/iu.test(text)
    ) {
      throw errors.rejected();
    }
    throw error;
  }
}

/** Codes found on the error and its causes (driver adapter errors nest). */
function errorCodes(error: unknown, depth = 0): Set<string> {
  const codes = new Set<string>();
  if (typeof error !== 'object' || error === null || depth > 4) return codes;
  const record = error as Record<string, unknown>;
  for (const key of ['code', 'originalCode']) {
    if (typeof record[key] === 'string') codes.add(record[key]);
  }
  for (const key of ['cause', 'meta', 'driverAdapterError']) {
    for (const code of errorCodes(record[key], depth + 1)) codes.add(code);
  }
  return codes;
}

function messages(error: unknown, depth = 0): string {
  if (typeof error !== 'object' || error === null || depth > 4) return '';
  const record = error as Record<string, unknown>;
  const own =
    typeof record.message === 'string'
      ? record.message
      : typeof record.originalMessage === 'string'
        ? record.originalMessage
        : '';
  return [
    own,
    messages(record.cause, depth + 1),
    messages(record.meta, depth + 1),
    messages(record.driverAdapterError, depth + 1),
  ].join(' ');
}

/**
 * Whether the error is a unique violation (23505 / P2002) on a constraint or
 * table whose name contains `needle`.
 */
export function isUniqueViolation(error: unknown, needle: string): boolean {
  const codes = errorCodes(error);
  const text = `${messages(error)} ${JSON.stringify(targets(error))}`;
  return (
    (codes.has('P2002') ||
      codes.has('23505') ||
      text.includes('23505') ||
      /unique constraint/iu.test(text)) &&
    text.includes(needle)
  );
}

function targets(error: unknown, depth = 0): unknown[] {
  if (typeof error !== 'object' || error === null || depth > 4) return [];
  const record = error as Record<string, unknown>;
  return [
    record.target,
    record.constraint,
    record.modelName,
    ...targets(record.meta, depth + 1),
    ...targets(record.cause, depth + 1),
    ...targets(record.driverAdapterError, depth + 1),
  ].filter((value) => value !== undefined);
}
