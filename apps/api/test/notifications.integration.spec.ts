import 'reflect-metadata';

import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  CompletePasswordRecoveryUseCase,
  DeliverPendingNotificationUseCase,
  JobFactory,
  OpaqueSessionService,
  PasswordRejectedError,
  RecordNotificationTriggerUseCase,
  type RecordNotificationTriggerCommand,
} from '@seshat/application';
import {
  createPrismaClient,
  PrismaNotificationRepository,
} from '@seshat/database';
import { CivilDate } from '@seshat/domain';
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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AppModule } from '../src/app.module.js';
import { SupabasePasswordRecoveryCompletionGateway } from '../src/auth/supabase-password-recovery-completion.gateway.js';
import { configureApplication } from '../src/platform/configure-application.js';
import { PrivacySafeLogger } from '../src/platform/privacy-safe-logger.js';

const migrations = new URL(
  '../../../packages/database/prisma/migrations/',
  import.meta.url,
);
const brl = { currencyCode: 'BRL', currencyMinorUnitScale: 2 } as const;
const unavailable = '{"status":"unavailable"}';
const allTypes = {
  card_invoice: true,
  goal: true,
  negative_balance: true,
  obligation: true,
} as const;

type Owner = Readonly<{ id: string; token: string }>;
type Source = RecordNotificationTriggerCommand['source'];
type Trigger = RecordNotificationTriggerCommand['trigger'];
type Answer = Readonly<{ statusCode: number; body: string }>;
type Item = Readonly<{
  id: string;
  readAt: string | null;
  trigger: string;
  type: string;
}>;
type Created = Readonly<{ id: string; version: number }>;
type Sources = Readonly<{
  account: Extract<Source, { kind: 'account' }>;
  goal: Extract<Source, { kind: 'goal' }>;
  event: Extract<Source, { kind: 'forecast_event' }>;
  recurrence: Extract<Source, { kind: 'recurrence_occurrence' }>;
  invoice: Extract<Source, { kind: 'card_invoice' }>;
}>;

