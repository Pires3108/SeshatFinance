import { randomUUID } from 'node:crypto';

import {
  CloseCardInvoiceUseCase,
  CreateForecastEventUseCase,
  CreateGoalUseCase,
  CreateRecurrenceRuleUseCase,
  DeclareInvoiceSettlementUseCase,
  DeliverPendingNotificationUseCase,
  DiscardForecastOccurrenceUseCase,
  ForecastCalendar,
  ForecastOccurrenceLocator,
  GetOwnedAccountBalanceUseCase,
  GoalCalendar,
  GoalProgressReader,
  InvoiceDueStateResolver,
  ListOverdueForecastOccurrencesUseCase,
  notificationDeliveryJob,
  OwnedGoalAccountDirectory,
  RescheduleForecastOccurrenceUseCase,
  UpdateGoalUseCase,
  type GoalDetailsInput,
} from '@seshat/application';
import {
  createPrismaClient,
  PrismaAccountRepository,
  PrismaCardInvoiceRepository,
  PrismaCategoryRepository,
  PrismaCostCenterRepository,
  PrismaCounterpartyRepository,
  PrismaCreditCardRepository,
  PrismaForecastEventRepository,
  PrismaForecastOccurrenceResolutionRepository,
  PrismaGoalRepository,
  PrismaInvoiceSettlementRepository,
  PrismaJobQueue,
  PrismaNotificationRepository,
  PrismaRecurrenceRuleRepository,
  PrismaTransactionRepository,
  PrismaUserProfileRepository,
} from '@seshat/database';
import {
  startPostgresTestDatabase,
  type PostgresTestDatabase,
} from '@seshat/test-support';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { WorkerJobRunner } from '../src/job-runner.js';
import { JobHandlerRegistry } from '../src/jobs/job-handler-registry.js';
import { JobWorker } from '../src/jobs/job-worker.js';
import { deliverNotificationHandler } from '../src/notifications/deliver-notification-handler.js';
import {
  checkNotificationTriggers,
  createNotificationTriggers,
  type NotificationTriggerEvent,
} from '../src/notifications/notification-triggers.js';
import { applyMigrations } from './support/apply-all-migrations.js';

const migration = '20261224100000_notification_triggers';
/** Noon in São Paulo. The records are registered on the 9th. */
const registration = new Date('2026-06-09T15:00:00.000Z');
const start = new Date('2026-06-10T15:00:00.000Z');

type Holder = Readonly<{
  ownerId: string;
  /** Balance of -1,00. */
  negativeId: string;
  /** Balance of 1000,00; pays the card. */
  payingId: string;
  cardId: string;
  goalId: string;
  /** Monthly obligation on day 12, since March: before its registration. */
  ruleId: string;
  /** Obligation due on the 9th. */
  eventId: string;
}>;

