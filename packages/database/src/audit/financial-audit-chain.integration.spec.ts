import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { FinancialAuditEvent } from '@seshat/domain';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import {
  configureFinancialAuditCorrelation,
  insertFinancialAuditEvent,
  PrismaFinancialAuditEventRepository,
} from './prisma-financial-audit-event-repository.js';

const chainMigration = '20261112120000_financial_audit_hash_chain';
const statementHeadMigration = '20261222120000_import_batch_reversal';
const legacyOwner = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const otherOwner = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const concurrentOwner = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const resourceId = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d';

/** One statement of three owners' events, the same for both triggers. */
const comparedOwners = [
  '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a',
  '1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b',
  '1c1c1c1c-1c1c-4c1c-8c1c-1c1c1c1c1c1c',
] as const;
const comparedStatement = `
  INSERT INTO financial_audit_events
    (id, owner_id, actor_id, action, resource_type, resource_id, occurred_at)
  SELECT
    ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
    (ARRAY['${comparedOwners.join("','")}'])[1 + n % 3]::uuid,
    '${comparedOwners[0]}', 'created', 'transaction', '${resourceId}',
    timestamptz '2026-12-01T12:00:00Z' + n * interval '1 second'
  FROM generate_series(1, 30) AS n
  ORDER BY n`;
const comparedLinks = `
  SELECT id, owner_id, owner_sequence, previous_hash, hash
  FROM financial_audit_events
  WHERE owner_id = ANY('{${comparedOwners.join(',')}}'::uuid[])
  ORDER BY id`;
/** Has events of the row trigger from before the head moved per statement. */
const upgradedOwner = '1d1d1d1d-1d1d-4d1d-8d1d-1d1d1d1d1d1d';

/** The events of the given owners, in order, in one INSERT ... VALUES. */
function insertion(
  owners: readonly string[],
  ids: readonly string[] = owners.map(() => randomUUID()),
): string {
  return `INSERT INTO financial_audit_events
    (id, owner_id, actor_id, action, resource_type, resource_id, occurred_at)
    VALUES ${owners
      .map(
        (owner, index) =>
          `('${ids[index] ?? ''}', '${owner}', '${owner}', 'created', 'transaction', '${resourceId}', now())`,
      )
      .join(', ')}`;
}

function event(ownerId: string, at: string): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action: 'created',
    actorId: ownerId,
    id: randomUUID(),
    occurredAt: new Date(at),
    ownerId,
    resourceId,
    resourceType: 'transaction',
  });
}

