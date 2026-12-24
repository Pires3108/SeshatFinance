import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

import {
  BuildExportUseCase,
  EXPORT_CONTRACT,
  EXPORT_SETS,
  ExportFilterNotFoundError,
  ExportTooLargeError,
  serializeExportCsv,
  serializeExportJson,
  serializeExportXlsx,
  type ExportDocument,
  type ExportManifest,
  type ExportSelectionInput,
  type ExportSetName,
  type ExportValue,
} from '@seshat/application';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/create-prisma-client.js';
import { PrismaExportSnapshotReader } from './prisma-export-snapshot-reader.js';

/**
 * US-082 (SESHAT-98), INV-035, RN-045: two holders own the same kind of data
 * in the same period, with one record or more in every exported table, plus
 * archived, trashed and eliminated records.
 */
const prefixA = 'aaaaaaaa';
const prefixB = 'bbbbbbbb';
const prefixPaged = 'cccccccc';
const prefixReversed = 'dddddddd';
const generatedAt = new Date('2026-12-22T15:00:00.000Z');
const created = new Date('2026-01-02T03:04:05.678Z');
/** 22:30 of 5 October in São Paulo. */
const lateEvening = new Date('2026-10-06T01:30:00.000Z');
const noon = new Date('2026-10-20T15:00:00.000Z');
const brl = { currencyCode: 'BRL', currencyMinorUnitScale: 2 };
const brlSnapshot = { code: 'BRL', minorUnitScale: 2 };
const timeZone = 'America/Sao_Paulo';
/** Far above Number.MAX_SAFE_INTEGER; a float would change it. */
const hugeMinorUnits = '123456789012345678901234567890101';
const document = '123.456.789-09';
const fingerprint = 'f0'.repeat(32);

const uid = (prefix: string, value: number): string =>
  `${prefix}-0000-4000-8000-${String(value).padStart(12, '0')}`;
const day = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** Local numbers of the synthetic records; each holder has its own prefix. */
const n = {
  owner: 1,
  counterparty: 10,
  mergedCounterparty: 11,
  eliminatedCounterparty: 12,
  category: 20,
  subcategory: 21,
  archivedCategory: 22,
  tag: 30,
  costCenter: 31,
  account: 40,
  archivedAccount: 41,
  trashedAccount: 42,
  card: 50,
  batch: 51,
  template: 52,
  expense: 100,
  transferOut: 101,
  transferIn: 102,
  adjustmentEntry: 103,
  refundEntry: 104,
  settlementEntry: 105,
  investmentEntry: 106,
  confirmedEntry: 107,
  trashedEntry: 108,
  eliminatedEntry: 109,
  trashedAccountEntry: 110,
  trashedTransferOut: 111,
  trashedTransferIn: 112,
  eliminatedAdjustmentEntry: 113,
  trashedRefundEntry: 114,
  trashedSettlementEntry: 115,
  transfer: 200,
  trashedTransfer: 203,
  eliminatedAdjustment: 204,
  trashedRefund: 205,
  adjustment: 201,
  refund: 202,
  purchase: 210,
  plan: 211,
  installment: 212,
  planChange: 213,
  invoice: 214,
  settlement: 215,
  trashedSettlement: 216,
  loan: 220,
  loanEvent: 221,
  loanReversal: 222,
  goal: 230,
  budget: 231,
  investment: 240,
  investmentEvent: 241,
  rule: 250,
  forecastEvent: 251,
  trashedForecastEvent: 252,
  orphanForecastEvent: 255,
  resolution: 253,
  scenario: 254,
  quote: 260,
  holiday: 261,
  timeZoneChange: 262,
  author: 900,
  idempotency: 901,
} as const;

type Exported = Readonly<{
  text: string;
  manifest: ExportManifest;
  data: Readonly<
    Partial<Record<ExportSetName, readonly Record<string, ExportValue>[]>>
  >;
}>;

