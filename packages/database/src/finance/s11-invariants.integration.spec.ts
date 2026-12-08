import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

import {
  CardCycleResolver,
  CreateCreditCardUseCase,
  CreateForecastEventUseCase,
  CreateInvestmentUseCase,
  CreateRecurrenceRuleUseCase,
  DeclareInvoiceSettlementUseCase,
  EventForecastSource,
  ForecastCalendar,
  ForecastScenarioNotFoundError,
  GetOwnedAccountBalanceUseCase,
  GetOwnedAvailabilitySummaryUseCase,
  GetOwnedBalanceSummaryUseCase,
  GetWealthOverviewUseCase,
  GetWealthSeriesUseCase,
  InvestmentCalendar,
  ListCardObligationsUseCase,
  ListForecastOccurrencesUseCase,
  ListInvestmentPositionsUseCase,
  ListLoansUseCase,
  ListOwnedCreditCardsUseCase,
  ListOwnedManualExchangeQuotesUseCase,
  ListTemporalTransactionsUseCase,
  ListTransactionJournalUseCase,
  LoanCalendar,
  ManageForecastScenarioUseCase,
  RecordInvestmentEventUseCase,
  RecurrenceForecastSource,
  RegisterCardPurchaseUseCase,
  ReportInvestmentCurrentValueUseCase,
  RescheduledOccurrenceSource,
  SearchOwnedRecordsUseCase,
  scenarioOccurrenceId,
  type Clock,
  type ForecastReferenceSources,
  type ForecastScenarioView,
  type GetWealthSeriesCommand,
  type JournalEntry,
  type JournalTotal,
  type ListTransactionJournalCommand,
  type OwnedRecordSummary,
  type WealthSeries,
  type WealthSeriesResult,
} from '@seshat/application';
import {
  CivilDate,
  Currency,
  foldSearchText,
  Money,
  type WealthOverview,
} from '@seshat/domain';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaAccountRepository } from '../accounts/prisma-account-repository.js';
import { PrismaAccountSearchReader } from '../accounts/prisma-account-search-reader.js';
import { PrismaCardInvoiceRepository } from '../cards/prisma-card-invoice-repository.js';
import { PrismaCardPurchaseRepository } from '../cards/prisma-card-purchase-repository.js';
import { PrismaCreditCardRepository } from '../cards/prisma-credit-card-repository.js';
import { PrismaInvoiceSettlementRepository } from '../cards/prisma-invoice-settlement-repository.js';
import { PrismaCategoryRepository } from '../classifications/prisma-category-repository.js';
import { PrismaCostCenterRepository } from '../classifications/prisma-cost-center-repository.js';
import { PrismaCounterpartyRepository } from '../counterparties/prisma-counterparty-repository.js';
import { PrismaCounterpartySearchReader } from '../counterparties/prisma-counterparty-search-reader.js';
import { PrismaForecastEventRepository } from '../forecasts/prisma-forecast-event-repository.js';
import { PrismaForecastOccurrenceResolutionRepository } from '../forecasts/prisma-forecast-occurrence-resolution-repository.js';
import { PrismaForecastScenarioRepository } from '../forecasts/prisma-forecast-scenario-repository.js';
import { PrismaRecurrenceRuleRepository } from '../forecasts/prisma-recurrence-rule-repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { PrismaGoalSearchReader } from '../goals/prisma-goal-search-reader.js';
import { PrismaInvestmentCurrentValueRepository } from '../investments/prisma-investment-current-value-repository.js';
import { PrismaInvestmentEventRepository } from '../investments/prisma-investment-event-repository.js';
import { PrismaInvestmentRepository } from '../investments/prisma-investment-repository.js';
import { PrismaInvestmentSearchReader } from '../investments/prisma-investment-search-reader.js';
import { PrismaLoanRepository } from '../loans/prisma-loan-repository.js';
import { PrismaManualExchangeQuoteRepository } from '../money/prisma-manual-exchange-quote-repository.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaAccountReserveRepository } from '../reserves/prisma-account-reserve-repository.js';
import { PrismaTransactionJournalReader } from '../transactions/prisma-transaction-journal-reader.js';
import { PrismaTransactionRepository } from '../transactions/prisma-transaction-repository.js';
import { PrismaTransactionSearchReader } from '../transactions/prisma-transaction-search-reader.js';
import { PrismaHolidaySettingsRepository } from '../users/prisma-holiday-settings-repository.js';
import { PrismaUserProfileRepository } from '../users/prisma-user-profile-repository.js';
import { PrismaWealthSeriesReader } from '../wealth/prisma-wealth-series-reader.js';

/**
 * Sprint 11 regression (US-070): scenarios, wealth overview, global search,
 * combinable journal and monthly series run through the real use cases over
 * one seeded dataset in PostgreSQL (two currencies, a card invoice payment,
 * an investment with an account leg, archived and trashed records).
 *
 * - INV-022: creating, replaying, revising and deleting scenarios leaves the
 *   balances, the journal, the series, the overview, the base projection
 *   and every other scenario exactly as they were.
 * - INV-036: owner B's ids, matching terms and cursors never reach owner A's
 *   search, journal, series, overview or scenarios.
 * - CA-018 / ADR-049 / ADR-050: the series equals the journal totals per
 *   bucket, the journal totals equal the sum of every page, the last balance
 *   equals the overview and balance summary, and search finds what the
 *   journal lists.
 * - ADR-049 / ADR-050 versus INV-015: the card invoice payment is an expense
 *   in the journal and the series and is left out of the period view.
 */
