import 'reflect-metadata';

import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  exportGenerationJob,
  GenerateExportUseCase,
  ResolveAuthenticatedActorUseCase,
  type ExportView,
} from '@seshat/application';
import {
  createPrismaClient,
  PrismaExportAccessReader,
  PrismaExportFileStore,
  PrismaExportRequestRepository,
  PrismaExportSnapshotReader,
  readExportConfiguration,
} from '@seshat/database';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { AppModule } from '../src/app.module.js';
import { configureApplication } from '../src/platform/configure-application.js';

const environment = {
  EXPORT_FILE_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64url')}`,
  EXPORTS_ENABLED: 'true',
};

/** US-085 scenarios over HTTP, with the storage and queue of PostgreSQL. */
describe('US-085 export journey', () => {
  let database: PostgresTestDatabase;
  let sql: Client;
  let prisma: ReturnType<typeof createPrismaClient>;
  let application: NestFastifyApplication;
  let owner: string;
  let other: string;

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    sql = new Client({ connectionString: database.connectionString });
    await sql.connect();
    const migrations = new URL(
      '../../../packages/database/prisma/migrations/',
      import.meta.url,
    );
    for (const name of (await readdir(migrations)).sort())
      if (/^\d/u.test(name))
        await sql.query(
          await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'),
        );
    prisma = createPrismaClient(database.connectionString);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ResolveAuthenticatedActorUseCase)
      // The synthetic token is the user id.
      .useValue({ execute: (id: string) => Promise.resolve({ id }) })
      .compile();
    application = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await application.close();
    await prisma.$disconnect();
    await sql.end();
    await database.stop();
  });

  beforeEach(async (): Promise<void> => {
    vi.stubEnv('DATABASE_URL', database.connectionString);
    vi.stubEnv('EXPORTS_ENABLED', environment.EXPORTS_ENABLED);
    vi.stubEnv('EXPORT_FILE_KEYS', environment.EXPORT_FILE_KEYS);
    owner = await holder('Etiqueta da titular');
    other = await holder('Etiqueta alheia');
  });

  afterEach((): void => {
    vi.unstubAllEnvs();
  });

  async function holder(tag: string): Promise<string> {
    const id = randomUUID();
    await sql.query(
      'INSERT INTO user_profiles (id, updated_at) VALUES ($1, now())',
      [id],
    );
    await sql.query(
      'INSERT INTO tags (id, owner_id, name, updated_at) VALUES ($1, $2, $3, now())',
      [randomUUID(), id, tag],
    );
    return id;
  }

  async function request(): Promise<ExportView> {
    const answer = await application.inject({
      headers: {
        authorization: `Bearer ${owner}`,
        'idempotency-key': randomUUID(),
      },
      method: 'POST',
      payload: {
        format: 'json',
        sets: ['tags'],
        timeZone: 'America/Sao_Paulo',
      },
      url: '/api/v1/exports',
    });
    expect(answer.statusCode).toBe(202);
    return answer.json<ExportView>();
  }

  const read = async (
    path: string,
    actor = owner,
  ): Promise<
    Readonly<{ status: number; body: string; error: string | undefined }>
  > => {
    const answer = await application.inject({
      headers: { authorization: `Bearer ${actor}` },
      method: 'GET',
      url: `/api/v1/exports/${path}`,
    });
    const error =
      answer.statusCode === 200
        ? undefined
        : answer.json<{ error: { code: string; message: string } }>().error;
    return {
      body: answer.body,
      error: error && `${error.code} ${error.message}`,
      status: answer.statusCode,
    };
  };

  /** Asks for a link and follows it, like the holder would. */
  async function linkOf(exportId: string, actor = owner): Promise<string> {
    const answer = await application.inject({
      headers: { authorization: `Bearer ${actor}` },
      method: 'POST',
      url: `/api/v1/exports/${exportId}/download-link`,
    });
    if (answer.statusCode !== 200) {
      const { error } = answer.json<{
        error: { code: string; message: string };
      }>();
      return `${error.code} ${error.message}`;
    }
    return answer.json<{ url: string }>().url.replace('/api/v1/exports/', '');
  }

  /** What the worker does with the job of this export. */
  async function generate(exportId: string): Promise<void> {
    const configuration = readExportConfiguration(environment);
    if (configuration.status !== 'enabled') throw new Error('No key.');
    const clock = { now: (): Date => new Date() };
    await new GenerateExportUseCase(
      new PrismaExportRequestRepository(prisma),
      new PrismaExportAccessReader(prisma),
      new PrismaExportSnapshotReader(prisma),
      new PrismaExportFileStore(prisma, configuration.keys),
      clock,
      { generate: () => randomUUID() },
    ).execute({
      exportId,
      attempt: exportGenerationJob.maxAttempts,
      expiresAt: null,
      ownerId: owner,
      runUntil: new Date(Date.now() + exportGenerationJob.timeoutMs),
      signal: new AbortController().signal,
    });
  }

  it('generates in the background and downloads only the own scope', async () => {
    const { id } = await request();
    expect(await linkOf(id)).toMatch(/^NOT_FOUND /u);
    await generate(id);
    const status = JSON.parse((await read(id)).body) as ExportView;
    expect(status).toMatchObject({
      recordsTotal: 1,
      recordsWritten: 1,
      status: 'done',
    });
    const file = await read(await linkOf(id));
    expect(file.status).toBe(200);
    expect(file.body).toContain('Etiqueta da titular');
    expect(file.body).not.toContain('Etiqueta alheia');
    expect(Buffer.byteLength(file.body)).toBe(status.sizeBytes);
    // INV-041: each step has its event, with the correlation of its request.
    const { rows } = await sql.query<{
      action: string;
      correlation: string | null;
    }>(
      `SELECT action, correlation_id AS correlation FROM security_events
       WHERE user_id = $1 AND export_id = $2 ORDER BY occurred_at, action DESC`,
      [owner, id],
    );
    expect(rows.map(({ action }) => action)).toEqual([
      'export_requested',
      'export_link_issued',
      'export_downloaded',
    ]);
    expect(new Set(rows.map(({ correlation }) => correlation)).size).toBe(3);
    expect(rows.every(({ correlation }) => correlation !== null)).toBe(true);
  });

  it('gives one safe answer to a foreign, revoked, expired or closed file', async () => {
    const { id } = await request();
    await generate(id);
    const link = await linkOf(id);
    const unknown = await read(link.replace(id, randomUUID()));
    expect(unknown.status).toBe(404);
    // The link of the holder is useless to anyone else, or without signature.
    for (const refused of [
      await read(link, other),
      await read(`${id}/file`),
      await read(link.replace(/expires=\d/u, 'expires=9')),
    ])
      expect(refused).toMatchObject({ error: unknown.error, status: 404 });
    expect(await linkOf(id, other)).toBe(unknown.error);
    expect(await linkOf(randomUUID())).toBe(unknown.error);

    const confirm = (confirmed: boolean): Promise<unknown> =>
      sql.query(
        'UPDATE user_profiles SET registration_confirmed = $2 WHERE id = $1',
        [owner, confirmed],
      );
    await confirm(false);
    expect((await read(link)).error).toBe(unknown.error);
    expect(await linkOf(id)).toBe(unknown.error);
    await confirm(true);
    expect((await read(link)).status).toBe(200);

    vi.stubEnv('EXPORTS_ENABLED', 'false');
    expect((await read(link)).error).toBe(unknown.error);
    expect(await linkOf(id)).toBe(unknown.error);
    expect((await read(id)).error).toBe(unknown.error);
    vi.stubEnv('EXPORTS_ENABLED', 'true');

    await sql.query(
      `UPDATE export_requests SET
         completed_at = completed_at - interval '24 hours',
         expires_at = expires_at - interval '24 hours'
       WHERE id = $1`,
      [id],
    );
    expect((await read(link)).error).toBe(unknown.error);
    expect(await linkOf(id)).toBe(unknown.error);
    expect((JSON.parse((await read(id)).body) as ExportView).status).toBe(
      'expired',
    );
  });

  it('deletes an export of the holder before it expires', async () => {
    const erase = async (
      exportId: string,
      actor = owner,
    ): Promise<Readonly<{ status: number; error: string | undefined }>> => {
      const answer = await application.inject({
        headers: { authorization: `Bearer ${actor}` },
        method: 'DELETE',
        url: `/api/v1/exports/${exportId}`,
      });
      if (answer.statusCode === 204)
        return { error: undefined, status: answer.statusCode };
      const { error } = answer.json<{
        error: { code: string; message: string };
      }>();
      return {
        error: `${error.code} ${error.message}`,
        status: answer.statusCode,
      };
    };
    const { id } = await request();
    await generate(id);
    const link = await linkOf(id);
    const unknown = await erase(randomUUID());
    expect(unknown.status).toBe(404);
    expect(await erase(id, other)).toEqual(unknown);
    expect((await read(link)).status).toBe(200);

    expect((await erase(id)).status).toBe(204);
    expect(await erase(id)).toEqual(unknown);
    expect((await read(link)).error).toBe(unknown.error);
    expect((await read(id)).error).toBe(unknown.error);
    const { rows } = await sql.query<{ exports: number; events: number }>(
      `SELECT
         (SELECT count(*) FROM export_requests WHERE id = $1)::int AS exports,
         (SELECT count(*) FROM security_events
          WHERE export_id = $1 AND action = 'export_deleted')::int AS events`,
      [id],
    );
    expect(rows).toEqual([{ events: 1, exports: 0 }]);
  });
});
