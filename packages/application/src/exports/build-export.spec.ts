import { describe, expect, it } from 'vitest';

import {
  BuildExportUseCase,
  type ExportDocument,
  type ExportManifest,
} from './build-export.js';
import { EXPORT_CONTRACT, type ExportSetName } from './export-contract.js';
import {
  ExportContractViolationError,
  ExportFilterNotFoundError,
  ExportTooLargeError,
} from './export-errors.js';
import type {
  ExportCriteria,
  ExportRecord,
  ExportSnapshotReader,
  ExportSource,
} from './export-ports.js';
import type {
  ExportRecordState,
  ExportSelectionInput,
} from './export-selection.js';
import type { ExportFieldKind, ExportValue } from './export-values.js';
import { serializeExportCsv } from './serialize-export-csv.js';
import { serializeExportJson } from './serialize-export-json.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const at = '2026-10-06T12:00:00.000Z';
const id = (value: number): string =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const selection = { timeZone: 'America/Sao_Paulo' };

type Stored = ExportRecord & Readonly<{ state: ExportRecordState }>;
type Store = Partial<Record<ExportSetName, readonly Stored[]>>;

/** A valid value of each kind for the fields a test does not care about. */
const samples: Readonly<Record<ExportFieldKind, ExportValue>> = {
  boolean: false,
  code: 'code',
  code_list: ['code'],
  date: '2026-10-06',
  decimal: '1.5',
  document: {},
  instant: at,
  integer: 1,
  money: { amount: '10.25', currency: 'BRL' },
  month: '2026-10',
  text: 'Synthetic',
  uuid: id(0),
  uuid_list: [],
  zone: 'America/Sao_Paulo',
};

function record(
  set: ExportSetName,
  key: string,
  values: Readonly<Record<string, ExportValue>> = {},
  state: ExportRecordState = 'active',
): Stored {
  return {
    key,
    ownerId: owner,
    state,
    values: {
      ...Object.fromEntries(
        EXPORT_CONTRACT[set].fields.map((field) => [
          field.name,
          field.name === 'id'
            ? key
            : field.nullable
              ? null
              : samples[field.kind],
        ]),
      ),
      ...values,
    },
  };
}

const account = (n: number, state: ExportRecordState = 'active'): Stored =>
  record('accounts', id(n), { lifecycle: state }, state);
const entry = (
  n: number,
  accountId: string,
  values: Readonly<Record<string, ExportValue>> = {},
  state: ExportRecordState = 'active',
): Stored =>
  record('transactions', id(n), { account_id: accountId, ...values }, state);

/**
 * Follows the port: a page holds every selected record, also one whose
 * relation is in the trash, because only the plan may leave it out. The
 * PostgreSQL tests check that the real readers do the same.
 */
class MemoryExport implements ExportSnapshotReader {
  public readonly reads: { set: ExportSetName; size: number }[] = [];
  public open = false;

  public constructor(private readonly store: Store) {}

  public async withSnapshot<Result>(
    _ownerId: string,
    work: (source: ExportSource) => Promise<Result>,
  ): Promise<Result> {
    this.open = true;
    try {
      return await work({
        readByKeys: (set, keys, states) => {
          this.reads.push({ set, size: keys.length });
          return Promise.resolve(
            (this.store[set] ?? []).filter(
              (row) => keys.includes(row.key) && states.includes(row.state),
            ),
          );
        },
        readPage: (set, criteria, after, limit) => {
          const rows = (this.store[set] ?? [])
            .filter(
              (row) =>
                criteria.states.includes(row.state) &&
                (after === null || row.key > after) &&
                matches(row, criteria),
            )
            .sort((left, right) => (left.key < right.key ? -1 : 1))
            .slice(0, limit);
          this.reads.push({ set, size: rows.length });
          return Promise.resolve({
            next: rows.length < limit ? null : (rows.at(-1)?.key ?? null),
            records: rows,
          });
        },
      });
    } finally {
      this.open = false;
    }
  }
}

function matches(row: Stored, criteria: ExportCriteria): boolean {
  const accountId = row.values.account_id;
  return (
    criteria.accountIds.length === 0 ||
    typeof accountId !== 'string' ||
    criteria.accountIds.includes(accountId)
  );
}

type Exported = Readonly<{
  manifest: ExportManifest;
  data: Readonly<Record<string, readonly Record<string, ExportValue>[]>>;
}>;

async function text(chunks: AsyncIterable<string>): Promise<string> {
  let joined = '';
  for await (const chunk of chunks) joined += chunk;
  return joined;
}

