import { crc32, inflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { BuildExportUseCase, type ExportDocument } from './build-export.js';
import {
  EXPORT_CONTRACT,
  EXPORT_INCLUSION_FIELD,
  EXPORT_SETS,
  type ExportField,
  type ExportSetName,
} from './export-contract.js';
import {
  ExportContractViolationError,
  XlsxLimitError,
} from './export-errors.js';
import type { ExportRecord, ExportSource } from './export-ports.js';
import type { ExportFieldKind, ExportValue } from './export-values.js';
import { serializeExportJson } from './serialize-export-json.js';
import {
  serializeExportXlsx,
  XLSX_MAX_ROWS,
  type XlsxLayout,
} from './serialize-export-xlsx.js';
import { fieldHeaders, XlsxStyles } from './xlsx-cells.js';
import { XLSX_SHEET_NAMES, xlsxFieldLabel } from './xlsx-labels.js';
import { XLSX_ITEM_TABLES } from './xlsx-tables.js';
import { writeZip } from './zip-writer.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const at = '2026-10-06T12:00:00.000Z';
const id = (value: number): string =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;

type Values = Readonly<Record<string, ExportValue>>;
type Store = Partial<Record<ExportSetName, readonly ExportRecord[]>>;

const samples: Readonly<Record<ExportFieldKind, ExportValue>> = {
  boolean: false,
  code: 'code',
  code_list: ['first', 'second'],
  date: '2026-10-06',
  decimal: '1.5',
  document: { rows: [1, 'two', null] },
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
  values: Values = {},
  ownerId = owner,
): ExportRecord {
  const { fields } = EXPORT_CONTRACT[set];
  return {
    key,
    ownerId,
    values: {
      ...Object.fromEntries(
        fields.map(({ kind, name, nullable }) => [
          name,
          name === 'id'
            ? key
            : nullable
              ? null
              : (lists[name] ?? samples[kind]),
        ]),
      ),
      ...values,
    },
  };
}

const money = (amount: string, currency = 'BRL'): ExportValue => ({
  amount,
  currency,
});

const hypothesis = (index: number, currency = 'BRL'): Values => ({
  account_id: null,
  amount: money(`${String(index)}.10`, currency),
  category_id: id(70),
  cost_center_id: null,
  counterparty_id: null,
  counterparty_name: null,
  description: `=Conta ${String(index)}`,
  due_at: null,
  event_id: null,
  kind: 'expense',
  mandatory: true,
  occurrence_id: `occurrence-${String(index)}`,
  present: true,
  recurrence: 'none',
  rule_id: id(71),
  rule_version: 1,
  scheduled_on: '2026-10-06',
  source: 'recurrence',
  subcategory_id: null,
  subscription: false,
  time_zone: 'America/Sao_Paulo',
});
const hypotheses = (count: number): readonly Values[] =>
  Array.from({ length: count }, (_, index) => hypothesis(index + 1));

/** The lists the XLSX writes as rows; the JSON keeps them in the record. */
const lists: Values = {
  base_totals: [{ expense: money('5.00'), income: money('7.00') }],
  declared_amounts: [money('1.00'), money('2.00')],
  hypotheses: hypotheses(2),
};

const account = (n: number, values: Values = {}, by = owner): ExportRecord =>
  record('accounts', id(n), values, by);
const entry = (n: number, values: Values = {}, by = owner): ExportRecord =>
  record('transactions', id(n), { account_id: id(1), ...values }, by);
const tag = (name: string): Store => ({
  tags: [record('tags', id(1), { name })],
});

function sourceOf(store: Store, ownerId: string): ExportSource {
  const rows = (set: ExportSetName): readonly ExportRecord[] =>
    (store[set] ?? []).filter((row) => row.ownerId === ownerId);
  return {
    readByKeys: (set, keys) =>
      Promise.resolve(rows(set).filter(({ key }) => keys.includes(key))),
    readPage: (set) => Promise.resolve({ next: null, records: rows(set) }),
  };
}

/** Writes with one snapshot, as a caller of the use case does. */
function build<Result>(
  store: Store,
  sets: readonly ExportSetName[],
  consume: (document: ExportDocument) => Promise<Result>,
  actor = owner,
  filters: Readonly<Record<string, unknown>> = {},
): Promise<Result> {
  return new BuildExportUseCase(
    { withSnapshot: (ownerId, work) => work(sourceOf(store, ownerId)) },
    { now: () => new Date(at) },
  ).execute(
    actor,
    { sets, timeZone: 'America/Sao_Paulo', ...filters },
    consume,
  );
}

async function bytesOf(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const all: Uint8Array[] = [];
  for await (const chunk of chunks) all.push(chunk);
  return Buffer.concat(all);
}

/**
 * Reads the archive from its first byte, unlike the project reader that
 * starts at the directory, and checks that both descriptions agree.
 */
function unzip(file: Buffer): ReadonlyMap<string, string> {
  const end = file.length - 22;
  expect(file.readUInt32LE(end)).toBe(0x06054b50);
  const count = file.readUInt16LE(end + 10);
  let central = file.readUInt32LE(end + 16);
  expect(central + file.readUInt32LE(end + 12)).toBe(end);
  const parts = new Map<string, string>();
  let local = 0;
  for (let index = 0; index < count; index += 1) {
    expect(file.readUInt32LE(central)).toBe(0x02014b50);
    const crc = file.readUInt32LE(central + 16);
    const compressed = file.readUInt32LE(central + 20);
    const size = file.readUInt32LE(central + 24);
    const nameLength = file.readUInt16LE(central + 28);
    const name = file.toString('utf8', central + 46, central + 46 + nameLength);
    expect(file.readUInt32LE(central + 42)).toBe(local);
    expect(file.readUInt32LE(local)).toBe(0x04034b50);
    expect(file.readUInt16LE(local + 6)).toBe(0x0808);
    expect(file.toString('utf8', local + 30, local + 30 + nameLength)).toBe(
      name,
    );
    const start = local + 30 + nameLength;
    const data = inflateRawSync(file.subarray(start, start + compressed));
    expect(data.length).toBe(size);
    expect(crc32(data)).toBe(crc);
    const descriptor = start + compressed;
    expect(file.readUInt32LE(descriptor)).toBe(0x08074b50);
    expect(file.readUInt32LE(descriptor + 4)).toBe(crc);
    expect(file.readUInt32LE(descriptor + 8)).toBe(compressed);
    expect(file.readUInt32LE(descriptor + 12)).toBe(size);
    local = descriptor + 16;
    central += 46 + nameLength;
    expect(parts.has(name)).toBe(false);
    parts.set(name, data.toString('utf8'));
  }
  expect(central).toBe(end);
  return parts;
}

/** Every byte must be a declaration, a balanced tag or legal text. */
function expectWellFormed(xml: string): void {
  const token =
    /<\?xml [^<>]*\?>\n|<(\/?)([A-Za-z][\w:]*)((?: [\w:]+="[^"<]*")*)(\/?)>|[^<>]+/uy;
  const open: string[] = [];
  let position = 0;
  while (position < xml.length) {
    token.lastIndex = position;
    const match = token.exec(xml);
    if (match === null) throw new Error(`Bad XML at ${String(position)}.`);
    position = token.lastIndex;
    const [, closing, name, , empty] = match;
    if (name === undefined) continue;
    // One `expect` per tag would take seconds in the larger files.
    if (closing === '/') {
      if (open.pop() !== name) throw new Error(`Unbalanced ${name}.`);
    } else if (empty !== '/') open.push(name);
  }
  expect(open).toEqual([]);
  // eslint-disable-next-line no-control-regex -- what XML 1.0 forbids
  expect(xml).not.toMatch(/[\u0000-\u0008\u000b-\u001f\ufffe\uffff\ufffd]/u);
  expect(xml).not.toMatch(/&(?!(?:amp|lt|gt|quot);)/u);
}

type Cell = Readonly<{ type: string; value: string; format: string | null }>;
type Table = readonly Readonly<Record<string, Cell>>[];

function unescapeXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
    .replace(/_x([0-9A-F]{4})_/gu, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    );
}

class Workbook {
  public readonly sheetNames: readonly string[];
  private readonly formats: readonly (string | null)[];

  public constructor(public readonly parts: ReadonlyMap<string, string>) {
    this.sheetNames = [
      ...(parts.get('xl/workbook.xml') ?? '').matchAll(
        /<sheet name="([^"]*)"/gu,
      ),
    ].map((match) => unescapeXml(match[1] ?? ''));
    const styles = parts.get('xl/styles.xml') ?? '';
    const codes = new Map(
      [...styles.matchAll(/numFmtId="(\d+)" formatCode="([^"]*)"/gu)].map(
        (match) => [match[1], unescapeXml(match[2] ?? '')],
      ),
    );
    this.formats = [
      ...(/<cellXfs.*<\/cellXfs>/u.exec(styles)?.[0] ?? '').matchAll(
        /<xf numFmtId="(\d+)"/gu,
      ),
    ].map((match) => codes.get(match[1]) ?? (match[1] === '49' ? '@' : null));
  }

  public xml(sheet: string): string {
    const index = this.sheetNames.indexOf(sheet) + 1;
    const found = this.parts.get(`xl/worksheets/sheet${String(index)}.xml`);
    if (found === undefined) throw new Error(`No sheet ${sheet}.`);
    return found;
  }

  public rows(sheet: string): readonly ReadonlyMap<string, Cell>[] {
    return [...this.xml(sheet).matchAll(/<row r="(\d+)">(.*?)<\/row>/gsu)].map(
      (row, index) => {
        expect(row[1]).toBe(String(index + 1));
        return new Map(
          [
            ...(row[2] ?? '').matchAll(
              /<c r="([A-Z]+)(\d+)"(?: t="(\w+)")?(?: s="(\d+)")?>(?:<v>(.*?)<\/v>|<is><t xml:space="preserve">(.*?)<\/t><\/is>)<\/c>/gsu,
            ),
          ].map((cell) => {
            if (cell[2] !== row[1]) throw new Error('Cell in another row.');
            return [
              cell[1] ?? '',
              {
                format: this.formats[Number(cell[4] ?? 0)] ?? null,
                type: cell[3] ?? 'n',
                value: unescapeXml(cell[5] ?? cell[6] ?? ''),
              },
            ];
          }),
        );
      },
    );
  }

  /** Rows after the header, by column title. */
  public table(sheet: string): Table {
    const [header, ...rows] = this.rows(sheet);
    return rows.map((row) =>
      Object.fromEntries(
        [...row].map(([column, cell]) => [
          header?.get(column)?.value ?? column,
          cell,
        ]),
      ),
    );
  }
}

