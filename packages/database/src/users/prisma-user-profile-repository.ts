import type {
  UserDirectoryReader,
  UserProfile,
  UserProfileRepository,
  UserTimeZoneChange,
} from '@seshat/application';

import type { PrismaReadClient } from '../prisma/prisma-read-client.js';
import type { PrismaClient } from '../generated/prisma/client.js';

export class PrismaUserProfileRepository
  implements UserProfileRepository, UserDirectoryReader
{
  public constructor(private readonly client: PrismaClient) {}

  public async findById(
    id: string,
    readClient: PrismaReadClient = this.client,
  ): Promise<UserProfile | null> {
    const persisted = await readClient.userProfile.findUnique({
      where: { id },
    });
    return persisted === null ? null : mapProfile(persisted);
  }

  public async listUserIds(
    after: string | null,
    limit: number,
  ): Promise<readonly string[]> {
    const rows = await this.client.userProfile.findMany({
      orderBy: { id: 'asc' },
      select: { id: true },
      take: limit,
      ...(after === null ? {} : { where: { id: { gt: after } } }),
    });
    return rows.map((row) => row.id);
  }

  public async upsert(profile: UserProfile): Promise<UserProfile> {
    const persisted = await this.client.userProfile.upsert({
      where: { id: profile.id },
      create: {
        id: profile.id,
        displayName: profile.displayName,
        locale: profile.locale,
        timeZone: profile.timeZone,
        presentationCurrency: profile.presentationCurrency,
        refundPresentation: profile.refundPresentation,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
      },
      update: {
        displayName: profile.displayName,
        locale: profile.locale,
        presentationCurrency: profile.presentationCurrency,
        refundPresentation: profile.refundPresentation,
        updatedAt: profile.updatedAt,
        version: { increment: 1 },
      },
    });

    return mapProfile(persisted);
  }

  public changeTimeZone(
    profile: UserProfile,
    expectedVersion: number,
    change: UserTimeZoneChange,
  ): Promise<UserProfile | null> {
    return this.client.$transaction(async (client) => {
      const updated = await client.userProfile.updateMany({
        where: { id: profile.id, version: expectedVersion },
        data: {
          displayName: profile.displayName,
          locale: profile.locale,
          timeZone: change.newTimeZone,
          presentationCurrency: profile.presentationCurrency,
          updatedAt: profile.updatedAt,
          version: { increment: 1 },
        },
      });
      if (updated.count !== 1) return null;
      if (change.scope === 'reinterpret_existing') {
        // Every writer that locks several entries takes them by id (ADR-055).
        await client.$queryRaw`
          SELECT count(*)::int AS locked FROM (
            SELECT 1 FROM transactions
            WHERE owner_id = ${change.ownerId}::uuid
            ORDER BY id
            FOR NO KEY UPDATE
          ) AS entries`;
      }
      const reinterpreted =
        change.scope === 'reinterpret_existing'
          ? await client.transaction.updateMany({
              where: { ownerId: change.ownerId },
              data: { timeZone: change.newTimeZone },
            })
          : { count: 0 };
      await client.userTimeZoneChange.create({
        data: {
          id: change.id,
          ownerId: change.ownerId,
          previousTimeZone: change.previousTimeZone,
          newTimeZone: change.newTimeZone,
          scope: change.scope,
          affectedTransactions: reinterpreted.count,
          changedAt: change.changedAt,
        },
      });
      return mapProfile(
        await client.userProfile.findUniqueOrThrow({
          where: { id: profile.id },
        }),
      );
    });
  }
}

type PersistedUserProfile = Exclude<
  Awaited<ReturnType<PrismaClient['userProfile']['findUnique']>>,
  null
>;

function mapProfile(persisted: PersistedUserProfile): UserProfile {
  if (
    persisted.refundPresentation !== 'separate-income' &&
    persisted.refundPresentation !== 'expense-offset'
  ) {
    throw new Error('Invalid persisted refund presentation.');
  }
  return {
    id: persisted.id,
    displayName: persisted.displayName,
    locale: persisted.locale,
    timeZone: persisted.timeZone,
    presentationCurrency: persisted.presentationCurrency,
    refundPresentation: persisted.refundPresentation,
    createdAt: persisted.createdAt,
    updatedAt: persisted.updatedAt,
    version: persisted.version,
  };
}