async function build<Result>(
  store: Store,
  input: ExportSelectionInput,
  consume: (document: ExportDocument) => Promise<Result>,
  maxRecords?: number,
): Promise<Result> {
  return new BuildExportUseCase(
    new MemoryExport(store),
    { now: () => new Date(at) },
    maxRecords,
  ).execute(owner, { ...selection, ...input }, consume);
}

const json = (store: Store, input: ExportSelectionInput): Promise<Exported> =>
  build(
    store,
    input,
    async (document) =>
      JSON.parse(await text(serializeExportJson(document))) as Exported,
  );

async function csv(
  store: Store,
  input: ExportSelectionInput,
  file: string,
): Promise<string> {
  return build(store, input, async (document) => {
    const found = serializeExportCsv(document).find(
      ({ name }) => name === file,
    );
    if (found === undefined) throw new Error(`No ${file}.`);
    return text(found.chunks());
  });
}

const idsOf = (
  rows: readonly Record<string, ExportValue>[] | undefined,
): readonly ExportValue[] | undefined => rows?.map((row) => row.id ?? null);

describe('BuildExportUseCase', () => {
  it('writes the canonical JSON with exact money, dates, nulls and filters', async () => {
    const result = await json(
      { accounts: [account(1)], transactions: [entry(10, id(1))] },
      {
        from: '2026-10-01',
        sets: ['transactions'],
        toExclusive: '2026-11-01',
      },
    );
    expect(result.manifest).toMatchObject({
      filters: {
        from: '2026-10-01',
        sets: ['transactions'],
        states: ['active', 'archived'],
        to_exclusive: '2026-11-01',
      },
      generated_at: at,
      schema: 'seshat-finance-export',
      schema_version: '1',
      time_zone: 'America/Sao_Paulo',
    });
    const [row = {}] = result.data.transactions ?? [];
    expect(row).toMatchObject({
      amount: { amount: '10.25', currency: 'BRL' },
      civil_date: '2026-10-06',
      description: null,
      id: id(10),
      inclusion: 'selected',
      occurred_at: at,
      time_zone: 'America/Sao_Paulo',
    });
    expect(Object.keys(row)).toEqual([
      ...EXPORT_CONTRACT.transactions.fields.map(({ name }) => name),
      'inclusion',
    ]);
  });

  it('adds the referenced records, archived or not, and marks them', async () => {
    const result = await json(
      {
        accounts: [account(1), account(2, 'archived'), account(3)],
        transactions: [
          entry(10, id(1), { occurred_at: '2026-10-06T12:00:02.000Z' }),
          entry(11, id(2), { occurred_at: '2026-10-06T12:00:01.000Z' }),
          entry(12, id(3)),
        ],
        transfers: [
          record('transfers', id(20), {
            destination_transaction_id: id(11),
            source_transaction_id: id(10),
          }),
        ],
      },
      { sets: ['transfers'], states: ['active'] },
    );
    expect(Object.keys(result.data)).toEqual([
      'accounts',
      'transactions',
      'transfers',
    ]);
    // By instant and not by id; the archived account is still there.
    expect(idsOf(result.data.transactions)).toEqual([id(11), id(10)]);
    expect(idsOf(result.data.accounts)).toEqual([id(1), id(2)]);
    expect(result.data.accounts?.map((row) => row.inclusion)).toEqual([
      'reference',
      'reference',
    ]);
    expect(result.manifest.sets).toEqual([
      expect.objectContaining({
        name: 'accounts',
        records: 2,
        referenced: 2,
        requested: false,
        selected: 0,
      }),
      expect.objectContaining({ name: 'transactions', referenced: 2 }),
      expect.objectContaining({
        name: 'transfers',
        requested: true,
        selected: 1,
      }),
    ]);
  });

  it('closes chains and cycles inside one set', async () => {
    const result = await json(
      {
        categories: [
          record('categories', id(1), { parent_category_id: id(2) }),
          record('categories', id(2), { parent_category_id: id(3) }),
          record('categories', id(3), { parent_category_id: id(1) }),
        ],
        accounts: [account(9)],
        transactions: [entry(10, id(9), { category_id: id(1) })],
      },
      { sets: ['transactions'] },
    );
    expect(idsOf(result.data.categories)).toEqual([id(1), id(2), id(3)]);
  });

  it('leaves out and counts what depends on the trash', async () => {
    const store: Store = {
      accounts: [account(1), account(2, 'trashed')],
      forecast_events: [
        record('forecast_events', id(30), { account_id: id(2) }),
      ],
      transactions: [entry(10, id(1)), entry(11, id(2))],
      transfers: [
        record('transfers', id(20), {
          destination_transaction_id: id(11),
          source_transaction_id: id(10),
        }),
      ],
    };
    const sets = ['transactions', 'transfers', 'forecast_events'];
    const result = await json(store, { sets });
    expect(idsOf(result.data.transactions)).toEqual([id(10)]);
    expect(result.data.transfers).toEqual([]);
    expect(result.data.forecast_events?.[0]?.account_id).toBeNull();
    const summary = Object.fromEntries(
      result.manifest.sets.map((set) => [set.name, set]),
    );
    expect(summary.transactions?.omitted).toEqual([
      { field: 'account_id', reason: 'relation_unavailable', records: 1 },
    ]);
    expect(summary.transfers?.omitted).toEqual([
      {
        field: 'destination_transaction_id',
        reason: 'relation_unavailable',
        records: 1,
      },
    ]);
    expect(summary.forecast_events?.cleared).toEqual([
      { field: 'account_id', reason: 'relation_unavailable', records: 1 },
    ]);

    const withTrash = await json(store, {
      sets,
      states: ['active', 'archived', 'trashed'],
    });
    expect(idsOf(withTrash.data.transfers)).toEqual([id(20)]);
    expect(withTrash.data.forecast_events?.[0]?.account_id).toBe(id(2));
    expect(withTrash.manifest.sets.flatMap((set) => set.omitted)).toEqual([]);
  });

  it('empties the movements without a filtered attribute and says which registers ignore it', async () => {
    const result = await json(
      {
        accounts: [account(1)],
        goals: [record('goals', id(40))],
        loans: [record('loans', id(50))],
        transactions: [entry(10, id(1))],
      },
      { accountIds: [id(1)], sets: ['goals', 'loans', 'transactions'] },
    );
    expect(result.data.loans).toEqual([]);
    expect(idsOf(result.data.goals)).toEqual([id(40)]);
    expect(
      result.manifest.sets.map((set) => [
        set.name,
        set.filters_not_applied,
        set.skipped_by_filters,
      ]),
    ).toEqual([
      ['accounts', [], []],
      ['transactions', [], []],
      ['loans', [], ['accounts']],
      ['goals', ['accounts'], []],
    ]);
  });

  it('says in the manifest which date the period compares', async () => {
    const { manifest } = await json(
      {},
      { sets: ['accounts', 'transfers', 'loan_events'] },
    );
    expect(manifest.sets.map((set) => [set.name, set.period_date])).toEqual([
      ['accounts', null],
      [
        'transfers',
        {
          fields: [
            'source_transaction_id.civil_date',
            'destination_transaction_id.civil_date',
          ],
          match: 'any',
        },
      ],
      [
        'loan_events',
        { fields: ['occurred_on', 'recorded_at'], match: 'first' },
      ],
    ]);
  });

  it('refuses a filter id that is not of the holder', async () => {
    await expect(
      json(
        { accounts: [account(1)] },
        { accountIds: [id(1), id(2)], sets: ['transactions'] },
      ),
    ).rejects.toThrow(ExportFilterNotFoundError);
  });

  it('refuses a record of another holder or outside the contract', async () => {
    const foreign = { ...account(1), ownerId: other };
    await expect(
      json({ accounts: [foreign] }, { sets: ['accounts'] }),
    ).rejects.toThrow(ExportContractViolationError);
    for (const values of [
      { initial_balance: 10.25 },
      { initial_balance: { amount: '1e3', currency: 'BRL' } },
      { created_at: '2026-10-06' },
      { name: null },
      { token: 'secret' },
    ])
      await expect(
        json(
          { accounts: [record('accounts', id(1), values)] },
          { sets: ['accounts'] },
        ),
      ).rejects.toThrow(ExportContractViolationError);
  });

  it('never puts a value in the error of an invalid record', async () => {
    await expect(
      json(
        { accounts: [record('accounts', id(1), { created_at: 'R$ 99' })] },
        { sets: ['accounts'] },
      ),
    ).rejects.toThrow('Export set accounts: invalid created_at.');
  });

  it('refuses an export over the limit instead of truncating it', async () => {
    const store = {
      accounts: [account(1)],
      transactions: [entry(10, id(1)), entry(11, id(1))],
    };
    const count = (document: ExportDocument): Promise<number> =>
      Promise.resolve(
        document.manifest.sets.reduce((sum, set) => sum + set.records, 0),
      );
    const input = { sets: ['transactions'] };
    await expect(build(store, input, count, 3)).resolves.toBe(3);
    await expect(build(store, input, count, 2)).rejects.toThrow(
      ExportTooLargeError,
    );
  });

  it('reads and writes in bounded pages inside one snapshot', async () => {
    const reader = new MemoryExport({
      accounts: [account(1)],
      transactions: Array.from({ length: 2500 }, (_, n) =>
        entry(n + 10, id(1)),
      ),
    });
    const sizes = await new BuildExportUseCase(reader, {
      now: () => new Date(at),
    }).execute(
      owner,
      { ...selection, sets: ['transactions'] },
      async (document) => {
        const pages: number[] = [];
        for (const set of document.sets)
          for await (const page of set.pages()) {
            expect(reader.open).toBe(true);
            pages.push(page.length);
          }
        return pages;
      },
    );
    expect(sizes).toEqual([1, 1000, 1000, 500]);
    expect(Math.max(...reader.reads.map(({ size }) => size))).toBe(1000);
  });

  it('keeps an empty export valid in both formats', async () => {
    const input = { sets: ['transactions', 'tags'] };
    const result = await json({}, input);
    expect(result.data).toEqual({ tags: [], transactions: [] });
    expect(result.manifest.sets.map(({ fields }) => fields)).toEqual([
      EXPORT_CONTRACT.tags.fields.map(({ name }) => name),
      EXPORT_CONTRACT.transactions.fields.map(({ name }) => name),
    ]);
    expect(await csv({}, input, 'tags.csv')).toBe(
      'id,name,archived_at,archived_at_br,created_at,created_at_br,updated_at,updated_at_br,inclusion\r\n',
    );
  });
});

