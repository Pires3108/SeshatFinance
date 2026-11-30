import {
  Account,
  AccountType,
  Category,
  Counterparty,
  Currency,
  Money,
  type RecurrenceRule,
  RecurrenceRuleLifecycleError,
  InvalidRecurrenceRuleError,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import type { IdempotencyRequest } from '../ports/idempotency.js';
import { ForecastCalendar } from './forecast-calendar.js';
import {
  ChangeRecurrenceRuleLifecycleUseCase,
  CreateRecurrenceRuleUseCase,
  GetRecurrenceRuleUseCase,
  InvalidRecurrenceReferenceError,
  ListRecurrenceRulesUseCase,
  parseRecurrenceRuleResponse as parse,
  PauseRecurrenceRuleUseCase,
  RecurrenceRuleNotFoundError,
  RecurrenceRuleVersionConflictError,
  ResumeRecurrenceRuleUseCase,
  ReviseRecurrenceRuleUseCase,
  serializeRecurrenceRuleResponse as serializeRule,
  type CreateRecurrenceRuleCommand,
  type RecurrenceReferenceSources,
  type RecurrenceRuleRepository,
  type RecurrenceRuleWrite,
} from './manage-recurrence-rule.js';

const ownerId = 'owner-id';
const otherId = 'other-owner';
const brl = Currency.create('BRL', 2);
// 2026-11-30 22:30 in São Paulo, already 2026-12-01 in UTC.
const now = new Date('2026-12-01T01:30:00.000Z');
const clock = { now: (): Date => now };

function identifiers(): { generate: () => string } {
  let next = 0;
  return { generate: (): string => `id-${String((next += 1))}` };
}

function profiles(
  timeZone: string | null = null,
): ConstructorParameters<typeof ForecastCalendar>[0] {
  return {
    findById: (): Promise<never> =>
      Promise.resolve((timeZone === null ? null : { timeZone }) as never),
  };
}

class MemoryRules implements RecurrenceRuleRepository {
  public readonly writes: RecurrenceRuleWrite[] = [];
  public readonly responses = new Map<string, string>();
  public readonly rules = new Map<string, string>();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return Promise.resolve(this.responses.get(request.key) ?? null);
  }

  public findByIdForOwner(
    id: string,
    owner: string,
  ): Promise<RecurrenceRule | null> {
    const stored = this.rules.get(id);
    if (stored === undefined) return Promise.resolve(null);
    const rule = parse(stored);
    return Promise.resolve(rule.ownerId === owner ? rule : null);
  }

  public listForOwner(
    owner: string,
    lifecycle?: RecurrenceRule['lifecycle'],
  ): Promise<readonly RecurrenceRule[]> {
    return Promise.resolve(
      [...this.rules.values()]
        .map(parse)
        .filter((r) => r.ownerId === owner)
        .filter((r) =>
          lifecycle === undefined
            ? r.lifecycle !== 'trashed'
            : r.lifecycle === lifecycle,
        ),
    );
  }

  public insertAtomically(
    request: IdempotencyRequest,
    write: RecurrenceRuleWrite,
    serialize: (rule: RecurrenceRule) => string,
  ): Promise<string> {
    const response = serialize(write.rule);
    this.writes.push(write);
    this.rules.set(write.rule.id, response);
    this.responses.set(request.key, response);
    return Promise.resolve(response);
  }

  public async saveAtomically(
    id: string,
    owner: string,
    expectedVersion: number,
    build: (rule: RecurrenceRule) => RecurrenceRuleWrite,
  ): Promise<RecurrenceRule | null> {
    const rule = await this.findByIdForOwner(id, owner);
    if (rule === null) return null;
    if (rule.version !== expectedVersion) {
      throw new RecurrenceRuleVersionConflictError();
    }
    const write = build(rule);
    this.writes.push(write);
    this.rules.set(id, serializeRule(write.rule));
    return write.rule;
  }
}

function account(id = 'account-id', currency = brl): Account {
  return Account.create({
    color: null,
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    description: null,
    icon: null,
    id,
    initialBalance: Money.fromDecimal('5000', currency),
    institution: null,
    name: 'Conta corrente',
    ownerId,
    type: AccountType.create('checking'),
  });
}

function category(id: string, parent: string | null): Category {
  return Category.create({
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    id,
    name: id,
    ownerId,
    parentCategoryId: parent,
  });
}

function counterparty(id: string): Counterparty {
  return Counterparty.create({
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    document: null,
    email: null,
    id,
    name: id,
    notes: null,
    ownerId,
    phone: null,
    type: 'person',
  });
}

