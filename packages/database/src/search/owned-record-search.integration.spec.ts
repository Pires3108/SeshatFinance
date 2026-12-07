import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  SearchOwnedRecordsUseCase,
  SearchRateLimitedError,
  type OwnedRecordSearchPage,
  type OwnedRecordSummary,
  type SearchRateLimiter,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountSearchReader } from '../accounts/prisma-account-search-reader.js';
import { PrismaCounterpartySearchReader } from '../counterparties/prisma-counterparty-search-reader.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { PrismaGoalSearchReader } from '../goals/prisma-goal-search-reader.js';
import { PrismaInvestmentSearchReader } from '../investments/prisma-investment-search-reader.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaTransactionSearchReader } from '../transactions/prisma-transaction-search-reader.js';
import { PrismaSearchRateLimiter } from './prisma-search-rate-limiter.js';

const now = new Date('2026-12-07T12:00:00Z');
const clock = { now: (): Date => now };
const unlimited: SearchRateLimiter = {
  allowAndRecord: (): Promise<boolean> => Promise.resolve(true),
};

type Lifecycle = 'active' | 'archived' | 'trashed';

/**
 * US-068 / RF-070 / ADR-048 in PostgreSQL: ownership and lifecycle are part
 * of every module query, so other owners never reach the items or the
 * cursor; folding and literal matching run in SQL.
 */