describe('authorized export in PostgreSQL (US-082, INV-035)', () => {
  let stop: (() => Promise<void>) | undefined;
  let client: PrismaClient | undefined;

  beforeAll(async (): Promise<void> => {
    const container = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('seshat_test')
      .withUsername('seshat_test')
      .withPassword('synthetic-test-password')
      .start();
    stop = async (): Promise<void> => container.stop().then(() => undefined);
    const migrationClient = new Client({
      connectionString: container.getConnectionUri(),
    });
    await migrationClient.connect();
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directoryName of (await readdir(migrations)).sort()) {
      if (!/^\d/u.test(directoryName)) continue;
      await migrationClient.query(
        await readFile(
          new URL(`${directoryName}/migration.sql`, migrations),
          'utf8',
        ),
      );
    }
    await migrationClient.end();
    client = createPrismaClient(container.getConnectionUri());
    await seed(client, prefixA);
    await seed(client, prefixB);
  }, 180_000);

  afterAll(async (): Promise<void> => {
    await client?.$disconnect();
    await stop?.();
  });

  function prisma(): PrismaClient {
    if (client === undefined) throw new Error('PostgreSQL unavailable.');
    return client;
  }

  function run<Result>(
    prefix: string,
    input: ExportSelectionInput,
    consume: (built: ExportDocument) => Promise<Result>,
    maxRecords?: number,
  ): Promise<Result> {
    return new BuildExportUseCase(
      new PrismaExportSnapshotReader(prisma()),
      { now: () => generatedAt },
      maxRecords,
    ).execute(uid(prefix, n.owner), { timeZone, ...input }, consume);
  }

  async function exportJson(
    prefix: string,
    input: ExportSelectionInput,
  ): Promise<Exported> {
    const text = await run(prefix, input, (built) =>
      joined(serializeExportJson(built)),
    );
    return { ...(JSON.parse(text) as Omit<Exported, 'text'>), text };
  }

  const numbers = (exported: Exported, set: ExportSetName): number[] =>
    (exported.data[set] ?? []).map(numberOf);

  it.each([
    [prefixA, prefixB],
    [prefixB, prefixA],
  ])(
    'exports every set of holder %s and nothing of holder %s',
    async (own, foreign) => {
      const exported = await exportJson(own, { sets: EXPORT_SETS });
      expect(Object.keys(exported.data)).toEqual([...EXPORT_SETS]);
      for (const set of EXPORT_SETS)
        expect(exported.data[set]?.length, set).toBeGreaterThan(0);
      expect(exported.text).not.toContain(foreign);
      // Neither the holder nor technical, secret or eliminated content.
      for (const hidden of [
        uid(own, n.owner),
        uid(own, n.author),
        uid(own, n.idempotency),
        uid(own, n.eliminatedCounterparty),
        uid(own, n.eliminatedEntry),
        uid(own, n.trashedEntry),
        uid(own, n.trashedAccount),
        uid(own, n.trashedAccountEntry),
        uid(own, n.trashedTransfer),
        uid(own, n.eliminatedAdjustment),
        uid(own, n.trashedRefund),
        uid(own, n.trashedSettlement),
        uid(own, n.trashedForecastEvent),
        document,
        fingerprint,
      ])
        expect(exported.text).not.toContain(hidden);
      expectClosed(exported);
    },
  );

  it('keeps identifiers, exact money, dates, state and nulls', async () => {
    const { data } = await exportJson(prefixA, {
      sets: ['transactions', 'accounts', 'counterparties'],
    });
    const byNumber = (
      set: ExportSetName,
      number: number,
    ): Record<string, ExportValue> | undefined =>
      data[set]?.find((row) => row.id === uid(prefixA, number));
    expect(byNumber('transactions', n.expense)).toEqual({
      account_id: uid(prefixA, n.account),
      amount: { amount: '10.25', currency: 'BRL' },
      archived_at: null,
      category_id: uid(prefixA, n.category),
      civil_date: '2026-10-05',
      cost_center_id: uid(prefixA, n.costCenter),
      counterparty_id: uid(prefixA, n.counterparty),
      counterparty_name: null,
      created_at: created.toISOString(),
      description: '=HYPERLINK("http://example.invalid")',
      external_id: 'FIT-1',
      id: uid(prefixA, n.expense),
      import_batch_id: uid(prefixA, n.batch),
      inclusion: 'selected',
      kind: 'expense',
      lifecycle: 'active',
      nature: 'ordinary',
      observations: null,
      occurred_at: lateEvening.toISOString(),
      subcategory_id: uid(prefixA, n.subcategory),
      subscription: false,
      tag_ids: [uid(prefixA, n.tag)],
      time_zone: timeZone,
      trashed_at: null,
      updated_at: created.toISOString(),
    });
    expect(byNumber('accounts', n.account)?.initial_balance).toEqual({
      amount: '1234567890123456789012345678901.01',
      currency: 'BRL',
    });
    expect(byNumber('accounts', n.archivedAccount)?.lifecycle).toBe('archived');
    expect(byNumber('counterparties', n.counterparty)?.document_masked).toBe(
      '***09',
    );
    expect(
      Object.fromEntries(
        (data.transactions ?? []).map((row) => [numberOf(row), row.nature]),
      ),
    ).toEqual({
      [n.adjustmentEntry]: 'balance-adjustment',
      [n.confirmedEntry]: 'ordinary',
      [n.expense]: 'ordinary',
      [n.investmentEntry]: 'investment-event',
      [n.refundEntry]: 'refund',
      [n.settlementEntry]: 'invoice-settlement',
      [n.transferIn]: 'transfer-in',
      [n.transferOut]: 'transfer-out',
    });
  });

  it('selects the period by the civil date of each record', async () => {
    const october5 = await exportJson(prefixA, {
      from: '2026-10-05',
      sets: ['transactions', 'refund_links', 'card_purchases'],
      toExclusive: '2026-10-06',
    });
    expect(numbers(october5, 'transactions')).toContain(n.expense);
    expect(
      (october5.data.transactions ?? [])
        .filter((row) => row.inclusion === 'selected')
        .map((row) => row.id),
    ).toEqual([uid(prefixA, n.expense)]);
    expect(numbers(october5, 'refund_links')).toEqual([n.refund]);
    expect(numbers(october5, 'card_purchases')).toEqual([n.purchase]);
    // The UTC date of the same records is 6 October: outside this period.
    const october6 = await exportJson(prefixA, {
      from: '2026-10-06',
      sets: ['transactions', 'refund_links', 'card_purchases'],
      toExclusive: '2026-10-07',
    });
    expect(october6.data).toEqual({
      card_purchases: [],
      refund_links: [],
      transactions: [],
    });
  });

  it('combines account, category and counterparty filters', async () => {
    const selected = async (
      input: ExportSelectionInput,
    ): Promise<readonly number[]> =>
      (
        (await exportJson(prefixA, { ...input, sets: ['transactions'] })).data
          .transactions ?? []
      ).map(numberOf);
    expect(
      await selected({ accountIds: [uid(prefixA, n.archivedAccount)] }),
    ).toEqual([n.transferIn]);
    for (const input of [
      { categoryIds: [uid(prefixA, n.subcategory)] },
      { categoryIds: [uid(prefixA, n.category)] },
      { counterpartyIds: [uid(prefixA, n.counterparty)] },
    ])
      expect(await selected(input)).toEqual([n.expense]);
    expect(
      await selected({
        accountIds: [uid(prefixA, n.archivedAccount)],
        categoryIds: [uid(prefixA, n.category)],
      }),
    ).toEqual([]);
  });

  it('exports the notice preferences in JSON and CSV, and no notice', async () => {
    const input = { sets: ['notification_preferences'] };
    const { data, text } = await exportJson(prefixA, input);
    const updatedAt = created.toISOString();
    expect(data).toEqual({
      notification_preferences: [
        {
          card_invoice: false,
          goal: true,
          inclusion: 'selected',
          negative_balance: true,
          obligation: true,
          updated_at: updatedAt,
        },
      ],
    });
    expect(text).not.toContain(uid(prefixA, n.owner));
    const csvOf = (prefix: string): Promise<string> =>
      run(prefix, input, async (built) => {
        const file = serializeExportCsv(built).find(
          ({ name }) => name === 'notification_preferences.csv',
        );
        return file === undefined ? '' : joined(file.chunks());
      });
    const header =
      'negative_balance,card_invoice,obligation,goal,updated_at,updated_at_br,inclusion';
    const [first, row = ''] = (await csvOf(prefixA)).split('\r\n');
    expect(first).toBe(header);
    expect(row.startsWith(`true,false,true,true,${updatedAt},`)).toBe(true);
    // A holder who never changed them has no row, and the set stays valid.
    const untouched = '9999eeee';
    await prisma().userProfile.create({
      data: { id: uid(untouched, n.owner), updatedAt: created },
    });
    expect((await exportJson(untouched, input)).data).toEqual({
      notification_preferences: [],
    });
    expect(await csvOf(untouched)).toBe(`${header}\r\n`);
  });

  it('answers a foreign filter id exactly like an unknown one', async () => {
    const failures = await Promise.all(
      [uid(prefixB, n.account), randomUUID()].map((id) =>
        exportJson(prefixA, {
          accountIds: [id],
          sets: ['transactions'],
        }).catch((error: unknown) => error),
      ),
    );
    expect(failures[0]).toBeInstanceOf(ExportFilterNotFoundError);
    expect(failures[1]).toEqual(failures[0]);
  });

  it('exports the trash only on request and never the eliminated records', async () => {
    const sets = ['transactions', 'forecast_events', 'accounts'];
    const trash = await exportJson(prefixA, { sets, states: ['trashed'] });
    expect(
      (trash.data.transactions ?? [])
        .filter((row) => row.inclusion === 'selected')
        .map(numberOf)
        .sort(),
    ).toEqual([
      n.trashedEntry,
      n.trashedAccountEntry,
      n.trashedTransferOut,
      n.trashedTransferIn,
      n.trashedRefundEntry,
      n.trashedSettlementEntry,
    ]);
    expect(numbers(trash, 'forecast_events')).toEqual([n.trashedForecastEvent]);
    expect(numbers(trash, 'accounts')).toContain(n.trashedAccount);
    const everything = await exportJson(prefixA, {
      sets: EXPORT_SETS,
      states: ['active', 'archived', 'trashed'],
    });
    expect(everything.text).not.toContain(uid(prefixA, n.eliminatedEntry));
    expect(everything.text).not.toContain(
      uid(prefixA, n.eliminatedCounterparty),
    );
    expectClosed(everything);
  });

  it('counts what the trash and the elimination leave out', async () => {
    const sets = [
      'transactions',
      'transfers',
      'balance_adjustments',
      'refund_links',
      'invoice_settlements',
      'goal_contributions',
      'forecast_events',
    ];
    const count = (field: string, records = 1): object => ({
      field,
      reason: 'relation_unavailable',
      records,
    });
    const summaries = async (
      input: ExportSelectionInput,
    ): Promise<Record<string, ExportManifest['sets'][number]>> =>
      Object.fromEntries(
        (await exportJson(prefixA, { sets, ...input })).manifest.sets.map(
          (set) => [set.name, set],
        ),
      );
    const usual = await summaries({});
    // An active entry of an account in the trash.
    expect(usual.transactions?.omitted).toEqual([count('account_id')]);
    // Both legs in the trash: no active entry would have shown it.
    expect(usual.transfers).toMatchObject({
      omitted: [count('source_transaction_id')],
      selected: 1,
    });
    expect(usual.balance_adjustments).toMatchObject({
      omitted: [count('transaction_id')],
      selected: 1,
    });
    expect(usual.refund_links).toMatchObject({
      omitted: [count('expense_transaction_id')],
      selected: 1,
    });
    expect(usual.invoice_settlements).toMatchObject({
      omitted: [count('transaction_id')],
      selected: 1,
    });
    expect(usual.goal_contributions).toMatchObject({
      omitted: [count('source_transaction_id')],
      selected: 1,
    });
    // The relation to the account is optional: only the id goes away.
    expect(usual.forecast_events).toMatchObject({
      cleared: [count('account_id')],
      omitted: [],
      selected: 2,
    });

    // The filters also choose what is counted.
    const none = await summaries({
      from: '1990-01-01',
      toExclusive: '1990-02-01',
    });
    expect(none.transfers?.omitted).toEqual([]);

    const withTrash = await summaries({
      states: ['active', 'archived', 'trashed'],
    });
    expect(withTrash.transactions?.omitted).toEqual([]);
    expect(withTrash.transfers).toMatchObject({ omitted: [], selected: 2 });
    for (const set of [
      'refund_links',
      'invoice_settlements',
      'goal_contributions',
    ])
      expect(withTrash[set], set).toMatchObject({ omitted: [], selected: 2 });
    expect(withTrash.forecast_events?.cleared).toEqual([]);
    // Eliminated records do not return even with the trash.
    expect(withTrash.balance_adjustments?.omitted).toEqual([
      count('transaction_id'),
    ]);
    // Links follow the state of their entry.
    expect((await summaries({ states: ['trashed'] })).transfers?.selected).toBe(
      1,
    );
  });

  it('filters the parts of loans and plans by their own date', async () => {
    const inclusions = async (
      from: string,
      toExclusive: string,
    ): Promise<Record<string, string[]>> => {
      const { data } = await exportJson(prefixA, {
        from,
        sets: [
          'loans',
          'loan_installments',
          'loan_events',
          'card_purchases',
          'card_installment_plans',
          'card_installments',
          'card_installment_plan_changes',
        ],
        toExclusive,
      });
      return Object.fromEntries(
        Object.entries(data)
          .filter(([, rows]) => rows.length > 0)
          .map(([set, rows]) => [
            set,
            rows.map(({ inclusion }) =>
              typeof inclusion === 'string' ? inclusion : '',
            ),
          ]),
      );
    };
    // Contracted on 1 October, due and paid on 1 November.
    expect(await inclusions('2026-11-01', '2026-11-02')).toMatchObject({
      loan_events: ['selected'],
      loan_installments: ['selected'],
      loans: ['reference'],
    });
    // The contract day alone does not bring the later payment.
    const contract = await inclusions('2026-10-01', '2026-10-02');
    expect(contract).toEqual({
      counterparties: ['reference'],
      loans: ['selected'],
    });
    // A reversal has no declared date: the instant it was recorded counts.
    expect(await inclusions('2026-12-03', '2026-12-04')).toMatchObject({
      loan_events: ['reference', 'selected'],
      loans: ['reference'],
    });
    // A plan has the date of its purchase, not of its registration.
    expect(await inclusions('2026-10-05', '2026-10-06')).toMatchObject({
      card_installment_plans: ['selected'],
      card_purchases: ['selected'],
    });
    // Bought on 5 October, in the invoice that closes on 10 October.
    expect(await inclusions('2026-10-10', '2026-10-11')).toMatchObject({
      card_installment_plans: ['reference'],
      card_installments: ['selected'],
      card_purchases: ['reference'],
    });
    // The change was recorded on 2 January.
    expect(await inclusions('2026-01-02', '2026-01-03')).toMatchObject({
      card_installment_plan_changes: ['selected'],
      card_installment_plans: ['reference'],
      card_purchases: ['reference'],
    });
  });

  it('masks the account number in the name of an imported file', async () => {
    const { data } = await exportJson(prefixA, { sets: ['import_batches'] });
    expect(data.import_batches?.map((row) => row.file_name)).toEqual([
      'extrato_***.csv',
    ]);
  });

  it('exports a reversed batch and counts what referred to its eliminated entries (US-080)', async () => {
    const id = (value: number): string => uid(prefixReversed, value);
    const reversedAt = new Date('2026-12-20T15:00:00.000Z');
    await prisma().account.create({
      data: accountData(prefixReversed, n.account, 'active'),
    });
    await prisma().importBatch.create({
      data: {
        ...brl,
        accountId: id(n.account),
        confirmedAt: created,
        contentSha256: fingerprint,
        createdAt: created,
        fileName: 'extrato.csv',
        format: 'csv',
        id: id(n.batch),
        invalidRows: 0,
        ownerId: id(n.owner),
        reversedAt,
        status: 'reversed',
        totalRows: 1,
        updatedAt: reversedAt,
        validRows: 1,
        version: 3,
      },
    });
    await prisma().transaction.create({
      data: {
        ...entryData(prefixReversed, n.expense, 'expense', '1025'),
        eliminatedAt: reversedAt,
        importBatchId: id(n.batch),
        lifecycle: 'trashed',
        trashedAt: reversedAt,
      },
    });
    // A refund the owner moved to the trash so that the batch could go.
    await prisma().transaction.create({
      data: {
        ...entryData(prefixReversed, n.refundEntry, 'income', '25'),
        lifecycle: 'trashed',
        trashedAt: created,
      },
    });
    await prisma().refundLink.create({
      data: {
        createdAt: created,
        entryTransactionId: id(n.refundEntry),
        expenseTransactionId: id(n.expense),
        id: id(1),
        idempotencyKey: randomUUID(),
        kind: 'refund',
        ownerId: id(n.owner),
        requestFingerprint: fingerprint,
      },
    });

    const exported = await exportJson(prefixReversed, {
      sets: ['import_batches', 'transactions', 'refund_links'],
      states: ['active', 'archived', 'trashed'],
    });
    expect(exported.data.import_batches).toMatchObject([
      {
        confirmed_at: created.toISOString(),
        id: id(n.batch),
        reversed_at: reversedAt.toISOString(),
        status: 'reversed',
      },
    ]);
    expect(numbers(exported, 'transactions')).toEqual([n.refundEntry]);
    expect(exported.data.refund_links).toEqual([]);
    expect(
      exported.manifest.sets.find(({ name }) => name === 'refund_links')
        ?.omitted,
    ).toEqual([
      {
        field: 'expense_transaction_id',
        reason: 'relation_unavailable',
        records: 1,
      },
    ]);
    expect(exported.text).not.toContain(id(n.expense));
    expectClosed(exported);
  });

  it('keeps an empty period valid in JSON and CSV', async () => {
    const input = {
      from: '1990-01-01',
      sets: ['transactions'],
      toExclusive: '1990-02-01',
    };
    expect((await exportJson(prefixA, input)).data).toEqual({
      transactions: [],
    });
    const files = await run(prefixA, input, async (built) =>
      Promise.all(
        serializeExportCsv(built).map(async (file) => ({
          name: file.name,
          text: await joined(file.chunks()),
        })),
      ),
    );
    expect(files.map(({ name }) => name)).toEqual([
      'manifest.json',
      'transactions.csv',
    ]);
    expect(files[1]?.text).toMatch(/^id,account_id,[^\r\n]*,inclusion\r\n$/u);
  });

  it('neutralizes a formula stored in a description in CSV only', async () => {
    const csv = await run(
      prefixA,
      { sets: ['transactions'] },
      async (built) => {
        const file = serializeExportCsv(built).find(
          ({ name }) => name === 'transactions.csv',
        );
        return file === undefined ? '' : joined(file.chunks());
      },
    );
    expect(csv).toContain(`,"'=HYPERLINK(""http://example.invalid"")",`);
    expect(csv).not.toMatch(/[,"]=HYPERLINK/u);
  });

  it.each([
    [prefixA, prefixB, 'entities'],
    [prefixB, prefixA, 'entities'],
    [prefixA, prefixB, 'single'],
    [prefixB, prefixA, 'single'],
  ] as const)(
    'writes the records of holder %s and nothing of holder %s in XLSX %s',
    async (own, foreign, layout) => {
      const input = { sets: EXPORT_SETS };
      const { data } = await exportJson(own, input);
      const sheets = await run(own, input, async (built) => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of serializeExportXlsx(built, { layout }))
          chunks.push(chunk);
        return inflatedParts(Buffer.concat(chunks)).join('');
      });
      const ids = Object.values(data).flatMap((rows) =>
        rows.flatMap((row) => (typeof row.id === 'string' ? [row.id] : [])),
      );
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) expect(sheets).toContain(`>${id}</t>`);
      // Exact text, as the JSON has it; the formula is an inert string.
      expect(sheets).toContain('>1234567890123456789012345678901.01</t>');
      expect(sheets).toContain('>=HYPERLINK(&quot;http://example.invalid');
      // The lists of a scenario and of a loan are rows of their own.
      expect(sheets).toContain('>synthetic-occurrence</t>');
      expect(sheets).toContain('>loan_declared_amounts</t>');
      expect(sheets).not.toMatch(/<f[ >]/u);
      for (const hidden of [
        foreign,
        uid(own, n.owner),
        uid(own, n.author),
        uid(own, n.eliminatedEntry),
        uid(own, n.trashedEntry),
        document,
        fingerprint,
      ])
        expect(sheets).not.toContain(hidden);
    },
  );

  it('refuses an export over the limit', async () => {
    const consume = (): Promise<string> => Promise.resolve('written');
    await expect(run(prefixA, { sets: ['tags'] }, consume, 1)).resolves.toBe(
      'written',
    );
    await expect(
      run(prefixA, { sets: ['tags', 'cost_centers'] }, consume, 1),
    ).rejects.toThrow(ExportTooLargeError);
  });

  it('pages a large set once, in a stable order, from one snapshot', async () => {
    const owner = uid(prefixPaged, n.owner);
    await prisma().account.create({
      data: accountData(prefixPaged, n.account, 'active'),
    });
    // 2,500 entries, five per instant, so pages and ties both happen.
    await prisma().$executeRaw`
      INSERT INTO transactions (id, owner_id, account_id, kind,
        amount_minor_units, currency_code, currency_minor_unit_scale,
        occurred_at, created_at, updated_at)
      SELECT gen_random_uuid(), ${owner}::uuid,
        ${uid(prefixPaged, n.account)}::uuid, 'expense', i, 'BRL', 2,
        ${noon}::timestamptz - (i / 5) * interval '1 minute',
        ${created}, ${created}
      FROM generate_series(1, 2500) AS i`;
    const input = { sets: ['transactions'] };
    const consistent = await run(prefixPaged, input, async (built) => {
      // Committed by another connection while the export is open.
      await prisma().transaction.updateMany({
        data: { description: 'changed' },
        where: { ownerId: owner },
      });
      await prisma().transaction.create({
        data: entryData(prefixPaged, n.expense, 'expense', '1'),
      });
      return joined(serializeExportJson(built));
    });
    expect(consistent).not.toContain('changed');
    expect(consistent).not.toContain(uid(prefixPaged, n.expense));
    const rows = (JSON.parse(consistent) as Exported).data.transactions ?? [];
    expect(rows).toHaveLength(2500);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2500);
    const order = rows.map((row) => JSON.stringify([row.occurred_at, row.id]));
    expect(order).toEqual([...order].sort());
    const [first, second] = [
      await exportJson(prefixPaged, input),
      await exportJson(prefixPaged, input),
    ];
    expect(second.text).toBe(first.text);
    expect(first.data.transactions).toHaveLength(2501);
  });
});

