import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import { CivilDate, encodeNotificationSource } from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaCardInvoiceRepository } from '../cards/prisma-card-invoice-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { PrismaGoalRepository } from '../goals/prisma-goal-repository.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaUserProfileRepository } from '../users/prisma-user-profile-repository.js';
import { PrismaNotificationRepository } from './prisma-notification-repository.js';

const now = new Date('2026-12-24T12:00:00.000Z');
const d = (value: string): CivilDate => CivilDate.parse(value);
const id = (value: number): string =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const migrations = new URL('../../prisma/migrations/', import.meta.url);

describe('reads of the notification triggers (US-087, ADR-068)', () => {
  let stop: (() => Promise<void>) | undefined;
  let connectionString = '';
  let sql: Client;
  let prisma: PrismaClient;
  let repository: PrismaNotificationRepository;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    connectionString = container.getConnectionUri();
    sql = new Client({ connectionString });
    await sql.connect();
    for (const name of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(name)) continue;
      // Two users exist before the triggers; the third comes later.
      if (name.endsWith('_notification_triggers')) await addUsers(1, 2);
      await sql.query(
        await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'),
      );
    }
    await addUsers(3);
    prisma = createPrismaClient(connectionString);
    repository = new PrismaNotificationRepository(prisma);
  }, 240_000);

  afterAll(async (): Promise<void> => {
    await prisma.$disconnect();
    await sql.end();
    await stop?.();
  });

  async function addUsers(...values: readonly number[]): Promise<void> {
    for (const value of values)
      await sql.query(
        'INSERT INTO user_profiles (id, updated_at) VALUES ($1, $2)',
        [id(value), now],
      );
  }

  it('launches each type only for who existed', async () => {
    const pending = (user: number): Promise<readonly string[]> =>
      repository.listPendingLaunches(id(user));
    const all = ['negative_balance', 'card_invoice', 'obligation', 'goal'];
    expect([...(await pending(1))].sort()).toEqual([...all].sort());
    expect(await pending(3)).toEqual([]);
    await repository.completeLaunch(id(1), 'goal');
    await repository.completeLaunch(id(1), 'goal');
    expect(await pending(1)).toHaveLength(3);
    expect(await pending(1)).not.toContain('goal');
    expect(await pending(2)).toHaveLength(4);
  });

  it('ends the launch of a type at the limit of failed runs', async () => {
    const fail = (): Promise<void> =>
      repository.recordFailedLaunchRun(id(2), 'card_invoice', 3);
    await fail();
    await fail();
    expect(await repository.listPendingLaunches(id(2))).toContain(
      'card_invoice',
    );
    await fail();
    expect(await repository.listPendingLaunches(id(2))).toHaveLength(3);
    await fail();
    expect(await repository.listPendingLaunches(id(1))).toContain(
      'card_invoice',
    );
  });

  it('pages the users by id', async () => {
    const users = new PrismaUserProfileRepository(prisma);
    expect(await users.listUserIds(null, 2)).toEqual([id(1), id(2)]);
    expect(await users.listUserIds(id(2), 2)).toEqual([id(3)]);
    expect(await users.listUserIds(id(3), 2)).toEqual([]);
  });

  it('reads the open marks of one user, between two ids', async () => {
    const ownerId = id(1);
    const insert = async (
      value: number,
      owner: string,
      ended: Date | null,
      state = 'delivered',
    ): Promise<void> => {
      const { sourceId, sourceType } = encodeNotificationSource({
        cardId: id(value),
        closesOn: d('2026-12-20'),
        kind: 'card_invoice',
      });
      await sql.query(
        `INSERT INTO notification_marks
           (id, owner_id, type, trigger, source_type, source_id,
            reference_date, state, created_at, condition_ended_at)
         VALUES ($1, $2, 'card_invoice', 'invoice_due_soon', $3, $4,
                 '2026-12-27', $5, $6, $7)`,
        [id(value), owner, sourceType, sourceId, state, now, ended],
      );
    };
    await insert(11, ownerId, null);
    await insert(12, ownerId, null, 'suppressed');
    await insert(13, ownerId, now);
    await insert(14, ownerId, null, 'pending');
    await insert(15, id(2), null);
    const read = async (
      after: string | null,
      through: string | null,
      limit = 10,
    ): Promise<readonly string[]> =>
      (await repository.listOpenMarks({ after, limit, ownerId, through })).map(
        (mark) => mark.id,
      );
    expect(await read(null, null)).toEqual([id(11), id(12), id(14)]);
    expect(await read(null, null, 2)).toEqual([id(11), id(12)]);
    expect(await read(id(11), null)).toEqual([id(12), id(14)]);
    expect(await read(null, id(12))).toEqual([id(11), id(12)]);
    expect(
      await repository.listOpenMarks({
        after: null,
        limit: 1,
        ownerId,
        through: null,
      }),
    ).toEqual([
      {
        id: id(11),
        referenceDate: d('2026-12-27'),
        source: {
          cardId: id(11),
          closesOn: d('2026-12-20'),
          kind: 'card_invoice',
        },
        trigger: 'invoice_due_soon',
      },
    ]);
  });

  it('finds the open marks of given conditions', async () => {
    const ownerId = id(3);
    const insert = (
      value: number,
      trigger: string,
      on: string,
      ended: Date | null = null,
      owner = ownerId,
    ): Promise<unknown> =>
      sql.query(
        `INSERT INTO notification_marks
           (id, owner_id, type, trigger, source_type, source_id,
            reference_date, state, created_at, condition_ended_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'delivered', $8, $9)`,
        [
          id(value),
          owner,
          ...(trigger === 'balance_negative'
            ? ['negative_balance', trigger, 'account']
            : ['goal', trigger, 'goal']),
          id(value),
          on,
          now,
          ended,
        ],
      );
    await insert(41, 'balance_negative', '2026-12-01');
    await insert(42, 'goal_deadline_soon', '2026-12-27');
    await insert(43, 'goal_deadline_soon', '2026-12-26');
    await insert(44, 'goal_deadline_soon', '2026-12-27', now);
    await insert(45, 'goal_deadline_soon', '2026-12-27', null, id(2));
    const found = await repository.listOpenMarksOf(ownerId, [
      // The episode is found whatever its first day.
      {
        referenceDate: d('2026-12-24'),
        source: { accountId: id(41), kind: 'account' },
        trigger: 'balance_negative',
      },
      ...[42, 43, 44, 45].map((goal) => ({
        referenceDate: d('2026-12-27'),
        source: { goalId: id(goal), kind: 'goal' } as const,
        trigger: 'goal_deadline_soon' as const,
      })),
    ]);
    expect(found.map((mark) => mark.id).sort()).toEqual([id(41), id(42)]);
    expect(await repository.listOpenMarksOf(ownerId, [])).toEqual([]);
  });

  it('reads goals by deadline and invoices by either date, limits included', async () => {
    const ownerId = id(1);
    const goal = (
      value: number,
      deadline: string | null,
      owner = ownerId,
      lifecycle = 'active',
    ): Promise<unknown> =>
      sql.query(
        `INSERT INTO goals (id, owner_id, name, target_minor_units,
           initial_minor_units,
           currency_code, currency_minor_unit_scale, mode, deadline, lifecycle, version,
           created_at, updated_at)
         VALUES ($1, $2, 'Meta fictícia', 100, 0, 'BRL', 2, 'free', $3, $4, 1, $5, $5)`,
        [id(value), owner, deadline, lifecycle, now],
      );
    await goal(21, '2026-12-23');
    await goal(22, '2026-12-24');
    await goal(23, '2026-12-27');
    await goal(24, '2026-12-28');
    await goal(25, null);
    await goal(26, '2026-12-25', id(2));
    await goal(27, '2026-12-25', ownerId, 'paused');
    const goals = await new PrismaGoalRepository(
      prisma,
    ).listActiveIdsWithDeadlineBetween(
      ownerId,
      d('2026-12-24'),
      d('2026-12-27'),
    );
    expect(goals).toEqual([id(22), id(23)]);

    const addCard = async (value: number, owner: string): Promise<void> => {
      await sql.query(
        `INSERT INTO accounts (id, owner_id, name, type_key,
           initial_balance_minor_units, currency_code,
           currency_minor_unit_scale, updated_at)
         VALUES ($1, $2, 'Conta fictícia', 'checking-account', 0, 'BRL', 2, $3)`,
        [id(value), owner, now],
      );
      await sql.query(
        `INSERT INTO credit_cards (id, owner_id, payment_account_id, name,
           brand, limit_minor_units, currency_code, currency_minor_unit_scale,
           closing_day, due_day, created_at)
         VALUES ($1, $2, $1, 'Cartão fictício', 'visa', 0, 'BRL', 2, 1, 9, $3)`,
        [id(value), owner, now],
      );
    };
    const invoice = (
      card: number,
      owner: string,
      closesOn: string,
      dueOn: string,
    ): Promise<unknown> =>
      sql.query(
        `INSERT INTO card_invoices (id, owner_id, card_id, closes_on,
           first_purchase_date, last_purchase_date, scheduled_due_on, due_on,
           closing_boundary, configuration_pending, holiday_dataset_version,
           time_zone, currency_code, currency_minor_unit_scale, status,
           created_at)
         VALUES ($1, $2, $3, $4::date, $4::date - 20, $4::date - 1, $5, $5,
           'next-cycle', false, 'synthetic', 'America/Sao_Paulo', 'BRL', 2,
           'open', $6)`,
        [randomUUID(), owner, id(card), closesOn, dueOn, now],
      );
    await addCard(31, ownerId);
    await addCard(32, id(2));
    await invoice(31, ownerId, '2026-12-16', '2026-12-23');
    await invoice(31, ownerId, '2026-12-17', '2026-12-24');
    await invoice(31, ownerId, '2026-12-18', '2026-12-27');
    await invoice(31, ownerId, '2026-12-27', '2027-01-04');
    await invoice(31, ownerId, '2026-12-28', '2027-01-05');
    await invoice(32, id(2), '2026-12-25', '2027-01-02');
    expect(
      await new PrismaCardInvoiceRepository(prisma).listClosingOrDueBetween(
        ownerId,
        d('2026-12-24'),
        d('2026-12-27'),
      ),
    ).toEqual(
      ['2026-12-17', '2026-12-18', '2026-12-27'].map((closesOn) => ({
        cardId: id(31),
        closesOn,
      })),
    );
  });

  it('lets the server end a blocked statement and keeps the client usable', async () => {
    const limited = createPrismaClient(connectionString, {
      connectionTimeoutMs: 5_000,
      statementTimeoutMs: 1_500,
    });
    await sql.query('BEGIN');
    try {
      await sql.query('LOCK TABLE notification_launch_owners');
      await expect(
        new PrismaNotificationRepository(limited).listPendingLaunches(id(3)),
      ).rejects.toThrow();
    } finally {
      await sql.query('ROLLBACK');
    }
    await expect(
      new PrismaNotificationRepository(limited).listPendingLaunches(id(3)),
    ).resolves.toEqual([]);
    await limited.$disconnect();
  });
});