describe('Authorized global search in PostgreSQL (INV-036)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let sql: Client | undefined;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    sql = new Client({ connectionString: container.getConnectionUri() });
    await sql.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directoryName of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directoryName)) continue;
      await sql.query(
        await readFile(
          new URL(`${directoryName}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    client = createPrismaClient(container.getConnectionUri());
  }, 120_000);

  afterAll(async (): Promise<void> => {
    await sql?.end();
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  function db(): Client {
    if (sql === undefined) throw new Error('PostgreSQL unavailable.');
    return sql;
  }

  function search(
    limiter: SearchRateLimiter = unlimited,
  ): SearchOwnedRecordsUseCase {
    return new SearchOwnedRecordsUseCase(
      [
        new PrismaAccountSearchReader(prisma()),
        new PrismaTransactionSearchReader(prisma()),
        new PrismaCounterpartySearchReader(prisma()),
        new PrismaGoalSearchReader(prisma()),
        new PrismaInvestmentSearchReader(prisma()),
      ],
      limiter,
      clock,
    );
  }

  function lifecycleTimes(lifecycle: Lifecycle): [Date | null, Date | null] {
    return [
      lifecycle === 'archived' ? now : null,
      lifecycle === 'trashed' ? now : null,
    ];
  }

  async function account(
    ownerId: string,
    name: string,
    lifecycle: Lifecycle = 'active',
  ): Promise<string> {
    const id = randomUUID();
    await db().query(
      `INSERT INTO accounts (id, owner_id, name, institution, type_key,
         initial_balance_minor_units, currency_code, currency_minor_unit_scale,
         lifecycle, archived_at, trashed_at, updated_at)
       VALUES ($1, $2, $3, 'Banco Exemplo', 'checking', 0, 'BRL', 2,
         $4, $5, $6, $7)`,
      [id, ownerId, name, lifecycle, ...lifecycleTimes(lifecycle), now],
    );
    return id;
  }

  async function transaction(
    ownerId: string,
    accountId: string,
    description: string,
    lifecycle: Lifecycle = 'active',
    eliminated = false,
  ): Promise<string> {
    const id = randomUUID();
    await db().query(
      `INSERT INTO transactions (id, owner_id, account_id, kind,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         description, occurred_at, lifecycle, archived_at, trashed_at,
         eliminated_at, updated_at)
       VALUES ($1, $2, $3, 'expense', 100, 'BRL', 2, $4, $5, $6, $7, $8, $9,
         $5)`,
      [
        id,
        ownerId,
        accountId,
        description,
        now,
        lifecycle,
        ...lifecycleTimes(lifecycle),
        eliminated ? now : null,
      ],
    );
    return id;
  }

  async function counterparty(
    ownerId: string,
    name: string,
    status: 'active' | 'inactive' | 'eliminated' = 'active',
  ): Promise<string> {
    const id = randomUUID();
    await db().query(
      `INSERT INTO counterparties (id, owner_id, name, type, status,
         eliminated_at, updated_at)
       VALUES ($1, $2, $3, 'person', $4, $5, $6)`,
      [id, ownerId, name, status, status === 'eliminated' ? now : null, now],
    );
    return id;
  }

  async function goal(
    ownerId: string,
    name: string,
    lifecycle: 'active' | 'paused' | 'archived' = 'active',
  ): Promise<string> {
    const id = randomUUID();
    await db().query(
      `INSERT INTO goals (id, owner_id, name, target_minor_units,
         initial_minor_units, currency_code, currency_minor_unit_scale, mode,
         lifecycle, created_at, updated_at, version)
       VALUES ($1, $2, $3, 1000, 0, 'BRL', 2, 'free', $4, $5, $5, 1)`,
      [id, ownerId, name, lifecycle, now],
    );
    return id;
  }

  async function investment(
    ownerId: string,
    name: string,
    lifecycle: Lifecycle = 'active',
  ): Promise<string> {
    const id = randomUUID();
    await db().query(
      `INSERT INTO investments (id, owner_id, type, institution, name,
         currency_code, currency_minor_unit_scale, start_date, liquidity_kind,
         lifecycle, created_at, updated_at, version)
       VALUES ($1, $2, 'cdb', 'Corretora Exemplo', $3, 'BRL', 2, '2026-01-02',
         'daily', $4, $5, $5, 1)`,
      [id, ownerId, name, lifecycle, now],
    );
    return id;
  }

  async function allPages(
    actorId: string,
    term: string,
    includeTrash = false,
  ): Promise<OwnedRecordSummary[]> {
    const items: OwnedRecordSummary[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 20; pages += 1) {
      const page: OwnedRecordSearchPage = await search().execute({
        actorId,
        cursor,
        includeTrash,
        term,
      });
      items.push(...page.items);
      if (page.nextCursor === null) return items;
      cursor = page.nextCursor;
    }
    throw new Error('Too many pages.');
  }

  it('finds an own goal by partial name and never shows or counts another owner', async () => {
    const owner = randomUUID();
    const other = randomUUID();
    const goalId = await goal(owner, 'Viagem ao Japão');
    const otherAccount = await account(other, 'Conta viagem');
    for (let index = 0; index < 30; index += 1) {
      await transaction(
        other,
        otherAccount,
        `Viagem ao Japão ${String(index)}`,
      );
    }

    const page = await search().execute({ actorId: owner, term: 'japao' });
    expect(page.items).toEqual([
      {
        accountId: null,
        id: goalId,
        inTrash: false,
        lifecycle: 'active',
        matchKind: 'substring',
        subtitle: null,
        title: 'Viagem ao Japão',
        type: 'goal',
      },
    ]);
    expect(page.nextCursor).toBeNull();

    // Exactly one full page of own records: the other owner's 30 coinciding
    // rows must not produce a cursor.
    for (let index = 1; index < 20; index += 1) {
      await goal(owner, `Viagem ao Japão ${String(index)}`);
    }
    const full = await search().execute({ actorId: owner, term: 'japao' });
    expect(full.items).toHaveLength(20);
    expect(full.items.every((item) => item.type === 'goal')).toBe(true);
    expect(full.nextCursor).toBeNull();

    const theirs = await allPages(other, 'japao');
    expect(theirs).toHaveLength(30);
    expect(theirs.some((item) => item.id === goalId)).toBe(false);
  });

  it('returns an empty page when nothing matches', async () => {
    const owner = randomUUID();
    await goal(owner, 'Casa');
    expect(
      await search().execute({ actorId: owner, term: 'inexistente' }),
    ).toEqual({ items: [], nextCursor: null });
  });

  it('compares without case and diacritics, including decomposed text', async () => {
    const owner = randomUUID();
    const precomposed = await account(owner, 'Ação Itaú');
    const decomposed = await counterparty(owner, 'Ação Silva');
    const cedilla = await goal(owner, 'ÇAÇA');
    const accountId = await account(owner, 'Conta corrente');
    const accented = await transaction(owner, accountId, 'Café da manhã');

    const ids = async (term: string): Promise<string[]> =>
      (await search().execute({ actorId: owner, term })).items.map(
        (item) => item.id,
      );
    expect(await ids('acao')).toEqual([precomposed, decomposed]);
    expect(await ids('AÇÃO')).toEqual([precomposed, decomposed]);
    expect(await ids('itau')).toEqual([precomposed]);
    expect(await ids('çaça')).toEqual([cedilla]);
    expect(await ids('CAFE DA MANHA')).toEqual([accented]);
    expect(await ids('ão')).toEqual([precomposed, decomposed]);
  });

  it('treats %, _ and backslash as literal text', async () => {
    const owner = randomUUID();
    const percent = await goal(owner, 'Reserva 10%');
    await goal(owner, 'Reserva 100');
    const underscore = await goal(owner, 'conta_a');
    await goal(owner, 'contaxa');
    const backslash = await goal(owner, 'pasta\\b');
    await goal(owner, 'pastab');

    const ids = async (term: string): Promise<string[]> =>
      (await search().execute({ actorId: owner, term })).items.map(
        (item) => item.id,
      );
    expect(await ids('10%')).toEqual([percent]);
    expect(await ids('a_a')).toEqual([underscore]);
    expect(await ids('a\\b')).toEqual([backslash]);
    expect(await ids('%%')).toEqual([]);
    expect(await ids('__')).toEqual([]);
  });

  it('labels archived records and lists the trash only when selected', async () => {
    const owner = randomUUID();
    const archivedAccount = await account(owner, 'Poupança antiga', 'archived');
    const trashedAccount = await account(owner, 'Poupança lixo', 'trashed');
    const trashedInvestment = await investment(
      owner,
      'Poupança investida',
      'trashed',
    );
    const archivedInvestment = await investment(
      owner,
      'Poupança arquivada',
      'archived',
    );
    const pausedGoal = await goal(owner, 'Poupança meta', 'paused');
    const inactive = await counterparty(owner, 'Poupança Ltda', 'inactive');
    const eliminated = await counterparty(
      owner,
      'Poupança eliminada',
      'eliminated',
    );
    const merged = await counterparty(owner, 'Poupança fundida');
    await db().query(
      `UPDATE counterparties SET status = 'merged', merged_into_id = $1
       WHERE id = $2`,
      [inactive, merged],
    );
    const accountId = await account(owner, 'Conta corrente');
    const trashedTransaction = await transaction(
      owner,
      accountId,
      'Poupança aplicada',
      'trashed',
    );
    await transaction(owner, accountId, 'Poupança eliminada', 'trashed', true);

    const lifecycles = (items: readonly OwnedRecordSummary[]): string[] =>
      items.map((item) => `${item.id}:${item.lifecycle}`).sort();
    expect(lifecycles(await allPages(owner, 'poupanca'))).toEqual(
      [
        `${archivedAccount}:archived`,
        `${archivedInvestment}:archived`,
        `${pausedGoal}:paused`,
        `${inactive}:inactive`,
      ].sort(),
    );
    expect(lifecycles(await allPages(owner, 'poupanca', true))).toEqual(
      [
        `${archivedAccount}:archived`,
        `${archivedInvestment}:archived`,
        `${pausedGoal}:paused`,
        `${inactive}:inactive`,
        `${trashedAccount}:trashed`,
        `${trashedInvestment}:trashed`,
        `${eliminated}:trashed`,
        `${trashedTransaction}:trashed`,
      ].sort(),
    );
  });

  it('treats transactions of a trashed account as trashed, but keeps their own state', async () => {
    const owner = randomUUID();
    const trashedAccount = await account(owner, 'Conta velha', 'trashed');
    const activeAccount = await account(owner, 'Conta nova');
    const ofTrashedAccount = await transaction(
      owner,
      trashedAccount,
      'Aluguel antigo',
    );
    const trashedOfTrashedAccount = await transaction(
      owner,
      trashedAccount,
      'Aluguel descartado',
      'trashed',
    );
    const trashedOfActiveAccount = await transaction(
      owner,
      activeAccount,
      'Aluguel apagado',
      'trashed',
    );
    const active = await transaction(owner, activeAccount, 'Aluguel atual');

    const states = (items: readonly OwnedRecordSummary[]): string[] =>
      items
        .map((item) => `${item.id}:${item.lifecycle}:${String(item.inTrash)}`)
        .sort();
    expect(states(await allPages(owner, 'aluguel'))).toEqual([
      `${active}:active:false`,
    ]);
    expect(states(await allPages(owner, 'aluguel', true))).toEqual(
      [
        `${active}:active:false`,
        `${ofTrashedAccount}:trashed:false`,
        `${trashedOfTrashedAccount}:trashed:true`,
        `${trashedOfActiveAccount}:trashed:true`,
      ].sort(),
    );
  });

  it('never lists anonymized counterparties, not even with the trash', async () => {
    const owner = randomUUID();
    const eliminated = await counterparty(
      owner,
      'Fulano lixeira',
      'eliminated',
    );
    const anonymized = await counterparty(
      owner,
      'Fulano anônimo',
      'eliminated',
    );
    await db().query(
      `UPDATE counterparties
       SET eliminated_at = $1, anonymized_at = $2
       WHERE id = $3`,
      [new Date(now.getTime() - 31 * 86_400_000), now, anonymized],
    );

    const items = await allPages(owner, 'fulano', true);
    expect(items.map((item) => [item.id, item.inTrash])).toEqual([
      [eliminated, true],
    ]);
  });

  it('ranks exact, prefix and substring and pages stably across modules', async () => {
    const owner = randomUUID();
    const other = randomUUID();
    const accountId = await account(owner, 'Mercado');
    const otherAccount = await account(other, 'Mercado');
    for (const title of ['Mercado', 'Mercado central', 'Supermercado']) {
      for (let copy = 0; copy < 3; copy += 1) {
        await account(owner, title);
        await transaction(owner, accountId, title);
        await counterparty(owner, title);
        await goal(owner, title);
        await investment(owner, title);
        await transaction(other, otherAccount, title);
        await goal(other, title);
      }
    }

    const items = await allPages(owner, 'MERCADO');
    expect(items).toHaveLength(46);
    expect(new Set(items.map((item) => item.id)).size).toBe(46);
    const kinds = items.map((item) => item.matchKind);
    expect(kinds.indexOf('prefix')).toBe(16);
    expect(kinds.indexOf('substring')).toBe(31);
    const keys = items.map(
      (item) =>
        `${String(['exact', 'prefix', 'substring'].indexOf(item.matchKind))}:${String(['account', 'transaction', 'counterparty', 'goal', 'investment'].indexOf(item.type))}:${item.id}`,
    );
    expect(keys).toEqual([...keys].sort());
    const transactionItem = items.find((item) => item.type === 'transaction');
    expect(transactionItem?.accountId).toBe(accountId);
    expect(transactionItem?.subtitle).toBeNull();
    expect(items.find((item) => item.type === 'account')?.subtitle).toBe(
      'Banco Exemplo',
    );
  });

  it('limits searches per owner within a fixed window', async () => {
    const owner = randomUUID();
    const other = randomUUID();
    const limiter = new PrismaSearchRateLimiter(prisma(), 3, 60_000);
    const at = (seconds: number): Date =>
      new Date(now.getTime() + seconds * 1000);

    const results = await Promise.all(
      [0, 1, 2, 3].map(() => limiter.allowAndRecord(owner, at(0))),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await limiter.allowAndRecord(owner, at(59))).toBe(false);
    expect(await limiter.allowAndRecord(other, at(59))).toBe(true);
    expect(await limiter.allowAndRecord(owner, at(60))).toBe(true);

    const fresh = randomUUID();
    const useCase = search(new PrismaSearchRateLimiter(prisma(), 1, 60_000));
    await useCase.execute({ actorId: fresh, term: 'ab' });
    await expect(
      useCase.execute({ actorId: fresh, term: 'ab' }),
    ).rejects.toThrow(SearchRateLimitedError);
  });
});