function references(): RecurrenceReferenceSources {
  const accounts = new Map([
    ['account-id', account()],
    ['usd-account', account('usd-account', Currency.create('USD', 2))],
  ]);
  const categories = new Map([
    ['housing', category('housing', null)],
    ['rent', category('rent', 'housing')],
  ]);
  const inactive = counterparty('inactive');
  inactive.deactivate(new Date('2026-02-01T12:00:00.000Z'));
  const counterparties = new Map([
    ['landlord', counterparty('landlord')],
    ['inactive', inactive],
  ]);
  return {
    accounts: {
      findByIdForOwner: (id, owner) =>
        Promise.resolve(owner === ownerId ? (accounts.get(id) ?? null) : null),
    },
    categories: {
      findByIdForOwner: (id, owner) =>
        Promise.resolve(
          owner === ownerId ? (categories.get(id) ?? null) : null,
        ),
    },
    costCenters: { findByIdForOwner: () => Promise.resolve(null) },
    counterparties: {
      findByIdForOwner: (id, owner) =>
        Promise.resolve(
          owner === ownerId ? (counterparties.get(id) ?? null) : null,
        ),
    },
  };
}

const command = (
  overrides: Partial<CreateRecurrenceRuleCommand> = {},
): CreateRecurrenceRuleCommand => ({
  accountId: 'account-id',
  actorId: ownerId,
  amount: '1500.00',
  categoryId: 'housing',
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Aluguel',
  frequency: 'monthly',
  idempotencyKey: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  kind: 'expense',
  mandatory: true,
  startOn: '2026-12-31',
  subcategoryId: 'rent',
  ...overrides,
});

function kit(timeZone: string | null = null): {
  rules: MemoryRules;
  calendar: ForecastCalendar;
  create: CreateRecurrenceRuleUseCase;
} {
  const rules = new MemoryRules();
  const calendar = new ForecastCalendar(profiles(timeZone), clock);
  return {
    calendar,
    create: new CreateRecurrenceRuleUseCase(
      rules,
      references(),
      calendar,
      clock,
      identifiers(),
    ),
    rules,
  };
}

