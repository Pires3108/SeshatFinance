import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DeleteOwnedExportUseCase,
  EXPORT_DEADLINE_MS,
  EXPORT_LIFETIME_MS,
  ExportAuditEvents,
  exportGenerationJob,
  ExportFileTooLargeError,
  ExportLimitError,
  ExportNotFoundError,
  ExportScopeUnavailableError,
  GenerateExportUseCase,
  GetOwnedExportUseCase,
  IdempotencyConflictError,
  IssueExportDownloadLinkUseCase,
  JobDedupeConflictError,
  JobFactory,
  OpenOwnedExportFileUseCase,
  PurgeExportsUseCase,
  RequestExportUseCase,
  type ExportFileStore,
  type ExportFormat,
  type ExportLimits,
  type ExportView,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { enqueueBackgroundJob } from '../jobs/enqueue-background-job.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { HmacExportDownloadSigner } from './export-download-signer.js';
import { PrismaExportAccessReader } from './prisma-export-access-reader.js';
import { PrismaExportFileStore } from './prisma-export-file-store.js';
import { PrismaExportRequestRepository } from './prisma-export-request-repository.js';
import { PrismaExportSnapshotReader } from './prisma-export-snapshot-reader.js';

const start = new Date('2026-12-22T12:00:00.000Z');
const keys = [{ id: 'k1', secret: randomBytes(32) }];
const wide: ExportLimits = {
  activeOverall: 100,
  activePerOwner: 100,
  filesPerOwner: 100,
};

