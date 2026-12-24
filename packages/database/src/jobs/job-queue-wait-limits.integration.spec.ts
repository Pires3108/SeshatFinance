import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';

import { defineJob, JobFactory, jobIdentifier } from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaJobQueue } from './prisma-job-queue.js';

const statementTimeoutMs = 300;
const responseTimeoutMs = 600;
const connectionTimeoutMs = 600;
/** Generous for a slow machine, yet far from waiting without limit. */
const boundMs = 10_000;
const synthetic = defineJob({
  fields: { recordId: jobIdentifier() },
  kind: 'synthetic.run',
});

/** Forwards to PostgreSQL; while `silent`, bytes stop in both directions. */
class SilentProxy {
  public silent = false;
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;

  public constructor(host: string, port: number) {
    this.server = createServer((incoming): void => {
      const outgoing = connect(port, host);
      for (const [from, to] of [
        [incoming, outgoing],
        [outgoing, incoming],
      ] as const) {
        this.sockets.add(from);
        from.on('data', (chunk): void => {
          if (!this.silent) to.write(chunk);
        });
        from.on('error', (): void => undefined);
        from.on('close', (): void => {
          this.sockets.delete(from);
          to.destroy();
        });
      }
    });
  }

  public async listen(): Promise<number> {
    await new Promise<void>((resolve): void => {
      this.server.listen(0, '127.0.0.1', resolve);
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string')
      throw new Error('The proxy has no port.');
    return address.port;
  }

  public close(): void {
    this.sockets.forEach((socket) => socket.destroy());
    this.server.close();
  }
}

describe('job queue wait limits (ADR-053)', () => {
  let stop: (() => Promise<void>) | undefined;
  let proxy: SilentProxy | undefined;
  let sql: Client;
  let client: PrismaClient;
  let queue: PrismaJobQueue;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    sql = new Client({ connectionString: container.getConnectionUri() });
    await sql.connect();
    await sql.query(
      await readFile(
        new URL(
          '../../prisma/migrations/20261222155000_create_background_jobs/migration.sql',
          import.meta.url,
        ),
        'utf8',
      ),
    );
    proxy = new SilentProxy(container.getHost(), container.getPort());
    const url = new URL(container.getConnectionUri());
    url.hostname = '127.0.0.1';
    url.port = String(await proxy.listen());
    client = createPrismaClient(url.toString(), {
      connectionTimeoutMs,
      responseTimeoutMs,
      statementTimeoutMs,
    });
    queue = new PrismaJobQueue(client);
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await client.$disconnect();
    proxy?.close();
    await sql.end();
    await stop?.();
  });

  beforeEach(async (): Promise<void> => {
    await sql.query('DELETE FROM background_jobs');
  });

  async function claimed(): Promise<{ jobId: string; leaseToken: string }> {
    const recordId = randomUUID();
    await queue.enqueue(
      new JobFactory(
        { now: (): Date => new Date() },
        { generate: (): string => randomUUID() },
      ).create(synthetic, {
        dedupe: ['record', recordId],
        ownerId: null,
        payload: { recordId },
      }),
    );
    const job = await claim();
    if (job === null) throw new Error('A job was expected.');
    return job;
  }

  const claim = (): ReturnType<PrismaJobQueue['claimNext']> =>
    queue.claimNext({
      kinds: [synthetic.kind],
      leaseMs: 60_000,
      leaseToken: randomUUID(),
    });

  /** Every statement the worker waits for in its loop, one at a time. */
  async function expectAllToFailInTime(
    lease: Readonly<{ jobId: string; leaseToken: string }>,
  ): Promise<void> {
    for (const statement of [
      (): Promise<unknown> => queue.recoverExpired(),
      claim,
      (): Promise<unknown> => queue.complete(lease),
    ]) {
      const startedAt = performance.now();
      await expect(statement()).rejects.toThrow();
      expect(performance.now() - startedAt).toBeLessThan(boundMs);
    }
  }

  it('gives up on a blocked table and works again afterwards', async () => {
    const lease = await claimed();
    await sql.query('BEGIN');
    try {
      await sql.query('LOCK TABLE background_jobs IN ACCESS EXCLUSIVE MODE');
      await expectAllToFailInTime(lease);
    } finally {
      await sql.query('ROLLBACK');
    }
    // PostgreSQL cancelled the statements, so none took effect later.
    await expect(queue.complete(lease)).resolves.toBe(true);
  });

  it('gives up on a server that stops answering and reconnects', async () => {
    if (proxy === undefined) throw new Error('The proxy is required.');
    const lease = await claimed();
    proxy.silent = true;
    try {
      await expectAllToFailInTime(lease);
    } finally {
      proxy.silent = false;
    }
    await expect(queue.complete(lease)).resolves.toBe(true);
  });
});