/** Every declared relation points to a record of the same file (ADR-060). */
function expectClosed({ data }: Exported): void {
  const ids = new Map(
    EXPORT_SETS.map((set) => [
      set,
      new Set((data[set] ?? []).map((row) => row.id ?? null)),
    ]),
  );
  for (const set of EXPORT_SETS)
    for (const field of EXPORT_CONTRACT[set].fields) {
      if (field.references === null) continue;
      for (const row of data[set] ?? [])
        for (const id of idsIn(row[field.name]))
          expect(
            ids.get(field.references)?.has(id),
            `${set}.${field.name}`,
          ).toBe(true);
    }
}

function idsIn(value: ExportValue | undefined): readonly ExportValue[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? (value as readonly ExportValue[]) : [value];
}

/** The local number of a synthetic record; see `n`. */
function numberOf(row: Readonly<Record<string, ExportValue>>): number {
  return typeof row.id === 'string' ? Number(row.id.slice(-12)) : Number.NaN;
}

/** Contents of a ZIP, by its central directory. */
function inflatedParts(file: Buffer): readonly string[] {
  const end = file.length - 22;
  let central = file.readUInt32LE(end + 16);
  return Array.from({ length: file.readUInt16LE(end + 10) }, () => {
    const local = file.readUInt32LE(central + 42);
    const start = local + 30 + file.readUInt16LE(local + 26);
    const size = file.readUInt32LE(central + 20);
    central += 46 + file.readUInt16LE(central + 28);
    return inflateRawSync(file.subarray(start, start + size)).toString('utf8');
  });
}

