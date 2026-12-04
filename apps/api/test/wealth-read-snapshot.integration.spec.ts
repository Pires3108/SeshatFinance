import 'reflect-metadata';

import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LazyPrismaClient } from '../src/platform/lazy-prisma-client.js';

describe('wealth overview read snapshot over PostgreSQL', () => {
  const prisma = new LazyPrismaClient();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let database: PostgresTestDatabase | undefined;
  let writer: Client | undefined;

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    process.env.DATABASE_URL = database.connectionString;
    writer = new Client({ connectionString: database.connectionString });
    await writer.connect();
    await writer.query('CREATE TABLE snapshot_probe (value integer NOT NULL)');
    await writer.query('INSERT INTO snapshot_probe (value) VALUES (1)');
  }, 120_000);

  afterAll(async (): Promise<void> => {
    try {
      await prisma.onApplicationShutdown();
      await writer?.end();
    } finally {
      await database?.stop();
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  it('keeps the initial view after a concurrent commit and releases it afterwards', async (): Promise<void> => {
    const concurrentWriter = writer;
    if (concurrentWriter === undefined) throw new Error('Writer unavailable');

    await prisma.withReadSnapshot(async () => {
      const snapshot = prisma.readSnapshot;
      if (snapshot === undefined) throw new Error('Snapshot unavailable');
      const first = await snapshot.$queryRaw<
        { value: number }[]
      >`SELECT value FROM snapshot_probe`;
      expect(first).toEqual([{ value: 1 }]);

      await concurrentWriter.query('UPDATE snapshot_probe SET value = 2');
      const second = await snapshot.$queryRaw<
        { value: number }[]
      >`SELECT value FROM snapshot_probe`;
      expect(second).toEqual(first);
      const settings = await snapshot.$queryRaw<
        { transaction_read_only: string }[]
      >`SHOW transaction_read_only`;
      expect(settings).toEqual([{ transaction_read_only: 'on' }]);
    });

    expect(prisma.readSnapshot).toBeUndefined();
    const latest = await prisma.get().$queryRaw<
      { value: number }[]
    >`SELECT value FROM snapshot_probe`;
    expect(latest).toEqual([{ value: 2 }]);
  });
});
