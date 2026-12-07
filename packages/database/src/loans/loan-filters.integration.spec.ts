import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  CreateLoanUseCase,
  EMPTY_HOLIDAY_SETTINGS,
  InvalidLoanFilterError,
  ListLoansUseCase,
  LoanCalendar,
  RecordLoanEventUseCase,
  SummarizeLoansUseCase,
  type CreateLoanCommand,
  type LoanFilters,
  type LoanTotal,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaCounterpartyRepository } from '../counterparties/prisma-counterparty-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaLoanRepository } from './prisma-loan-repository.js';

const owner = '41111111-1111-4111-8111-111111111111';
const other = '42222222-2222-4222-8222-222222222222';
const ownParty = '43333333-3333-4333-8333-333333333333';
const otherParty = '44444444-4444-4444-8444-444444444444';
// 15/03/2026 at noon in São Paulo.
const now = new Date('2026-03-15T15:00:00.000Z');

const calendar = new LoanCalendar(
  {
    changeTimeZone: () => Promise.resolve(null),
    findById: () => Promise.resolve(null),
    upsert: (profile) => Promise.resolve(profile),
  },
  {
    addDeclared: () => Promise.resolve(),
    findForOwner: () => Promise.resolve(EMPTY_HOLIDAY_SETTINGS),
    removeDeclared: () => Promise.resolve(false),
    saveLocation: () => Promise.resolve(),
  },
  { now: () => now },
);
const identifiers = { generate: (): string => randomUUID() };

const terms = {
  businessDayRule: 'none',
  count: 1,
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Empréstimo sintético',
  direction: 'payable',
  profile: 'constant',
  rate: null,
} as const;

type Line = Readonly<{
  currency: string;
  count: number;
  principal: string;
  total: string;
  paidTotal: string;
  pending: string;
}>;

function lines(totals: readonly LoanTotal[]): readonly Line[] {
  return totals.map((total) => ({
    count: total.count,
    currency: total.principal.currency.code,
    paidTotal: total.paidTotal.toDecimal(),
    pending: total.pending.toDecimal(),
    principal: total.principal.toDecimal(),
    total: total.total.toDecimal(),
  }));
}

/**
 * US-069 / RF-071 / ADR-049: debt filters of the loan context against
 * PostgreSQL. Filters combine with AND, totals cover exactly the listed
 * selection per currency, the contract period is [from, to) and another
 * holder's loans or counterparties never leak into a selection.
 */
