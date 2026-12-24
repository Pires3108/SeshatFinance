import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  ClearNotificationMarkUseCase,
  DeliverPendingNotificationUseCase,
  JobFactory,
  NOTIFICATION_RETENTION_DAYS,
  PurgeExpiredNotificationsUseCase,
  RecordNotificationTriggerUseCase,
  RecoverPendingNotificationsUseCase,
  UpdateNotificationPreferencesUseCase,
  type RecordNotificationTriggerCommand,
} from '@seshat/application';
import {
  CivilDate,
  defaultNotificationPreferences,
  type NotificationPreferences,
} from '@seshat/domain';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaNotificationPreferencesRepository } from './prisma-notification-preferences-repository.js';
import { PrismaNotificationRepository } from './prisma-notification-repository.js';

const start = new Date('2026-12-22T12:00:00.000Z');
const retentionMs = NOTIFICATION_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const d = (value: string): CivilDate => CivilDate.parse(value);

type MarkRow = Readonly<{
  id: string;
  state: string;
  ended: boolean;
  reference_date: string;
}>;

describe('PrismaNotificationRepository (US-086, ADR-067)', () => {
  let stop: (() => Promise<void>) | undefined;
  let sql: Client;
  let prisma: PrismaClient;
  let repository: PrismaNotificationRepository;
  let preferences: PrismaNotificationPreferencesRepository;
  let now = start;
  let ownerId = '';
  let accountId = '';
  const clock = { now: (): Date => now };
  const identifiers = { generate: (): string => randomUUID() };

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    sql = new Client({ connectionString: container.getConnectionUri() });
    await sql.connect();
    for (const name of [
      '20261222155000_create_background_jobs',
      '20261222170000_notifications',
    ]) {
      await sql.query(
        await readFile(
          new URL(
            `../../prisma/migrations/${name}/migration.sql`,
            import.meta.url,
          ),
          'utf8',
        ),
      );
    }
    prisma = createPrismaClient(container.getConnectionUri());
    repository = new PrismaNotificationRepository(prisma);
    preferences = new PrismaNotificationPreferencesRepository(prisma);
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await prisma.$disconnect();
    await sql.end();
    await stop?.();
  });

  beforeEach(async (): Promise<void> => {
    await sql.query('DELETE FROM notifications');
    await sql.query('DELETE FROM notification_marks');
    await sql.query('DELETE FROM background_jobs');
    now = start;
    ownerId = randomUUID();
    accountId = randomUUID();
  });

  function negative(on = '2026-12-22'): RecordNotificationTriggerCommand {
    return {
      ownerId,
      referenceDate: d(on),
      source: { accountId, kind: 'account' },
      trigger: 'balance_negative',
    };
  }

  function overdue(ruleId: string): RecordNotificationTriggerCommand {
    return {
      ownerId,
      referenceDate: d('2026-12-20'),
      source: {
        kind: 'recurrence_occurrence',
        ruleId,
        scheduledOn: d('2026-12-20'),
      },
      trigger: 'obligation_overdue',
    };
  }

  const record = (
    command: RecordNotificationTriggerCommand,
  ): ReturnType<RecordNotificationTriggerUseCase['execute']> =>
    new RecordNotificationTriggerUseCase(
      repository,
      new JobFactory(clock, identifiers),
      clock,
      identifiers,
    ).execute(command);
  const deliver = (
    markId: string,
  ): ReturnType<DeliverPendingNotificationUseCase['execute']> =>
    new DeliverPendingNotificationUseCase(
      repository,
      clock,
      identifiers,
    ).execute(markId);
  const clear = ({
    ownerId: owner,
    source,
    trigger,
  }: RecordNotificationTriggerCommand): ReturnType<
    ClearNotificationMarkUseCase['execute']
  > =>
    new ClearNotificationMarkUseCase(repository, clock).execute({
      ownerId: owner,
      source,
      trigger,
    });
  const purge = (): ReturnType<PurgeExpiredNotificationsUseCase['execute']> =>
    new PurgeExpiredNotificationsUseCase(repository, clock).execute();
  const notify = async (
    command: RecordNotificationTriggerCommand,
  ): Promise<string> => {
    const { markId } = await record(command);
    expect(await deliver(markId)).toBe('delivered');
    return markId;
  };
  const setNegativeBalance = (
    enabled: boolean,
    expectedVersion: number,
  ): Promise<NotificationPreferences> =>
    new UpdateNotificationPreferencesUseCase(
      preferences,
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      enabled: {
        ...defaultNotificationPreferences.enabled,
        negative_balance: enabled,
      },
      expectedVersion,
    });

  async function marks(): Promise<readonly MarkRow[]> {
    const { rows } = await sql.query<MarkRow>(
      `SELECT id, state, condition_ended_at IS NOT NULL AS ended,
              reference_date::text AS reference_date
       FROM notification_marks WHERE owner_id = $1
       ORDER BY reference_date, id`,
      [ownerId],
    );
    return rows;
  }

  async function jobs(): Promise<readonly object[]> {
    const { rows } = await sql.query<object>(
      `SELECT kind, owner_id, payload, dedupe_key, status
       FROM background_jobs ORDER BY created_at, id`,
    );
    return rows;
  }

  const list = (
    owner = ownerId,
  ): ReturnType<PrismaNotificationRepository['listForOwner']> =>
    repository.listForOwner({
      after: null,
      limit: 100,
      ownerId: owner,
      unreadOnly: false,
    });

  /** Returns once another session waits for a lock this one holds. */
  async function waitUntilBlocked(client: Client): Promise<void> {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const { rows } = await client.query<{ waiting: string }>(
        `SELECT count(*)::text AS waiting FROM pg_stat_activity
         WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))`,
      );
      if (rows[0]?.waiting !== '0') return;
      await delay(20);
    }
    throw new Error('No session waited for the lock.');
  }

  it('creates one notification from concurrent triggers and deliveries', async () => {
    const recorded = await Promise.all(
      Array.from({ length: 6 }, () => record(negative())),
    );
    expect(recorded.filter((item) => item.created)).toHaveLength(1);
    const markId = recorded[0]?.markId ?? '';
    expect(new Set(recorded.map((item) => item.markId))).toEqual(
      new Set([markId]),
    );
    // One job, whose payload is the mark id only.
    expect(await jobs()).toEqual([
      {
        dedupe_key: `mark:${markId}`,
        kind: 'notification.deliver.v1',
        owner_id: ownerId,
        payload: { markId },
        status: 'pending',
      },
    ]);

    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => deliver(markId)),
    );
    expect(outcomes.filter((outcome) => outcome === 'delivered')).toHaveLength(
      1,
    );
    expect(
      outcomes.filter((outcome) => outcome === 'already_delivered'),
    ).toHaveLength(5);

    expect(await list()).toMatchObject([
      {
        createdAt: start,
        ownerId,
        readAt: null,
        source: { accountId, kind: 'account' },
        trigger: 'balance_negative',
        type: 'negative_balance',
      },
    ]);
    expect(await record(negative())).toEqual({
      created: false,
      markId,
      state: 'delivered',
    });
    expect(await deliver(randomUUID())).toBe('not_found');
  });

  it('leaves neither mark nor job when the transaction rolls back', async () => {
    // Fails at commit, after both rows were written.
    await sql.query(`
      CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic failure'; END; $$;
      CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT ON background_jobs
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_commit();`);
    try {
      await expect(record(negative())).rejects.toThrow();
    } finally {
      await sql.query('DROP FUNCTION fail_commit CASCADE');
    }
    expect(await marks()).toEqual([]);
    expect(await jobs()).toEqual([]);
    expect(await record(negative())).toMatchObject({ created: true });
  });

  it('undoes the mark change when the notification cannot be created', async () => {
    const taken = await notify(negative());
    const [existing] = await list();
    const { markId } = await record(overdue(randomUUID()));
    await expect(
      repository.deliverAtomically(markId, existing?.id ?? '', now),
    ).rejects.toThrow();
    expect((await marks()).map(({ id, state }) => [id, state]).sort()).toEqual(
      [
        [taken, 'delivered'],
        [markId, 'pending'],
      ].sort(),
    );
    expect(await deliver(markId)).toBe('delivered');
  });

  it('suppresses with the type off and stays silent after switching it on', async () => {
    await setNegativeBalance(false, 1);
    const { markId, state } = await record(negative());
    expect(state).toBe('suppressed');
    expect(await deliver(markId)).toBe('suppressed');
    expect(await jobs()).toEqual([]);

    await setNegativeBalance(true, 2);
    // The balance is still negative, also on the following days.
    for (const day of ['2026-12-22', '2026-12-23']) {
      expect(await record(negative(day))).toEqual({
        created: false,
        markId,
        state: 'suppressed',
      });
    }
    expect(await deliver(markId)).toBe('suppressed');
    expect(await list()).toEqual([]);

    // A later episode notifies.
    expect(await clear(negative())).toEqual({ ended: 0, removed: 1 });
    await notify(negative('2026-12-24'));
    expect(await list()).toHaveLength(1);
  });

  it('keeps delivering what was recorded before the type was switched off', async () => {
    const { markId } = await record(negative());
    await setNegativeBalance(false, 1);
    expect(await deliver(markId)).toBe('delivered');
    expect(await list()).toHaveLength(1);
  });

  it('notifies once per negative balance episode', async () => {
    const first = await notify(negative('2026-12-22'));
    expect(await record(negative('2026-12-23'))).toMatchObject({
      created: false,
      markId: first,
    });

    expect(await clear(negative())).toEqual({ ended: 1, removed: 0 });
    const second = await notify(negative('2026-12-25'));
    expect(second).not.toBe(first);
    expect(await list()).toHaveLength(2);

    // A late repetition of the first episode does not open a second one.
    expect(await record(negative('2026-12-22'))).toMatchObject({
      created: false,
      markId: second,
    });
    expect(await marks()).toMatchObject([
      { ended: true, id: first },
      { ended: false, id: second },
    ]);
  });

  it('does not repeat the same key on the same date, and keeps its mark open', async () => {
    const markId = await notify(negative());
    await clear(negative());
    expect(await record(negative())).toEqual({
      created: false,
      markId,
      state: 'delivered',
    });
    expect(await marks()).toMatchObject([{ ended: false }]);
    expect(await list()).toHaveLength(1);
  });

  it('expires at exactly 90 days and keeps the mark while the condition holds', async () => {
    const command = overdue(randomUUID());
    const markId = await notify(command);

    now = new Date(start.getTime() + retentionMs - 1);
    expect(await purge()).toEqual({ deleted: 0, hasMore: false });
    expect(await list()).toHaveLength(1);

    now = new Date(start.getTime() + retentionMs);
    expect(await purge()).toEqual({ deleted: 1, hasMore: false });
    expect(await list()).toEqual([]);
    expect(await marks()).toMatchObject([
      { ended: false, id: markId, state: 'delivered' },
    ]);

    expect(await record(command)).toMatchObject({ created: false, markId });
    expect(await deliver(markId)).toBe('already_delivered');
    expect(await list()).toEqual([]);

    // The notification is gone, so the end of the condition removes the mark.
    expect(await clear(command)).toEqual({ ended: 0, removed: 1 });
    expect(await marks()).toEqual([]);
  });

  it('removes the mark with its notification when the condition ended before', async () => {
    const command = overdue(randomUUID());
    await notify(command);
    await clear(command);
    now = new Date(start.getTime() + retentionMs);
    expect(await purge()).toEqual({ deleted: 1, hasMore: false });
    expect(await marks()).toEqual([]);
  });

  it('purges in bounded batches and continues on the next run', async () => {
    for (let index = 0; index < 3; index += 1)
      await notify(overdue(randomUUID()));
    now = new Date(start.getTime() + retentionMs);
    const run = (): ReturnType<PurgeExpiredNotificationsUseCase['execute']> =>
      new PurgeExpiredNotificationsUseCase(repository, clock, 2, 1).execute();
    expect(await run()).toEqual({ deleted: 2, hasMore: true });
    expect(await run()).toEqual({ deleted: 1, hasMore: false });
  });

  it('clears only the mark of the given date', async () => {
    const goal = (on: string): RecordNotificationTriggerCommand => ({
      ownerId,
      referenceDate: d(on),
      source: { goalId: accountId, kind: 'goal' },
      trigger: 'goal_deadline_soon',
    });
    await notify(goal('2026-12-24'));
    await notify(goal('2026-12-25'));
    expect(
      await new ClearNotificationMarkUseCase(repository, clock).execute(
        goal('2026-12-24'),
      ),
    ).toEqual({ ended: 1, removed: 0 });
    expect(await marks()).toMatchObject([
      { ended: true, reference_date: '2026-12-24' },
      { ended: false, reference_date: '2026-12-25' },
    ]);
  });

  it('recovers old pending marks, also when their condition ended', async () => {
    const command = overdue(randomUUID());
    const { markId } = await record(command);
    expect(await clear(command)).toEqual({ ended: 1, removed: 0 });
    // Its job was purged.
    await sql.query('DELETE FROM background_jobs');
    const recovery = new RecoverPendingNotificationsUseCase(
      repository,
      new DeliverPendingNotificationUseCase(repository, clock, identifiers),
      clock,
      60_000,
    );
    now = new Date(start.getTime() + 59_999);
    expect(await recovery.execute()).toEqual({ failed: 0, recovered: 0 });
    now = new Date(start.getTime() + 60_000);
    expect(await recovery.execute()).toEqual({ failed: 0, recovered: 1 });
    expect(await recovery.execute()).toEqual({ failed: 0, recovered: 0 });
    expect(await deliver(markId)).toBe('already_delivered');
    expect(await list()).toHaveLength(1);
  });

  it('isolates owners in reads, readings and marks', async () => {
    await notify(negative());
    const [own] = await list();
    const id = own?.id ?? '';
    const other = randomUUID();
    expect(await list(other)).toEqual([]);
    expect(await repository.countUnreadForOwner(other)).toBe(0);
    expect(await repository.findByIdForOwner(id, other)).toBeNull();
    expect(await repository.markReadForOwner(id, other, now)).toBeNull();
    expect(await clear({ ...negative(), ownerId: other })).toEqual({
      ended: 0,
      removed: 0,
    });
    expect(await repository.countUnreadForOwner(ownerId)).toBe(1);
    expect(await record({ ...negative(), ownerId: other })).toMatchObject({
      created: true,
    });
  });

  it('keeps the first reading instant and filters unread ones', async () => {
    await notify(negative());
    const [own] = await list();
    const id = own?.id ?? '';
    const readAt = new Date(start.getTime() + 1_000);
    await repository.markReadForOwner(id, ownerId, readAt);
    const repeated = await repository.markReadForOwner(
      id,
      ownerId,
      new Date(start.getTime() + 2_000),
    );
    expect(repeated?.readAt).toEqual(readAt);
    expect(await repository.countUnreadForOwner(ownerId)).toBe(0);
    expect(
      await repository.listForOwner({
        after: null,
        limit: 10,
        ownerId,
        unreadOnly: true,
      }),
    ).toEqual([]);
  });

  it('pages without gaps through notifications created at the same instant', async () => {
    for (let index = 0; index < 5; index += 1) {
      if (index === 3) now = new Date(start.getTime() + 1);
      await notify(overdue(randomUUID()));
    }
    const all = (await list()).map((item) => item.id);
    const paged: string[] = [];
    let after: { createdAt: Date; id: string } | null = null;
    for (let page = 0; page < 5; page += 1) {
      const [item] = await repository.listForOwner({
        after,
        limit: 1,
        ownerId,
        unreadOnly: false,
      });
      if (item === undefined) break;
      paged.push(item.id);
      after = item;
    }
    expect(new Set(all).size).toBe(5);
    expect(paged).toEqual(all);
  });

  it('decides a trigger with the preference change it waited for', async () => {
    await sql.query('BEGIN');
    try {
      await sql.query('SELECT pg_advisory_xact_lock(hashtext($1), 86)::text', [
        ownerId,
      ]);
      await sql.query(
        `INSERT INTO notification_preferences VALUES
           ($1, false, true, true, true, 2, $2)`,
        [ownerId, now],
      );
      const pending = record(negative());
      await waitUntilBlocked(sql);
      await sql.query('COMMIT');
      expect(await pending).toMatchObject({ state: 'suppressed' });
    } finally {
      await sql.query('ROLLBACK');
    }
  });

  it('accepts one of two concurrent preference changes, with its trail only', async () => {
    const results = await Promise.allSettled([
      setNegativeBalance(false, 1),
      setNegativeBalance(false, 1),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    await setNegativeBalance(true, 2);
    expect(await preferences.findForOwner(ownerId)).toEqual({
      ...defaultNotificationPreferences,
      version: 3,
    });
    const { rows } = await sql.query<{ type: string; enabled: boolean }>(
      `SELECT type, enabled FROM notification_preference_changes
       WHERE owner_id = $1 ORDER BY enabled`,
      [ownerId],
    );
    expect(rows).toEqual([
      { enabled: false, type: 'negative_balance' },
      { enabled: true, type: 'negative_balance' },
    ]);
    await expect(
      sql.query(
        'UPDATE notification_preference_changes SET enabled = true WHERE owner_id = $1',
        [ownerId],
      ),
    ).rejects.toMatchObject({ code: '55000' });
  });

  it('refuses text, unknown triggers and a second open episode in the database', async () => {
    const insert = (
      trigger: string,
      sourceId: string,
      on = '2026-12-22',
    ): Promise<unknown> =>
      sql.query(
        `INSERT INTO notification_marks
           (id, owner_id, type, trigger, source_type, source_id,
            reference_date, state, created_at)
         VALUES ($1, $2, 'negative_balance', $3, 'account', $4, $5,
                 'pending', $6)`,
        [randomUUID(), ownerId, trigger, sourceId, on, now],
      );
    await expect(insert('balance_negative', 'Conta')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert('new_login', accountId)).rejects.toMatchObject({
      code: '23514',
    });
    await insert('balance_negative', accountId);
    await expect(
      insert('balance_negative', accountId, '2026-12-23'),
    ).rejects.toMatchObject({ code: '23505' });
  });
});
