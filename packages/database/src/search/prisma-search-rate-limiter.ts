import {
  SEARCH_RATE_LIMIT,
  SEARCH_RATE_WINDOW_MS,
  type SearchRateLimiter,
} from '@seshat/application';

import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Fixed window per owner (ADR-048): one row per owner, updated by a single
 * atomic upsert, so concurrent searches are counted exactly. Stores neither
 * the term nor its results.
 */
export class PrismaSearchRateLimiter implements SearchRateLimiter {
  public constructor(
    private readonly client: PrismaClient,
    private readonly limit: number = SEARCH_RATE_LIMIT,
    private readonly windowMs: number = SEARCH_RATE_WINDOW_MS,
  ) {}

  public async allowAndRecord(ownerId: string, now: Date): Promise<boolean> {
    const windowStart = new Date(now.getTime() - this.windowMs);
    const rows = await this.client.$queryRaw<readonly { requests: number }[]>`
      INSERT INTO search_rate_limits (owner_id, window_started_at, requests, updated_at)
      VALUES (${ownerId}::uuid, ${now}, 1, ${now})
      ON CONFLICT (owner_id) DO UPDATE SET
        window_started_at = CASE
          WHEN search_rate_limits.window_started_at <= ${windowStart}
          THEN ${now}::timestamptz
          ELSE search_rate_limits.window_started_at
        END,
        requests = CASE
          WHEN search_rate_limits.window_started_at <= ${windowStart} THEN 1
          ELSE LEAST(search_rate_limits.requests + 1, 2147483647)
        END,
        updated_at = ${now}
      RETURNING requests
    `;
    return (rows[0]?.requests ?? Number.POSITIVE_INFINITY) <= this.limit;
  }
}
