import type { StatementParseResult } from '@seshat/application';
import { describe, expect, it } from 'vitest';

import { documentOf, type PrintedText } from '../testing/pdf-page.fixture.js';
import { readStatementPages } from './read-statement-pages.js';

const VALUE = 440;
const BALANCE = 545;

const cover = (
  totals: Readonly<{
    opening: string;
    income: string;
    expense: string;
    closing: string;
  }>,
): PrintedText[] => [
  { text: 'EXTRATO DE CONTA', x: 220, y: 40 },
  { text: 'Pessoa Sintetica', x: 220, y: 54 },
  { text: 'Periodo: De 01-12-2026 al 31-01-2027', x: 220, y: 68 },
  { text: `Saldo inicial: R$ ${totals.opening}`, x: 40, y: 90 },
  { text: `Entradas: R$ ${totals.income}`, x: 220, y: 90 },
  { text: `Saldo final: R$ ${totals.closing}`, x: 420, y: 90 },
  { text: `Saidas: R$ ${totals.expense}`, x: 220, y: 104 },
  { text: 'DETALHE DOS MOVIMENTOS', x: 220, y: 120 },
];
const titles = (y: number): PrintedText[] => [
  { text: 'Data', x: 40, y },
  { text: 'Descrição', x: 110, y },
  { text: 'ID da operação', x: 290, y },
  { right: VALUE, text: 'Valor', y },
  { right: BALANCE, text: 'Saldo', y },
];
const footer = (y: number): PrintedText[] => [
  { text: 'Data de geração: 31-01-2027', x: 40, y },
  {
    text: 'Mercado Pago Instituição Sintetica. CNPJ n.o 00.000.000/0000-00',
    x: 40,
    y: y + 30,
  },
];
/** A row whose three-line description wraps around its date. */
const row = (y: number, date: string, id: string): PrintedText[] => [
  { text: 'Pagamento com Código', x: 110, y: y - 11 },
  { text: date, x: 40, y },
  { text: `Pix ${id}`, x: 110, y },
  { text: id, x: 290, y },
  { text: 'sintetico', x: 110, y: y + 11 },
];
const values = (y: number, value: string, balance: string): PrintedText[] => [
  { right: VALUE, text: `R$ ${value}`, y },
  { right: BALANCE, text: `R$ ${balance}`, y },
];
const totals = {
  closing: '65,00',
  expense: '-45,00',
  income: '100,00',
  opening: '10,00',
};
const first = '100000000001';
const second = '100000000002';
const third = '100000000003';

type Reading = Extract<StatementParseResult, { ok: true }>;

