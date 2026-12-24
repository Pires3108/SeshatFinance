import {
  InvalidOpaqueSessionError,
  SESSION_ABSOLUTE_LIMIT_MS,
  SESSION_INACTIVITY_LIMIT_MS,
  isWithinSessionLimits,
  sessionBrowsers,
  sessionOperatingSystems,
  type ListedOpaqueSession,
  type OpaqueSession,
  type OpaqueSessionRepository,
  type SecurityEvent,
  type SecurityNoticeBuilder,
  type SessionDevice,
} from '@seshat/application';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { storeSecurityNotice } from '../notifications/security-notice-store.js';

export class PrismaOpaqueSessionRepository implements OpaqueSessionRepository {
  public constructor(private readonly client: PrismaClient) {}

  public async ready(): Promise<void> {
    await this.client.$queryRaw`SELECT 1`;
  }

  public async create(
    { device, ...session }: OpaqueSession,
    event: SecurityEvent,
  ): Promise<void> {
    await this.client.$transaction([
      this.client.userSession.create({
        data: {
          ...session,
          browser: device.browser,
          operatingSystem: device.operatingSystem,
        },
      }),
      this.client.securityEvent.create({ data: event }),
    ]);
  }

  public async findByTokenHash(
    tokenHash: string,
  ): Promise<OpaqueSession | null> {
    const row = await this.client.userSession.findUnique({
      where: { tokenHash },
    });
    if (row === null) return null;
    const { browser, operatingSystem, ...session } = row;
    return { ...session, device: mapDevice(browser, operatingSystem) };
  }

  public async touchIfActive(id: string, seenAt: Date): Promise<boolean> {
    // One statement: after waiting for a concurrent revocation, PostgreSQL
    // checks revoked_at again on the new row version.
    const touched = await this.client.$executeRaw`
      UPDATE user_sessions
      SET last_seen_at = GREATEST(last_seen_at, ${seenAt}::timestamptz)
      WHERE id = ${id}::uuid
        AND revoked_at IS NULL
        AND created_at > ${oldestCreatedAt(seenAt)}::timestamptz
        AND last_seen_at > ${oldestLastSeenAt(seenAt)}::timestamptz
    `;
    return touched === 1;
  }

  public async listActiveForUser(
    userId: string,
    at: Date,
  ): Promise<readonly ListedOpaqueSession[]> {
    const rows = await this.client.userSession.findMany({
      select: {
        id: true,
        createdAt: true,
        lastSeenAt: true,
        browser: true,
        operatingSystem: true,
      },
      where: {
        userId,
        revokedAt: null,
        createdAt: { gt: oldestCreatedAt(at) },
        lastSeenAt: { gt: oldestLastSeenAt(at) },
      },
    });
    return rows.map(({ browser, operatingSystem, ...session }) => ({
      ...session,
      device: mapDevice(browser, operatingSystem),
    }));
  }

  public async revokeCurrent(id: string, event: SecurityEvent): Promise<void> {
    await this.client.$transaction((client) =>
      closeOpen(client, null, event, (open) => open === id),
    );
  }

  public async revokeOwned(
    actingId: string,
    id: string,
    event: SecurityEvent,
  ): Promise<boolean> {
    return this.client.$transaction(async (client) => {
      const closed = await closeOpen(
        client,
        actingId,
        event,
        (open) => open === id,
      );
      if (closed > 0) return true;
      const owned = await client.userSession.count({
        where: { id, userId: event.userId },
      });
      return owned > 0;
    });
  }

  public async revokeOthers(
    actingId: string,
    event: SecurityEvent,
  ): Promise<void> {
    await this.client.$transaction((client) =>
      closeOpen(client, actingId, event, (open) => open !== actingId),
    );
  }

  public async revokeAll(
    actingId: string | null,
    event: SecurityEvent,
    notice: SecurityNoticeBuilder | null,
  ): Promise<void> {
    await this.client.$transaction(async (client) => {
      await closeOpen(client, actingId, event, () => true);
      if (notice !== null)
        await storeSecurityNotice(client, event.userId, notice);
    });
  }
}

/**
 * Every closure locks all open sessions of the user in id order, so two
 * sessions closing each other wait instead of deadlocking, and the second one
 * finds itself closed. Only locked rows are updated: a session created
 * meanwhile stays open, as if its login had come just after.
 *
 * Rows past their limits are closed too, because an instance with a slower
 * clock could still accept them; those alone are not a change worth an event.
 */
async function closeOpen(
  client: Prisma.TransactionClient,
  actingId: string | null,
  event: SecurityEvent,
  closes: (id: string) => boolean,
): Promise<number> {
  const open = await client.$queryRaw<{ id: string }[]>`
    SELECT id FROM user_sessions
    WHERE user_id = ${event.userId}::uuid AND revoked_at IS NULL
    ORDER BY id
    FOR UPDATE
  `;
  const openIds = open.map((session) => session.id);
  if (actingId !== null && !openIds.includes(actingId))
    throw new InvalidOpaqueSessionError();
  const closed = await client.userSession.updateManyAndReturn({
    data: { revokedAt: event.occurredAt },
    select: { createdAt: true, lastSeenAt: true },
    where: { id: { in: openIds.filter(closes) } },
  });
  if (
    closed.some((session) => isWithinSessionLimits(session, event.occurredAt))
  ) {
    await client.securityEvent.create({ data: event });
  }
  return closed.length;
}

function oldestCreatedAt(now: Date): Date {
  return new Date(now.getTime() - SESSION_ABSOLUTE_LIMIT_MS);
}

function oldestLastSeenAt(now: Date): Date {
  return new Date(now.getTime() - SESSION_INACTIVITY_LIMIT_MS);
}

function mapDevice(
  browser: string | null,
  operatingSystem: string | null,
): SessionDevice {
  return {
    browser: sessionBrowsers.find((family) => family === browser) ?? null,
    operatingSystem:
      sessionOperatingSystems.find((family) => family === operatingSystem) ??
      null,
  };
}