// 2026-12-08 12:00 in São Paulo: today = 2026-12-08.
const now = new Date('2026-12-08T15:00:00.000Z');
const clock: Clock = { now: (): Date => now };
const brl = Currency.create('BRL', 2);
const uuids = { generate: (): string => randomUUID() };
const allowAll = {
  allowAndRecord: (): Promise<boolean> => Promise.resolve(true),
};
const fingerprint = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const ownerA = '51515151-5151-4151-8151-515151515151';
const ownerB = '52525252-5252-4252-8252-525252525252';
const year = { from: '2026-01-01', to: '2027-01-01' } as const;
const term = 'mercado';

type Kind = 'income' | 'expense';
type Lifecycle = 'active' | 'archived' | 'trashed';

/** Everything owner A can read that a scenario or owner B must not move. */
type Views = Readonly<{
  balances: unknown;
  summary: unknown;
  journal: unknown;
  trash: unknown;
  monthly: unknown;
  yearly: unknown;
  overview: unknown;
  projection: unknown;
  search: unknown;
  searchWithTrash: unknown;
  rows: unknown;
}>;

/** Money, dates and domain objects as comparable plain values. */
function plain(value: unknown): unknown {
  if (value instanceof Money)
    return `${value.toDecimal()} ${value.currency.code}/${String(value.currency.minorUnitScale)}`;
  if (value instanceof CivilDate) return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === 'object') {
    const snapshot = (value as { toSnapshot?: unknown }).toSnapshot;
    if (typeof snapshot === 'function')
      return plain((snapshot as () => unknown).call(value));
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plain(item)]),
    );
  }
  return value;
}

