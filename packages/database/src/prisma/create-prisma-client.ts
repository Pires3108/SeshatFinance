import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../generated/prisma/client.js';

export type DatabaseWaitLimits = Readonly<{
  /** Longest wait for a free or new connection. */
  connectionTimeoutMs: number;
  /** PostgreSQL cancels a statement after this, lock waits included. */
  statementTimeoutMs: number;
  /**
   * Longest wait for an answer when the server never sends one. It leaves the
   * connection busy, so a client that opens transactions must not set it: the
   * pool could reuse that connection.
   */
  responseTimeoutMs?: number;
}>;

/** Without `limits`, a query may wait forever for the database. */
export function createPrismaClient(
  connectionString: string,
  limits?: DatabaseWaitLimits,
): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      ...(limits === undefined
        ? {}
        : {
            connectionTimeoutMillis: limits.connectionTimeoutMs,
            ...(limits.responseTimeoutMs === undefined
              ? {}
              : { query_timeout: limits.responseTimeoutMs }),
            statement_timeout: limits.statementTimeoutMs,
          }),
    }),
  });
}
