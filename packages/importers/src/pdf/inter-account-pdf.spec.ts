import type { StatementParseResult } from '@seshat/application';
import { describe, expect, it } from 'vitest';

import { documentOf, type PrintedText } from '../testing/pdf-page.fixture.js';
import { readStatementPages } from './read-statement-pages.js';

const VALUE = 430;
const BALANCE = 545;

const cover = (bank = 'Banco Inter'): PrintedText[] => [
  { text: 'Pessoa Sintetica', x: 40, y: 40 },
  { text: `Instituição: ${bank},`, x: 40, y: 54 },
  { text: 'Período: 01/12/2026 a 31/12/2026', x: 40, y: 68 },
  { text: 'Saldo total', x: 40, y: 82 },
  { text: 'Saldo disponível:', x: 200, y: 82 },
  { text: 'R$ 70,00', x: 40, y: 96 },
  { text: 'R$ 70,00', x: 200, y: 96 },
];
const titles = (y: number): PrintedText[] => [
  { right: VALUE, text: 'Valor', y },
  { right: BALANCE, text: 'Saldo por transação', y },
];
// Drawn as one string, as the date, the label and the balance may come.
const day = (y: number, date: string, closing: string): PrintedText => ({
  text: `${date} Saldo do dia: R$ ${closing}`,
  x: 40,
  y,
});
const entry = (y: number, text: string): PrintedText => ({ text, x: 40, y });
const values = (y: number, value: string, balance: string): PrintedText[] => [
  { right: VALUE, text: value, y },
  { right: BALANCE, text: balance, y },
];
const received = 'Pix recebido: "Cp :00000000-Origem Sintetica"';
const sent = 'Pix enviado: "Cp :00000000-Destino Sintetico"';

const twoDays: PrintedText[] = [
  ...cover(),
  day(130, '4 de Dezembro de 2026', '100,00'),
  ...titles(130),
  entry(144, received),
  ...values(144, 'R$ 100,00', 'R$ 100,00'),
  day(170, '5 de Dezembro de 2026', '70,00'),
  entry(184, sent),
  ...values(184, '-R$ 50,00', 'R$ 50,00'),
  entry(198, received),
  ...values(198, 'R$ 20,00', 'R$ 70,00'),
];

type Reading = Extract<StatementParseResult, { ok: true }>;

function read(...pages: readonly (readonly PrintedText[])[]): Reading {
  const result = readStatementPages(documentOf(...pages), 1000);
  if (!result.ok) throw new Error(result.reason);
  return result;
}
type Fact = Readonly<{
  amount: string | null;
  confidence: string | undefined;
  date: string | null;
  issues: readonly unknown[];
}>;
const facts = (result: Reading): Fact[] =>
  result.rows.map(({ amount, date, extraction, issues }) => ({
    amount,
    confidence: extraction?.confidence,
    date,
    issues: issues ?? [],
  }));