function daysFromToday(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * US-086 (ADR-054, ADR-067). The real AppModule over PostgreSQL, with source
 * records created through the API. Nothing decides triggers yet (US-087), so
 * the test records them with the use cases the worker runs.
 */
describe('US-086 notification center across HTTP and PostgreSQL', () => {
  let database: PostgresTestDatabase;
  let sql: Client;
  let application: NestFastifyApplication;
  let sessions: OpaqueSessionService;
  let prisma: ReturnType<typeof createPrismaClient>;
  let record: RecordNotificationTriggerUseCase;
  let deliver: DeliverPendingNotificationUseCase;
  let owner: Owner;
  let other: Owner;
  const logEntries: unknown[] = [];
  /** Identifiers and content that no log of this file may carry. */
  const secrets = new Set<string>();
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    process.env.DATABASE_URL = database.connectionString;
    sql = new Client({ connectionString: database.connectionString });
    await sql.connect();
    for (const name of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(name)) continue;
      await sql.query(
        await readFile(new URL(`${name}/migration.sql`, migrations), 'utf8'),
      );
    }

    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    application = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    const capture = (...entry: unknown[]): void => {
      logEntries.push(entry);
    };
    Object.defineProperty(application.get(PrivacySafeLogger), 'logger', {
      value: {
        info: capture,
        error: capture,
        warn: capture,
        debug: capture,
        trace: capture,
      },
    });
    configureApplication(application);
    await application.init();
    await application.getHttpAdapter().getInstance().ready();
    sessions = application.get(OpaqueSessionService);

    prisma = createPrismaClient(database.connectionString);
    const repository = new PrismaNotificationRepository(prisma);
    const clock = { now: (): Date => new Date() };
    const identifiers = { generate: (): string => randomUUID() };
    record = new RecordNotificationTriggerUseCase(
      repository,
      new JobFactory(clock, identifiers),
      clock,
      identifiers,
    );
    deliver = new DeliverPendingNotificationUseCase(
      repository,
      clock,
      identifiers,
    );
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await application.close();
    await prisma.$disconnect();
    await sql.end();
    await database.stop();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  beforeEach(async (): Promise<void> => {
    owner = await signIn();
    other = await signIn();
  });

  async function signIn(): Promise<Owner> {
    const id = randomUUID();
    await sql.query(
      'INSERT INTO user_profiles (id, updated_at) VALUES ($1, now())',
      [id],
    );
    const { token } = await sessions.issue(id);
    secrets.add(id).add(token);
    return { id, token };
  }

  async function call(
    actor: Owner | null,
    method: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT',
    path: string,
    payload?: object,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Answer> {
    const response = await application.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        ...(actor === null
          ? {}
          : { cookie: `__Host-seshat_session=${actor.token}` }),
        ...headers,
      },
      ...(payload === undefined ? {} : { payload }),
    });
    return { statusCode: response.statusCode, body: response.body };
  }

  async function create(
    actor: Owner,
    path: string,
    payload: object,
  ): Promise<Created> {
    const answer = await call(actor, 'POST', path, payload, {
      'idempotency-key': randomUUID(),
    });
    expect(answer.statusCode, answer.body).toBe(201);
    const created = JSON.parse(answer.body) as Created;
    secrets.add(created.id);
    return created;
  }

  function createAccount(actor: Owner): Promise<Created> {
    secrets.add('Conta sigilosa').add('7391.55');
    return create(actor, '/accounts', {
      ...brl,
      color: null,
      description: null,
      icon: null,
      initialBalance: '7391.55',
      institution: null,
      name: 'Conta sigilosa',
      typeKey: 'checking-account',
    });
  }

  /** One owned record of each kind a notification can lead to. */
  async function createSources(actor: Owner): Promise<Sources> {
    secrets.add('Descrição sigilosa');
    const dueOn = daysFromToday(3);
    const obligation = {
      ...brl,
      amount: '7391.55',
      description: 'Descrição sigilosa',
      kind: 'expense',
      mandatory: true,
    };
    const account = await createAccount(actor);
    const goal = await create(actor, '/goals', {
      ...brl,
      deadline: daysFromToday(3),
      links: [],
      mode: 'free',
      name: 'Descrição sigilosa',
      target: '7391.55',
    });
    const event = await create(actor, '/forecast-events', {
      ...obligation,
      dueOn,
    });
    const rule = await create(actor, '/recurrences', {
      ...obligation,
      frequency: 'monthly',
      startOn: dueOn,
    });
    const card = await create(actor, '/credit-cards', {
      ...brl,
      brand: 'Elo',
      closingDay: 28,
      dueDay: 7,
      limit: '7391.55',
      name: 'Descrição sigilosa',
      paymentAccountId: account.id,
    });
    const purchase = await create(actor, `/credit-cards/${card.id}/purchases`, {
      ...brl,
      amount: '15.00',
      description: 'Descrição sigilosa',
      occurredAt: new Date().toISOString(),
    });
    const { cycleClosesOn } = purchase as Created & { cycleClosesOn: string };
    return {
      account: { accountId: account.id, kind: 'account' },
      goal: { goalId: goal.id, kind: 'goal' },
      event: { eventId: event.id, kind: 'forecast_event' },
      recurrence: {
        kind: 'recurrence_occurrence',
        ruleId: rule.id,
        scheduledOn: CivilDate.parse(dueOn),
      },
      invoice: {
        cardId: card.id,
        closesOn: CivilDate.parse(cycleClosesOn),
        kind: 'card_invoice',
      },
    };
  }

  function triggerOf(source: Source): Trigger {
    switch (source.kind) {
      case 'account':
        return 'balance_negative';
      case 'goal':
        return 'goal_deadline_soon';
      case 'card_invoice':
        return 'invoice_closing_soon';
      case 'forecast_event':
      case 'recurrence_occurrence':
        return 'obligation_due_soon';
      case 'security_event':
        return 'password_changed';
    }
  }

  function trigger(
    actor: Owner,
    source: Source,
    on = daysFromToday(0),
  ): ReturnType<RecordNotificationTriggerUseCase['execute']> {
    return record.execute({
      ownerId: actor.id,
      referenceDate: CivilDate.parse(on),
      source,
      trigger: triggerOf(source),
    });
  }

  /** Records and delivers one trigger; returns the notification id. */
  async function notify(
    actor: Owner,
    source: Source,
    on?: string,
  ): Promise<string> {
    const { markId } = await trigger(actor, source, on);
    expect(await deliver.execute(markId)).toBe('delivered');
    const stored = await sql.query<{ id: string }>(
      'SELECT id FROM notifications WHERE mark_id = $1',
      [markId],
    );
    const id = stored.rows[0]?.id;
    if (id === undefined) throw new Error('The notification was not stored.');
    secrets.add(id).add(markId);
    return id;
  }

  async function list(actor: Owner, query = ''): Promise<readonly Item[]> {
    const answer = await call(actor, 'GET', `/notifications${query}`);
    expect(answer.statusCode).toBe(200);
    return (JSON.parse(answer.body) as { items: Item[] }).items;
  }

  async function unread(actor: Owner): Promise<unknown> {
    const answer = await call(actor, 'GET', '/notifications/unread-count');
    expect(answer.statusCode).toBe(200);
    return JSON.parse(answer.body);
  }

  function target(actor: Owner, id: string): Promise<Answer> {
    return call(actor, 'GET', `/notifications/${id}/target`);
  }

  async function expectAvailable(id: string, expected: object): Promise<void> {
    const answer = await target(owner, id);
    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({
      status: 'available',
      target: expected,
    });
  }

  /** The whole body is compared: any hint about the record would show. */
  async function expectUnavailable(id: string): Promise<void> {
    expect(await target(owner, id)).toEqual({
      statusCode: 200,
      body: unavailable,
    });
  }

  function putPreferences(
    actor: Owner,
    types: object,
    ifMatch?: string,
  ): Promise<Answer> {
    return call(
      actor,
      'PUT',
      '/notification-preferences',
      { types },
      ifMatch === undefined ? {} : { 'if-match': ifMatch },
    );
  }

  async function preferences(actor: Owner): Promise<unknown> {
    return JSON.parse(
      (await call(actor, 'GET', '/notification-preferences')).body,
    );
  }

  async function preferenceChanges(actor: Owner): Promise<readonly object[]> {
    const result = await sql.query<{ type: string; enabled: boolean }>(
      `SELECT type, enabled FROM notification_preference_changes
       WHERE owner_id = $1 ORDER BY changed_at`,
      [actor.id],
    );
    return result.rows;
  }

  /**
   * Every row of every table except the notification itself and the session,
   * whose last activity moves on each request.
   */
  async function everythingElse(): Promise<ReadonlyMap<string, string>> {
    const tables = await sql.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
         AND table_name NOT IN ('notifications', 'user_sessions')
       ORDER BY table_name`,
    );
    const contents = new Map<string, string>();
    for (const { name } of tables.rows) {
      const rows = await sql.query<{ row: string }>(
        `SELECT to_jsonb(t)::text AS row FROM "${name}" t ORDER BY 1`,
      );
      contents.set(name, rows.rows.map(({ row }) => row).join('\n'));
    }
    return contents;
  }

  it('Gherkin 1: opens the authorized record and marks its notification as read', async () => {
    const { accountId } = (await createSources(owner)).account;
    const id = await notify(owner, { accountId, kind: 'account' });
    expect(await list(owner)).toMatchObject([{ id, readAt: null }]);
    expect(await unread(owner)).toEqual({ unread: 1 });

    await expectAvailable(id, { accountId, kind: 'account' });
    const record = await call(owner, 'GET', `/accounts/${accountId}`);
    expect(record.statusCode).toBe(200);
    // Opening is not reading.
    expect(await unread(owner)).toEqual({ unread: 1 });

    const read = await call(owner, 'POST', `/notifications/${id}/read`);
    expect(read.statusCode).toBe(200);
    expect(await unread(owner)).toEqual({ unread: 0 });
    expect(await list(owner, '?unread=true')).toEqual([]);
    const [stored] = await list(owner);
    expect(stored?.readAt).toEqual(expect.any(String));
    // It still opens after being read.
    await expectAvailable(id, { accountId, kind: 'account' });
  });

  it('INV-036: keeps the list, count, reading and target of each owner apart', async () => {
    const own = await notify(owner, (await createSources(owner)).account);
    const otherSources = await createSources(other);
    const foreign = await notify(other, otherSources.account);
    await notify(other, otherSources.goal);

    expect((await list(owner)).map(({ id }) => id)).toEqual([own]);
    expect(await unread(owner)).toEqual({ unread: 1 });
    expect(await list(other)).toHaveLength(2);
    expect(await unread(other)).toEqual({ unread: 2 });

    const correlation = { 'x-correlation-id': randomUUID() };
    for (const [method, action] of [
      ['GET', 'target'],
      ['POST', 'read'],
    ] as const) {
      const refused = await call(
        owner,
        method,
        `/notifications/${foreign}/${action}`,
        undefined,
        correlation,
      );
      const missing = await call(
        owner,
        method,
        `/notifications/${randomUUID()}/${action}`,
        undefined,
        correlation,
      );
      expect(refused.statusCode).toBe(404);
      // A foreign notification and one that never existed look the same.
      expect(refused).toEqual(missing);
    }
    expect(await unread(other)).toEqual({ unread: 2 });
    expect((await list(other)).every((item) => item.readAt === null)).toBe(
      true,
    );
  });

  it('Gherkin 2: authorizes each kind of record again when it is opened', async () => {
    const sources = await createSources(owner);
    const account = await notify(owner, sources.account);
    const goal = await notify(owner, sources.goal);
    const event = await notify(owner, sources.event);
    const recurrence = await notify(owner, sources.recurrence);
    const invoice = await notify(owner, sources.invoice);
    const { accountId } = sources.account;
    const { goalId } = sources.goal;
    const { eventId } = sources.event;
    const { ruleId } = sources.recurrence;

    await expectAvailable(account, { accountId, kind: 'account' });
    await expectAvailable(goal, { goalId, kind: 'goal' });
    await expectAvailable(event, {
      eventId,
      kind: 'forecast_event',
      occurrenceId: `e.${eventId}`,
    });
    await expectAvailable(recurrence, {
      kind: 'recurrence_occurrence',
      occurrenceId: expect.any(String) as string,
      ruleId,
      scheduledOn: sources.recurrence.scheduledOn.toString(),
    });
    await expectAvailable(invoice, {
      cardId: sources.invoice.cardId,
      closesOn: sources.invoice.closesOn.toString(),
      kind: 'card_invoice',
    });

    // To the trash and back, through the API.
    const moveAccount = (action: string): Promise<Answer> =>
      call(owner, 'PATCH', `/accounts/${accountId}/lifecycle`, { action });
    const move = (
      path: string,
      action: string,
      version: number,
    ): Promise<Answer> =>
      call(
        owner,
        'POST',
        `${path}/lifecycle`,
        { action },
        { 'if-match': `"${String(version)}"` },
      );
    expect((await moveAccount('move-to-trash')).statusCode).toBe(200);
    for (const path of [
      `/forecast-events/${eventId}`,
      `/recurrences/${ruleId}`,
    ])
      expect((await move(path, 'trash', 1)).statusCode).toBe(200);
    for (const id of [account, event, recurrence]) await expectUnavailable(id);

    expect((await moveAccount('restore-from-trash')).statusCode).toBe(200);
    await expectAvailable(account, { accountId, kind: 'account' });
    expect(
      (await move(`/forecast-events/${eventId}`, 'restore-from-trash', 2))
        .statusCode,
    ).toBe(200);
    await expectAvailable(event, {
      eventId,
      kind: 'forecast_event',
      occurrenceId: `e.${eventId}`,
    });

    // The API eliminates none of these records yet (US-101): the row goes away.
    await sql.query('DELETE FROM goals WHERE id = $1', [goalId]);
    await expectUnavailable(goal);

    // The notifications stay, and still do not say what they were about.
    const page = await call(owner, 'GET', '/notifications');
    expect((JSON.parse(page.body) as { items: Item[] }).items).toHaveLength(5);
    for (const id of [accountId, goalId, eventId, ruleId])
      expect(page.body).not.toContain(id);
  });

  it('Gherkin 2: gives the same answer for every record the user cannot access', async () => {
    const foreign = await createSources(other);
    for (const source of Object.values(foreign) as Source[])
      await expectUnavailable(await notify(owner, source));
    // An existing card of the user, in a cycle without an invoice.
    const own = await createSources(owner);
    await expectUnavailable(
      await notify(owner, {
        ...own.invoice,
        closesOn: CivilDate.parse('2020-01-28'),
      }),
    );
    // The same records open for the user who owns them.
    const opened = await target(other, await notify(other, foreign.account));
    expect(opened.body).toContain('"available"');
  });

  it('marks as read once and leaves every financial record and audit event unchanged', async () => {
    const sources = await createSources(owner);
    const id = await notify(owner, sources.account);
    const untouched = await notify(owner, sources.goal);
    const before = await everythingElse();
    // Otherwise the comparison would prove nothing.
    for (const table of [
      'accounts',
      'card_invoices',
      'financial_audit_events',
      'forecast_events',
      'goals',
      'recurrence_rules',
    ])
      expect(before.get(table), table).toContain(owner.id);

    const path = `/notifications/${id}/read`;
    const together = await Promise.all(
      Array.from({ length: 5 }, () => call(owner, 'POST', path)),
    );
    const again = await call(owner, 'POST', path);
    for (const answer of together) expect(answer).toEqual(again);
    expect(again.statusCode).toBe(200);
    expect((JSON.parse(again.body) as Item).readAt).not.toBeNull();
    await target(owner, id);

    expect(await unread(owner)).toEqual({ unread: 1 });
    expect(await list(owner, '?unread=true')).toMatchObject([
      { id: untouched, readAt: null },
    ]);
    expect(await everythingElse()).toEqual(before);
  });

  it('Gherkin 3: a type switched off creates nothing, then or after switching it on', async () => {
    const sources = await createSources(owner);
    const existing = await notify(owner, sources.account);
    const off = await putPreferences(
      owner,
      { ...allTypes, goal: false, negative_balance: false },
      '"1"',
    );
    expect(off.statusCode).toBe(200);

    // One date for both calls, so midnight between them changes nothing.
    const today = daysFromToday(0);
    const silenced = await trigger(owner, sources.goal, today);
    expect(silenced.state).toBe('suppressed');
    expect(await deliver.execute(silenced.markId)).toBe('suppressed');
    // A type still on, and another user, are not affected.
    const obligation = await notify(owner, sources.event);
    const { goal: foreignGoal } = await createSources(other);
    await notify(other, foreignGoal);
    const ids = async (): Promise<readonly string[]> =>
      (await list(owner)).map(({ id }) => id).sort();
    // The notification created before stays.
    expect(await ids()).toEqual([existing, obligation].sort());

    const on = await putPreferences(owner, allTypes, '"2"');
    expect(on.statusCode).toBe(200);
    expect(await trigger(owner, sources.goal, today)).toMatchObject({
      created: false,
      state: 'suppressed',
    });
    expect(await deliver.execute(silenced.markId)).toBe('suppressed');
    expect(await ids()).toEqual([existing, obligation].sort());
    const jobs = await sql.query(
      `SELECT 1 FROM background_jobs WHERE payload->>'markId' = $1`,
      [silenced.markId],
    );
    expect(jobs.rowCount).toBe(0);

    // Only the next event notifies.
    const next = await notify(owner, sources.goal, daysFromToday(1));
    expect(await ids()).toEqual([existing, next, obligation].sort());
  });

  /** The recovery of the API, with a synthetic identity provider. */
  function recoverPassword(actor: Owner, error: object | null): Promise<void> {
    const user = { email: 'synthetic@example.test', id: actor.id };
    return new CompletePasswordRecoveryUseCase(
      new SupabasePasswordRecoveryCompletionGateway(() => ({
        auth: {
          updateUser: () => Promise.resolve({ error }),
          verifyOtp: () => Promise.resolve({ data: { user }, error: null }),
        },
      })),
      sessions,
      {
        runExclusive: (_email, action) =>
          action({
            clear: () => Promise.resolve(),
            isLocked: () => Promise.resolve(false),
            recordFailure: () => Promise.resolve(),
          }),
      },
      { isCompromised: () => Promise.resolve(false) },
    ).execute('synthetic-proof', 'synthetic-password');
  }

  it('US-087: notifies the access changes with every type off, and leads to the security page', async () => {
    const off = {
      card_invoice: false,
      goal: false,
      negative_balance: false,
      obligation: false,
    };
    expect((await putPreferences(owner, off, '"1"')).statusCode).toBe(200);
    /** What the worker does with the queued marks. */
    const deliverPending = async (): Promise<readonly string[]> => {
      const { rows } = await sql.query<{ id: string; trigger: string }>(
        `SELECT id, trigger FROM notification_marks
         WHERE owner_id = $1 AND state = 'pending'`,
        [owner.id],
      );
      for (const { id } of rows)
        expect(await deliver.execute(id)).toBe('delivered');
      return rows.map(({ trigger: code }) => code);
    };

    // A refused password closes the sessions, but changed nothing to notify.
    await expect(
      recoverPassword(owner, { code: 'weak_password' }),
    ).rejects.toBeInstanceOf(PasswordRejectedError);
    expect(await deliverPending()).toEqual([]);
    await recoverPassword(owner, null);
    expect(await deliverPending()).toEqual(['password_changed']);

    const signInAgain = async (): Promise<Owner> => {
      const { token } = await sessions.issue(owner.id);
      secrets.add(token);
      return { id: owner.id, token };
    };
    const closing = await signInAgain();
    const closed = await call(closing, 'DELETE', '/auth/sessions/all');
    expect(closed.statusCode).toBe(204);
    expect((await call(closing, 'GET', '/notifications')).statusCode).toBe(401);
    expect(await deliverPending()).toEqual(['all_sessions_revoked']);

    const reader = await signInAgain();
    const items = await list(reader);
    expect(items.map(({ trigger: code, type }) => [code, type]).sort()).toEqual(
      [
        ['all_sessions_revoked', 'security'],
        ['password_changed', 'security'],
      ],
    );
    for (const { id } of items) {
      expect(await target(reader, id)).toEqual({
        body: '{"status":"available","target":{"kind":"security"}}',
        statusCode: 200,
      });
      expect((await target(other, id)).statusCode).toBe(404);
    }
  });

  it('refuses a preference change without the current version, or of security', async () => {
    const initial = { security: true, types: allTypes, version: 1 };
    const types = { ...allTypes, goal: false };
    expect(await preferences(owner)).toEqual(initial);

    expect((await putPreferences(owner, types)).statusCode).toBe(428);
    expect((await putPreferences(owner, types, '"2"')).statusCode).toBe(409);
    for (const payload of [
      { types: { ...types, security: false } },
      { security: false, types },
    ])
      expect(
        (
          await call(owner, 'PUT', '/notification-preferences', payload, {
            'if-match': '"1"',
          })
        ).statusCode,
      ).toBe(400);
    expect(await preferences(owner)).toEqual(initial);
    expect(await preferenceChanges(owner)).toEqual([]);

    expect((await putPreferences(owner, types, '"1"')).statusCode).toBe(200);
    // The same version again is now stale, and it changes nothing.
    const stale = await putPreferences(
      owner,
      { ...types, obligation: false },
      '"1"',
    );
    expect(stale.statusCode).toBe(409);
    expect(await preferences(owner)).toEqual({
      security: true,
      types,
      version: 2,
    });
    expect(await preferenceChanges(owner)).toEqual([
      { type: 'goal', enabled: false },
    ]);
    expect(await preferences(other)).toEqual(initial);
  });

  it('refuses every route without a session and changes nothing', async () => {
    const id = await notify(owner, (await createSources(owner)).account);
    const ended: Owner = { id: owner.id, token: 'A'.repeat(43) };
    for (const actor of [null, ended]) {
      const answers = [
        await call(actor, 'GET', '/notifications'),
        await call(actor, 'GET', '/notifications/unread-count'),
        await call(actor, 'GET', `/notifications/${id}/target`),
        await call(actor, 'POST', `/notifications/${id}/read`),
        await call(actor, 'GET', '/notification-preferences'),
        await call(actor, 'PUT', '/notification-preferences', {
          types: { ...allTypes, goal: false },
        }),
      ];
      for (const answer of answers) {
        expect(answer.statusCode).toBe(401);
        expect(answer.body).not.toContain(id);
      }
    }
    expect(await unread(owner)).toEqual({ unread: 1 });
    expect(await preferences(owner)).toMatchObject({ version: 1 });
  });

  it('INV-042: logs neither identifiers nor content, on success or refusal', async () => {
    const correlationId = randomUUID();
    const correlated = { 'x-correlation-id': correlationId };
    const sources = await createSources(owner);
    const id = await notify(owner, sources.account);
    const paths = [
      ['GET', '/notifications', 200],
      ['GET', `/notifications/${id}/target`, 200],
      ['POST', `/notifications/${id}/read`, 200],
      ['GET', `/notifications/${randomUUID()}/target`, 404],
      ['GET', '/notifications?cursor=sigiloso', 400],
    ] as const;
    for (const [method, path, statusCode] of paths)
      expect(
        await call(owner, method, path, undefined, correlated),
      ).toMatchObject({ statusCode });

    // Every request of this file went through the captured logger.
    const logs = JSON.stringify(logEntries);
    expect(logs.split(correlationId).length - 1).toBeGreaterThanOrEqual(
      paths.length,
    );
    expect(secrets.size).toBeGreaterThan(10);
    for (const secret of [...secrets, 'sigilos', 'balance_negative'])
      expect(logs.includes(secret), secret).toBe(false);
  });
});