describe('S11 invariants in PostgreSQL (INV-022, INV-036, CA-018)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;
  let sql: Client | undefined;

  const a = {
    brl: randomUUID(),
    usd: randomUUID(),
    food: randomUUID(),
    card: '',
    investment: '',
    scenario: '',
  };
  const b = { brl: randomUUID(), food: randomUUID(), scenario: '' };
  /** Owner A's views read before owner B had any data. */
  let beforeB: Views | undefined;
  /** Every transaction id of owner B. */
  const bTransactions = new Set<string>();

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
    await seedOwnerA();
    beforeB = await views(ownerA);
    await seedOwnerB();
  }, 180_000);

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

  const profiles = (): PrismaUserProfileRepository =>
    new PrismaUserProfileRepository(prisma());
  const holidays = (): PrismaHolidaySettingsRepository =>
    new PrismaHolidaySettingsRepository(prisma());
  const accounts = (): PrismaAccountRepository =>
    new PrismaAccountRepository(prisma());
  const cards = (): PrismaCreditCardRepository =>
    new PrismaCreditCardRepository(prisma());
  const investments = (): PrismaInvestmentRepository =>
    new PrismaInvestmentRepository(prisma());
  const rules = (): PrismaRecurrenceRuleRepository =>
    new PrismaRecurrenceRuleRepository(prisma());
  const events = (): PrismaForecastEventRepository =>
    new PrismaForecastEventRepository(prisma());
  const calendar = (): ForecastCalendar =>
    new ForecastCalendar(profiles(), clock);
  const balances = (): GetOwnedAccountBalanceUseCase =>
    new GetOwnedAccountBalanceUseCase(
      accounts(),
      new PrismaTransactionRepository(prisma()),
    );
  const summary = (): GetOwnedBalanceSummaryUseCase =>
    new GetOwnedBalanceSummaryUseCase(accounts(), balances());
  const availability = (): GetOwnedAvailabilitySummaryUseCase =>
    new GetOwnedAvailabilitySummaryUseCase(
      new PrismaAccountReserveRepository(prisma()),
      summary(),
    );
  const journal = (): ListTransactionJournalUseCase =>
    new ListTransactionJournalUseCase(
      new PrismaTransactionJournalReader(prisma()),
    );
  const temporal = (): ListTemporalTransactionsUseCase =>
    new ListTemporalTransactionsUseCase(
      new PrismaTransactionRepository(prisma()),
      profiles(),
    );

  function references(): ForecastReferenceSources {
    return {
      accounts: accounts(),
      categories: new PrismaCategoryRepository(prisma()),
      costCenters: new PrismaCostCenterRepository(prisma()),
      counterparties: new PrismaCounterpartyRepository(prisma()),
    };
  }

  function projection(): ListForecastOccurrencesUseCase {
    const decisions = new PrismaForecastOccurrenceResolutionRepository(
      prisma(),
    );
    return new ListForecastOccurrencesUseCase(
      [
        new RecurrenceForecastSource(rules()),
        new EventForecastSource(events()),
      ],
      calendar(),
      decisions,
      new RescheduledOccurrenceSource(decisions, rules()),
    );
  }

  const scenarios = (): ManageForecastScenarioUseCase =>
    new ManageForecastScenarioUseCase(
      new PrismaForecastScenarioRepository(() => prisma()),
      projection(),
      clock,
      uuids,
      fingerprint,
    );

  const overview = (): GetWealthOverviewUseCase =>
    new GetWealthOverviewUseCase(
      availability(),
      new ListCardObligationsUseCase(
        new ListOwnedCreditCardsUseCase(cards()),
        new CardCycleResolver(profiles(), holidays()),
        new PrismaCardInvoiceRepository(prisma()),
      ),
      new ListInvestmentPositionsUseCase(
        investments(),
        new PrismaInvestmentEventRepository(prisma()),
        new PrismaInvestmentCurrentValueRepository(prisma()),
        new InvestmentCalendar(profiles(), clock),
      ),
      new ListLoansUseCase(
        new PrismaLoanRepository(prisma()),
        new LoanCalendar(profiles(), holidays(), clock),
      ),
      new ListOwnedManualExchangeQuotesUseCase(
        new PrismaManualExchangeQuoteRepository(prisma()),
      ),
      clock,
      (work) => work(),
    );

  const search = (): SearchOwnedRecordsUseCase =>
    new SearchOwnedRecordsUseCase(
      [
        new PrismaAccountSearchReader(prisma()),
        new PrismaTransactionSearchReader(prisma()),
        new PrismaCounterpartySearchReader(prisma()),
        new PrismaGoalSearchReader(prisma()),
        new PrismaInvestmentSearchReader(prisma()),
      ],
      allowAll,
      clock,
    );

  function series(
    actorId: string,
    command: Partial<GetWealthSeriesCommand> = {},
  ): Promise<WealthSeriesResult> {
    return new GetWealthSeriesUseCase(
      new PrismaWealthSeriesReader(prisma()),
    ).execute({ actorId, granularity: 'month', ...year, ...command });
  }

  function currency(result: WealthSeriesResult, code: string): WealthSeries {
    const found = result.series.find((item) => item.currency.code === code);
    if (found === undefined) throw new Error(`No ${code} series.`);
    return found;
  }

  function totalOf(
    totals: readonly JournalTotal[],
    code: string,
  ): JournalTotal | undefined {
    return totals.find(({ inflow }) => inflow.currency.code === code);
  }

  /** Every page of a journal selection, with the totals of each page. */
  async function allJournalPages(
    command: ListTransactionJournalCommand,
  ): Promise<{
    entries: JournalEntry[];
    totals: (readonly JournalTotal[])[];
  }> {
    const entries: JournalEntry[] = [];
    const totals: (readonly JournalTotal[])[] = [];
    let cursor = command.cursor;
    for (let page = 0; page < 100; page += 1) {
      const read = await journal().execute({ ...command, cursor });
      entries.push(...read.entries);
      totals.push(read.totals);
      if (read.nextCursor === null) return { entries, totals };
      cursor = read.nextCursor;
    }
    throw new Error('The journal never ended.');
  }

  /** Every page of a search. */
  async function allSearchPages(
    actorId: string,
    includeTrash: boolean,
    searchTerm = term,
    first?: string,
  ): Promise<OwnedRecordSummary[]> {
    const items: OwnedRecordSummary[] = [];
    let cursor = first;
    for (let page = 0; page < 100; page += 1) {
      const read = await search().execute({
        actorId,
        cursor,
        includeTrash,
        limit: 2,
        term: searchTerm,
      });
      items.push(...read.items);
      if (read.nextCursor === null) return items;
      cursor = read.nextCursor;
    }
    throw new Error('The search never ended.');
  }

  async function views(actorId: string): Promise<Views> {
    const owned = await summary().execute(actorId);
    const perAccount = await Promise.all(
      owned.accountBalances.map(async ({ accountId }) => [
        accountId,
        (await balances().execute(accountId, actorId)).toDecimal(),
      ]),
    );
    const rows = await db().query(
      `SELECT t.*, (SELECT COUNT(*) FROM invoice_settlements s
                     WHERE s.transaction_id = t.id)::int AS settlements
         FROM transactions t WHERE t.owner_id = $1 ORDER BY t.id`,
      [actorId],
    );
    return {
      balances: perAccount,
      journal: plain(
        await allJournalPages({ actorId, ...year, limit: 3, sort: 'date' }),
      ),
      monthly: plain(await series(actorId)),
      overview: plain(await overview().execute(actorId)),
      projection: plain(await projection().execute({ actorId })),
      rows: plain(rows.rows),
      search: plain(await allSearchPages(actorId, false)),
      searchWithTrash: plain(await allSearchPages(actorId, true)),
      summary: plain(owned),
      trash: plain(
        await allJournalPages({
          actorId,
          ...year,
          lifecycle: 'trashed',
          limit: 3,
        }),
      ),
      yearly: plain(await series(actorId, { granularity: 'year' })),
    };
  }

  // ---- Seeding -----------------------------------------------------------

  async function profile(id: string): Promise<void> {
    await profiles().upsert({
      createdAt: now,
      displayName: null,
      id,
      locale: 'pt-BR',
      presentationCurrency: 'BRL',
      refundPresentation: 'separate-income',
      timeZone: 'America/Sao_Paulo',
      updatedAt: now,
      version: 1,
    });
  }

  async function account(
    id: string,
    ownerId: string,
    name: string,
    initialMinor: string,
    code = 'BRL',
  ): Promise<void> {
    await db().query(
      `INSERT INTO accounts (id, owner_id, name, type_key,
         initial_balance_minor_units, currency_code, currency_minor_unit_scale,
         created_at, updated_at)
       VALUES ($1, $2, $3, 'checking-account', $4, $5, 2, $6, $6)`,
      [id, ownerId, name, initialMinor, code, now],
    );
  }

  async function category(id: string, ownerId: string): Promise<void> {
    await db().query(
      `INSERT INTO categories (id, owner_id, name, updated_at)
       VALUES ($1, $2, 'Alimentação', now())`,
      [id, ownerId],
    );
  }

  async function entry(
    ownerId: string,
    accountId: string,
    kind: Kind,
    minor: bigint,
    at: string,
    description: string,
    options: Readonly<{
      code?: string;
      categoryId?: string;
      lifecycle?: Lifecycle;
    }> = {},
  ): Promise<string> {
    const id = randomUUID();
    const lifecycle = options.lifecycle ?? 'active';
    await db().query(
      `INSERT INTO transactions (id, owner_id, account_id, kind,
         amount_minor_units, currency_code, currency_minor_unit_scale,
         occurred_at, lifecycle, archived_at, trashed_at, updated_at,
         category_id, description)
       VALUES ($1, $2, $3, $4, $5, $6, 2, $7, $8,
         CASE WHEN $10 = 'archived' THEN now() END,
         CASE WHEN $10 = 'trashed' THEN now() END, now(), $9, $11)`,
      [
        id,
        ownerId,
        accountId,
        kind,
        minor.toString(),
        options.code ?? 'BRL',
        at,
        lifecycle,
        options.categoryId ?? null,
        lifecycle,
        description,
      ],
    );
    return id;
  }

  async function forecastSources(
    ownerId: string,
    accountId: string,
  ): Promise<void> {
    await new CreateRecurrenceRuleUseCase(
      rules(),
      references(),
      calendar(),
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '50.00',
      categoryId: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Aluguel previsto',
      frequency: 'monthly',
      idempotencyKey: randomUUID(),
      kind: 'expense',
      mandatory: true,
      startOn: '2026-12-10',
    });
    await new CreateForecastEventUseCase(
      events(),
      references(),
      calendar(),
      clock,
      uuids,
    ).execute({
      accountId,
      actorId: ownerId,
      amount: '100.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Bônus previsto',
      dueOn: '2026-12-20',
      idempotencyKey: randomUUID(),
      kind: 'income',
      mandatory: false,
    });
  }

  async function seedOwnerA(): Promise<void> {
    await profile(ownerA);
    await account(a.brl, ownerA, 'Conta corrente', '100000');
    await account(a.usd, ownerA, 'Conta em dólar', '20000', 'USD');
    await category(a.food, ownerA);
    const at = (instant: string): string => `${instant}Z`;
    await entry(
      ownerA,
      a.brl,
      'income',
      500000n,
      at('2026-01-05T15:00:00'),
      'Salário janeiro',
    );
    await entry(
      ownerA,
      a.brl,
      'expense',
      23045n,
      at('2026-01-20T15:00:00'),
      'Mercado Central',
      { categoryId: a.food },
    );
    await entry(
      ownerA,
      a.brl,
      'expense',
      8990n,
      at('2026-03-03T15:00:00'),
      'Mercado do bairro',
      { categoryId: a.food, lifecycle: 'archived' },
    );
    await entry(
      ownerA,
      a.brl,
      'expense',
      99999n,
      at('2026-03-04T15:00:00'),
      'Mercado lixeira',
      { categoryId: a.food, lifecycle: 'trashed' },
    );
    await entry(
      ownerA,
      a.usd,
      'income',
      15000n,
      at('2026-02-10T15:00:00'),
      'Reembolso viagem',
      { code: 'USD' },
    );
    await entry(
      ownerA,
      a.usd,
      'expense',
      4000n,
      at('2026-04-11T15:00:00'),
      'Mercado Nova York',
      { code: 'USD' },
    );
    // 23:30 on 30 June in São Paulo, already July in UTC.
    await entry(
      ownerA,
      a.brl,
      'expense',
      1200n,
      at('2026-07-01T02:30:00'),
      'Mercado fim de junho',
      { categoryId: a.food },
    );
    await entry(
      ownerA,
      a.brl,
      'expense',
      4510n,
      at('2026-11-12T15:00:00'),
      'Mercado novembro',
      { categoryId: a.food },
    );
    await entry(
      ownerA,
      a.brl,
      'income',
      30000n,
      at('2026-11-25T15:00:00'),
      'Freela novembro',
    );

    // Card: a purchase of 120.35 and a declared invoice payment of 100.00.
    const card = await new CreateCreditCardUseCase(
      accounts(),
      cards(),
      clock,
      uuids,
    ).execute({
      actorId: ownerA,
      brand: 'Visa',
      closingDay: 28,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      dueDay: 7,
      limit: '5000.00',
      name: 'Cartão S11',
      paymentAccountId: a.brl,
    });
    a.card = card.id;
    await new RegisterCardPurchaseUseCase(
      cards(),
      new PrismaCardPurchaseRepository(prisma()),
      new PrismaCategoryRepository(prisma()),
      new CardCycleResolver(profiles(), holidays()),
      clock,
      uuids,
    ).execute({
      actorId: ownerA,
      amount: '120.35',
      cardId: a.card,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Compra no cartão',
      idempotencyKey: randomUUID(),
      occurredAt: new Date('2026-10-20T14:00:00.000Z'),
    });
    await new DeclareInvoiceSettlementUseCase(
      cards(),
      accounts(),
      new PrismaInvoiceSettlementRepository(prisma()),
      clock,
      uuids,
    ).execute({
      accountId: a.brl,
      actorId: ownerA,
      amount: '100.00',
      cardId: a.card,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      idempotencyKey: randomUUID(),
      invoiceClosesOn: '2026-10-28',
      paidAt: new Date('2026-11-05T13:00:00.000Z'),
    });

    // Investment: a 300.00 aporte from the BRL account, valued at 310.00.
    const investment = await new CreateInvestmentUseCase(
      investments(),
      clock,
      uuids,
    ).execute({
      actorId: ownerA,
      code: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      idempotencyKey: randomUUID(),
      institution: 'Corretora Exemplo',
      liquidity: { kind: 'daily' },
      name: 'CDB sintético',
      startDate: '2026-06-01',
      type: 'cdb',
    });
    a.investment = investment.id;
    await new RecordInvestmentEventUseCase(
      investments(),
      accounts(),
      new PrismaInvestmentEventRepository(prisma()),
      clock,
      uuids,
    ).execute({
      accountId: a.brl,
      actorId: ownerA,
      amount: '300.00',
      idempotencyKey: randomUUID(),
      investmentId: a.investment,
      kind: 'contribution',
      occurredAt: new Date('2026-06-10T15:00:00.000Z'),
      quantity: null,
      timeZone: 'America/Sao_Paulo',
      unitPrice: null,
    });
    await new ReportInvestmentCurrentValueUseCase(
      investments(),
      new PrismaInvestmentCurrentValueRepository(prisma()),
      new InvestmentCalendar(profiles(), clock),
      clock,
      uuids,
    ).execute({
      actorId: ownerA,
      amount: '310.00',
      expectedVersion: 0,
      idempotencyKey: randomUUID(),
      investmentId: a.investment,
      referenceDate: '2026-11-30',
    });

    await forecastSources(ownerA, a.brl);
    a.scenario = (
      await scenarios().create({
        actorId: ownerA,
        key: randomUUID(),
        name: 'Cenário A',
      })
    ).id;
  }

  /** Owner B: same terms, same amounts and same months as owner A. */
  async function seedOwnerB(): Promise<void> {
    await profile(ownerB);
    await account(b.brl, ownerB, 'Conta corrente', '77700');
    await category(b.food, ownerB);
    for (const [kind, minor, at, description, lifecycle] of [
      ['expense', 23045n, '2026-01-20T15:00:00Z', 'Mercado Central', 'active'],
      [
        'expense',
        55555n,
        '2026-11-12T15:00:00Z',
        'Mercado B exclusivo',
        'active',
      ],
      ['expense', 99999n, '2026-03-04T15:00:00Z', 'Mercado lixeira', 'trashed'],
      ['income', 30000n, '2026-11-25T15:00:00Z', 'Freela novembro', 'archived'],
    ] as const)
      bTransactions.add(
        await entry(ownerB, b.brl, kind, minor, at, description, {
          categoryId: b.food,
          lifecycle,
        }),
      );
    await forecastSources(ownerB, b.brl);
    b.scenario = (
      await scenarios().create({
        actorId: ownerB,
        key: randomUUID(),
        name: 'Cenário B',
      })
    ).id;
  }

  // ---- INV-022 -----------------------------------------------------------

  it('INV-022: creating, replaying, revising and deleting a scenario never changes real data, the base projection or another scenario', async () => {
    const manage = scenarios();
    const base = await views(ownerA);
    const otherOwn = plain(await manage.get(ownerA, a.scenario));
    const otherOwner = plain(await manage.get(ownerB, b.scenario));
    const unchanged = async (): Promise<void> => {
      expect(await views(ownerA)).toEqual(base);
      expect(plain(await manage.get(ownerA, a.scenario))).toEqual(otherOwn);
      expect(plain(await manage.get(ownerB, b.scenario))).toEqual(otherOwner);
    };

    // Creating copies the base projection into an independent snapshot.
    const key = randomUUID();
    const created = await manage.create({
      actorId: ownerA,
      key,
      name: 'Cenário editado',
    });
    await unchanged();
    const baseProjection = base.projection as {
      occurrences: readonly { id: string }[];
      totals: unknown;
    };
    expect(created.hypotheses.map(({ id }) => id)).toEqual(
      baseProjection.occurrences.map(({ id }) => id),
    );

    // Replaying the same key returns the same scenario and writes nothing.
    const replay = await manage.create({
      actorId: ownerA,
      key,
      name: 'Cenário editado',
    });
    expect(replay.id).toBe(created.id);
    await unchanged();

    // Every kind of hypothesis change, one revision at a time.
    const [first, second, third] = created.hypotheses;
    if (first === undefined || second === undefined || third === undefined)
      throw new Error('The base projection is too short.');
    let current: ForecastScenarioView = created;
    for (const [hypothesis, change] of [
      [first, { amount: '75.00' }],
      [first, { recurrence: 'monthly' }],
      [second, { present: false }],
      [third, { scheduledOn: '2027-02-15' }],
    ] as const) {
      current = await manage.revise({
        actorId: ownerA,
        change,
        id: created.id,
        occurrenceId: scenarioOccurrenceId(created.id, hypothesis),
        version: current.version,
      });
      await unchanged();
    }
    expect(current.version).toBe(5);
    // The simulation really moved: its totals left the base totals.
    expect(plain(current.projection.totals)).not.toEqual(baseProjection.totals);

    await manage.delete(ownerA, created.id, current.version);
    await unchanged();
    await expect(manage.get(ownerA, created.id)).rejects.toThrow(
      ForecastScenarioNotFoundError,
    );
    const left = await db().query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM forecast_scenario_revisions WHERE scenario_id = $1',
      [created.id],
    );
    expect(left.rows[0]?.count).toBe('0');
  });

  // ---- INV-036 -----------------------------------------------------------

  it("INV-036: owner B's data, ids, terms and cursors never reach owner A's search, journal, series, overview or scenarios", async () => {
    // Everything A reads is identical to what A read before B existed.
    expect(await views(ownerA)).toEqual(beforeB);
    // B's data is really there and readable by B: three of B's four
    // transactions match the term (the trashed one included).
    const theirs = await allSearchPages(ownerB, true);
    expect(theirs).toHaveLength(3);
    for (const item of theirs) expect(bTransactions.has(item.id)).toBe(true);
    expect(
      (await overview().execute(ownerB)).metrics.netWorth.nativeTotals,
    ).not.toHaveLength(0);

    // Search: a term only B has, and B's own cursor.
    expect(await allSearchPages(ownerA, true, 'Mercado B exclusivo')).toEqual(
      [],
    );
    const bFirst = await search().execute({
      actorId: ownerB,
      includeTrash: true,
      limit: 1,
      term,
    });
    expect(bFirst.nextCursor).not.toBeNull();
    const viaForeignCursor = await allSearchPages(
      ownerA,
      true,
      term,
      bFirst.nextCursor ?? undefined,
    );
    for (const item of viaForeignCursor) {
      expect(bTransactions.has(item.id)).toBe(false);
      expect(item.accountId).not.toBe(b.brl);
    }

    // Journal: B's ids alone match nothing; mixed with A's they add nothing.
    for (const filter of [
      { accountIds: [b.brl] },
      { categoryIds: [b.food] },
      { accountIds: [b.brl], lifecycle: 'trashed' as const },
    ]) {
      const page = await journal().execute({
        actorId: ownerA,
        ...year,
        ...filter,
      });
      expect(page.entries).toEqual([]);
      expect(page.totals).toEqual([]);
      expect(page.nextCursor).toBeNull();
    }
    const mixed = await allJournalPages({
      accountIds: [a.brl, b.brl],
      actorId: ownerA,
      categoryIds: [a.food, b.food],
      ...year,
      limit: 2,
    });
    const own = await allJournalPages({
      accountIds: [a.brl],
      actorId: ownerA,
      categoryIds: [a.food],
      ...year,
      limit: 2,
    });
    expect(plain(mixed)).toEqual(plain(own));
    // B's cursor only positions A's own selection.
    const bPage = await journal().execute({
      actorId: ownerB,
      ...year,
      limit: 1,
    });
    expect(bPage.nextCursor).not.toBeNull();
    const afterForeign = await allJournalPages({
      actorId: ownerA,
      ...year,
      cursor: bPage.nextCursor ?? undefined,
      limit: 2,
    });
    for (const { transaction } of afterForeign.entries)
      expect(transaction.toSnapshot().ownerId).toBe(ownerA);
    for (const totals of afterForeign.totals)
      expect(plain(totals)).toEqual(
        plain(
          (await journal().execute({ actorId: ownerA, ...year, limit: 1 }))
            .totals,
        ),
      );

    // Series: B's account and category read as zero for A.
    for (const filter of [{ accountIds: [b.brl] }, { categoryIds: [b.food] }]) {
      const foreign = await series(ownerA, filter);
      for (const { points } of foreign.series)
        for (const point of points) {
          expect(point.income.isZero()).toBe(true);
          expect(point.expense.isZero()).toBe(true);
          if (filter.accountIds !== undefined)
            expect(point.balance.isZero()).toBe(true);
        }
    }

    // Scenarios: B's scenario is not listed, read, revised or deleted by A.
    const manage = scenarios();
    const bScenario = plain(await manage.get(ownerB, b.scenario));
    expect((await manage.list(ownerA)).map(({ id }) => id)).not.toContain(
      b.scenario,
    );
    const [hypothesis] = (await manage.get(ownerB, b.scenario)).hypotheses;
    if (hypothesis === undefined) throw new Error('B has no hypothesis.');
    await expect(manage.get(ownerA, b.scenario)).rejects.toThrow(
      ForecastScenarioNotFoundError,
    );
    await expect(
      manage.revise({
        actorId: ownerA,
        change: { amount: '1.00' },
        id: b.scenario,
        occurrenceId: scenarioOccurrenceId(b.scenario, hypothesis),
        version: 1,
      }),
    ).rejects.toThrow(ForecastScenarioNotFoundError);
    await expect(manage.delete(ownerA, b.scenario, 1)).rejects.toThrow(
      ForecastScenarioNotFoundError,
    );
    expect(plain(await manage.get(ownerB, b.scenario))).toEqual(bScenario);
  });

  // ---- CA-018: reconciliation -------------------------------------------

  it.each([
    { name: 'no filter' },
    { name: 'the BRL account', account: 'brl' },
    { name: 'the USD account', account: 'usd' },
    { name: 'a category with the BRL account', account: 'brl', food: true },
  ] as const)(
    'CA-018: series income and expense equal the journal totals of every month and year ($name)',
    async (filter) => {
      const accountIds = 'account' in filter ? [a[filter.account]] : undefined;
      const categoryIds = 'food' in filter ? [a.food] : undefined;
      let nonZero = 0;
      for (const granularity of ['month', 'year'] as const) {
        const result = await series(ownerA, {
          accountIds,
          categoryIds,
          granularity,
        });
        expect(result.series.length).toBeGreaterThan(0);
        const buckets = result.series[0]?.points ?? [];
        expect(buckets).toHaveLength(granularity === 'month' ? 12 : 1);
        for (const bucket of buckets) {
          const page = await journal().execute({
            accountIds,
            actorId: ownerA,
            categoryIds,
            from: bucket.from.toString(),
            limit: 1,
            to: bucket.to.toString(),
          });
          for (const { currency: code, points } of result.series) {
            const point = points.find(({ key }) => key === bucket.key);
            const total = totalOf(page.totals, code.code);
            expect(point?.income.toDecimal()).toBe(
              total?.inflow.toDecimal() ?? '0.00',
            );
            expect(point?.expense.toDecimal()).toBe(
              total?.outflow.toDecimal() ?? '0.00',
            );
            expect(point?.net.toDecimal()).toBe(
              total?.net.toDecimal() ?? '0.00',
            );
            if (point !== undefined && !point.expense.isZero()) nonZero += 1;
          }
        }
      }
      expect(nonZero).toBeGreaterThan(0);
    },
  );

  it.each([
    { sort: 'date', direction: 'asc' },
    { sort: 'date', direction: 'desc' },
    { sort: 'amount', direction: 'asc' },
    { sort: 'amount', direction: 'desc' },
  ] as const)(
    'CA-018: journal pages summed over every cursor equal the totals of the whole selection ($sort $direction)',
    async ({ sort, direction }) => {
      for (const filter of [
        {},
        { categoryIds: [a.food] },
        { lifecycle: 'trashed' as const },
        { debt: true },
      ]) {
        const { entries, totals } = await allJournalPages({
          actorId: ownerA,
          ...year,
          ...filter,
          direction,
          limit: 2,
          sort,
        });
        const ids = entries.map(({ transaction }) => transaction.id);
        expect(new Set(ids).size).toBe(ids.length);
        // Totals cover the whole selection: equal on every page.
        const [first] = totals;
        if (first === undefined) throw new Error('No page.');
        for (const page of totals) expect(plain(page)).toEqual(plain(first));
        const summed = new Map<
          string,
          { inflow: bigint; outflow: bigint; count: number }
        >();
        for (const { transaction } of entries) {
          const { amount } = transaction;
          const current = summed.get(amount.currency.code) ?? {
            count: 0,
            inflow: 0n,
            outflow: 0n,
          };
          const units = amount.toMinorUnits();
          summed.set(amount.currency.code, {
            count: current.count + 1,
            inflow:
              current.inflow +
              (transaction.toSnapshot().kind === 'income' ? units : 0n),
            outflow:
              current.outflow +
              (transaction.toSnapshot().kind === 'expense' ? units : 0n),
          });
        }
        expect(
          first
            .map(({ inflow, outflow, net, count }) => ({
              code: inflow.currency.code,
              count,
              inflow: inflow.toMinorUnits(),
              net: net.toMinorUnits(),
              outflow: outflow.toMinorUnits(),
            }))
            .sort((left, right) => left.code.localeCompare(right.code)),
        ).toEqual(
          [...summed.entries()]
            .map(([code, { count, inflow, outflow }]) => ({
              code,
              count,
              inflow,
              net: inflow - outflow,
              outflow,
            }))
            .sort((left, right) => left.code.localeCompare(right.code)),
        );
      }
    },
  );

  it('CA-018 / INV-006 / INV-012 / INV-029: the last series balance equals the overview, the balance summary and the initial balance plus the journal', async () => {
    const result = await series(ownerA);
    const owned = await summary().execute(ownerA);
    const view: WealthOverview = await overview().execute(ownerA);
    const book = (code: string): bigint => {
      let total = 0n;
      for (const metric of [view.metrics.available, view.metrics.saved])
        for (const { amount } of metric.nativeTotals)
          if (amount.currency.code === code) total += amount.toMinorUnits();
      return total;
    };
    const fullYear = await journal().execute({
      actorId: ownerA,
      ...year,
      limit: 1,
    });
    const initial = await db().query<{ code: string; minor: string }>(
      `SELECT currency_code AS code,
              SUM(initial_balance_minor_units)::text AS minor
         FROM accounts WHERE owner_id = $1 AND lifecycle <> 'trashed'
        GROUP BY currency_code`,
      [ownerA],
    );
    // Literal check of the dataset: the trash stays out, the archive counts.
    expect(owned.totalsByCurrency.map((money) => plain(money)).sort()).toEqual([
      '310.00 USD/2',
      '5522.55 BRL/2',
    ]);
    for (const total of owned.totalsByCurrency) {
      const code = total.currency.code;
      const last = currency(result, code).points.at(-1);
      expect(last?.key).toBe('2026-12');
      expect(last?.balance.toDecimal()).toBe(total.toDecimal());
      expect(book(code)).toBe(total.toMinorUnits());
      const opening = BigInt(
        initial.rows.find((row) => row.code === code)?.minor ?? '0',
      );
      expect(
        opening + (totalOf(fullYear.totals, code)?.net.toMinorUnits() ?? 0n),
      ).toBe(total.toMinorUnits());
    }

    // Same accounts: one account at a time.
    const perAccount = await availability().execute(ownerA);
    for (const [accountId, code] of [
      [a.brl, 'BRL'],
      [a.usd, 'USD'],
    ] as const) {
      const selected = await series(ownerA, { accountIds: [accountId] });
      const balance = (await balances().execute(accountId, ownerA)).toDecimal();
      expect(currency(selected, code).points.at(-1)?.balance.toDecimal()).toBe(
        balance,
      );
      expect(
        perAccount.accounts
          .find((item) => item.accountId === accountId)
          ?.availability.book.toDecimal(),
      ).toBe(balance);
    }

    // The investment position of the last bucket is the overview's invested.
    const position = currency(result, 'BRL').points.at(-1)?.investmentPosition;
    expect(position?.toDecimal()).toBe('310.00');
    expect(
      view.metrics.invested.nativeTotals.map(({ amount }) => plain(amount)),
    ).toEqual([plain(position)]);

    // INV-012: net worth = book + invested - debts, per original currency.
    const native = (
      metric: WealthOverview['metrics'][keyof WealthOverview['metrics']],
      code: string,
    ): bigint =>
      metric.nativeTotals
        .filter(({ amount }) => amount.currency.code === code)
        .reduce((sum, { amount }) => sum + amount.toMinorUnits(), 0n);
    const { debts, invested, netWorth } = view.metrics;
    expect(native(debts, 'BRL')).toBeGreaterThan(0n);
    for (const code of ['BRL', 'USD'])
      expect(native(netWorth, code)).toBe(
        book(code) + native(invested, code) - native(debts, code),
      );
    // INV-029 / INV-049: without a USD quote the USD part keeps its original
    // amount and is reported as missing, never as zero.
    expect(native(netWorth, 'USD')).toBe(31000n);
    expect(netWorth.coverage).toBe('partial');
    expect(netWorth.missingQuoteCount).toBeGreaterThan(0);
  });

  it('RF-070 / CA-018: search finds the same active and archived records the journal lists; the trash only with the trash', async () => {
    const matching = (entries: readonly JournalEntry[]): string[] =>
      entries
        .filter(({ transaction }) =>
          foldSearchText(transaction.toSnapshot().description ?? '').includes(
            term,
          ),
        )
        .map(({ transaction }) => transaction.id)
        .sort();
    const listed = matching(
      (await allJournalPages({ actorId: ownerA, ...year, limit: 3 })).entries,
    );
    const trashed = matching(
      (
        await allJournalPages({
          actorId: ownerA,
          ...year,
          lifecycle: 'trashed',
          limit: 3,
        })
      ).entries,
    );
    expect(listed).toHaveLength(5);
    expect(trashed).toHaveLength(1);

    const found = (items: readonly OwnedRecordSummary[]): string[] =>
      items
        .filter(({ type }) => type === 'transaction')
        .map(({ id }) => id)
        .sort();
    const ordinary = await allSearchPages(ownerA, false);
    expect(found(ordinary)).toEqual(listed);
    expect(ordinary.some(({ lifecycle }) => lifecycle === 'archived')).toBe(
      true,
    );
    expect(ordinary.some(({ lifecycle }) => lifecycle === 'trashed')).toBe(
      false,
    );
    const withTrash = await allSearchPages(ownerA, true);
    expect(found(withTrash)).toEqual([...listed, ...trashed].sort());
    expect(
      withTrash.filter(({ inTrash }) => inTrash).map(({ id }) => id),
    ).toEqual(trashed);
  });

  it('ADR-049 / ADR-050 vs INV-015: the card invoice payment is an expense in the journal and the series and is left out of the period view', async () => {
    const settled = await journal().execute({
      actorId: ownerA,
      debt: true,
      ...year,
    });
    expect(settled.entries).toHaveLength(1);
    const payment = settled.entries[0];
    expect(payment?.cardSettlement).toBe(true);
    expect(totalOf(settled.totals, 'BRL')?.outflow.toDecimal()).toBe('100.00');

    const november = { from: '2026-11-01', to: '2026-12-01' };
    const journalNovember = totalOf(
      (await journal().execute({ actorId: ownerA, ...november })).totals,
      'BRL',
    );
    const seriesNovember = currency(await series(ownerA), 'BRL').points.find(
      ({ key }) => key === '2026-11',
    );
    const period = await temporal().execute(ownerA, 'month', '2026-11-01');
    const periodTotal = period.totals.find(
      ({ currencyCode }) => currencyCode === 'BRL',
    );

    // Journal and series: 45.10 + the 100.00 invoice payment.
    expect(journalNovember?.outflow.toDecimal()).toBe('145.10');
    expect(seriesNovember?.expense.toDecimal()).toBe('145.10');
    // Period view: the payment is listed but is neither income nor expense.
    expect(periodTotal).toEqual({
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      expense: '45.10',
      income: '300.00',
    });
    const listedInPeriod = period.days
      .flatMap(({ transactions }) => transactions)
      .find(({ transaction }) => transaction.id === payment?.transaction.id);
    expect(listedInPeriod?.cardSettlement).toBe(true);
    // The difference is exactly the invoice payment, nothing else.
    expect(
      (journalNovember?.outflow.toMinorUnits() ?? 0n) -
        Money.fromDecimal(periodTotal?.expense ?? '0.00', brl).toMinorUnits(),
    ).toBe(payment?.transaction.amount.toMinorUnits());
    expect(journalNovember?.inflow.toDecimal()).toBe(periodTotal?.income);

    // The same rule for the account leg of an aporte (ADR-050).
    const june = totalOf(
      (
        await journal().execute({
          actorId: ownerA,
          from: '2026-06-01',
          to: '2026-07-01',
        })
      ).totals,
      'BRL',
    );
    const periodJune = (
      await temporal().execute(ownerA, 'month', '2026-06-01')
    ).totals.find(({ currencyCode }) => currencyCode === 'BRL');
    expect(june?.outflow.toDecimal()).toBe('312.00');
    expect(periodJune?.expense).toBe('12.00');
  });
});