async function open(
  store: Store,
  sets: readonly ExportSetName[],
  layout?: XlsxLayout,
  actor = owner,
  filters: Readonly<Record<string, unknown>> = {},
): Promise<Workbook> {
  const file = await build(
    store,
    sets,
    (document) =>
      bytesOf(
        serializeExportXlsx(document, layout === undefined ? {} : { layout }),
      ),
    actor,
    filters,
  );
  const parts = unzip(file);
  for (const xml of parts.values()) expectWellFormed(xml);
  return new Workbook(parts);
}

async function json(
  store: Store,
  sets: readonly ExportSetName[],
): Promise<Readonly<Record<string, readonly Values[]>>> {
  return build(store, sets, async (document) => {
    let text = '';
    for await (const chunk of serializeExportJson(document)) text += chunk;
    return (JSON.parse(text) as { data: Record<string, readonly Values[]> })
      .data;
  });
}

/** The exact columns of a sheet back in the shape of the JSON. */
function exactValues(
  set: ExportSetName,
  row: Readonly<Record<string, Cell>>,
): Values {
  return {
    ...exactFields(EXPORT_CONTRACT[set].fields, row),
    [EXPORT_INCLUSION_FIELD]: row['Inclusão']?.value ?? null,
  };
}

function exactFields(
  fields: readonly ExportField[],
  row: Readonly<Record<string, Cell>>,
): Values {
  const values = fields.map(({ kind, name }) => {
    const label = xlsxFieldLabel(name);
    const headers = fieldHeaders(kind, label);
    const exact = row[headers.at(-1) ?? '']?.value;
    if (exact === undefined) return [name, null];
    switch (kind) {
      case 'money':
        return [
          name,
          { amount: exact, currency: row[`${label} (moeda)`]?.value },
        ];
      case 'boolean':
        return [name, exact === '1'];
      case 'integer':
        return [name, Number(exact)];
      case 'uuid_list':
      case 'code_list':
        return [name, exact === '' ? [] : exact.split(', ')];
      case 'document':
        return [
          name,
          exact.startsWith('{') ? (JSON.parse(exact) as ExportValue) : exact,
        ];
      default:
        return [name, exact];
    }
  });
  return Object.fromEntries(values) as Values;
}

