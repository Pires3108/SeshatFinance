import type { StatementParseResult } from '@seshat/application';
import { describe, expect, it } from 'vitest';

import { documentOf, type PrintedText } from '../testing/pdf-page.fixture.js';
import { readStatementPages } from './read-statement-pages.js';

const VALUE = 560;
const TYPE = 130;
const DETAIL = 290;

const top = (): PrintedText[] => [
  { text: 'Pessoa Sintetica', x: 400, y: 30 },
  { text: '30 DE DEZEMBRO DE 2026 a 02 DE JANEIRO DE 2027', x: 30, y: 60 },
  { right: VALUE, text: 'VALORES EM R$', y: 60 },
];
type Summary = Readonly<{
  opening: string;
  yield: string;
  income: string;
  expense: string;
  closing: string;
}>;
const summary = (values: Summary): PrintedText[] => {
  const lines: readonly (readonly [string, string])[] = [
    ['Saldo inicial', values.opening],
    ['Rendimento líquido', values.yield],
    ['Total de entradas', values.income],
    ['Total de saídas', values.expense],
    ['Saldo final do período', values.closing],
  ];
  return [
    ...lines.flatMap(([text, value], index): PrintedText[] => [
      { text, x: 290, y: 80 + index * 14 },
      { right: VALUE, text: value, y: 80 + index * 14 },
    ]),
    { text: 'Movimentações', x: 30, y: 170 },
  ];
};
const heading = (
  y: number,
  date: string | null,
  label: string,
  total: string,
): PrintedText[] => [
  ...(date === null ? [] : [{ text: date, x: 30, y }]),
  { text: label, x: TYPE, y },
  { right: VALUE, text: total, y },
];
const entry = (
  y: number,
  type: string,
  detail: string,
  value: string | null,
): PrintedText[] => [
  { text: type, x: TYPE, y },
  { text: detail, x: DETAIL, y },
  ...(value === null ? [] : [{ right: VALUE, text: value, y }]),
];
const footer = (y: number): PrintedText[] => [
  { text: 'Tem alguma dúvida? Fale com a gente.', x: 30, y },
  { text: 'Ouvidoria em nubank.com.br/contatos', x: 30, y: y + 12 },
  {
    text: 'Extrato gerado dia 02 de janeiro de 2027 às 10:00',
    x: 30,
    y: y + 24,
  },
];
const bought = 'Compra no débito';
const sent = 'Transferência enviada pelo Pix';
const received = 'Transferência recebida pelo Pix';
const noYield: Summary = {
  closing: '65,00',
  expense: '-45,00',
  income: '+100,00',
  opening: '10,00',
  yield: '0,00',
};

/** Both directions, the turn of the year and a block over two pages. */
const statement = (
  values: Summary = noYield,
): [PrintedText[], PrintedText[]] => [
  [
    ...top(),
    ...summary(values),
    ...heading(200, '31 DEZ 2026', 'Total de entradas', '+ 100,00'),
    ...entry(220, received, 'Origem Sintetica', '100,00'),
    ...heading(250, null, 'Total de saídas', '- 40,00'),
    ...entry(270, bought, 'Mercado Sintetico', '15,00'),
    ...footer(760),
  ],
  [
    ...top(),
    ...entry(90, sent, 'Destino Sintetico', '25,00'),
    ...heading(120, '01 JAN 2027', 'Total de saídas', '- 5,00'),
    ...entry(140, bought, 'Padaria Sintetica', '5,00'),
    ...footer(760),
  ],
];

type Reading = Extract<StatementParseResult, { ok: true }>;