describe('CSV form', () => {
  const tag = (name: string): Store => ({
    tags: [record('tags', id(1), { name })],
  });
  const nameCell = async (name: string): Promise<string> => {
    const file = await csv(tag(name), { sets: ['tags'] }, 'tags.csv');
    const [, line = ''] = file.split(/\r\n(?=0)/u);
    return line.slice(37, line.indexOf(`,,,${at}`));
  };

  it('writes money, ISO and Brazilian dates in the zone of the record', async () => {
    const file = await csv(
      {
        accounts: [account(1)],
        transactions: [
          entry(10, id(1), {
            description: '',
            occurred_at: '2026-10-06T01:30:00.000Z',
            time_zone: 'Europe/Lisbon',
          }),
        ],
      },
      { sets: ['transactions'] },
      'transactions.csv',
    );
    const [header = '', row = ''] = file.split('\r\n');
    const cells = Object.fromEntries(
      header.split(',').map((name, index) => [name, row.split(',')[index]]),
    );
    expect(cells).toMatchObject({
      amount: '10.25',
      amount_currency: 'BRL',
      civil_date: '2026-10-06',
      civil_date_br: '06/10/2026',
      created_at_br: '06/10/2026 09:00:00',
      description: '""',
      inclusion: 'selected',
      observations: '',
      occurred_at: '2026-10-06T01:30:00.000Z',
      occurred_at_br: '06/10/2026 02:30:00',
      tag_ids: '[]',
    });
  });

  it.each([
    ['=1+1', "'=1+1"],
    ['+55 11 0000-0000', "'+55 11 0000-0000"],
    ['-2', "'-2"],
    ['@SUM(A1)', "'@SUM(A1)"],
    ['  =1', "'  =1"],
    ['＝1', "'＝1"],
    ['\t=1', "'\t=1"],
    ["'=1", "''=1"],
    ['=HYPERLINK("http://x","y")', `"'=HYPERLINK(""http://x"",""y"")"`],
    ['Mercado, 1 = 2', '"Mercado, 1 = 2"'],
    ['say "hi"', '"say ""hi"""'],
    ['a\r\nb', '"a\r\nb"'],
    ['Pão', 'Pão'],
  ])('writes the text %j as %j', async (value, cell) => {
    expect(await nameCell(value)).toBe(cell);
  });

  it('never escapes the canonical JSON', async () => {
    const result = await json(tag('=1+1'), { sets: ['tags'] });
    expect(result.data.tags?.[0]?.name).toBe('=1+1');
  });

  it('puts the filters and counts beside the tables', async () => {
    const manifest = JSON.parse(
      await csv(tag('Casa'), { sets: ['tags'] }, 'manifest.json'),
    ) as ExportManifest & Readonly<{ csv: Record<string, string> }>;
    expect(manifest.csv.text_escape).toBe('leading_apostrophe');
    expect(manifest.csv.text_escape_note).toContain('apóstrofo');
    expect(manifest.sets).toEqual([
      expect.objectContaining({ name: 'tags', records: 1 }),
    ]);
  });
});