async function joined(chunks: AsyncIterable<string>): Promise<string> {
  let text = '';
  for await (const chunk of chunks) text += chunk;
  return text;
}

function accountData(
  prefix: string,
  number: number,
  lifecycle: 'active' | 'archived' | 'trashed',
): Prisma.AccountUncheckedCreateInput {
  return {
    ...brl,
    archivedAt: lifecycle === 'archived' ? created : null,
    createdAt: created,
    id: uid(prefix, number),
    initialBalanceMinorUnits: number === n.account ? hugeMinorUnits : '0',
    lifecycle,
    name: 'Conta sintética',
    ownerId: uid(prefix, n.owner),
    trashedAt: lifecycle === 'trashed' ? created : null,
    typeKey: 'checking-account',
    updatedAt: created,
  };
}

function entryData(
  prefix: string,
  number: number,
  kind: 'income' | 'expense',
  amountMinorUnits: string,
  accountNumber: number = n.account,
): Prisma.TransactionUncheckedCreateInput {
  return {
    ...brl,
    accountId: uid(prefix, accountNumber),
    amountMinorUnits,
    createdAt: created,
    id: uid(prefix, number),
    kind,
    occurredAt: noon,
    ownerId: uid(prefix, n.owner),
    updatedAt: created,
  };
}