describe('financial audit hash chain (US-035, ADR-036)', () => {
  let stop: (() => Promise<void>) | undefined;
  let connectionUri = '';
  let prisma: PrismaClient;
  let trail: PrismaFinancialAuditEventRepository;
  let rowTriggerLinks: unknown[] = [];

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    connectionUri = container.getConnectionUri();
    const client = new Client({ connectionString: connectionUri });
    await client.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    const names = (await readdir(migrations, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const apply = async (name: string): Promise<void> => {
      await client.query(
        await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'),
      );
    };
    for (const name of names.filter((name) => name < chainMigration)) {
      await apply(name);
    }
    // A trail recorded before the chain existed, out of insertion order.
    for (const [owner, at] of [
      [legacyOwner, '2026-09-21T12:00:02.000Z'],
      [legacyOwner, '2026-09-21T12:00:01.000Z'],
      [otherOwner, '2026-09-21T12:00:00.000Z'],
      [legacyOwner, '2026-09-21T12:00:03.000Z'],
    ] as const) {
      await client.query(
        `INSERT INTO financial_audit_events
           (id, owner_id, actor_id, action, resource_type, resource_id, occurred_at)
         VALUES ($1, $2, $2, 'created', 'transaction', $3, $4)`,
        [randomUUID(), owner, resourceId, at],
      );
    }
    for (const name of names.filter((name) => name >= chainMigration)) {
      if (name === statementHeadMigration) {
        await client.query('BEGIN');
        await client.query(comparedStatement);
        rowTriggerLinks = (await client.query<object>(comparedLinks)).rows;
        await client.query('ROLLBACK');
        await client.query(insertion([upgradedOwner, upgradedOwner]));
        await client.query(insertion([upgradedOwner]));
      }
      await apply(name);
    }
    await client.end();
    prisma = createPrismaClient(connectionUri);
    trail = new PrismaFinancialAuditEventRepository(prisma);
  }, 120_000);

  afterAll(async (): Promise<void> => {
    configureFinancialAuditCorrelation(() => undefined);
    await prisma.$disconnect();
    await stop?.();
  });

  it('backfills the existing trail per owner in occurrence order', async () => {
    const entries = await trail.listForOwner(legacyOwner, { limit: 100 });
    expect(entries.map((entry) => entry.sequence)).toEqual([1n, 2n, 3n]);
    expect(entries.map((entry) => entry.occurredAt.toISOString())).toEqual([
      '2026-09-21T12:00:01.000Z',
      '2026-09-21T12:00:02.000Z',
      '2026-09-21T12:00:03.000Z',
    ]);
    expect(entries[0]?.previousHash).toBe('0'.repeat(64));
    expect(entries[1]?.previousHash).toBe(entries[0]?.hash);
    await expect(trail.verifyChainForOwner(legacyOwner)).resolves.toEqual({
      checkedEvents: 3n,
      firstInvalidSequence: null,
    });
    await expect(trail.verifyChainForOwner(otherOwner)).resolves.toEqual({
      checkedEvents: 1n,
      firstInvalidSequence: null,
    });
  });

  it('links new events and records the request correlation id', async () => {
    const correlationId = '5f0e1d2c-3b4a-4987-8a6b-5c4d3e2f1a0b';
    configureFinancialAuditCorrelation(() => correlationId);
    await prisma.$transaction(async (client) => {
      await insertFinancialAuditEvent(
        client,
        event(legacyOwner, '2026-09-21T12:00:04.000Z'),
      );
    });
    configureFinancialAuditCorrelation(() => 'not-a-uuid');
    await insertFinancialAuditEvent(
      prisma,
      event(legacyOwner, '2026-09-21T12:00:05.000Z'),
    );
    configureFinancialAuditCorrelation(() => undefined);

    const entries = await trail.listForOwner(legacyOwner, {
      afterSequence: 3n,
      limit: 100,
    });
    expect(entries.map((entry) => entry.sequence)).toEqual([4n, 5n]);
    expect(entries[0]).toMatchObject({
      correlationId,
      result: 'succeeded',
      errorCode: null,
    });
    expect(entries[1]?.correlationId).toBeNull();
    await expect(trail.verifyChainForOwner(legacyOwner)).resolves.toEqual({
      checkedEvents: 5n,
      firstInvalidSequence: null,
    });
  });

  it('serializes concurrent appends of one owner without gaps or forks', async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        prisma.$transaction(async (client) => {
          await insertFinancialAuditEvent(
            client,
            event(
              concurrentOwner,
              `2026-09-21T13:00:${String(index).padStart(2, '0')}.000Z`,
            ),
          );
        }),
      ),
    );

    const entries = await trail.listForOwner(concurrentOwner, { limit: 100 });
    expect(entries.map((entry) => entry.sequence)).toEqual(
      Array.from({ length: 10 }, (_, index) => BigInt(index + 1)),
    );
    expect(new Set(entries.map((entry) => entry.previousHash)).size).toBe(10);
    await expect(trail.verifyChainForOwner(concurrentOwner)).resolves.toEqual({
      checkedEvents: 10n,
      firstInvalidSequence: null,
    });
  });

  /** A head left behind would still verify, so it is compared too. */
  async function expectChain(owner: string, events: number): Promise<void> {
    await expect(trail.verifyChainForOwner(owner)).resolves.toEqual({
      checkedEvents: BigInt(events),
      firstInvalidSequence: null,
    });
    const [state] = await prisma.$queryRaw<unknown[]>`
      SELECT head.last_sequence, head.last_hash,
        last.owner_sequence, last.hash
      FROM financial_audit_chain_heads AS head
      JOIN LATERAL (
        SELECT owner_sequence, hash::text FROM financial_audit_events
        WHERE owner_id = head.owner_id
        ORDER BY owner_sequence DESC LIMIT 1
      ) AS last ON true
      WHERE head.owner_id = ${owner}::uuid`;
    const { hash } = state as { hash: string };
    expect(state).toEqual({
      hash,
      last_hash: hash,
      last_sequence: BigInt(events),
      owner_sequence: BigInt(events),
    });
  }

  async function connected<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ connectionString: connectionUri });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  }

  it('links the same input exactly as the row trigger did (ADR-055)', async () => {
    const links = await connected(async (client) => {
      await client.query(comparedStatement);
      return (await client.query<object>(comparedLinks)).rows;
    });
    expect(rowTriggerLinks).toHaveLength(30);
    expect(links).toEqual(rowTriggerLinks);
    for (const owner of comparedOwners) await expectChain(owner, 10);
  });

  it('continues a trail written by the row trigger', async () => {
    await expectChain(upgradedOwner, 3);
    await connected((client) =>
      client.query(insertion([upgradedOwner, upgradedOwner])),
    );
    await expectChain(upgradedOwner, 5);
  });

  it('advances every owner of one statement, interleaved', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await connected(async (client) => {
      await client.query(insertion([a, b, a, a, b]));
      await expectChain(a, 3);
      await expectChain(b, 2);
      await client.query(insertion([b, a]));
    });
    await expectChain(a, 4);
    await expectChain(b, 3);
  });

  it('leaves no gap for skipped rows and does not move for empty statements', async () => {
    const owner = randomUUID();
    const existing = randomUUID();
    await connected(async (client) => {
      await client.query(insertion([owner], [existing]));
      await client.query(
        `${insertion([owner, owner, owner], [randomUUID(), existing, randomUUID()])} ON CONFLICT DO NOTHING`,
      );
      await expectChain(owner, 3);
      await client.query(
        `${insertion([owner], [existing])} ON CONFLICT DO NOTHING`,
      );
      await expectChain(owner, 3);
      await client.query(`INSERT INTO financial_audit_events
        (id, owner_id, actor_id, action, resource_type, resource_id, occurred_at)
        SELECT gen_random_uuid(), owner_id, actor_id, action, resource_type,
          resource_id, occurred_at
        FROM financial_audit_events WHERE false`);
      await expectChain(owner, 3);
      await client.query(insertion([owner]));
    });
    await expectChain(owner, 4);
  });

  it('returns the head to the savepoint with the events rolled back', async () => {
    const owner = randomUUID();
    await connected(async (client) => {
      await client.query('BEGIN');
      await client.query(insertion([owner, owner]));
      await client.query('SAVEPOINT attempt');
      await client.query(insertion([owner, owner, owner]));
      await client.query('ROLLBACK TO SAVEPOINT attempt');
      await client.query(insertion([owner]));
      await client.query('COMMIT');
    });
    await expectChain(owner, 3);
  });

  it('serializes concurrent statements that cover several owners', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await Promise.all(
      Array.from({ length: 4 }, () =>
        connected(async (client) => {
          for (let round = 0; round < 5; round += 1) {
            await client.query(insertion([a, b, a, b, b]));
          }
        }),
      ),
    );
    await expectChain(a, 40);
    await expectChain(b, 60);
  });

  it('exposes only the owner trail and the allowlisted fields', async () => {
    const entries = await trail.listForOwner(otherOwner, { limit: 100 });
    expect(entries).toHaveLength(1);
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual([
      'action',
      'actorId',
      'correlationId',
      'errorCode',
      'hash',
      'id',
      'occurredAt',
      'previousHash',
      'resourceId',
      'resourceType',
      'result',
      'sequence',
    ]);
    await expect(
      trail.listForOwner(randomUUID(), { limit: 100 }),
    ).resolves.toEqual([]);
  });

  it('keeps rejecting updates and detects a row altered behind the trigger', async () => {
    const client = new Client({ connectionString: connectionUri });
    await client.connect();
    try {
      await expect(
        client.query(
          `UPDATE financial_audit_events SET resource_id = $1
           WHERE owner_id = $2 AND owner_sequence = 2`,
          [randomUUID(), legacyOwner],
        ),
      ).rejects.toThrow('append-only');

      await client.query('BEGIN');
      await client.query(
        'ALTER TABLE financial_audit_events DISABLE TRIGGER financial_audit_events_reject_update_or_delete',
      );
      await client.query(
        `UPDATE financial_audit_events SET resource_id = $1
         WHERE owner_id = $2 AND owner_sequence = 2`,
        [randomUUID(), legacyOwner],
      );
      await client.query(
        'ALTER TABLE financial_audit_events ENABLE TRIGGER financial_audit_events_reject_update_or_delete',
      );
      await client.query('COMMIT');
    } finally {
      await client.end();
    }

    await expect(trail.verifyChainForOwner(legacyOwner)).resolves.toEqual({
      checkedEvents: 2n,
      firstInvalidSequence: 2n,
    });
    await expect(trail.verifyChainForOwner(otherOwner)).resolves.toEqual({
      checkedEvents: 1n,
      firstInvalidSequence: null,
    });
  });
});