/** One record in every set, with every field filled or every null kept. */
function everySet(): Store {
  return Object.fromEntries(
    EXPORT_SETS.map((set) => [
      set,
      [false, true].map((filled) =>
        record(set, id(filled ? 1 : 2), {
          ...Object.fromEntries(
            EXPORT_CONTRACT[set].fields
              .filter(({ nullable, references }) =>
                references === null ? filled : !nullable,
              )
              .map(({ kind, name, references }) => [
                name,
                references !== null && kind === 'uuid'
                  ? id(1)
                  : name === 'id'
                    ? id(filled ? 1 : 2)
                    : (lists[name] ?? samples[kind]),
              ]),
          ),
        }),
      ),
    ]),
  );
}

describe('XLSX labels', () => {
  it('names each sheet within the Excel rules', () => {
    const names = [
      ...Object.values(XLSX_SHEET_NAMES),
      ...XLSX_ITEM_TABLES.map((items) => items.name),
      'Resumo',
      'Campos',
      'Dados',
    ];
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(
      names.length,
    );
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(31);
      expect(name).toMatch(/^[^'[\]:*?/\\]+$/u);
    }
  });

  it.each(EXPORT_SETS)('titles every column of %s once', (set) => {
    const { fields } = EXPORT_CONTRACT[set];
    for (const { name } of fields) expect(xlsxFieldLabel(name)).not.toBe(name);
    const headers = fields.flatMap(({ kind, name }) =>
      fieldHeaders(kind, xlsxFieldLabel(name)),
    );
    expect(new Set(headers).size).toBe(headers.length);
  });
});

describe('list items', () => {
  it('titles every column and has a table for every list of the contract', () => {
    for (const { fields, keys } of XLSX_ITEM_TABLES) {
      const names = [...keys, ...fields].map(({ name }) => name);
      for (const name of names) expect(xlsxFieldLabel(name)).not.toBe(name);
      expect(new Set(names.map(xlsxFieldLabel)).size).toBe(names.length);
    }
    for (const { parents } of XLSX_ITEM_TABLES)
      for (const { field, keys, set } of parents) {
        const known = EXPORT_CONTRACT[set].fields;
        expect(known.find(({ name }) => name === field)?.kind).toBe('document');
        for (const name of Object.values(keys))
          expect(known.map((entry) => entry.name)).toContain(name);
      }
  });
});

describe('serializeExportXlsx', () => {
  it('writes one sheet per set, a summary and the field dictionary by default', async () => {
    const book = await open(
      { accounts: [account(1)], transactions: [entry(10)] },
      ['transactions'],
    );
    expect(book.sheetNames).toEqual([
      'Resumo',
      'Campos',
      'Contas',
      'Movimentações',
    ]);
    expect([...book.parts.keys()][0]).toBe('[Content_Types].xml');
    expect(
      book
        .table('Campos')
        .find(
          (row) =>
            row['Conjunto (código)']?.value === 'transactions' &&
            row['Campo (código)']?.value === 'account_id',
        ),
    ).toMatchObject({
      'Aponta para': { value: 'Contas' },
      Coluna: { value: 'ID da conta' },
    });
  });

  it('describes the version, zone, filters and coverage in the summary', async () => {
    const book = await open(
      { accounts: [account(1)], transactions: [entry(10)] },
      ['transactions'],
      undefined,
      owner,
      { accountIds: [id(1)], from: '2026-10-01', toExclusive: '2026-11-01' },
    );
    const rows = book
      .rows('Resumo')
      .map((row) => [...row.values()].map(({ value }) => value));
    const line = (title: string): readonly string[] | undefined =>
      rows.find(([first]) => first === title)?.slice(1);
    expect(line('Versão do contrato')).toEqual(['1', 'seshat-finance-export']);
    expect(line('Gerado em')?.[1]).toBe(at);
    expect(line('Fuso da exportação (IANA)')).toEqual(['America/Sao_Paulo']);
    expect(line('Período: primeiro dia')?.[1]).toBe('2026-10-01');
    expect(line('Período: dia seguinte ao último')?.[1]).toBe('2026-11-01');
    expect(line('Contas filtradas')).toEqual(['1', id(1)]);
    expect(line('Estados')).toEqual(['ativos, arquivados', 'active, archived']);
    expect(line('Contas')).toEqual([
      'accounts',
      '0',
      '1',
      '0',
      '1',
      '',
      '',
      '',
      '',
    ]);
    expect(line('Movimentações')).toEqual([
      'transactions',
      '1',
      '1',
      '1',
      '0',
      'Data',
      '',
      '',
      '',
      '',
    ]);
  });

  it('says which filter empties a set and which date the period compares', async () => {
    const book = await open(
      { accounts: [account(1)] },
      ['loans', 'card_installment_plans', 'transfers'],
      undefined,
      owner,
      { accountIds: [id(1)] },
    );
    const rows = book.rows('Resumo');
    const header = rows
      .filter((row) => row.get('A')?.value === 'Conjunto')
      .at(-1);
    const cell = (sheet: string, title: string): string | undefined => {
      const letter = [...(header ?? [])].find(
        ([, { value }]) => value === title,
      )?.[0];
      return rows
        .find((row) => row.get('A')?.value === sheet)
        ?.get(letter ?? '')?.value;
    };
    const skipped = 'Vazio por causa dos filtros';
    const period = 'Data usada pelo período';
    expect(cell('Empréstimos', skipped)).toBe('contas');
    expect(cell('Transferências', skipped)).toBe('');
    expect(cell('Parcelamentos do cartão', period)).toBe(
      'ID da compra → Ocorrido em',
    );
    expect(cell('Transferências', period)).toBe(
      'ID da movimentação de origem → Data ou ID da movimentação de destino → Data',
    );
  });

  it('counts the records left out for depending on the trash', async () => {
    const book = await open({ transactions: [entry(10)] }, ['transactions']);
    expect(
      book
        .rows('Resumo')
        .flatMap((row) => [...row.values()].map(({ value }) => value)),
    ).toContain(
      'ID da conta: 1 (registro relacionado na lixeira ou eliminado)',
    );
    expect(book.table('Movimentações')).toEqual([]);
  });

  it.each(['entities', 'single'] as const)(
    'keeps every set, field, relation and null of the JSON in the %s layout',
    async (layout) => {
      const store = everySet();
      const book = await open(store, EXPORT_SETS, layout);
      const data = await json(store, EXPORT_SETS);
      const single = layout === 'single' ? book.table('Dados') : null;
      if (single !== null)
        expect(book.sheetNames).toEqual(['Resumo', 'Campos', 'Dados']);
      for (const set of EXPORT_SETS) {
        const rows =
          single?.filter((row) => row['Conjunto (código)']?.value === set) ??
          book.table(XLSX_SHEET_NAMES[set]);
        // A list is a pointer in the record and rows of its own below.
        const pointers = Object.fromEntries(
          XLSX_ITEM_TABLES.flatMap(({ name, parents }) =>
            parents
              .filter((parent) => parent.set === set)
              .map(({ field }) => [field, name]),
          ),
        );
        expect(rows.map((row) => exactValues(set, row))).toEqual(
          data[set]?.map((row) =>
            Object.fromEntries(
              Object.entries(row).map(([name, value]) => [
                name,
                pointers[name] !== undefined && Array.isArray(value)
                  ? `${String(value.length)} em "${pointers[name]}"`
                  : value,
              ]),
            ),
          ),
        );
        expect(rows).toHaveLength(2);
      }
      for (const items of XLSX_ITEM_TABLES) {
        const rows =
          single?.filter(
            (row) => row['Conjunto (código)']?.value === items.code,
          ) ?? book.table(items.name);
        const expected = items.parents.flatMap(({ field, set }) =>
          (data[set] ?? []).flatMap((row) =>
            Array.isArray(row[field]) ? (row[field] as Values[]) : [],
          ),
        );
        expect(expected.length).toBeGreaterThan(0);
        expect(rows.map((row) => exactFields(items.fields, row))).toEqual(
          expected.map((item) =>
            items.read === undefined ? item : items.read(item),
          ),
        );
      }
    },
  );

  it.each(['entities', 'single'] as const)(
    'reconciles the exact totals with the JSON in the %s layout',
    async (layout) => {
      const amounts = ['0.10', '0.20', '-1234567.89', '9007199254740993.01'];
      const store: Store = {
        accounts: [account(1)],
        transactions: amounts.map((amount, index) =>
          entry(10 + index, { amount: { amount, currency: 'BRL' } }),
        ),
      };
      const cents = (values: readonly string[]): bigint =>
        values.reduce((sum, value) => sum + BigInt(value.replace('.', '')), 0n);
      const book = await open(store, ['transactions'], layout);
      const rows = book
        .table(layout === 'single' ? 'Dados' : 'Movimentações')
        .filter((row) => row['Valor (valor exato)'] !== undefined);
      const data = await json(store, ['transactions']);
      const total = cents(
        rows.map((row) => row['Valor (valor exato)']?.value ?? ''),
      );
      expect(total).toBe(
        cents(
          (data.transactions ?? []).map(
            (row) => (row.amount as { amount: string }).amount,
          ),
        ),
      );
      expect(total).toBe(900719925350642542n);
    },
  );

  it('shows money and dates in pt-BR without changing a digit', async () => {
    const book = await open(
      {
        accounts: [account(1)],
        transactions: [
          entry(10, {
            amount: { amount: '-1234.50', currency: 'BRL' },
            occurred_at: '2026-10-06T01:30:00.000Z',
            time_zone: 'Europe/Lisbon',
          }),
          entry(11, { amount: { amount: '1000', currency: 'JPY' } }),
          entry(12, {
            amount: { amount: '-9007199254740993.01', currency: 'BRL' },
            civil_date: '1899-12-31',
          }),
        ],
      },
      ['transactions'],
    );
    const [first, yen, huge] = book.table('Movimentações');
    expect(first?.['Valor (BRL)']).toEqual({
      format: '[$R$-416]\\ #,##0.00',
      type: 'n',
      value: '-1234.50',
    });
    expect(first?.['Valor (moeda)']?.value).toBe('BRL');
    expect(first?.['Valor (valor exato)']).toEqual({
      format: '@',
      type: 'inlineStr',
      value: '-1234.50',
    });
    expect(first?.Data).toEqual({
      format: 'dd\\/mm\\/yyyy',
      type: 'n',
      value: '46301',
    });
    expect(first?.['Data (ISO)']?.value).toBe('2026-10-06');
    // 02:30 in Lisbon: 46301 + 2.5 / 24.
    expect(first?.['Ocorrido em']?.format).toBe('dd\\/mm\\/yyyy\\ hh:mm:ss');
    expect(Number(first?.['Ocorrido em']?.value)).toBeCloseTo(46301.1041667, 6);
    expect(first?.['Ocorrido em (UTC)']?.value).toBe(
      '2026-10-06T01:30:00.000Z',
    );
    expect(yen?.['Valor (JPY)']?.format).toBe('[$JPY]\\ #,##0');
    // What a double or an Excel date cannot hold is pt-BR text.
    expect(huge?.['Valor (BRL)']).toMatchObject({
      type: 'inlineStr',
      value: '-R$ 9.007.199.254.740.993,01',
    });
    expect(huge?.Data).toMatchObject({
      type: 'inlineStr',
      value: '31/12/1899',
    });
  });

  it('writes as text a local time after the last date of Excel', async () => {
    const book = await open(
      {
        accounts: [account(1)],
        transactions: [
          entry(10, {
            occurred_at: '9999-12-31T23:30:00.000Z',
            time_zone: 'Pacific/Kiritimati',
          }),
        ],
      },
      ['transactions'],
    );
    expect(book.table('Movimentações')[0]?.['Ocorrido em']).toMatchObject({
      type: 'inlineStr',
      value: '01/01/10000 13:30:00',
    });
    for (const xml of book.parts.values()) expect(xml).not.toContain('NaN');
  });

  it('never puts two currencies in one number column', async () => {
    const amounts = [
      money('10.00'),
      money('20.00', 'USD'),
      money('30.50', 'EUR'),
      money('40.00', 'USD'),
    ];
    const store: Store = {
      accounts: [account(1)],
      transactions: amounts.map((amount, index) =>
        entry(10 + index, { amount }),
      ),
    };
    const rows = (await open(store, ['transactions'])).table('Movimentações');
    const numbers = (title: string): readonly (string | undefined)[] =>
      rows.map((row) => row[title]?.value);
    expect(numbers('Valor (BRL)')).toEqual([
      '10.00',
      undefined,
      undefined,
      undefined,
    ]);
    expect(numbers('Valor (EUR)')).toEqual([
      undefined,
      undefined,
      '30.50',
      undefined,
    ]);
    expect(numbers('Valor (USD)')).toEqual([
      undefined,
      '20.00',
      undefined,
      '40.00',
    ]);
    expect(rows[0]?.Valor).toBeUndefined();
    // One table also repeats money between sets, so no amount is a number.
    const single = (await open(store, ['transactions'], 'single')).table(
      'Dados',
    );
    expect(single.at(-1)?.Valor).toMatchObject({
      type: 'inlineStr',
      value: 'USD 40,00',
    });
    for (const row of single)
      for (const [title, cell] of Object.entries(row))
        if (/^(?:Valor|Saldo)/u.test(title))
          expect(cell.type).toBe('inlineStr');
  });

  it.each([
    [60, 'entities'],
    [60, 'single'],
    [700, 'entities'],
    [700, 'single'],
  ] as const)(
    'writes a scenario of %i hypotheses as rows in the %s layout',
    async (count, layout) => {
      const items = hypotheses(count);
      const book = await open(
        {
          forecast_scenario_revisions: [
            record('forecast_scenario_revisions', `${id(1)}:1`, {
              hypotheses: items,
              scenario_id: id(1),
              scenario_version: 1,
            }),
          ],
          forecast_scenarios: [
            record('forecast_scenarios', id(1), {
              hypotheses: items,
              scenario_version: 2,
            }),
          ],
        },
        ['forecast_scenario_revisions'],
        layout,
      );
      const table = (name: string): Table =>
        layout === 'entities'
          ? book.table(name)
          : book.table('Dados').filter((row) => row.Conjunto?.value === name);
      const rows = table('Hipóteses de cenários');
      expect(rows).toHaveLength(2 * count);
      expect(
        rows.map((row) => [
          row['ID do cenário']?.value,
          row['Versão do cenário']?.value,
          row['Conjunto de origem (código)']?.value,
          row['Posição']?.value,
          row['Valor (valor exato)']?.value,
          row['Inclusão']?.value,
        ]),
      ).toEqual(
        [
          ['2', 'forecast_scenarios', 'reference'],
          ['1', 'forecast_scenario_revisions', 'selected'],
        ].flatMap(([version, set, inclusion]) =>
          items.map((_, index) => [
            id(1),
            version,
            set,
            String(index + 1),
            `${String(index + 1)}.10`,
            inclusion,
          ]),
        ),
      );
      expect(table('Revisões de cenários')[0]?.['Hipóteses']?.value).toBe(
        `${String(count)} em "Hipóteses de cenários"`,
      );
    },
  );

  it('never lets a sum count the money of a scenario twice', async () => {
    const items = [hypothesis(1), hypothesis(2, 'USD')];
    // As stored: the current version is in the scenario and in a revision.
    const store: Store = {
      forecast_scenario_revisions: [
        record('forecast_scenario_revisions', `${id(1)}:1`, {
          hypotheses: items,
          scenario_id: id(1),
          scenario_version: 1,
        }),
      ],
      forecast_scenarios: [
        record('forecast_scenarios', id(1), {
          hypotheses: items,
          scenario_version: 1,
        }),
      ],
      loans: [record('loans', id(2), { declared_amounts: [money('1.00')] })],
    };
    const sets = ['forecast_scenario_revisions', 'loans'] as const;
    for (const layout of ['entities', 'single'] as const) {
      const book = await open(store, sets, layout);
      const table = (name: string): Table =>
        layout === 'entities'
          ? book.table(name)
          : book.table('Dados').filter((row) => row.Conjunto?.value === name);
      const rows = table('Hipóteses de cenários');
      expect(rows.map((row) => row.Valor)).toEqual(
        ['R$ 1,10', 'USD 2,10', 'R$ 1,10', 'USD 2,10'].map((value) => ({
          format: '@',
          type: 'inlineStr',
          value,
        })),
      );
      const totals = table('Totais de cenários');
      expect(totals).toHaveLength(1);
      expect(totals[0]?.Receitas).toMatchObject({
        type: 'inlineStr',
        value: 'R$ 7,00',
      });
      for (const row of [...rows, ...totals])
        for (const [title, cell] of Object.entries(row)) {
          expect(title).not.toMatch(/\((?:BRL|USD)\)$/u);
          if (/^(?:Valor|Receitas|Despesas)/u.test(title))
            expect(cell.type).toBe('inlineStr');
        }
      const note = book
        .rows('Resumo')
        .find((row) => row.get('A')?.value === 'Valores de cenários');
      expect(note?.get('B')?.value).toContain('também é uma revisão');
      expect(note?.get('B')?.value).toContain(
        '"Repetição" diferente de none aparece uma só vez',
      );
      expect(note?.get('B')?.value).toContain(
        'as datas seguintes não estão no arquivo',
      );
    }
    // Other lists keep their number columns.
    const declared = (await open(store, sets)).table('Valores declarados');
    expect(declared[0]?.['Valor (BRL)']).toMatchObject({
      type: 'n',
      value: '1.00',
    });
  });

  it('refuses a list item outside its known fields', async () => {
    for (const item of [
      { ...hypothesis(1), token: 'secret' },
      { ...hypothesis(1), amount: '1.00' },
      'text',
    ])
      await expect(
        open(
          {
            forecast_scenarios: [
              record('forecast_scenarios', id(1), { hypotheses: [item] }),
            ],
          },
          ['forecast_scenarios'],
        ),
      ).rejects.toThrow(ExportContractViolationError);
  });

  it.each([
    '=1+1',
    '=HYPERLINK("http://example.invalid","x")',
    "=cmd|'/c calc'!A0",
    '+55 11 0000-0000',
    '-2',
    '@SUM(A1)',
    '＝1',
    '\t=1',
    '</t></is></c><c><f>1+1</f></c>',
    '<![CDATA[x]]> & "aspas"',
    'Pão de açúcar 🥐 漢字 é',
    '  espaços  ',
    '',
    'a\r\nb\nc',
    'a\u0000b\u0008\u001f\uffff\ud800c',
    '_x0041_ and _x005F_',
    '_x0041\r',
    '_x0041\u0000_x0041',
  ])('keeps the text %j inert and unchanged', async (name) => {
    const book = await open(tag(name), ['tags']);
    expect(book.table('Tags')[0]?.Nome).toEqual({
      format: '@',
      type: 'inlineStr',
      value: name,
    });
    const files = [...book.parts.keys()].join();
    expect(files).not.toMatch(/vba|external|connections|drawing/iu);
    for (const xml of book.parts.values()) {
      expect(xml).not.toMatch(/<(?:f|hyperlink|oleObject|definedName)[ >]/u);
      expect(xml).not.toContain('TargetMode');
    }
  });

  it('keeps an empty selection valid, with the headers', async () => {
    const book = await open({}, ['tags', 'transactions']);
    expect(book.sheetNames).toEqual([
      'Resumo',
      'Campos',
      'Tags',
      'Movimentações',
    ]);
    expect(book.table('Tags')).toEqual([]);
    expect([...(book.rows('Tags')[0]?.values() ?? [])]).toHaveLength(9);
    const single = await open({}, ['tags', 'transactions'], 'single');
    expect(single.table('Dados')).toEqual([]);
  });

  it('writes only the records of the holder that asked', async () => {
    const store: Store = {
      accounts: [account(1), account(2, { name: 'Foreign' }, other)],
      transactions: [
        entry(10, { description: 'Mine' }),
        entry(11, { account_id: id(2), description: 'Theirs' }, other),
      ],
    };
    for (const layout of ['entities', 'single'] as const) {
      const mine = await open(store, ['transactions'], layout);
      const theirs = await open(store, ['transactions'], layout, other);
      const all = (book: Workbook): string => [...book.parts.values()].join('');
      expect(all(mine)).toContain('Mine');
      expect(all(mine)).not.toMatch(/Theirs|Foreign/u);
      expect(all(mine)).not.toContain(id(11));
      expect(all(theirs)).toContain('Theirs');
      expect(all(theirs)).not.toMatch(/Mine/u);
      for (const book of [mine, theirs])
        expect(all(book)).not.toMatch(new RegExp(`${owner}|${other}`, 'u'));
    }
  });

  it('refuses a text over the cell limit and names only the field', async () => {
    const book = await open(tag('x'.repeat(32_767)), ['tags']);
    expect(book.table('Tags')[0]?.Nome?.value).toHaveLength(32_767);
    await expect(open(tag('x'.repeat(32_768)), ['tags'])).rejects.toThrow(
      new XlsxLimitError('cell_text', 'tags', 'name'),
    );
  });

  it('refuses more rows than a sheet holds before writing anything', async () => {
    await build(tag('x'), ['tags'], (document) => {
      const [set] = document.manifest.sets;
      if (set === undefined) throw new Error('No set.');
      const sized = (...records: readonly number[]): ExportDocument => ({
        ...document,
        manifest: {
          ...document.manifest,
          sets: records.map((count) => ({ ...set, records: count })),
        },
      });
      const full = XLSX_MAX_ROWS - 1;
      expect(() => serializeExportXlsx(sized(full, full))).not.toThrow();
      expect(() => serializeExportXlsx(sized(full + 1))).toThrow(
        XlsxLimitError,
      );
      expect(() =>
        serializeExportXlsx(sized(full, 1), { layout: 'single' }),
      ).toThrow(XlsxLimitError);
      return Promise.resolve();
    });
  });

  it('refuses the rows of list items over the limit while writing', async () => {
    // Above every other sheet, so only the items decide.
    const limit = 200;
    const write = (count: number, layout: XlsxLayout): Promise<Buffer> =>
      build(
        {
          forecast_scenarios: [
            record('forecast_scenarios', id(1), {
              base_totals: [],
              hypotheses: hypotheses(count),
            }),
          ],
        },
        ['forecast_scenarios'],
        (document) =>
          // The one record fits, so the call itself does not refuse.
          bytesOf(serializeExportXlsx(document, { layout }, limit)),
      );
    // The header takes a row, and one table also has the scenario itself.
    for (const [layout, most] of [
      ['entities', limit - 1],
      ['single', limit - 2],
    ] as const) {
      const sheets = unzip(await write(most, layout));
      expect([...sheets.values()].join('')).toContain(
        `<row r="${String(limit)}">`,
      );
      await expect(write(most + 1, layout)).rejects.toThrow(
        new XlsxLimitError('rows'),
      );
    }
  });

  it('falls back to the general format when Excel has no room for more', () => {
    const styles = new XlsxStyles();
    for (let index = 0; index < 197; index += 1)
      expect(styles.of(`0.${'0'.repeat(index)}`)).toBe(index + 6);
    expect(styles.of('one more')).toBe(0);
    expect(styles.of('0.')).toBe(6);
    // The dates have their formats even when nothing else fits.
    expect(styles.of('dd\\/mm\\/yyyy')).toBe(3);
  });

  it('is reproducible for the same document', async () => {
    const write = (): Promise<Buffer> =>
      build(tag('x'), ['tags'], (document) =>
        bytesOf(serializeExportXlsx(document)),
      );
    expect((await write()).equals(await write())).toBe(true);
  });
});

describe('streaming', () => {
  /** A document whose pages are made only when they are asked for. */
  function lazy(
    document: ExportDocument,
    pages: number,
    read: (page: number) => void,
  ): ExportDocument {
    return {
      ...document,
      sets: document.sets.map((set) => ({
        ...set,
        async *pages() {
          for (let page = 0; page < pages; page += 1) {
            read(page);
            for await (const rows of set.pages())
              yield Array.from({ length: 200 }, () => rows).flat();
          }
        },
      })),
    };
  }

  it('reads a page only when the sink asks and stops when it stops', async () => {
    await build(tag('x'), ['tags'], async (document) => {
      let last = -1;
      const chunks = serializeExportXlsx(
        lazy(document, 10_000, (page) => {
          last = page;
        }),
      );
      for (let bytes = 0; bytes < 60_000;) {
        const next = await chunks.next();
        if (next.done === true) throw new Error('Ended early.');
        bytes += next.value.length;
      }
      await chunks.return(undefined);
      const stopped = last;
      expect(stopped).toBeLessThan(200);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(last).toBe(stopped);
    });
  });

  it('gives the reading error to the sink', async () => {
    await build(tag('x'), ['tags'], async (document) => {
      const failing = lazy(document, 5, (page) => {
        if (page === 3) throw new Error('snapshot expired');
      });
      await expect(bytesOf(serializeExportXlsx(failing))).rejects.toThrow(
        'snapshot expired',
      );
    });
  });

  it('refuses a file over the size the format can describe', async () => {
    const parts = [
      {
        chunks: async function* () {
          for (let index = 0; index < 10; index += 1)
            yield await Promise.resolve('x'.repeat(100));
        },
        name: 'a',
      },
    ];
    const size = (await bytesOf(writeZip(parts, new Date(at)))).length;
    await expect(
      bytesOf(writeZip(parts, new Date(at), size - 100)),
    ).rejects.toThrow(XlsxLimitError);
  });
});