/** One synthetic holder with a record in every exported table. */
async function seed(prisma: PrismaClient, prefix: string): Promise<void> {
  const id = (number: number): string => uid(prefix, number);
  const ownerId = id(n.owner);
  const stamps = { createdAt: created, updatedAt: created };
  const owned = (number: number): { id: string; ownerId: string } => ({
    id: id(number),
    ownerId,
  });
  const planned = {
    ...brl,
    accountId: id(n.account),
    amountMinorUnits: '5000',
    categoryId: id(n.category),
    costCenterId: id(n.costCenter),
    counterpartyId: id(n.counterparty),
    description: 'Assinatura sintética',
    kind: 'expense',
    mandatory: true,
    subcategoryId: id(n.subcategory),
  };
  const projected = {
    accountId: planned.accountId,
    amount: { amount: '50.00', currency: brlSnapshot },
    categoryId: planned.categoryId,
    costCenterId: planned.costCenterId,
    counterpartyId: planned.counterpartyId,
    counterpartyName: null,
    description: planned.description,
    dueAt: null,
    kind: 'expense',
    mandatory: true,
    scheduledOn: '2026-10-20',
    subcategoryId: planned.subcategoryId,
    timeZone,
  };
  const hypotheses = [
    {
      ...projected,
      eventId: null,
      id: 'synthetic-occurrence',
      present: true,
      recurrence: 'none',
      ruleId: id(n.rule),
      ruleVersion: 1,
      source: 'recurrence',
      subscription: true,
    },
  ];
  const mapping = {
    columns: { amount: 2, date: 0, description: 1 },
    dateFormat: 'auto',
    decimalConvention: 'auto',
    headerRow: 1,
    version: 1,
  };

  await prisma.userProfile.create({ data: { id: ownerId, ...stamps } });
  await prisma.userTimeZoneChange.create({
    data: {
      ...owned(n.timeZoneChange),
      affectedTransactions: 0,
      changedAt: created,
      newTimeZone: timeZone,
      previousTimeZone: 'UTC',
      scope: 'new_items_only',
    },
  });
  await prisma.userHolidaySettings.create({
    data: {
      municipalityCode: '3550308',
      ownerId,
      stateCode: 'SP',
      updatedAt: created,
    },
  });
  await prisma.userDeclaredHoliday.create({
    data: {
      ...owned(n.holiday),
      createdAt: created,
      day: 25,
      month: 1,
      name: 'Feriado sintético',
    },
  });
  await prisma.notificationPreferences.create({
    data: {
      cardInvoice: false,
      goal: true,
      negativeBalance: true,
      obligation: true,
      ownerId,
      updatedAt: created,
      version: 2,
    },
  });
  await prisma.manualExchangeQuoteVersion.create({
    data: {
      authorId: id(n.author),
      commandType: 'created',
      effectiveAt: created,
      idempotencyKey: id(n.idempotency),
      ownerId,
      quoteId: id(n.quote),
      rate: '5.123456789012345678901',
      recordedAt: created,
      source: 'Manual',
      sourceCurrencyCode: 'USD',
      targetCurrencyCode: 'BRL',
      version: 1,
    },
  });
  await prisma.counterparty.create({
    data: {
      ...owned(n.counterparty),
      ...stamps,
      document,
      name: 'Mercado sintético',
      type: 'company',
    },
  });
  await prisma.counterparty.create({
    data: {
      ...owned(n.mergedCounterparty),
      ...stamps,
      mergedIntoId: id(n.counterparty),
      name: 'Mercado antigo',
      status: 'merged',
      type: 'company',
    },
  });
  await prisma.counterparty.create({
    data: {
      ...owned(n.eliminatedCounterparty),
      ...stamps,
      eliminatedAt: created,
      name: 'Eliminada',
      status: 'eliminated',
      type: 'person',
    },
  });
  await prisma.category.create({
    data: { ...owned(n.category), ...stamps, name: 'Casa' },
  });
  await prisma.category.create({
    data: {
      ...owned(n.subcategory),
      ...stamps,
      name: 'Aluguel',
      parentCategoryId: id(n.category),
    },
  });
  await prisma.category.create({
    data: {
      ...owned(n.archivedCategory),
      ...stamps,
      archivedAt: created,
      name: 'Antiga',
    },
  });
  await prisma.tag.create({
    data: { ...owned(n.tag), ...stamps, name: 'Fixo' },
  });
  await prisma.costCenter.create({
    data: { ...owned(n.costCenter), ...stamps, name: 'Pessoal' },
  });
  for (const [number, lifecycle] of [
    [n.account, 'active'],
    [n.archivedAccount, 'archived'],
    [n.trashedAccount, 'trashed'],
  ] as const)
    await prisma.account.create({
      data: accountData(prefix, number, lifecycle),
    });
  await prisma.accountReserve.create({
    data: {
      ...brl,
      ...stamps,
      accountId: id(n.account),
      amountMinorUnits: '100',
      ownerId,
      version: 1,
    },
  });
  await prisma.creditCard.create({
    data: {
      ...brl,
      ...owned(n.card),
      brand: 'Visa',
      closingDay: 10,
      createdAt: created,
      dueDay: 20,
      limitMinorUnits: '500000',
      name: 'Cartão sintético',
      paymentAccountId: id(n.account),
    },
  });
  await prisma.importMappingTemplate.create({
    data: {
      ...owned(n.template),
      ...stamps,
      columnMap: mapping,
      format: 'csv',
      name: 'Extrato',
      version: 1,
    },
  });
  await prisma.importBatch.create({
    data: {
      ...brl,
      ...owned(n.batch),
      ...stamps,
      accountId: id(n.account),
      confirmedAt: created,
      contentSha256: fingerprint,
      fileName: 'extrato_12345-6_2026-10-05.csv',
      format: 'csv',
      invalidRows: 0,
      mapping,
      mappingTemplateId: id(n.template),
      status: 'confirmed',
      totalRows: 1,
      validRows: 1,
      version: 2,
    },
  });

  await prisma.transaction.create({
    data: {
      ...entryData(prefix, n.expense, 'expense', '1025'),
      categoryId: id(n.category),
      costCenterId: id(n.costCenter),
      counterpartyId: id(n.counterparty),
      description: '=HYPERLINK("http://example.invalid")',
      externalId: 'FIT-1',
      importBatchId: id(n.batch),
      occurredAt: lateEvening,
      subcategoryId: id(n.subcategory),
    },
  });
  await prisma.transactionTag.create({
    data: { ownerId, tagId: id(n.tag), transactionId: id(n.expense) },
  });
  for (const data of [
    entryData(prefix, n.transferOut, 'expense', '2000'),
    entryData(prefix, n.transferIn, 'income', '2000', n.archivedAccount),
    entryData(prefix, n.adjustmentEntry, 'income', '300'),
    entryData(prefix, n.refundEntry, 'income', '25'),
    entryData(prefix, n.settlementEntry, 'expense', '9000'),
    entryData(prefix, n.investmentEntry, 'expense', '7000'),
    entryData(prefix, n.confirmedEntry, 'expense', '5000'),
    {
      ...entryData(prefix, n.trashedEntry, 'expense', '1'),
      lifecycle: 'trashed' as const,
      trashedAt: created,
    },
    {
      ...entryData(prefix, n.eliminatedEntry, 'expense', '1'),
      eliminatedAt: created,
      lifecycle: 'trashed' as const,
      trashedAt: created,
    },
    entryData(prefix, n.trashedAccountEntry, 'expense', '1', n.trashedAccount),
    {
      ...entryData(prefix, n.trashedTransferOut, 'expense', '2'),
      lifecycle: 'trashed' as const,
      trashedAt: created,
    },
    {
      ...entryData(prefix, n.trashedTransferIn, 'income', '2'),
      accountId: id(n.archivedAccount),
      lifecycle: 'trashed' as const,
      trashedAt: created,
    },
    {
      ...entryData(prefix, n.trashedRefundEntry, 'income', '1'),
      lifecycle: 'trashed' as const,
      trashedAt: created,
    },
    {
      ...entryData(prefix, n.trashedSettlementEntry, 'expense', '1'),
      lifecycle: 'trashed' as const,
      trashedAt: created,
    },
    {
      ...entryData(prefix, n.eliminatedAdjustmentEntry, 'income', '1'),
      eliminatedAt: created,
      lifecycle: 'trashed' as const,
      trashedAt: created,
    },
  ])
    await prisma.transaction.create({ data });
  await prisma.transfer.create({
    data: {
      ...owned(n.transfer),
      createdAt: created,
      destinationTransactionId: id(n.transferIn),
      sourceTransactionId: id(n.transferOut),
    },
  });
  await prisma.transfer.create({
    data: {
      ...owned(n.trashedTransfer),
      createdAt: created,
      destinationTransactionId: id(n.trashedTransferIn),
      sourceTransactionId: id(n.trashedTransferOut),
    },
  });
  await prisma.balanceAdjustment.create({
    data: {
      ...brl,
      ...owned(n.eliminatedAdjustment),
      accountId: id(n.account),
      createdAt: created,
      differenceMinorUnits: '1',
      justification: 'Conferência antiga',
      previousBalanceMinorUnits: '0',
      reportedBalanceMinorUnits: '1',
      transactionId: id(n.eliminatedAdjustmentEntry),
    },
  });
  await prisma.balanceAdjustment.create({
    data: {
      ...brl,
      ...owned(n.adjustment),
      accountId: id(n.account),
      createdAt: created,
      differenceMinorUnits: '300',
      justification: 'Conferência',
      previousBalanceMinorUnits: '-100',
      reportedBalanceMinorUnits: '200',
      transactionId: id(n.adjustmentEntry),
    },
  });
  await prisma.refundLink.create({
    data: {
      ...owned(n.trashedRefund),
      createdAt: created,
      entryTransactionId: id(n.trashedRefundEntry),
      expenseTransactionId: id(n.trashedEntry),
      idempotencyKey: id(n.trashedRefund),
      kind: 'refund',
      requestFingerprint: fingerprint,
    },
  });
  await prisma.refundLink.create({
    data: {
      ...owned(n.refund),
      createdAt: created,
      entryTransactionId: id(n.refundEntry),
      expenseTransactionId: id(n.expense),
      idempotencyKey: id(n.idempotency),
      kind: 'refund',
      requestFingerprint: fingerprint,
    },
  });

  await prisma.cardPurchase.create({
    data: {
      ...brl,
      ...owned(n.purchase),
      amountMinorUnits: '9000',
      cardId: id(n.card),
      categoryId: id(n.category),
      createdAt: created,
      cycleClosesOn: day('2026-10-10'),
      description: 'Compra sintética',
      occurredAt: lateEvening,
    },
  });
  await prisma.cardInstallmentPlan.create({
    data: {
      ...brl,
      ...owned(n.plan),
      calculationVersion: 1,
      cardId: id(n.card),
      createdAt: created,
      installmentCount: 1,
      interestMinorUnits: '0',
      principalMinorUnits: '9000',
      purchaseId: id(n.purchase),
      totalMinorUnits: '9000',
    },
  });
  await prisma.cardInstallment.create({
    data: {
      ...brl,
      ...owned(n.installment),
      amountMinorUnits: '9000',
      cardId: id(n.card),
      cycleClosesOn: day('2026-10-10'),
      interestMinorUnits: '0',
      number: 1,
      planId: id(n.plan),
      principalMinorUnits: '9000',
    },
  });
  await prisma.cardInstallmentPlanChange.create({
    data: {
      ...owned(n.planChange),
      amountMinorUnits: '0',
      discountMinorUnits: '0',
      effectiveCycleClosesOn: day('2026-10-10'),
      kind: 'prepayment',
      planId: id(n.plan),
      recordedAt: created,
      sequence: 1,
    },
  });
  await prisma.cardInvoice.create({
    data: {
      ...brl,
      ...owned(n.invoice),
      cardId: id(n.card),
      closedAt: created,
      closedTotalMinorUnits: '9000',
      closesOn: day('2026-10-10'),
      closingBoundary: 'next-cycle',
      configurationPending: false,
      createdAt: created,
      dueOn: day('2026-10-20'),
      firstPurchaseDate: day('2026-09-10'),
      holidayDatasetVersion: 'br-2026.1',
      lastPurchaseDate: day('2026-10-09'),
      scheduledDueOn: day('2026-10-20'),
      status: 'closed',
      timeZone,
    },
  });
  await prisma.invoiceSettlement.create({
    data: {
      ...brl,
      ...owned(n.trashedSettlement),
      accountId: id(n.account),
      amountMinorUnits: '1',
      cardId: id(n.card),
      createdAt: created,
      invoiceClosesOn: day('2026-10-10'),
      paidAt: noon,
      transactionId: id(n.trashedSettlementEntry),
    },
  });
  await prisma.invoiceSettlement.create({
    data: {
      ...brl,
      ...owned(n.settlement),
      accountId: id(n.account),
      amountMinorUnits: '9000',
      cardId: id(n.card),
      createdAt: created,
      invoiceClosesOn: day('2026-10-10'),
      paidAt: noon,
      transactionId: id(n.settlementEntry),
    },
  });

  await prisma.loan.create({
    data: {
      ...brl,
      ...owned(n.loan),
      allocationOrder: ['fee', 'interest', 'principal'],
      businessDayRule: 'none',
      calculationVersion: 1,
      contractedOn: day('2026-10-01'),
      counterpartyId: id(n.counterparty),
      createdAt: created,
      declaredAmounts: ['100.00'],
      description: 'Empréstimo sintético',
      direction: 'payable',
      firstDueOn: day('2026-11-01'),
      installmentCount: 1,
      principalMinorUnits: '10000',
      profile: 'declared',
    },
  });
  await prisma.loanInstallment.create({
    data: {
      amountMinorUnits: '10000',
      dueOn: day('2026-11-01'),
      interestMinorUnits: '0',
      loanId: id(n.loan),
      number: 1,
      ownerId,
      principalMinorUnits: '10000',
      scheduledDueOn: day('2026-11-01'),
    },
  });
  await prisma.loanEvent.create({
    data: {
      ...owned(n.loanEvent),
      amountMinorUnits: '10000',
      kind: 'payment',
      loanId: id(n.loan),
      occurredOn: day('2026-11-01'),
      recordedAt: created,
      sequence: 1,
    },
  });

  await prisma.loanEvent.create({
    data: {
      ...owned(n.loanReversal),
      kind: 'reversal',
      loanId: id(n.loan),
      reason: 'Lançado em duplicidade',
      // 22:30 of 3 December in São Paulo.
      recordedAt: new Date('2026-12-04T01:30:00.000Z'),
      reversedEventId: id(n.loanEvent),
      sequence: 2,
    },
  });

  await prisma.goal.create({
    data: {
      ...brl,
      ...owned(n.goal),
      ...stamps,
      initialMinorUnits: '0',
      lifecycle: 'active',
      mode: 'linked',
      name: 'Reserva',
      targetMinorUnits: '100000',
      version: 1,
    },
  });
  await prisma.goalAccountLink.create({
    data: {
      accountId: id(n.account),
      goalId: id(n.goal),
      ownerId,
      position: 0,
      shareKind: 'full',
    },
  });
  await prisma.goalContributionSource.create({
    data: {
      ...stamps,
      authorId: id(n.author),
      ownerId,
      sourceTransactionId: id(n.transferIn),
      version: 1,
    },
  });
  await prisma.goalContribution.create({
    data: {
      ...brl,
      amountMinorUnits: '500',
      goalId: id(n.goal),
      ownerId,
      position: 0,
      sourceTransactionId: id(n.transferIn),
    },
  });
  await prisma.goalContributionSource.create({
    data: {
      ...stamps,
      authorId: id(n.author),
      ownerId,
      sourceTransactionId: id(n.trashedTransferIn),
      version: 1,
    },
  });
  await prisma.goalContribution.create({
    data: {
      ...brl,
      amountMinorUnits: '1',
      goalId: id(n.goal),
      ownerId,
      position: 0,
      sourceTransactionId: id(n.trashedTransferIn),
    },
  });
  await prisma.budget.create({
    data: {
      ...brl,
      ...owned(n.budget),
      ...stamps,
      dimensionId: id(n.category),
      dimensionKind: 'category',
      lifecycle: 'active',
      name: 'Casa',
      version: 1,
    },
  });
  await prisma.budgetLimitVersion.create({
    data: {
      budgetId: id(n.budget),
      effectiveFrom: '2026-10',
      limitMinorUnits: '80000',
      ownerId,
    },
  });

  await prisma.investment.create({
    data: {
      ...brl,
      ...owned(n.investment),
      ...stamps,
      institution: 'Banco sintético',
      lifecycle: 'active',
      liquidityKind: 'daily',
      name: 'Cripto',
      rateIndexer: 'cdi',
      ratePercent: '110',
      startDate: day('2026-10-01'),
      type: 'cryptocurrency',
      version: 1,
    },
  });
  await prisma.investmentEvent.create({
    data: {
      ...brl,
      ...owned(n.investmentEvent),
      ...stamps,
      accountId: id(n.account),
      amountMinorUnits: '7000',
      investmentId: id(n.investment),
      kind: 'contribution',
      lifecycle: 'active',
      occurredAt: noon,
      occurredOn: day('2026-10-20'),
      quantity: '0.00000001',
      timeZone,
      transactionId: id(n.investmentEntry),
      unitPrice: '7000000000.12345678',
      version: 1,
    },
  });
  await prisma.investmentCurrentValue.create({
    data: {
      ...brl,
      ...stamps,
      amountMinorUnits: '7100',
      investmentId: id(n.investment),
      ownerId,
      referenceDate: day('2026-10-21'),
      version: 1,
    },
  });

  await prisma.recurrenceRule.create({
    data: {
      ...owned(n.rule),
      ...stamps,
      lifecycle: 'active',
      startOn: day('2026-10-20'),
      timeZone,
      version: 1,
    },
  });
  await prisma.recurrenceRuleVersion.create({
    data: {
      ...planned,
      createdAt: created,
      effectiveFrom: day('2026-10-20'),
      frequency: 'monthly',
      intervalCount: 1,
      isSubscription: true,
      missingDayPolicy: 'last-valid-day',
      ownerId,
      ruleId: id(n.rule),
      ruleVersion: 1,
      status: 'active',
    },
  });
  await prisma.forecastEvent.create({
    data: {
      ...planned,
      ...owned(n.forecastEvent),
      ...stamps,
      dueOn: day('2026-11-20'),
      lifecycle: 'active',
      timeZone,
      version: 1,
    },
  });
  await prisma.forecastEvent.create({
    data: {
      ...planned,
      ...owned(n.orphanForecastEvent),
      ...stamps,
      accountId: id(n.trashedAccount),
      lifecycle: 'active',
      timeZone,
      version: 1,
    },
  });
  await prisma.forecastEvent.create({
    data: {
      ...planned,
      ...owned(n.trashedForecastEvent),
      ...stamps,
      lifecycle: 'trashed',
      timeZone,
      trashedAt: created,
      version: 1,
    },
  });
  await prisma.forecastOccurrenceResolution.create({
    data: {
      ...owned(n.resolution),
      createdAt: created,
      projectedSnapshot: projected,
      ruleId: id(n.rule),
      ruleVersion: 1,
      scheduledOn: day('2026-10-20'),
      source: 'recurrence',
      state: 'confirmed',
      transactionId: id(n.confirmedEntry),
      version: 1,
    },
  });
  await prisma.forecastScenario.create({
    data: {
      ...owned(n.scenario),
      baseTotals: [
        {
          expense: { amount: '50.00', currency: brlSnapshot },
          income: { amount: '0.00', currency: brlSnapshot },
        },
      ],
      baseVersion: fingerprint,
      createdAt: created,
      from: '2026-10-01',
      hypotheses,
      name: 'Cenário sintético',
      revisions: { create: { createdAt: created, hypotheses, version: 1 } },
      to: '2026-12-01',
    },
  });
}