describe('recurrence rule use cases (US-059)', () => {
  it('creates a rule with the profile zone, audits it and explains the next occurrences', async () => {
    const { create, rules } = kit();
    const view = await create.execute(command());
    expect(view.rule.timeZone).toBe('America/Sao_Paulo');
    expect(view.rule.ownerId).toBe(ownerId);
    expect(view.nextOccurrences.map(String)).toEqual([
      '2026-12-31',
      '2027-01-31',
      '2027-02-28',
    ]);
    expect(rules.writes).toHaveLength(1);
    expect(rules.writes[0]?.auditEvent.toSnapshot()).toMatchObject({
      action: 'created',
      resourceType: 'recurrence-rule',
    });
  });

  it('replays the same idempotency key without a second write', async () => {
    const { create, rules } = kit();
    const first = await create.execute(command());
    const second = await create.execute(command());
    expect(second.rule.id).toBe(first.rule.id);
    expect(rules.writes).toHaveLength(1);
  });

  it('stores the zone of the profile at registration', async () => {
    const { create } = kit('Asia/Tokyo');
    const view = await create.execute(command());
    expect(view.rule.timeZone).toBe('Asia/Tokyo');
  });

  it('computes today in the holder zone with the injected clock', async () => {
    expect((await kit().calendar.today(ownerId)).toString()).toBe('2026-11-30');
    expect((await kit('UTC').calendar.today(ownerId)).toString()).toBe(
      '2026-12-01',
    );
    expect(kit().calendar.todayIn('America/New_York').toString()).toBe(
      '2026-11-30',
    );
  });

  it('ends the horizon with the last valid day', async () => {
    const leap = new ForecastCalendar(profiles('UTC'), {
      now: () => new Date('2028-02-29T12:00:00.000Z'),
    });
    expect((await leap.horizon(ownerId)).toExclusive.toString()).toBe(
      '2029-02-28',
    );
  });

  it.each<[string, Partial<CreateRecurrenceRuleCommand>]>([
    ['foreign account', { accountId: 'missing' }],
    ['account in another currency', { accountId: 'usd-account' }],
    ['subcategory as category', { categoryId: 'rent', subcategoryId: null }],
    [
      'subcategory of another category',
      { categoryId: 'housing', subcategoryId: 'housing' },
    ],
    ['unknown cost center', { costCenterId: 'cc' }],
  ])(
    'refuses a reference not owned or not usable: %s',
    async (_, overrides) => {
      const { create, rules } = kit();
      await expect(create.execute(command(overrides))).rejects.toThrow(
        InvalidRecurrenceReferenceError,
      );
      expect(rules.writes).toHaveLength(0);
    },
  );

  it('refuses impossible combinations before writing', async () => {
    const { create, rules } = kit();
    await expect(
      create.execute(command({ endOn: '2027-12-31', occurrenceCount: 3 })),
    ).rejects.toThrow(InvalidRecurrenceRuleError);
    await expect(
      create.execute(command({ endOn: '2026-12-30' })),
    ).rejects.toThrow(InvalidRecurrenceRuleError);
    expect(rules.writes).toHaveLength(0);
  });

  it('revises from a date with the expected version and refuses a stale one', async () => {
    const { create, rules, calendar } = kit();
    const created = (await create.execute(command())).rule;
    const revise = new ReviseRecurrenceRuleUseCase(
      rules,
      references(),
      calendar,
      clock,
      identifiers(),
    );
    const view = await revise.execute({
      actorId: ownerId,
      amount: '1650.00',
      effectiveFrom: '2027-02-01',
      expectedVersion: created.version,
      ruleId: created.id,
    });
    expect(view.rule.version).toBe(2);
    expect(view.rule.currentVersion).toBe(2);
    expect(view.rule.latest.amount.amount).toBe('1650.00');
    expect(view.rule.latest.subcategoryId).toBe('rent');
    expect(rules.writes.at(-1)?.auditEvent.toSnapshot().action).toBe('updated');
    await expect(
      revise.execute({
        actorId: ownerId,
        effectiveFrom: '2027-03-01',
        expectedVersion: 1,
        ruleId: created.id,
      }),
    ).rejects.toThrow(RecurrenceRuleVersionConflictError);
  });

  it('refuses a new frequency, a past date and a currency without amount', async () => {
    const { create, rules, calendar } = kit();
    const created = (await create.execute(command())).rule;
    const revise = new ReviseRecurrenceRuleUseCase(
      rules,
      references(),
      calendar,
      clock,
      identifiers(),
    );
    const base = {
      actorId: ownerId,
      effectiveFrom: '2027-06-01',
      expectedVersion: created.version,
      ruleId: created.id,
    };
    await expect(
      revise.execute({ ...base, frequency: 'weekly' }),
    ).rejects.toThrow(/encerre a regra e crie outra/u);
    await expect(
      revise.execute({ ...base, missingDayPolicy: 'skip' }),
    ).rejects.toThrow(InvalidRecurrenceRuleError);
    // Today is 2026-11-30 in São Paulo although it is already 12-01 in UTC.
    await expect(
      revise.execute({ ...base, amount: '1.00', effectiveFrom: '2026-11-29' }),
    ).rejects.toThrow(InvalidRecurrenceRuleError);
    await expect(
      revise.execute({ ...base, accountId: null, currencyCode: 'USD' }),
    ).rejects.toThrow(InvalidRecurrenceRuleError);
    const pause = new PauseRecurrenceRuleUseCase(
      rules,
      calendar,
      clock,
      identifiers(),
    );
    const started = (
      await create.execute(
        command({
          idempotencyKey: '9c9e6679-7425-40de-944b-e07fc1f90ae7',
          startOn: '2026-11-01',
        }),
      )
    ).rule;
    await expect(
      pause.execute({
        actorId: ownerId,
        expectedVersion: 1,
        from: '2026-11-29',
        ruleId: started.id,
      }),
    ).rejects.toThrow(InvalidRecurrenceRuleError);
    const today = await pause.execute({
      actorId: ownerId,
      expectedVersion: 1,
      from: '2026-11-30',
      ruleId: started.id,
    });
    expect(today.rule.latest.effectiveFrom).toBe('2026-11-30');
    const changed = await revise.execute({
      ...base,
      accountId: null,
      amount: '300.00',
      currencyCode: 'USD',
      endOn: '2027-12-31',
    });
    expect(changed.rule.latest.amount).toMatchObject({
      amount: '300.00',
      currency: { code: 'USD' },
    });
    expect(changed.rule.versions[0]?.amount.currency.code).toBe('BRL');
    expect(rules.writes).toHaveLength(4);
  });

  it('accepts an owned active counterparty and refuses others or both forms', async () => {
    const { create } = kit();
    const view = await create.execute(command({ counterpartyId: 'landlord' }));
    expect(view.rule.latest.counterpartyId).toBe('landlord');
    for (const counterpartyId of ['inactive', 'missing']) {
      await expect(
        create.execute(
          command({
            counterpartyId,
            idempotencyKey: '8c9e6679-7425-40de-944b-e07fc1f90ae7',
          }),
        ),
      ).rejects.toThrow(InvalidRecurrenceReferenceError);
    }
    await expect(
      create.execute(
        command({
          counterpartyId: 'landlord',
          counterpartyName: 'Locador',
          idempotencyKey: '6c9e6679-7425-40de-944b-e07fc1f90ae7',
        }),
      ),
    ).rejects.toThrow(InvalidRecurrenceRuleError);
  });

  it('pauses and resumes; a paused rule shows no next occurrence', async () => {
    const { create, rules, calendar } = kit();
    const created = (await create.execute(command())).rule;
    const pause = new PauseRecurrenceRuleUseCase(
      rules,
      calendar,
      clock,
      identifiers(),
    );
    const paused = await pause.execute({
      actorId: ownerId,
      expectedVersion: 1,
      from: '2026-12-31',
      ruleId: created.id,
    });
    expect(paused.nextOccurrences).toEqual([]);
    await expect(
      pause.execute({
        actorId: ownerId,
        expectedVersion: 2,
        from: '2027-01-01',
        ruleId: created.id,
      }),
    ).rejects.toThrow(RecurrenceRuleLifecycleError);
    const resumed = await new ResumeRecurrenceRuleUseCase(
      rules,
      calendar,
      clock,
      identifiers(),
    ).execute({
      actorId: ownerId,
      expectedVersion: paused.rule.version,
      from: '2027-03-01',
      ruleId: created.id,
    });
    expect(resumed.nextOccurrences.map(String)).toEqual([
      '2027-03-31',
      '2027-04-30',
      '2027-05-31',
    ]);
  });

  it('ends today in the rule zone, trashes and restores with audit', async () => {
    const { create, rules, calendar } = kit();
    const created = (await create.execute(command({ startOn: '2026-11-01' })))
      .rule;
    const lifecycle = new ChangeRecurrenceRuleLifecycleUseCase(
      rules,
      calendar,
      clock,
      identifiers(),
    );
    const ended = await lifecycle.execute({
      action: 'end',
      actorId: ownerId,
      expectedVersion: 1,
      ruleId: created.id,
    });
    expect(ended.rule.lifecycle).toBe('ended');
    expect(ended.rule.endedOn?.toString()).toBe('2026-11-30');
    expect(ended.nextOccurrences.map(String)).toEqual([]);
    const trashed = await lifecycle.execute({
      action: 'trash',
      actorId: ownerId,
      expectedVersion: ended.rule.version,
      ruleId: created.id,
    });
    expect(trashed.rule.lifecycle).toBe('trashed');
    const restored = await lifecycle.execute({
      action: 'restore',
      actorId: ownerId,
      expectedVersion: trashed.rule.version,
      ruleId: created.id,
    });
    expect(restored.rule.lifecycle).toBe('ended');
    await lifecycle.execute({
      action: 'trash',
      actorId: ownerId,
      expectedVersion: restored.rule.version,
      ruleId: created.id,
    });
    const list = new ListRecurrenceRulesUseCase(rules, calendar);
    expect(await list.execute(ownerId)).toEqual([]);
    expect(await list.execute(ownerId, 'trashed')).toHaveLength(1);
    expect(await list.execute(ownerId, 'active')).toEqual([]);
    expect(
      rules.writes.map((write) => write.auditEvent.toSnapshot().action),
    ).toEqual([
      'created',
      'closed',
      'moved-to-trash',
      'restored-from-trash',
      'moved-to-trash',
    ]);
  });

  it('isolates owners on read and write', async () => {
    const { create, rules, calendar } = kit();
    const created = (await create.execute(command())).rule;
    await expect(
      new GetRecurrenceRuleUseCase(rules, calendar).execute({
        actorId: otherId,
        ruleId: created.id,
      }),
    ).rejects.toThrow(RecurrenceRuleNotFoundError);
    expect(
      await new ListRecurrenceRulesUseCase(rules, calendar).execute(otherId),
    ).toEqual([]);
    await expect(
      new PauseRecurrenceRuleUseCase(
        rules,
        calendar,
        clock,
        identifiers(),
      ).execute({
        actorId: otherId,
        expectedVersion: 1,
        from: '2027-01-01',
        ruleId: created.id,
      }),
    ).rejects.toThrow(RecurrenceRuleNotFoundError);
    const own = await new ListRecurrenceRulesUseCase(rules, calendar).execute(
      ownerId,
    );
    expect(own).toHaveLength(1);
  });
});
