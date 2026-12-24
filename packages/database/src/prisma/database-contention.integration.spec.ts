import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from './create-prisma-client.js';
import { databaseContention } from './database-contention.js';

const now = new Date('2026-12-22T12:00:00.000Z');

type Lock = (tx: Prisma.TransactionClient, id: string) => Promise<unknown>;

describe('database contention with the errors of PostgreSQL and Prisma', () => {
  let stop: (() => Promise<void>) | undefined;
  let prisma: PrismaClient;
  const ids = [randomUUID(), randomUUID()] as const;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const migrationClient = new Client({
      connectionString: container.getConnectionUri(),
    });
    await migrationClient.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    const entries = await readdir(migrations, { withFileTypes: true });
    for (const name of entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()) {
      await migrationClient.query(
        await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'),
      );
    }
    await migrationClient.end();
    prisma = createPrismaClient(container.getConnectionUri());
    for (const id of ids) {
      await prisma.$executeRaw`INSERT INTO accounts (id, owner_id, name, type_key, initial_balance_minor_units, currency_code, currency_minor_unit_scale, updated_at) VALUES (${id}::uuid, ${randomUUID()}::uuid, 'Synthetic', 'checking-account', 0, 'BRL', 2, ${now})`;
    }
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await prisma.$disconnect();
    await stop?.();
  });

  const raw: Lock = (tx, id) =>
    tx.$queryRaw`SELECT id FROM accounts WHERE id = ${id}::uuid FOR UPDATE`;
  const model: Lock = (tx, id) =>
    tx.account.updateMany({ data: { updatedAt: now }, where: { id } });

  it.each([
    ['raw query', raw],
    ['model query', model],
  ])('recognizes a deadlock in a %s', async (_name, lock) => {
    let arrived = 0;
    let open: () => void = () => undefined;
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    const crossed = (first: string, second: string): Promise<void> =>
      prisma.$transaction(
        async (tx) => {
          await lock(tx, first);
          arrived += 1;
          if (arrived === 2) open();
          await both;
          await lock(tx, second);
        },
        { timeout: 20_000 },
      );
    const results = await Promise.allSettled([
      crossed(ids[0], ids[1]),
      crossed(ids[1], ids[0]),
    ]);
    const failed = results.filter((result) => result.status === 'rejected');
    expect(failed.map(({ reason }) => databaseContention(reason))).toEqual([
      'conflict',
    ]);
  });

  it('recognizes a transaction that waited for a lock past its deadline', async () => {
    const failure = await prisma.$transaction(
      async (holder) => {
        await raw(holder, ids[0]);
        const waiting = prisma
          .$transaction((tx) => raw(tx, ids[0]), { timeout: 300 })
          .catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return { waiting };
      },
      { timeout: 20_000 },
    );
    expect(databaseContention(await failure.waiting)).toBe('timeout');
  });

  it('leaves any other failure alone', async () => {
    let leaked: Prisma.TransactionClient | undefined;
    await prisma.$transaction(async (tx) => {
      leaked = tx;
      await raw(tx, ids[0]);
    });
    const [id] = ids;
    for (const failing of [
      (): Promise<unknown> =>
        leaked === undefined ? Promise.resolve() : raw(leaked, id),
      (): Promise<unknown> => prisma.$queryRaw`SELECT 1 / 0`,
      (): Promise<unknown> =>
        prisma.$executeRaw`INSERT INTO accounts SELECT * FROM accounts WHERE id = ${id}::uuid`,
    ]) {
      const error = await failing().then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).not.toBeNull();
      expect(databaseContention(error)).toBeNull();
    }
    expect(databaseContention(new Error('deadlock detected'))).toBeNull();
    expect(databaseContention(undefined)).toBeNull();
  });
});