describe('loan filters and totals in PostgreSQL (US-069)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  const ids: Record<string, string> = {};

  function repository(): PrismaLoanRepository {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return new PrismaLoanRepository(client);
  }

  function list(): ListLoansUseCase {
    return new ListLoansUseCase(repository(), calendar);
  }

  async function create(
    actorId: string,
    change: Partial<CreateLoanCommand> &
      Pick<CreateLoanCommand, 'contractedOn' | 'firstDueOn' | 'principal'>,
  ): Promise<string> {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    const view = await new CreateLoanUseCase(
      repository(),
      new PrismaCounterpartyRepository(client),
      calendar,
      identifiers,
    ).execute({
      ...terms,
      actorId,
      idempotencyKey: randomUUID(),
      ...change,
    });
    return view.loan.id;
  }

  async function pay(loanId: string, amount: string): Promise<void> {
    await new RecordLoanEventUseCase(
      repository(),
      calendar,
      identifiers,
    ).execute({
      actorId: owner,
      event: { amount, kind: 'payment', occurredOn: '2026-03-10' },
      idempotencyKey: randomUUID(),
      loanId,
    });
  }

  async function select(
    filters: LoanFilters,
    actorId = owner,
  ): Promise<readonly string[]> {
    const views = await list().execute(actorId, { filters });
    return views.map((view) => view.loan.id).sort();
  }

  const sorted = (...names: string[]): readonly string[] =>
    names.map((name) => ids[name] ?? '').sort();

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const sql = new Client({ connectionString: container.getConnectionUri() });
    await sql.connect();
    try {
      const migrations = new URL('../../prisma/migrations/', import.meta.url);
      for (const directory of (await readdir(migrations)).sort()) {
        if (!/^\d/u.test(directory)) continue;
        await sql.query(
          await readFile(
            new URL(`${directory}/migration.sql`, migrations),
            'utf8',
          ),
        );
      }
      for (const [id, ownerId] of [
        [ownParty, owner],
        [otherParty, other],
      ] as const)
        await sql.query(
          `INSERT INTO counterparties (id, owner_id, name, type, updated_at)
           VALUES ($1, $2, 'Entidade sintética', 'person', now())`,
          [id, ownerId],
        );
    } finally {
      await sql.end();
    }
    client = createPrismaClient(container.getConnectionUri());

    // Receivable, single installment, partially paid.
    ids.partial = await create(owner, {
      contractedOn: '2026-01-10',
      direction: 'receivable',
      firstDueOn: '2026-02-10',
      principal: '100.00',
    });
    await pay(ids.partial, '40.00');
    // Payable, three installments, with the owner's counterparty.
    ids.plan = await create(owner, {
      contractedOn: '2026-02-01',
      count: 3,
      counterpartyId: ownParty,
      firstDueOn: '2026-03-01',
      principal: '1000.00',
    });
    // Payable, single installment, another currency.
    ids.dollars = await create(owner, {
      contractedOn: '2026-02-20',
      currencyCode: 'USD',
      firstDueOn: '2026-03-20',
      principal: '50.00',
    });
    // Payable, two installments, last day before March.
    ids.split = await create(owner, {
      contractedOn: '2026-02-28',
      count: 2,
      counterpartyId: ownParty,
      firstDueOn: '2026-03-28',
      principal: '200.00',
    });
    // Receivable, contracted on the first of March, fully paid: settled.
    ids.settled = await create(owner, {
      contractedOn: '2026-03-01',
      direction: 'receivable',
      firstDueOn: '2026-03-05',
      principal: '30.00',
    });
    await pay(ids.settled, '30.00');
    // Another holder: a loan that would match every owner filter above.
    ids.foreign = await create(other, {
      contractedOn: '2026-02-01',
      count: 3,
      counterpartyId: otherParty,
      firstDueOn: '2026-03-01',
      principal: '999.00',
    });
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await stop?.();
  });

  it('intersects direction, installment, counterparty and contract period', async () => {
    const filters: LoanFilters = {
      contractedFrom: '2026-02-01',
      contractedTo: '2026-03-01',
      counterpartyId: ownParty,
      direction: 'payable',
      installment: true,
    };
    expect(await select(filters)).toEqual(sorted('plan', 'split'));
    expect(await select({ ...filters, installment: false })).toEqual([]);
    expect(await select({ direction: 'payable', installment: false })).toEqual(
      sorted('dollars'),
    );

    const totals = await new SummarizeLoansUseCase(list()).execute(
      owner,
      filters,
    );
    expect(lines(totals)).toEqual([
      {
        count: 2,
        currency: 'BRL',
        paidTotal: '0.00',
        pending: '1200.00',
        principal: '1200.00',
        total: '1200.00',
      },
    ]);
  });

  it('totals equal the listed selection, one line per currency in code order', async () => {
    const filters: LoanFilters = { direction: 'payable' };
    const listed = await list().execute(owner, { filters });
    expect(listed.map((view) => view.loan.id).sort()).toEqual(
      sorted('plan', 'dollars', 'split'),
    );
    const totals = await new SummarizeLoansUseCase(list()).execute(
      owner,
      filters,
    );
    expect(lines(totals)).toEqual([
      {
        count: 2,
        currency: 'BRL',
        paidTotal: '0.00',
        pending: '1200.00',
        principal: '1200.00',
        total: '1200.00',
      },
      {
        count: 1,
        currency: 'USD',
        paidTotal: '0.00',
        pending: '50.00',
        principal: '50.00',
        total: '50.00',
      },
    ]);
    expect(totals.reduce((sum, line) => sum + line.count, 0)).toBe(
      listed.length,
    );
  });

  it('filters by declared payment and status with totals of paid and pending', async () => {
    expect(await select({ paymentDeclared: true })).toEqual(
      sorted('partial', 'settled'),
    );
    expect(await select({ status: 'settled' })).toEqual(sorted('settled'));
    expect(
      await select({ direction: 'receivable', paymentDeclared: false }),
    ).toEqual([]);

    const totals = await new SummarizeLoansUseCase(list()).execute(owner, {
      direction: 'receivable',
    });
    expect(lines(totals)).toEqual([
      {
        count: 2,
        currency: 'BRL',
        paidTotal: '70.00',
        pending: '60.00',
        principal: '130.00',
        total: '130.00',
      },
    ]);
  });

  it('treats the contract period as [from, to)', async () => {
    expect(await select({ contractedFrom: '2026-03-01' })).toEqual(
      sorted('settled'),
    );
    expect(
      await select({
        contractedFrom: '2026-02-28',
        contractedTo: '2026-03-01',
      }),
    ).toEqual(sorted('split'));
    await expect(
      list().execute(owner, {
        filters: { contractedFrom: '2026-03-01', contractedTo: '2026-03-01' },
      }),
    ).rejects.toThrow(InvalidLoanFilterError);
    await expect(
      new SummarizeLoansUseCase(list()).execute(owner, {
        contractedFrom: '2026-02-30',
      }),
    ).rejects.toThrow(InvalidLoanFilterError);
  });

  it("never reveals another holder's loans or counterparty through a filter", async () => {
    const all = await select({ contractedFrom: '2026-01-01' });
    expect(all).not.toContain(ids.foreign);
    expect(all).toHaveLength(5);

    expect(await select({ counterpartyId: otherParty })).toEqual([]);
    expect(
      await new SummarizeLoansUseCase(list()).execute(owner, {
        counterpartyId: otherParty,
      }),
    ).toEqual([]);
    expect(await select({ counterpartyId: ownParty }, other)).toEqual([]);
    expect(
      lines(
        await new SummarizeLoansUseCase(list()).execute(other, {
          direction: 'payable',
        }),
      ),
    ).toEqual([
      {
        count: 1,
        currency: 'BRL',
        paidTotal: '0.00',
        pending: '999.00',
        principal: '999.00',
        total: '999.00',
      },
    ]);
  });
});