function read(...pages: readonly (readonly PrintedText[])[]): Reading {
  const result = readStatementPages(documentOf(...pages), 1000);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

describe('Mercado Pago account PDF', () => {
  it('reads signed values, wrapped descriptions and operation ids', () => {
    const result = read([
      ...cover(totals),
      ...titles(150),
      ...row(180, '30-12-2026', first),
      ...values(180, '100,00', '110,00'),
      ...row(230, '31-12-2026', second),
      ...values(230, '-40,00', '70,00'),
      ...row(280, '01-01-2027', third),
      ...values(280, '-5,00', '65,00'),
      ...footer(330),
    ]);
    expect(result.bankTemplate).toMatchObject({
      balanceCheck: { result: 'matched', rows: [] },
      confidence: 'high',
      status: 'applied',
      template: 'mercado-pago-account',
      version: 1,
    });
    expect(result.rows).toMatchObject([
      {
        amount: '100.00',
        currency: 'BRL',
        date: '2026-12-30',
        description: `Pagamento com Código Pix ${first} sintetico`,
        externalId: first,
        extraction: { confidence: 'high' },
      },
      { amount: '-40.00', date: '2026-12-31', externalId: second },
      { amount: '-5.00', date: '2027-01-01', externalId: third },
    ]);
    expect(result.document?.notices ?? []).toEqual([]);
  });

  it('continues on the next page, with or without the titles again', () => {
    const page = (again: boolean): Reading =>
      read(
        [
          ...cover(totals),
          ...titles(150),
          ...row(180, '30-12-2026', first),
          ...values(180, '100,00', '110,00'),
        ],
        [
          ...(again ? titles(60) : []),
          ...row(100, '31-12-2026', second),
          ...values(100, '-45,00', '65,00'),
          ...footer(200),
        ],
      );
    for (const again of [true, false]) {
      expect(page(again).rows.map(({ amount }) => amount)).toEqual([
        '100.00',
        '-45.00',
      ]);
      expect(page(again).bankTemplate?.balanceCheck.result).toBe('matched');
    }
  });

  it('goes on when the titles come back after a printed end', () => {
    const result = read(
      [
        ...cover(totals),
        ...titles(150),
        ...row(180, '30-12-2026', first),
        ...values(180, '100,00', '110,00'),
        ...footer(330),
      ],
      [
        ...cover(totals),
        ...titles(150),
        ...row(180, '31-12-2026', second),
        ...values(180, '-45,00', '65,00'),
        ...footer(330),
      ],
    );
    expect(result.rows.map(({ amount }) => amount)).toEqual([
      '100.00',
      '-45.00',
    ]);
    expect(result.bankTemplate?.balanceCheck.result).toBe('matched');
    expect(result.document?.notices).toEqual([]);
  });

  const displaced = (value: string, closing = '65,00'): PrintedText[] => [
    ...cover({ ...totals, closing }),
    ...titles(150),
    ...row(180, '30-12-2026', first),
    ...row(230, '31-12-2026', second),
    ...values(168, '100,00', '110,00'),
    ...values(218, value, '65,00'),
    ...footer(330),
  ];

  it('takes displaced values only when balances and totals prove them', () => {
    expect(read(displaced('-45,00')).rows).toMatchObject([
      { amount: '100.00', extraction: { confidence: 'medium' } },
      { amount: '-45.00', extraction: { confidence: 'medium' } },
    ]);
    // The rows agree with each other, but not with the final balance.
    expect(read(displaced('-45,00', '64,00')).rows).toMatchObject([
      { amount: null },
      { amount: null },
    ]);
    const unproven = read(displaced('-44,00'));
    expect(unproven.rows).toMatchObject([
      { amount: null, issues: ['ambiguous_amount'] },
      { amount: null, issues: ['ambiguous_amount'] },
    ]);
    expect(unproven.bankTemplate?.balanceCheck.result).toBe('mismatched');
  });

  it('warns when the rows do not add up to the printed totals', () => {
    const result = read([
      ...cover({ ...totals, income: '101,00' }),
      ...titles(150),
      ...row(180, '30-12-2026', first),
      ...values(180, '100,00', '110,00'),
      ...row(230, '31-12-2026', second),
      ...values(230, '-45,00', '65,00'),
      ...footer(330),
    ]);
    expect(result.bankTemplate?.balanceCheck.result).toBe('mismatched');
  });

  it('tells an empty statement from one it could not read', () => {
    const empty = (income: string): PrintedText[] => [
      ...cover({ closing: '10,00', expense: '0,00', income, opening: '10,00' }),
      ...titles(150),
      ...footer(200),
    ];
    expect(readStatementPages(documentOf(empty('0,00')), 1000)).toMatchObject({
      bankTemplate: { status: 'applied' },
      ok: false,
      reason: 'no_rows',
    });
    expect(readStatementPages(documentOf(empty('9,00')), 1000)).toMatchObject({
      bankTemplate: { status: 'layout_changed' },
      ok: false,
    });
  });

  it('falls back when a printed total is missing', () => {
    const page = [
      ...cover(totals).filter(({ text }) => !text.startsWith('Saidas')),
      ...titles(150),
      ...row(180, '30-12-2026', first),
      ...values(180, '55,00', '65,00'),
      ...footer(330),
    ];
    expect(
      readStatementPages(documentOf(page), 1000).bankTemplate,
    ).toMatchObject({ status: 'layout_changed' });
  });

  it('falls back when a column is missing, and ignores other banks', () => {
    const page = [
      ...cover(totals),
      ...titles(150).filter(({ text }) => text !== 'ID da operação'),
      ...row(180, '30-12-2026', first),
      ...values(180, '100,00', '110,00'),
      ...footer(330),
    ];
    expect(
      readStatementPages(documentOf(page), 1000).bankTemplate,
    ).toMatchObject({ status: 'layout_changed' });
    const other = page.filter(({ text }) => !text.startsWith('Mercado Pago'));
    expect(
      readStatementPages(documentOf(other), 1000).bankTemplate,
    ).toBeUndefined();
  });
});