function read(...pages: readonly (readonly PrintedText[])[]): Reading {
  const result = readStatementPages(documentOf(...pages), 1000);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

describe('Nubank account PDF', () => {
  it('signs unsigned values by their block, over pages and years', () => {
    const result = read(...statement());
    expect(result.bankTemplate).toMatchObject({
      balanceCheck: { result: 'matched', rows: [] },
      confidence: 'high',
      status: 'applied',
      template: 'nubank-account',
      version: 1,
    });
    expect(result.rows).toMatchObject([
      {
        amount: '100.00',
        currency: 'BRL',
        date: '2026-12-31',
        description: `${received} - Origem Sintetica`,
      },
      {
        amount: '-15.00',
        date: '2026-12-31',
        description: `${bought} - Mercado Sintetico`,
      },
      {
        amount: '-25.00',
        date: '2026-12-31',
        description: `${sent} - Destino Sintetico`,
      },
      { amount: '-5.00', date: '2027-01-01' },
    ]);
    expect(result.rows.flatMap(({ issues }) => issues ?? [])).toEqual([]);
    expect(result.document?.notices ?? []).toEqual([]);
  });

  it.each(['NU PAGAMENTOS - IP Agência: 1', 'CNPJ 00.000.000/0000-00'])(
    'does not take a wrapped description for the footer: %s',
    (wrapped) => {
      const [first, second] = statement();
      const result = read(
        first.flatMap((text) =>
          text.text === 'Origem Sintetica'
            ? [text, { text: wrapped, x: DETAIL, y: 231 }]
            : [text],
        ),
        second,
      );
      expect(result.rows.map(({ amount }) => amount)).toEqual([
        '100.00',
        '-15.00',
        '-25.00',
        '-5.00',
      ]);
      expect(result.rows[0]?.description).toBe(
        `${received} - Origem Sintetica ${wrapped}`,
      );
      expect(result.bankTemplate?.balanceCheck.result).toBe('matched');
    },
  );

  it('tells of the net yield, which no movement shows', () => {
    const result = read(
      ...statement({ ...noYield, closing: '65,07', yield: '+0,07' }),
    );
    expect(result.rows).toHaveLength(4);
    expect(result.bankTemplate?.balanceCheck.result).toBe('matched');
    expect(result.document?.notices).toMatchObject([{ page: 1 }]);
  });

  it('warns when a block or the period does not add up', () => {
    const [first, second] = statement();
    const block = read(
      first.map((text) =>
        text.text === '15,00' ? { ...text, text: '16,00' } : text,
      ),
      second,
    );
    expect(block.bankTemplate?.balanceCheck).toEqual({
      result: 'mismatched',
      rows: [2, 3],
    });
    const period = read(...statement({ ...noYield, closing: '66,00' }));
    expect(period.bankTemplate?.balanceCheck.result).toBe('mismatched');
  });

  const displaced = (value: string): PrintedText[] => [
    ...top(),
    ...summary({ ...noYield, closing: '-35,00', income: '+0,00' }),
    { text: '31 DEZ 2026', x: 30, y: 200 },
    { text: 'Total de saídas', x: TYPE, y: 200 },
    ...entry(220, bought, 'Mercado Sintetico', null),
    ...entry(240, bought, 'Padaria Sintetica', null),
    { right: VALUE, text: '- 45,00', y: 207 },
    { right: VALUE, text: value, y: 227 },
    { right: VALUE, text: '5,00', y: 247 },
    ...footer(760),
  ];

  it('takes displaced values only when the block total proves them', () => {
    expect(read(displaced('40,00')).rows).toMatchObject([
      { amount: '-40.00', extraction: { confidence: 'medium' } },
      { amount: '-5.00', extraction: { confidence: 'medium' } },
    ]);
    expect(read(displaced('41,00')).rows).toMatchObject([
      { amount: null, issues: ['ambiguous_amount'] },
      { amount: null, issues: ['ambiguous_amount'] },
    ]);
  });

  it('does not pair displaced values in the order of another kind', () => {
    // The first movement and the total of the block changed places.
    const swapped = displaced('40,00').map((text) =>
      text.y === 207
        ? { ...text, text: '40,00' }
        : text.y === 227
          ? { ...text, text: '- 45,00' }
          : text,
    );
    const result = read(swapped);
    expect(result.rows).toMatchObject([{ amount: null }, { amount: null }]);
    expect(result.document?.notices.map(({ reason }) => reason)).toContain(
      'unmatched_lines',
    );
  });

  it('presumes no currency when the statement stops naming it', () => {
    const unnamed = statement().map((page) =>
      page.filter(({ text }) => text !== 'VALORES EM R$'),
    );
    const result = readStatementPages(documentOf(...unnamed), 1000);
    expect(result.bankTemplate?.status).toBe('layout_changed');
  });

  it('leaves the direction open when the block began in a lost page', () => {
    const document = documentOf(...statement());
    const result = readStatementPages(
      {
        pages: [
          document.pages[0],
          { ...document.pages[0], items: [], number: 2, unreadable: true },
          { ...document.pages[1], number: 3 },
        ] as typeof document.pages,
      },
      1000,
    );
    expect(result.ok && result.rows[2]).toMatchObject({
      date: null,
      issues: ['ambiguous_sign', 'ambiguous_date'],
    });
  });

  it('does not use a changed layout, another bank or a refused template', () => {
    const [first, second] = statement();
    const changed = first.map((text) =>
      text.text === 'Movimentações' ? { ...text, text: 'Lançamentos' } : text,
    );
    expect(
      readStatementPages(documentOf(changed, second), 1000).bankTemplate,
    ).toMatchObject({ status: 'layout_changed', template: 'nubank-account' });
    const anonymous = statement().map((page) =>
      page.filter(({ text }) => !text.includes('nubank')),
    );
    expect(
      readStatementPages(documentOf(...anonymous), 1000).bankTemplate,
    ).toBeUndefined();
    expect(
      readStatementPages(documentOf(first, second), 1000, 'none').bankTemplate,
    ).toMatchObject({ status: 'refused' });
  });
});