/** US-085, INV-035: two holders, real transactions, storage and queue. */
describe('asynchronous exports in PostgreSQL (US-085)', () => {
  let stop: (() => Promise<void>) | undefined;
  let connected: PrismaClient | undefined;
  let now: number;
  let owner: string;
  let other: string;
  const clock = { now: (): Date => new Date(now) };
  const identifiers = { generate: (): string => randomUUID() };

  const correlationId = randomUUID();
  const audit = new ExportAuditEvents(identifiers, {
    currentCorrelationId: () => correlationId,
  });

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
    for (const name of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(name)) continue;
      await sql.query(
        await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'),
      );
    }
    await sql.end();
    connected = createPrismaClient(container.getConnectionUri());
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await connected?.$disconnect();
    await stop?.();
  });

  beforeEach(async (): Promise<void> => {
    now = start.getTime();
    await prisma().exportFileChunk.deleteMany();
    await prisma().exportRequest.deleteMany();
    owner = await holder('Etiqueta da titular');
    other = await holder('Etiqueta alheia');
  });

  function prisma(): PrismaClient {
    if (connected === undefined) throw new Error('PostgreSQL unavailable.');
    return connected;
  }

  async function holder(tag: string): Promise<string> {
    const id = randomUUID();
    await prisma().userProfile.create({ data: { id } });
    await prisma().tag.create({
      data: {
        id: randomUUID(),
        name: tag,
        ownerId: id,
        updatedAt: start,
      },
    });
    return id;
  }

  const repository = (): PrismaExportRequestRepository =>
    new PrismaExportRequestRepository(prisma());
  const store = (): PrismaExportFileStore =>
    new PrismaExportFileStore(prisma(), keys);

  function request(
    ownerId: string,
    input: Partial<
      Readonly<{
        key: string;
        format: ExportFormat;
        limits: ExportLimits;
        exportId: string;
        selection: Readonly<Record<string, unknown>>;
      }>
    > = {},
  ): Promise<ExportView> {
    return new RequestExportUseCase(
      repository(),
      new PrismaExportAccessReader(prisma()),
      new JobFactory(clock, identifiers),
      clock,
      { generate: () => input.exportId ?? randomUUID() },
      audit,
      input.limits,
    ).execute({
      format: input.format ?? 'json',
      idempotencyKey: input.key ?? randomUUID(),
      ownerId,
      selection: {
        sets: ['tags'],
        timeZone: 'America/Sao_Paulo',
        ...input.selection,
      },
    });
  }

  function generate(
    exportId: string,
    ownerId: string,
    files: ExportFileStore = store(),
  ): Promise<void> {
    return new GenerateExportUseCase(
      repository(),
      new PrismaExportAccessReader(prisma()),
      new PrismaExportSnapshotReader(prisma()),
      files,
      clock,
      identifiers,
    ).execute({
      exportId,
      attempt: 1,
      expiresAt: null,
      ownerId,
      runUntil: new Date(now + exportGenerationJob.timeoutMs),
      signal: new AbortController().signal,
    });
  }

  const get = (exportId: string, ownerId: string): Promise<ExportView> =>
    new GetOwnedExportUseCase(repository(), store(), clock).execute({
      exportId,
      ownerId,
    });

  const remove = (exportId: string, ownerId: string): Promise<void> =>
    new DeleteOwnedExportUseCase(repository(), clock, audit).execute({
      exportId,
      ownerId,
    });

  async function download(exportId: string, ownerId: string): Promise<string> {
    const access = new PrismaExportAccessReader(prisma());
    const signer = new HmacExportDownloadSigner(keys);
    const link = await new IssueExportDownloadLinkUseCase(
      repository(),
      access,
      store(),
      signer,
      clock,
      audit,
    ).execute({ exportId, ownerId });
    const { content } = await new OpenOwnedExportFileUseCase(
      repository(),
      access,
      store(),
      signer,
      clock,
      audit,
    ).execute({ exportId, link, ownerId });
    const parts: Uint8Array[] = [];
    for await (const chunk of content) parts.push(chunk);
    return Buffer.concat(parts).toString('utf8');
  }

  const purge = (): PurgeExportsUseCase =>
    new PurgeExportsUseCase(
      repository(),
      new PrismaExportFileStore(prisma(), []),
      clock,
    );

  it('exports only the data of the holder, encrypted at rest', async () => {
    const [mine, theirs] = [await request(owner), await request(other)];
    await generate(mine.id, owner);
    await generate(theirs.id, other);
    const text = await download(mine.id, owner);
    expect(text).toContain('Etiqueta da titular');
    expect(text).not.toContain('Etiqueta alheia');
    expect(await get(mine.id, owner)).toMatchObject({
      recordsTotal: 1,
      sizeBytes: Buffer.byteLength(text),
      status: 'done',
    });
    // The export of the other holder looks like one that does not exist.
    for (const id of [theirs.id, randomUUID()]) {
      await expect(download(id, owner)).rejects.toThrow(ExportNotFoundError);
      await expect(get(id, owner)).rejects.toThrow(ExportNotFoundError);
    }
    // A job that names the wrong holder changes nothing.
    const [again] = [await request(other)];
    await generate(again.id, owner);
    expect((await get(again.id, other)).status).toBe('queued');

    const parts = await prisma().exportFileChunk.findMany();
    expect(parts).toHaveLength(2);
    for (const { content } of parts)
      expect(Buffer.from(content).includes('Etiqueta')).toBe(false);
    const [table] = await prisma().$queryRaw<readonly { kind: string }[]>`
      SELECT relpersistence::text AS kind FROM pg_class
      WHERE relname = 'export_file_chunks'
    `;
    expect(table?.kind).toBe('u');
  });

  it('creates one export and one job for concurrent requests with one key', async () => {
    const key = randomUUID();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => request(owner, { key })),
    );
    const views = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value.id] : [],
    );
    expect(new Set(views).size).toBe(1);
    for (const result of results)
      if (result.status === 'rejected')
        expect(result.reason).toBeInstanceOf(IdempotencyConflictError);
    expect(
      await prisma().exportRequest.count({ where: { ownerId: owner } }),
    ).toBe(1);
    const jobs = await prisma().backgroundJob.findMany({
      where: { ownerId: owner },
    });
    expect(jobs.map(({ payload }) => payload)).toEqual([
      { exportId: views[0] },
    ]);
    // The same key: identical content is replayed, other content refused.
    expect((await request(owner, { key })).id).toBe(views[0]);
    await expect(request(owner, { format: 'csv', key })).rejects.toThrow(
      IdempotencyConflictError,
    );
    expect((await request(other, { key })).id).not.toBe(views[0]);
  });

  const eventsOf = (
    userId: string,
  ): ReturnType<PrismaClient['securityEvent']['findMany']> =>
    prisma().securityEvent.findMany({
      orderBy: [{ occurredAt: 'asc' }, { action: 'desc' }],
      where: { userId },
    });

  it('keeps an append-only trail that outlives the export (INV-041, RNF-058)', async () => {
    const key = randomUUID();
    const { id } = await request(owner, { key });
    await request(owner, { key });
    await generate(id, owner);
    now += 1_000;
    await download(id, owner);
    await expect(download(id, other)).rejects.toThrow(ExportNotFoundError);
    const events = await eventsOf(owner);
    expect(events.map(({ action }) => action)).toEqual([
      'export_requested',
      'export_link_issued',
      'export_downloaded',
    ]);
    for (const event of events)
      expect(event).toMatchObject({
        correlationId,
        exportId: id,
        result: 'succeeded',
        sessionId: null,
      });
    expect(events[0]?.occurredAt).toEqual(start);
    expect(await eventsOf(other)).toEqual([]);

    // The export is deleted after 7 days; its trail is not.
    now += 9 * EXPORT_LIFETIME_MS;
    await purge().execute();
    await purge().execute();
    expect(await prisma().exportRequest.count({ where: { id } })).toBe(0);
    expect(await eventsOf(owner)).toEqual(events);
    await expect(
      prisma().securityEvent.updateMany({
        data: { result: 'failed' },
        where: { userId: owner },
      }),
    ).rejects.toThrow('append-only');
    // Deleting stays possible for the 12-month retention (US-101).
    await expect(
      prisma().securityEvent.deleteMany({ where: { userId: owner } }),
    ).resolves.toEqual({ count: 3 });
  });

  it('undoes the audit event together with the request', async () => {
    const exportId = randomUUID();
    // A job of another holder already has the key of this one.
    await enqueueBackgroundJob(
      prisma(),
      new JobFactory(clock, identifiers).create(exportGenerationJob, {
        dedupe: ['export', exportId],
        ownerId: other,
        payload: { exportId },
      }),
    );
    await expect(request(owner, { exportId })).rejects.toThrow(
      JobDedupeConflictError,
    );
    await request(owner);
    await expect(request(owner)).rejects.toThrow(ExportLimitError);
    expect(
      await prisma().exportRequest.count({ where: { id: exportId } }),
    ).toBe(0);
    expect(
      (await eventsOf(owner)).filter((event) => event.exportId === exportId),
    ).toEqual([]);
    expect(await eventsOf(owner)).toHaveLength(1);
  });

  it('holds the limits under concurrency, by holder and overall', async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () => request(owner)),
    );
    expect(
      attempts.filter(({ status }) => status === 'fulfilled'),
    ).toHaveLength(1);
    for (const attempt of attempts)
      if (attempt.status === 'rejected')
        expect(attempt.reason).toBeInstanceOf(ExportLimitError);
    await expect(
      request(other, { limits: { ...wide, activeOverall: 1 } }),
    ).rejects.toMatchObject({ reason: 'system' });
    expect(
      await prisma().backgroundJob.count({ where: { ownerId: owner } }),
    ).toBe(1);

    // An export nobody finished stops counting at its deadline.
    now += EXPORT_DEADLINE_MS;
    const { id } = await request(owner);
    await generate(id, owner);
    await expect(
      request(owner, { limits: { ...wide, filesPerOwner: 1 } }),
    ).rejects.toMatchObject({ reason: 'files' });
    // A crash of the database empties the unlogged table of the files.
    // Withdrawing a leaked key deletes its parts, with the same effect.
    await prisma().$executeRaw`
      DELETE FROM export_file_chunks WHERE key_id = 'k1'
    `;
    expect(await get(id, owner)).toMatchObject({
      failureCode: 'file_unavailable',
      status: 'failed',
    });
    await expect(
      request(owner, { limits: { ...wide, filesPerOwner: 1 } }),
    ).resolves.toMatchObject({ status: 'queued' });
  });

  it('deletes an export once, with its parts, and frees its place', async () => {
    const one = { limits: { ...wide, activePerOwner: 1, filesPerOwner: 1 } };
    const { id } = await request(owner, one);
    const theirs = await request(other);
    await generate(id, owner);
    await generate(theirs.id, other);
    await expect(request(owner, one)).rejects.toMatchObject({
      reason: 'files',
    });
    for (const unknown of [theirs.id, randomUUID()])
      await expect(remove(unknown, owner)).rejects.toThrow(ExportNotFoundError);
    expect(await prisma().exportFileChunk.count()).toBe(2);

    now += 1_000;
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => remove(id, owner)),
    );
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    for (const result of results)
      if (result.status === 'rejected')
        expect(result.reason).toBeInstanceOf(ExportNotFoundError);
    await expect(get(id, owner)).rejects.toThrow(ExportNotFoundError);
    await expect(download(id, owner)).rejects.toThrow(ExportNotFoundError);
    expect(await prisma().exportRequest.count({ where: { id } })).toBe(0);
    expect(await prisma().exportFileChunk.count()).toBe(1);
    expect(await download(theirs.id, other)).toContain('Etiqueta alheia');
    expect((await eventsOf(owner)).map(({ action }) => action)).toEqual([
      'export_requested',
      'export_deleted',
    ]);

    // The place of a file, and then of an export in progress, is free again.
    const queued = await request(owner, one);
    await expect(request(owner, one)).rejects.toMatchObject({
      reason: 'active',
    });
    await remove(queued.id, owner);
    await generate(queued.id, owner);
    await expect(request(owner, one)).resolves.toMatchObject({
      status: 'queued',
    });
  });

  it('keeps the export when its audit event cannot be stored', async () => {
    const { id } = await request(owner);
    await generate(id, owner);
    const [stored] = await eventsOf(owner);
    if (stored === undefined) throw new Error('No event.');
    await expect(
      repository().deleteForOwner({
        action: 'export_deleted',
        correlationId,
        exportId: id,
        // Already taken by the event of the request.
        id: stored.id,
        occurredAt: clock.now(),
        ownerId: owner,
        result: 'succeeded',
      }),
    ).rejects.toThrow();
    expect(await download(id, owner)).toContain('Etiqueta da titular');
  });

  it.each([
    ['while writing', 1_000],
    ['before the publication', 0],
  ])('leaves no part of an export deleted %s', async (_case, wait) => {
    const { id } = await request(owner);
    const files = store();
    const save = files.save.bind(files);
    files.save = async (file, content): Promise<number> => {
      await remove(id, owner);
      now += wait;
      return save(file, content);
    };
    await generate(id, owner, files);
    expect(await prisma().exportFileChunk.count()).toBe(0);
    await expect(get(id, owner)).rejects.toThrow(ExportNotFoundError);
  });

  it('breaks a download in progress when the export is deleted', async () => {
    const { id } = await request(owner);
    const file = { exportId: id, fileId: randomUUID(), ownerId: owner };
    await repository().begin(file, clock.now());
    const sizeBytes = await store().save(
      file,
      // eslint-disable-next-line @typescript-eslint/require-await -- in memory
      (async function* (): AsyncGenerator<Uint8Array> {
        for (let part = 0; part < 40; part += 1) yield randomBytes(256 * 1024);
      })(),
    );
    await repository().publish(file, {
      completedAt: clock.now(),
      expiresAt: new Date(now + EXPORT_LIFETIME_MS),
      records: 1,
      sizeBytes,
    });
    const content = await store().open(file);
    if (content === null) throw new Error('No file.');
    let received = 0;
    await expect(
      (async (): Promise<void> => {
        for await (const chunk of content) {
          if (received === 0) await remove(id, owner);
          received += chunk.byteLength;
        }
      })(),
    ).rejects.toThrow('incomplete');
    expect(received).toBeLessThan(sizeBytes);
  });

  it('recovers from a crash in the middle of the file', async () => {
    const { id } = await request(owner);
    // The process dies after two parts: no release, no deletion.
    const crashed = { exportId: id, fileId: randomUUID(), ownerId: owner };
    await repository().begin(crashed, clock.now());
    await expect(
      store().save(
        crashed,
        (async function* (): AsyncGenerator<Uint8Array> {
          yield randomBytes(700_000);
          while ((await prisma().exportFileChunk.count()) < 2) await delay(10);
          throw new Error('synthetic crash');
        })(),
      ),
    ).rejects.toThrow('synthetic crash');
    expect(await prisma().exportFileChunk.count()).toBeGreaterThan(0);
    await expect(download(id, owner)).rejects.toThrow(ExportNotFoundError);

    await generate(id, owner);
    expect(await download(id, owner)).toContain('Etiqueta da titular');
    const files = await prisma().exportFileChunk.findMany({
      distinct: ['fileId'],
    });
    expect(files).toHaveLength(1);
    expect(files[0]?.fileId).not.toBe(crashed.fileId);
    // The crashed attempt comes back and can no longer change anything.
    await expect(
      repository().publish(crashed, {
        completedAt: clock.now(),
        expiresAt: clock.now(),
        records: 1,
        sizeBytes: 1,
      }),
    ).resolves.toBe(false);
    await expect(
      repository().release(crashed, 'generation_failed', clock.now()),
    ).resolves.toBe(false);
    // Neither does a repeated delivery of the finished job.
    const before = await prisma().exportRequest.findUnique({ where: { id } });
    await generate(id, owner);
    expect(await prisma().exportRequest.findUnique({ where: { id } })).toEqual(
      before,
    );
  });

  it('splits a large file, detects a missing part and enforces the size', async () => {
    const file = {
      exportId: randomUUID(),
      fileId: randomUUID(),
      ownerId: owner,
    };
    const content = randomBytes(1_000_000);
    // eslint-disable-next-line @typescript-eslint/require-await -- in memory
    const chunks = async function* (): AsyncGenerator<Uint8Array> {
      for (let at = 0; at < content.length; at += 90_000)
        yield content.subarray(at, at + 90_000);
    };
    await expect(store().save(file, chunks())).resolves.toBe(content.length);
    const read = async (): Promise<Buffer> => {
      const opened = await store().open(file);
      const parts: Uint8Array[] = [];
      for await (const chunk of opened ?? []) parts.push(chunk);
      return Buffer.concat(parts);
    };
    expect((await read()).equals(content)).toBe(true);
    const last = await prisma().exportFileChunk.count();
    expect(last).toBeGreaterThan(3);
    await prisma().exportFileChunk.delete({
      where: { fileId_position: { fileId: file.fileId, position: last - 1 } },
    });
    await expect(read()).rejects.toThrow('incomplete');
    await expect(
      new PrismaExportFileStore(prisma(), keys, 500_000).save(
        { ...file, fileId: randomUUID() },
        chunks(),
      ),
    ).rejects.toThrow(ExportFileTooLargeError);
  });

  it('refuses the download after the access was revoked', async () => {
    const counterparty = randomUUID();
    const foreign = randomUUID();
    for (const [id, ownerId] of [
      [counterparty, owner],
      [foreign, other],
    ] as const)
      await prisma().counterparty.create({
        data: {
          id,
          name: 'Entidade sintética',
          ownerId,
          type: 'company',
          updatedAt: start,
        },
      });
    await expect(
      request(owner, { selection: { counterpartyIds: [foreign] } }),
    ).rejects.toThrow(ExportScopeUnavailableError);

    const { id } = await request(owner, {
      selection: { counterpartyIds: [counterparty], sets: ['counterparties'] },
    });
    await generate(id, owner);
    await expect(download(id, owner)).resolves.toContain('Entidade sintética');
    await prisma().counterparty.update({
      data: {
        eliminatedAt: start,
        name: 'Eliminada',
        status: 'eliminated',
      },
      where: { id: counterparty },
    });
    await expect(download(id, owner)).rejects.toThrow(ExportNotFoundError);

    // Revoked between the request and the generation.
    const whole = await request(owner);
    await prisma().userProfile.update({
      data: { registrationConfirmed: false },
      where: { id: owner },
    });
    await expect(generate(whole.id, owner)).rejects.toMatchObject({
      code: 'access_revoked',
    });
    expect(await get(whole.id, owner)).toMatchObject({
      failureCode: 'access_revoked',
      status: 'failed',
    });
  });

  it('expires at read time and cleans up twice without harm', async () => {
    const { id } = await request(owner);
    await generate(id, owner);
    const abandoned = await request(other);
    const kept = {
      exportId: randomUUID(),
      fileId: randomUUID(),
      ownerId: owner,
    };
    now += EXPORT_LIFETIME_MS - 1;
    await expect(download(id, owner)).resolves.toContain('Etiqueta');
    now += 1;
    await expect(download(id, owner)).rejects.toThrow(ExportNotFoundError);
    expect((await get(id, owner)).status).toBe('expired');
    expect(await prisma().exportFileChunk.count()).toBe(1);

    now += 60_000;
    const recent = await request(owner);
    const running = { ...kept, exportId: recent.id };
    await repository().begin(running, clock.now());
    await store().save(
      running,
      // eslint-disable-next-line @typescript-eslint/require-await -- in memory
      (async function* (): AsyncGenerator<Uint8Array> {
        yield Buffer.from('in progress');
      })(),
    );
    await expect(
      Promise.all([purge().execute(), purge().execute()]).then((reports) =>
        reports.reduce((sum, { expired }) => sum + expired, 0),
      ),
    ).resolves.toBe(1);
    await expect(purge().execute()).resolves.toEqual({
      abandoned: 0,
      expired: 0,
      historyDeleted: 0,
      longestDelayMs: 0,
      partsDeleted: 0,
    });
    // Only the file still being written is left.
    expect(
      await prisma().exportFileChunk.findMany({ select: { fileId: true } }),
    ).toEqual([{ fileId: running.fileId }]);
    expect((await get(id, owner)).status).toBe('expired');
    expect(await get(abandoned.id, other)).toMatchObject({
      failureCode: 'timed_out',
      status: 'failed',
    });

    now += 8 * EXPORT_LIFETIME_MS;
    await purge().execute();
    await purge().execute();
    expect(await prisma().exportFileChunk.count()).toBe(0);
    expect(await prisma().exportRequest.count()).toBe(0);
  });
});
