import {
  SESSION_ABSOLUTE_LIMIT_MS,
  SESSION_INACTIVITY_LIMIT_MS,
  isWithinSessionLimits,
  sessionBrowsers,
  sessionOperatingSystems,
  type ListedOpaqueSession,
  type OpaqueSession,
  type OpaqueSessionRepository,
  type SecurityEvent,
  type SessionDevice,
} from '@seshat/application';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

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

  public async revokeOwned(id: string, event: SecurityEvent): Promise<boolean> {
    return this.client.$transaction(async (client) => {
      const revoked = await revokeOpen(client, { id }, event);
      if (revoked > 0) return true;
      const owned = await client.userSession.count({
        where: { id, userId: event.userId },
      });
      return owned > 0;
    });
  }

  public async revokeOthers(
    exceptId: string,
    event: SecurityEvent,
  ): Promise<void> {
    await this.client.$transaction((client) =>
      revokeOpen(client, { id: { not: exceptId } }, event),
    );
  }

  public async revokeAll(event: SecurityEvent): Promise<void> {
    await this.client.$transaction((client) => revokeOpen(client, {}, event));
  }
}

/**
 * Also closes rows past their limits, because an instance with a slower clock
 * could still accept them; those alone are not a change worth an event.
 */
async function revokeOpen(
  client: Prisma.TransactionClient,
  scope: Pick<Prisma.UserSessionWhereInput, 'id'>,
  event: SecurityEvent,
): Promise<number> {
  const revoked = await client.userSession.updateManyAndReturn({
    data: { revokedAt: event.occurredAt },
    select: { createdAt: true, lastSeenAt: true },
    where: { ...scope, userId: event.userId, revokedAt: null },
  });
  if (
    revoked.some((session) => isWithinSessionLimits(session, event.occurredAt))
  ) {
    await client.securityEvent.create({ data: event });
  }
  return revoked.length;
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
