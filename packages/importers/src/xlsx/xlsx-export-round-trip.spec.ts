import {
  BuildExportUseCase,
  EXPORT_CONTRACT,
  serializeExportXlsx,
  type ExportRecord,
  type ExportSetName,
  type ExportValue,
  type XlsxLayout,
} from '@seshat/application';
import { describe, expect, it } from 'vitest';

import { cellText } from '../table/statement-table.js';
import { XlsxWorkbook } from './xlsx-workbook.js';

const owner = '11111111-1111-4111-8111-111111111111';
const id = (value: number): string =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const at = '2026-10-06T12:00:00.000Z';

function record(
  set: ExportSetName,
  key: string,
  values: Readonly<Record<string, ExportValue>>,
): ExportRecord {
  const defaults = EXPORT_CONTRACT[set].fields.map(({ name }) => [name, null]);
  return {
    key,
    ownerId: owner,
    values: {
      ...(Object.fromEntries(defaults) as Record<string, null>),
      created_at: at,
      id: key,
      lifecycle: 'active',
      updated_at: at,
      ...values,
    },
  };
}

const descriptions = ['=1+1', 'Pão 🥐 & <b>', '2.500,00'];
const amounts = ['0.10', '-12345.67', '12345678901234567.89'];
const store: Partial<Record<ExportSetName, readonly ExportRecord[]>> = {
  accounts: [
    record('accounts', id(1), {
      initial_balance: { amount: '0.00', currency: 'BRL' },
      name: 'Conta sintética',
      type: 'checking',
    }),
  ],
  transactions: amounts.map((amount, index) =>
    record('transactions', id(10 + index), {
      account_id: id(1),
      amount: { amount, currency: 'BRL' },
      civil_date: '2026-10-06',
      description: descriptions[index] ?? null,
      kind: 'expense',
      nature: 'ordinary',
      occurred_at: at,
      subscription: false,
      tag_ids: [],
      time_zone: 'America/Sao_Paulo',
    }),
  ),
};

function write(layout: XlsxLayout): Promise<Uint8Array> {
  return new BuildExportUseCase(
    {
      withSnapshot: (_ownerId, work) =>
        work({
          readByKeys: (set, keys) =>
            Promise.resolve(
              (store[set] ?? []).filter(({ key }) => keys.includes(key)),
            ),
          readPage: (set) =>
            Promise.resolve({ next: null, records: store[set] ?? [] }),
        }),
    },
    { now: () => new Date(at) },
  ).execute(
    owner,
    { sets: ['transactions'], timeZone: 'America/Sao_Paulo' },
    async (document) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of serializeExportXlsx(document, { layout }))
        chunks.push(chunk);
      return Buffer.concat(chunks);
    },
  );
}

/** US-083: the project reader is a second opinion on the exported file. */
describe('XLSX export read back by the importer', () => {
  it.each([
    ['entities', ['Resumo', 'Campos', 'Contas', 'Movimentações']],
    ['single', ['Resumo', 'Campos', 'Dados']],
  ] as const)('opens the %s layout', async (layout, names) => {
    const opened = XlsxWorkbook.open(await write(layout));
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.workbook.sheets.map(({ name }) => name)).toEqual(names);
    const last = opened.workbook.sheets.at(-1);
    if (last === undefined) throw new Error('No sheet.');
    const read = opened.workbook.readSheet(last, 100);
    if (!read.ok) throw new Error(read.reason);
    const [header, ...rows] = read.sheet.rows;
    const titles = header?.cells.map(cellText) ?? [];
    const column = (title: string): readonly string[] =>
      rows
        .slice(-amounts.length)
        .map(({ cells }) => cellText(cells[titles.indexOf(title)]));
    expect(rows).toHaveLength(layout === 'single' ? 4 : 3);
    expect(column('Descrição')).toEqual(descriptions);
    expect(column('Valor (valor exato)')).toEqual(amounts);
    expect(column('Data (ISO)')).toEqual(amounts.map(() => '2026-10-06'));
    expect(column('ID da conta')).toEqual(amounts.map(() => id(1)));
    for (const { cells } of read.sheet.rows)
      for (const cell of cells) expect(cell?.formula ?? false).toBe(false);
  });
});