/** From the hourly check to the notice, with the wiring of the worker. */
describe('notification triggers through the worker (US-087, ADR-068)', () => {
  let database: PostgresTestDatabase | undefined;
  let client: ReturnType<typeof createPrismaClient>;
  let legacy: Holder;
  let now = start;
  const clock = { now: (): Date => now };
  const identifiers = { generate: (): string => randomUUID() };
  const logged: unknown[] = [];

  beforeAll(async (): Promise<void> => {
    database = await startPostgresTestDatabase();
    client = createPrismaClient(database.connectionString);
    await applyMigrations(client, (name) => name < migration);
    legacy = await createHolder();
    await applyMigrations(client, (name) => name === migration);
  }, 240_000);

  afterAll(async (): Promise<void> => {
    await client.$disconnect();
    await database?.stop();
  });

  beforeEach((): void => {
    now = start;
    logged.length = 0;
  });

  async function createHolder(): Promise<Holder> {
    now = registration;
    const ownerId = randomUUID();
    const negativeId = randomUUID();
    const payingId = randomUUID();
    const cardId = randomUUID();
    await client.$executeRaw`
      INSERT INTO user_profiles (id, updated_at)
      VALUES (${ownerId}::uuid, ${now})`;
    for (const [id, balance] of [
      [negativeId, '-100'],
      [payingId, '100000'],
    ] as const)
      await client.$executeRaw`
        INSERT INTO accounts (
          id, owner_id, name, type_key, initial_balance_minor_units,
          currency_code, currency_minor_unit_scale, created_at, updated_at
        ) VALUES (
          ${id}::uuid, ${ownerId}::uuid, 'Conta fictícia', 'checking-account',
          ${balance}::numeric, 'BRL', 2, ${now}, ${now}
        )`;
    await client.$executeRaw`
      INSERT INTO credit_cards (
        id, owner_id, payment_account_id, name, brand, limit_minor_units,
        currency_code, currency_minor_unit_scale, closing_day, due_day,
        created_at
      ) VALUES (
        ${cardId}::uuid, ${ownerId}::uuid, ${payingId}::uuid, 'Cartão fictício',
        'visa', 500000, 'BRL', 2, 12, 20, ${now}
      )`;
    // One closes on the 12th and is due on the 20th; the other is already
    // closed and due on the 13th, with 50,00 to pay.
    for (const [closesOn, dueOn, status] of [
      ['2026-06-12', '2026-06-20', 'open'],
      ['2026-05-28', '2026-06-13', 'closed'],
    ] as const) {
      const closed = status === 'closed';
      await client.$executeRaw`
        INSERT INTO card_invoices (
          id, owner_id, card_id, closes_on, first_purchase_date,
          last_purchase_date, scheduled_due_on, due_on, closing_boundary,
          configuration_pending, holiday_dataset_version, time_zone,
          currency_code, currency_minor_unit_scale, status, closed_at,
          closed_total_minor_units, created_at
        ) VALUES (
          ${randomUUID()}::uuid, ${ownerId}::uuid, ${cardId}::uuid,
          ${closesOn}::date, ${closesOn}::date - 20, ${closesOn}::date - 1,
          ${dueOn}::date, ${dueOn}::date, 'next-cycle', false, 'synthetic',
          'America/Sao_Paulo', 'BRL', 2, ${status},
          ${closed ? now : null}::timestamptz,
          ${closed ? '5000' : null}::numeric, ${now}
        )`;
      await client.$executeRaw`
        INSERT INTO card_purchases (
          id, owner_id, card_id, amount_minor_units, currency_code,
          currency_minor_unit_scale, description, occurred_at,
          cycle_closes_on, created_at
        ) VALUES (
          ${randomUUID()}::uuid, ${ownerId}::uuid, ${cardId}::uuid, 5000,
          'BRL', 2, 'Compra fictícia', ${closesOn}::date - 5,
          ${closesOn}::date, ${now}
        )`;
    }
    const goalId = await createGoal(ownerId, '2026-06-13');
    const ruleId = await createRule(ownerId, {});
    // Optional items never notify, due soon or overdue.
    await createRule(ownerId, { frequency: 'daily', mandatory: false });
    const eventId = await createEvent(ownerId, '2026-06-09');
    now = start;
    return { cardId, eventId, goalId, negativeId, ownerId, payingId, ruleId };
  }

  async function createRule(
    ownerId: string,
    changes: Readonly<{ frequency?: 'daily'; mandatory?: false }>,
  ): Promise<string> {
    const { rule } = await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar(),
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      amount: '90.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Obrigação fictícia',
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2026-03-12',
      ...changes,
    });
    return rule.id;
  }

  async function createEvent(ownerId: string, dueOn: string): Promise<string> {
    const { event } = await new CreateForecastEventUseCase(
      events(),
      references(),
      calendar(),
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      amount: '10.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Evento fictício',
      dueOn,
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
    });
    return event.id;
  }

  const goalDetails = (deadline: string): GoalDetailsInput => ({
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    deadline,
    links: [],
    mode: 'free',
    name: 'Meta fictícia',
    target: '1000.00',
  });

  async function createGoal(
    ownerId: string,
    deadline: string,
  ): Promise<string> {
    const { goals, days, directory, reader } = goalKit();
    const { goal } = await new CreateGoalUseCase(
      goals,
      directory,
      reader,
      days,
      identifiers,
    ).execute({
      ...goalDetails(deadline),
      actorId: ownerId,
      idempotencyKey: randomUUID(),
    });
    return goal.id;
  }

  async function moveGoal(holder: Holder, deadline: string): Promise<void> {
    const { goals, days, directory, reader } = goalKit();
    await new UpdateGoalUseCase(
      goals,
      directory,
      reader,
      days,
      identifiers,
    ).execute({
      ...goalDetails(deadline),
      actorId: holder.ownerId,
      expectedVersion: 1,
      goalId: holder.goalId,
    });
  }

  function goalKit(): Readonly<{
    goals: PrismaGoalRepository;
    days: GoalCalendar;
    directory: OwnedGoalAccountDirectory;
    reader: GoalProgressReader;
  }> {
    const goals = new PrismaGoalRepository(client);
    const accounts = new PrismaAccountRepository(client);
    const days = new GoalCalendar(
      new PrismaUserProfileRepository(client),
      clock,
    );
    const directory = new OwnedGoalAccountDirectory(
      { execute: (id, actorId) => accounts.findByIdForOwner(id, actorId) },
      new GetOwnedAccountBalanceUseCase(
        accounts,
        new PrismaTransactionRepository(client),
      ),
    );
    const reader = new GoalProgressReader(
      goals,
      directory,
      { execute: () => Promise.resolve([]) },
      days,
    );
    return { days, directory, goals, reader };
  }

  const rules = (): PrismaRecurrenceRuleRepository =>
    new PrismaRecurrenceRuleRepository(client);
  const events = (): PrismaForecastEventRepository =>
    new PrismaForecastEventRepository(client);
  const resolutions = (): PrismaForecastOccurrenceResolutionRepository =>
    new PrismaForecastOccurrenceResolutionRepository(client);
  const calendar = (): ForecastCalendar =>
    new ForecastCalendar(new PrismaUserProfileRepository(client), clock);
  const references = (): ConstructorParameters<
    typeof CreateRecurrenceRuleUseCase
  >[1] => ({
    accounts: new PrismaAccountRepository(client),
    categories: new PrismaCategoryRepository(client),
    costCenters: new PrismaCostCenterRepository(client),
    counterparties: new PrismaCounterpartyRepository(client),
  });

  async function reschedule(
    holder: Holder,
    date: string,
    on: string,
  ): Promise<void> {
    await new RescheduleForecastOccurrenceUseCase(
      new ForecastOccurrenceLocator(rules(), events()),
      resolutions(),
      calendar(),
      clock,
      identifiers,
    ).execute({
      actorId: holder.ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: `r.${holder.ruleId}.1.${date}`,
      on,
    });
  }

  async function discard(holder: Holder, date: string): Promise<void> {
    await new DiscardForecastOccurrenceUseCase(
      new ForecastOccurrenceLocator(rules(), events()),
      resolutions(),
      clock,
      identifiers,
    ).execute({
      actorId: holder.ownerId,
      idempotencyKey: randomUUID(),
      occurrenceId: `r.${holder.ruleId}.1.${date}`,
    });
  }

  async function check(): Promise<NotificationTriggerEvent | undefined> {
    let event: NotificationTriggerEvent | undefined;
    await checkNotificationTriggers(
      createNotificationTriggers(client, clock, identifiers),
      (reported): void => {
        event = reported;
        logged.push(reported);
      },
    );
    return event;
  }

  /** Runs every job that is waiting, as the worker process does. */
  async function deliver(): Promise<void> {
    const worker = new JobWorker(
      new PrismaJobQueue(client),
      new JobHandlerRegistry().register(
        notificationDeliveryJob,
        deliverNotificationHandler(
          new DeliverPendingNotificationUseCase(
            new PrismaNotificationRepository(client),
            clock,
            identifiers,
          ),
        ),
      ),
      { now: (): Date => new Date() },
      identifiers,
      new WorkerJobRunner((entry): void => {
        logged.push(entry);
      }),
      (event): void => {
        logged.push(event);
      },
      (): void => {
        throw new Error('The handler was expected to settle.');
      },
    );
    while (await worker.runOnce());
  }

  /** `trigger source date state`, with ` ended` when the condition ended. */
  async function marksOf(ownerId: string): Promise<readonly string[]> {
    const rows = await client.notificationMark.findMany({ where: { ownerId } });
    return rows
      .map((row) =>
        [
          row.trigger,
          row.sourceId,
          row.referenceDate.toISOString().slice(0, 10),
          row.state,
          ...(row.conditionEndedAt === null ? [] : ['ended']),
        ].join(' '),
      )
      .sort();
  }

  const noticesOf = (ownerId: string): Promise<number> =>
    client.notification.count({ where: { ownerId } });

  const initial = (holder: Holder, state: string): readonly string[] =>
    [
      `balance_negative ${holder.negativeId} 2026-06-10 ${state}`,
      `goal_deadline_soon ${holder.goalId} 2026-06-13 ${state}`,
      `invoice_closing_soon ${holder.cardId}.2026-06-12 2026-06-12 ${state}`,
      `invoice_due_soon ${holder.cardId}.2026-05-28 2026-06-13 ${state}`,
      `obligation_due_soon ${holder.ruleId}.2026-06-12 2026-06-12 ${state}`,
      `obligation_overdue ${holder.eventId} 2026-06-09 ${state}`,
    ].sort();

  /** A digest of every table that is not of the notices or of the queue. */
  async function otherTables(): Promise<readonly unknown[]> {
    const tables = await client.$queryRaw<{ name: string }[]>`
      SELECT tablename::text AS name FROM pg_tables
      WHERE schemaname = 'public'
        AND tablename NOT LIKE 'notification%'
        AND tablename <> 'background_jobs'
      ORDER BY 1`;
    const digests: unknown[] = [];
    for (const { name } of tables)
      digests.push([
        name,
        await client.$queryRawUnsafe(
          `SELECT count(*)::text, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) FROM "${name}" t`,
        ),
      ]);
    return digests;
  }

  // First: nobody but the legacy holder exists yet.
  it('launches in silence for who already existed, even when it fails midway', async () => {
    const { ownerId } = legacy;
    const pending = (): Promise<number> =>
      client.notificationLaunchOwner.count({ where: { ownerId } });
    expect(await pending()).toBe(1);

    await client.$executeRaw`ALTER TABLE goals RENAME TO goals_away`;
    try {
      await expect(check()).resolves.toMatchObject({
        failures: { goal: 1 },
        recorded: 5,
      });
      expect(await pending()).toBe(1);
      await check();
      expect(await pending()).toBe(1);
    } finally {
      await client.$executeRaw`ALTER TABLE goals_away RENAME TO goals`;
    }
    await expect(check()).resolves.toMatchObject({ failures: {}, recorded: 1 });
    expect(await marksOf(ownerId)).toEqual(initial(legacy, 'suppressed'));
    expect(await pending()).toBe(0);
    await check();
    await deliver();
    expect(await noticesOf(ownerId)).toBe(0);
    expect(await client.backgroundJob.count()).toBe(0);

    // What starts after the launch notifies.
    const goalId = await createGoal(ownerId, '2026-06-11');
    await check();
    await deliver();
    expect(await marksOf(ownerId)).toContain(
      `goal_deadline_soon ${goalId} 2026-06-11 delivered`,
    );
    expect(await noticesOf(ownerId)).toBe(1);
  });

  it('delivers one notice per trigger, repeated or simultaneous, and writes nothing else', async () => {
    const holder = await createHolder();
    const before = await otherTables();
    expect(before.length).toBeGreaterThan(40);
    await Promise.all([check(), check()]);
    expect(await marksOf(holder.ownerId)).toEqual(initial(holder, 'pending'));
    await deliver();
    await expect(check()).resolves.toBeUndefined();
    await deliver();
    expect(await marksOf(holder.ownerId)).toEqual(initial(holder, 'delivered'));
    expect(await noticesOf(holder.ownerId)).toBe(6);
    expect(await otherTables()).toEqual(before);

    const output = JSON.stringify(logged);
    expect(output).toContain('notification_triggers');
    for (const identifier of Object.values(holder))
      expect(output).not.toContain(identifier);
  });

  it('keeps the holders apart, and a type that is off without notice', async () => {
    const [first, second] = [await createHolder(), await createHolder()];
    await client.notificationPreferences.create({
      data: {
        cardInvoice: true,
        goal: false,
        negativeBalance: true,
        obligation: true,
        ownerId: second.ownerId,
        updatedAt: now,
        version: 2,
      },
    });
    await check();
    await deliver();
    expect(await noticesOf(first.ownerId)).toBe(6);
    expect(await noticesOf(second.ownerId)).toBe(5);
    expect(await marksOf(second.ownerId)).toContain(
      `goal_deadline_soon ${second.goalId} 2026-06-13 suppressed`,
    );
    await setBalance(first.negativeId, 0);
    await check();
    expect(await marksOf(first.ownerId)).toContain(
      `balance_negative ${first.negativeId} 2026-06-10 delivered ended`,
    );
    expect(await marksOf(second.ownerId)).toContain(
      `balance_negative ${second.negativeId} 2026-06-10 delivered`,
    );
  });

  async function setBalance(id: string, minorUnits: number): Promise<void> {
    await client.$executeRaw`
      UPDATE accounts SET initial_balance_minor_units = ${minorUnits}
      WHERE id = ${id}::uuid`;
  }

  it('ends each mark when its condition ends, and allows the new date', async () => {
    const holder = await createHolder();
    const { cardId, eventId, goalId, negativeId, ownerId, ruleId } = holder;
    await check();
    await deliver();

    await setBalance(negativeId, 0);
    const cards = new PrismaCreditCardRepository(client);
    await new CloseCardInvoiceUseCase(
      cards,
      new PrismaCardInvoiceRepository(client),
      clock,
      identifiers,
      new InvoiceDueStateResolver(
        new PrismaUserProfileRepository(client),
        clock,
      ),
    ).execute({ actorId: ownerId, cardId, closesOn: '2026-06-12' });
    const settle = (amount: string): Promise<unknown> =>
      new DeclareInvoiceSettlementUseCase(
        cards,
        new PrismaAccountRepository(client),
        new PrismaInvoiceSettlementRepository(client),
        clock,
        identifiers,
      ).execute({
        accountId: holder.payingId,
        actorId: ownerId,
        amount,
        cardId,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        idempotencyKey: randomUUID(),
        invoiceClosesOn: '2026-05-28',
        paidAt: now,
      });
    // A partial payment keeps the debt, and so the condition (INV-018).
    await settle('20.00');
    await reschedule(holder, '2026-06-12', '2026-06-13');
    await moveGoal(holder, '2026-06-12');
    await client.$executeRaw`
      DELETE FROM forecast_events WHERE id = ${eventId}::uuid`;
    await check();
    await deliver();

    const due = `invoice_due_soon ${cardId}.2026-05-28 2026-06-13 delivered`;
    const others = [
      `balance_negative ${negativeId} 2026-06-10 delivered ended`,
      `goal_deadline_soon ${goalId} 2026-06-12 delivered`,
      `goal_deadline_soon ${goalId} 2026-06-13 delivered ended`,
      `invoice_closing_soon ${cardId}.2026-06-12 2026-06-12 delivered ended`,
      `obligation_due_soon ${ruleId}.2026-06-12 2026-06-12 delivered ended`,
      `obligation_due_soon ${ruleId}.2026-06-12 2026-06-13 delivered`,
      `obligation_overdue ${eventId} 2026-06-09 delivered ended`,
    ];
    expect(await marksOf(ownerId)).toEqual([...others, due].sort());
    await settle('30.00');
    await check();
    expect(await marksOf(ownerId)).toEqual([...others, `${due} ended`].sort());
  });

  it('notifies an overdue obligation once, while it stays pending', async () => {
    const holder = await createHolder();
    const overdue = `obligation_overdue ${holder.ruleId}.2026-06-12 2026-06-12`;
    // The 12th ends at 03:00Z of the 13th in São Paulo.
    now = new Date('2026-06-13T02:59:59.999Z');
    await check();
    expect((await marksOf(holder.ownerId)).join()).not.toContain(overdue);
    now = new Date('2026-06-13T03:00:00.000Z');
    await check();
    await deliver();
    expect(await marksOf(holder.ownerId)).toEqual(
      expect.arrayContaining([
        `${overdue} delivered`,
        `obligation_due_soon ${holder.ruleId}.2026-06-12 2026-06-12 delivered ended`,
      ]),
    );
    const notices = await noticesOf(holder.ownerId);

    // Long after the detection window, the mark is still checked by itself.
    now = new Date('2026-09-30T15:00:00.000Z');
    await check();
    expect(await marksOf(holder.ownerId)).toContain(`${overdue} delivered`);
    expect(
      await client.notification.count({
        where: {
          ownerId: holder.ownerId,
          referenceDate: new Date('2026-06-12T00:00:00.000Z'),
          trigger: 'obligation_overdue',
        },
      }),
    ).toBe(1);
    expect(notices).toBeGreaterThan(0);
    const { items } = await new ListOverdueForecastOccurrencesUseCase(
      rules(),
      resolutions(),
      events(),
      clock,
    ).execute({ actorId: holder.ownerId, list: 'pending' });
    expect(items.map(({ occurrence }) => occurrence.id)).toContain(
      `r.${holder.ruleId}.1.2026-06-12`,
    );

    await discard(holder, '2026-06-12');
    await check();
    expect(await marksOf(holder.ownerId)).toContain(
      `${overdue} delivered ended`,
    );
  });

  it('keeps the marks of records in the trash until they are eliminated', async () => {
    const holder = await createHolder();
    await check();
    await deliver();
    const setTrashed = async (trashed: boolean): Promise<void> => {
      const lifecycle = trashed ? 'trashed' : 'active';
      const at = trashed ? now : null;
      await client.$executeRaw`
        UPDATE accounts
        SET lifecycle = ${lifecycle}::account_lifecycle, trashed_at = ${at}
        WHERE id = ${holder.negativeId}::uuid`;
      await client.$executeRaw`
        UPDATE recurrence_rules SET lifecycle = ${lifecycle}
        WHERE id = ${holder.ruleId}::uuid`;
      await client.$executeRaw`
        UPDATE forecast_events
        SET lifecycle = ${lifecycle}, trashed_at = ${at}
        WHERE id = ${holder.eventId}::uuid`;
    };
    for (const trashed of [true, false, true]) {
      await setTrashed(trashed);
      await check();
      await deliver();
      expect(await marksOf(holder.ownerId)).toEqual(
        initial(holder, 'delivered'),
      );
    }
    expect(await noticesOf(holder.ownerId)).toBe(6);

    await client.$executeRaw`
      DELETE FROM accounts WHERE id = ${holder.negativeId}::uuid`;
    await check();
    expect(await marksOf(holder.ownerId)).toContain(
      `balance_negative ${holder.negativeId} 2026-06-10 delivered ended`,
    );
  });
});
