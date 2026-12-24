import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import {
  ExportAuditEvents,
  exportGenerationJob,
  GenerateExportUseCase,
  JobFactory,
  RequestExportUseCase,
  type ExportFormat,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaExportAccessReader } from './prisma-export-access-reader.js';
import { PrismaExportFileStore } from './prisma-export-file-store.js';
import { PrismaExportRequestRepository } from './prisma-export-request-repository.js';
import { PrismaExportSnapshotReader } from './prisma-export-snapshot-reader.js';

const RECORDS = 100_000;
/** The worker renews its lease every 20 s; a longer block would lose it. */
const LEASE_RENEWAL_MS = 20_000;

/** RNF-011: 100,000 synthetic transactions of one holder (ADR-062). */
describe('export of 100,000 records (US-085, RNF-011)', () => {
  let stop: (() => Promise<void>) | undefined;
  let connected: PrismaClient | undefined;
  const owner = randomUUID();
  const clock = { now: (): Date => new Date() };
  const identifiers = { generate: (): string => randomUUID() };

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const sql = new Client({ connectionString: container.getConnectionUri() });
    await sql.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const name of (await readdir(migrations)).sort())
      if (/^\d/u.test(name))
        await sql.query(
          await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'),
        );
    connected = createPrismaClient(container.getConnectionUri());
    const account = randomUUID();
    const at = new Date('2026-12-22T12:00:00.000Z');
    await connected.userProfile.create({ data: { id: owner } });
    await connected.account.create({
      data: {
        createdAt: at,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        id: account,
        initialBalanceMinorUnits: '0',
        lifecycle: 'active',
        name: 'Conta sintética',
        ownerId: owner,
        typeKey: 'checking-account',
        updatedAt: at,
      },
    });
    await sql.query(
      `INSERT INTO transactions (id, owner_id, account_id, kind,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         description, occurred_at, created_at, updated_at)
       SELECT gen_random_uuid(), $1, $2, 'expense', i, 'BRL', 2,
         'Compra sintética número ' || i,
         $3::timestamptz - i * interval '5 minutes', $3, $3
       FROM generate_series(1, ${String(RECORDS)}) AS i`,
      [owner, account, at],
    );
    await sql.query('ANALYZE');
    await sql.end();
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await connected?.$disconnect();
    await stop?.();
  });

  it.each<ExportFormat>(['csv', 'json'])(
    'generates and stores the %s file within the limits',
    async (format) => {
      if (connected === undefined) throw new Error('PostgreSQL unavailable.');
      const repository = new PrismaExportRequestRepository(connected);
      const access = new PrismaExportAccessReader(connected);
      const { id } = await new RequestExportUseCase(
        repository,
        access,
        new JobFactory(clock, identifiers),
        clock,
        identifiers,
        new ExportAuditEvents(identifiers, {
          currentCorrelationId: () => null,
        }),
      ).execute({
        format,
        idempotencyKey: randomUUID(),
        ownerId: owner,
        selection: { sets: ['transactions'], timeZone: 'America/Sao_Paulo' },
      });

      const before = process.memoryUsage().rss;
      let peak = before;
      const sampler = setInterval((): void => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 50);
      const delay = monitorEventLoopDelay({ resolution: 20 });
      delay.enable();
      const startedAt = performance.now();
      await new GenerateExportUseCase(
        repository,
        access,
        new PrismaExportSnapshotReader(connected),
        new PrismaExportFileStore(connected, [
          { id: 'k1', secret: randomBytes(32) },
        ]),
        clock,
        identifiers,
      ).execute({
        exportId: id,
        attempt: exportGenerationJob.maxAttempts,
        expiresAt: null,
        ownerId: owner,
        runUntil: new Date(Date.now() + exportGenerationJob.timeoutMs),
        signal: new AbortController().signal,
      });
      const elapsedMs = performance.now() - startedAt;
      delay.disable();
      clearInterval(sampler);

      const stored = await repository.findByIdForOwner(id, owner);
      const [parts] = await connected.$queryRaw<readonly { bytes: number }[]>`
        SELECT sum(octet_length(content))::float8 AS bytes
        FROM export_file_chunks
        WHERE file_id = ${stored?.fileId}::uuid
      `;
      const longestBlockMs = delay.max / 1e6;
      // Evidence for ADR-062: sizes and times of synthetic data only.
      process.stdout.write(
        `export-volume ${JSON.stringify({
          elapsedMs: Math.round(elapsedMs),
          fileMiB: Math.round((stored?.sizeBytes ?? 0) / 2 ** 20),
          format,
          longestBlockMs: Math.round(longestBlockMs),
          peakRssGrowthMiB: Math.round((peak - before) / 2 ** 20),
          storedMiB: Math.round((parts?.bytes ?? 0) / 2 ** 20),
        })}\n`,
      );
      // The account comes along by reference.
      expect(stored).toMatchObject({
        recordsTotal: RECORDS + 1,
        recordsWritten: RECORDS + 1,
        status: 'done',
      });
      expect(longestBlockMs).toBeLessThan(LEASE_RENEWAL_MS);
    },
    180_000,
  );
});