describe('Inter account PDF', () => {
  it('dates each row by its day heading and signs it by its own mark', () => {
    const result = read(twoDays);
    expect(result.bankTemplate).toEqual({
      balanceCheck: { result: 'matched', rows: [] },
      confidence: 'high',
      evidence: ['column_titles', 'day_headings', 'institution_name'],
      status: 'applied',
      template: 'inter-account',
      version: 1,
    });
    expect(result.rows).toMatchObject([
      {
        amount: '100.00',
        currency: 'BRL',
        date: '2026-12-04',
        description: received,
      },
      { amount: '-50.00', date: '2026-12-05', description: sent },
      { amount: '20.00', date: '2026-12-05', description: received },
    ]);
    expect(result.document?.notices ?? []).toEqual([]);
  });

  it('crosses the year and the page with the day still open', () => {
    const result = read(
      [
        ...cover(),
        day(130, '31 de Dezembro de 2026', '10,00'),
        ...titles(130),
        entry(144, received),
        ...values(144, 'R$ 40,00', 'R$ 40,00'),
      ],
      [
        entry(60, sent),
        ...values(60, '-R$ 30,00', 'R$ 10,00'),
        day(90, '1 de Janeiro de 2027', '5,00'),
        entry(104, sent),
        ...values(104, '-R$ 5,00', 'R$ 5,00'),
      ],
    );
    expect(facts(result).map(({ amount, date }) => [date, amount])).toEqual([
      ['2026-12-31', '40.00'],
      ['2026-12-31', '-30.00'],
      ['2027-01-01', '-5.00'],
    ]);
    expect(result.bankTemplate?.balanceCheck.result).toBe('matched');
  });

  it('takes values drawn off their lines only when the balances prove them', () => {
    const displaced = (second: string): PrintedText[] => [
      ...cover(),
      day(130, '5 de Dezembro de 2026', '70,00'),
      ...titles(130),
      entry(150, received),
      entry(164, sent),
      ...values(143, 'R$ 100,00', 'R$ 100,00'),
      ...values(157, second, 'R$ 70,00'),
    ];
    expect(facts(read(displaced('-R$ 30,00')))).toMatchObject([
      { amount: '100.00', confidence: 'medium', issues: [] },
      { amount: '-30.00', confidence: 'medium', issues: [] },
    ]);
    const unproven = read(displaced('-R$ 31,00'));
    expect(facts(unproven)).toMatchObject([
      { amount: null, issues: ['ambiguous_amount'] },
      { amount: null, issues: ['ambiguous_amount'] },
    ]);
    expect(unproven.bankTemplate?.balanceCheck.result).toBe('mismatched');
  });

  it('takes the oldest value off its line only when the rest of the page is proven', () => {
    const page = (closing: string): PrintedText[] => [
      ...cover(),
      day(130, '4 de Dezembro de 2026', '100,00'),
      ...titles(130),
      entry(150, received),
      ...values(143, 'R$ 100,00', 'R$ 100,00'),
      day(176, '5 de Dezembro de 2026', closing),
      entry(196, sent),
      ...values(189, '-R$ 30,00', 'R$ 70,00'),
    ];
    expect(facts(read(page('70,00')))).toMatchObject([
      { amount: '100.00' },
      { amount: '-30.00' },
    ]);
    // Its own day closes right, which says nothing about its value.
    expect(facts(read(page('71,00')))[0]).toMatchObject({
      amount: null,
      issues: ['ambiguous_amount'],
    });
    const alone = read(page('70,00').slice(0, -4));
    expect(facts(alone)).toMatchObject([
      { amount: null, issues: ['ambiguous_amount'] },
    ]);
  });

  it('gives no value to any row of a page that lacks one', () => {
    const result = read([
      ...cover(),
      day(130, '5 de Dezembro de 2026', '70,00'),
      ...titles(130),
      entry(150, received),
      entry(164, sent),
      ...values(150, 'R$ 100,00', 'R$ 100,00'),
    ]);
    expect(facts(result).map(({ amount }) => amount)).toEqual([null, null]);
    expect(result.document?.notices.length).toBeGreaterThan(0);
  });

  it('asks for the direction when the balance moves the other way', () => {
    const result = read([
      ...cover(),
      day(130, '5 de Dezembro de 2026', '70,00'),
      ...titles(130),
      entry(144, received),
      ...values(144, 'R$ 100,00', 'R$ 100,00'),
      entry(158, sent),
      ...values(158, 'R$ 30,00', 'R$ 70,00'),
    ]);
    expect(facts(result)[1]).toMatchObject({
      confidence: 'low',
      issues: ['ambiguous_sign'],
    });
    expect(result.bankTemplate?.balanceCheck).toEqual({
      result: 'mismatched',
      rows: [2],
    });
  });

  it('warns when the day does not close on its printed balance', () => {
    const result = read(
      twoDays.map((text) =>
        text.text.startsWith('5 de Dezembro')
          ? day(170, '5 de Dezembro de 2026', '99,00')
          : text,
      ),
    );
    expect(result.bankTemplate?.balanceCheck).toEqual({
      result: 'mismatched',
      rows: [3],
    });
  });

  it('drops the open day after a page that was not read', () => {
    const document = documentOf(
      twoDays,
      [],
      [entry(60, sent), ...values(60, '-R$ 10,00', 'R$ 60,00')],
    );
    const result = readStatementPages(
      {
        pages: document.pages.map((page) =>
          page.number === 2 ? { ...page, unreadable: true } : page,
        ),
      },
      1000,
    );
    expect(result.ok && result.rows.at(-1)).toMatchObject({
      date: null,
      issues: ['ambiguous_date'],
    });
  });

  it('reads a changed layout with the generic reader and says so', () => {
    const changed = [
      ...cover(),
      { text: 'Data', x: 40, y: 130 },
      { text: 'Descrição', x: 120, y: 130 },
      { right: BALANCE, text: 'Valor (R$)', y: 130 },
      { text: '05/12/2026', x: 40, y: 144 },
      { text: 'Mercado sintetico', x: 120, y: 144 },
      { right: BALANCE, text: '-82,35', y: 144 },
    ];
    const result = read(changed);
    expect(result.bankTemplate).toMatchObject({
      status: 'layout_changed',
      template: 'inter-account',
    });
    expect(result.rows).toMatchObject([{ amount: '-82.35' }]);
  });

  it('needs every sign of the layout, even when the rows could be read', () => {
    const untitled = twoDays.filter(
      ({ text }) => text !== 'Valor' && text !== 'Saldo por transação',
    );
    expect(
      readStatementPages(documentOf(untitled), 1000).bankTemplate,
    ).toMatchObject({ status: 'layout_changed' });
  });

  it.each([
    ['in a line below the movements', 'Destino: Banco Inter,', 212],
    ['as part of another name', 'Cliente do Banco Inter Sintetico', 61],
  ])('is not used for a file that has the name only %s', (_, text, y) => {
    const other = [
      ...twoDays.filter((item) => !item.text.startsWith('Instituição')),
      { text, x: 40, y },
    ];
    expect(
      readStatementPages(documentOf(other), 1000).bankTemplate,
    ).toBeUndefined();
  });

  it('is not used for another bank, nor for one named in a movement', () => {
    const other = twoDays.map((text) =>
      text.text.startsWith('Instituição')
        ? { ...text, text: 'Instituição: Banco Sintetico,' }
        : text.text === sent
          ? { ...text, text: 'Pix enviado: "Banco Inter"' }
          : text,
    );
    const result = readStatementPages(documentOf(other), 1000);
    expect(result.bankTemplate).toBeUndefined();
  });

  it('is not used when the holder refuses it', () => {
    const result = readStatementPages(documentOf(twoDays), 1000, 'none');
    expect(result.bankTemplate).toMatchObject({
      balanceCheck: { result: 'unavailable' },
      status: 'refused',
    });
  });
});
