import { describe, expect, it } from 'vitest';

import {
  currenciesIn,
  hasDateAndNumber,
  readLeadingDate,
  readMoney,
  readPeriods,
  resolveDate,
  splitTrailingMoney,
} from './pdf-values.js';

describe('readMoney', () => {
  it.each([
    ['R$ 1.234,56', '1234.56', null, 'BRL'],
    ['-R$ 99,90', '99.90', 'minus', 'BRL'],
    ['R$ -99,90', '99.90', 'minus', 'BRL'],
    ['- 99,90', '99.90', 'minus', null],
    ['\u2212 99,90', '99.90', 'minus', null],
    ['+ 1.000,00', '1000.00', 'plus', null],
    ['99,90-', '99.90', 'minus', null],
    ['99,90 D', '99.90', 'minus', null],
    ['99,90 C', '99.90', 'plus', null],
    ['(99,90)', '99.90', 'minus', null],
    ['US$ 1,234.56', '1234.56', null, 'USD'],
    ['$ 10.00', '10.00', null, 'unknown'],
    ['10,00 EUR', '10.00', null, 'EUR'],
  ])('reads %s', (text, digits, sign, currency) => {
    expect(readMoney(text)).toEqual({ currency, digits, sign });
  });

  it.each([
    '1.234',
    '1234',
    '10,5',
    '1.23,45',
    '+ 10,00 D',
    '-10,00-',
    '(10,00',
    '10,00%',
    '12/12',
    'Mercado 10,00',
    'R$ 10,00 BRL',
  ])('does not take %s for money', (text) => {
    const money = readMoney(text);
    // Repeating the same sign is the only tolerated redundancy.
    if (text === '-10,00-') expect(money?.sign).toBe('minus');
    else expect(money).toBeNull();
  });

  it('separates the money at the end of a text', () => {
    expect(splitTrailingMoney('Mercado Central -R$ 10,00')).toEqual({
      money: '-R$ 10,00',
      text: 'Mercado Central',
    });
    // A dash apart may be a separator: it is not taken for a sign.
    expect(splitTrailingMoney('Mercado Central - R$ 10,00')).toEqual({
      money: 'R$ 10,00',
      text: 'Mercado Central -',
    });
    expect(splitTrailingMoney('Mercado Central')).toBeNull();
  });

  it('names every currency of a text and leaves a bare $ unknown', () => {
    expect(currenciesIn('VALORES EM R$')).toEqual(['BRL']);
    expect(currenciesIn('Total: US$ 10.00 (R$ 50,00)')).toEqual(['USD', 'BRL']);
    expect(currenciesIn('Total $10.00')).toEqual(['unknown']);
    expect(currenciesIn('EUROPA BRLX')).toEqual([]);
  });
});

describe('dates', () => {
  it.each([
    ['05/12/2026', '2026-12-05'],
    ['05-12-2026', '2026-12-05'],
    ['05.12.2026', '2026-12-05'],
    ['2026-12-05', '2026-12-05'],
    ['05/12/26', '2026-12-05'],
    ['5 de dezembro de 2026', '2026-12-05'],
    ['05 DEZ 2026', '2026-12-05'],
    ['05/dez/2026', '2026-12-05'],
    ['05/12/2026 14:32', '2026-12-05'],
  ])('reads %s', (text, iso) => {
    const read = readLeadingDate(text);
    expect(read?.rest).toBe('');
    expect(read === null ? null : resolveDate(read.date, [])?.iso).toBe(iso);
  });

  it.each(['05/12/2026999', '12.345,67', '999.999.999-99', 'dezembro', '1 de'])(
    'does not take %s for a date',
    (text) => {
      expect(readLeadingDate(text)).toBeNull();
    },
  );

  it('passes an impossible date on, for the domain to refuse', () => {
    const read = readLeadingDate('31/02/2026');
    expect(read === null ? null : resolveDate(read.date, [])?.iso).toBe(
      '2026-02-31',
    );
  });

  it('completes a missing year only from a period that leaves one year', () => {
    const december = readLeadingDate('28 DEZ')?.date;
    const january = readLeadingDate('03/01')?.date;
    if (december === undefined || january === undefined) throw new Error();
    const period = readPeriods('Período: 20/12/2026 a 19/01/2027');
    expect(period).toEqual([{ from: '2026-12-20', to: '2027-01-19' }]);
    expect(resolveDate(december, period)?.iso).toBe('2026-12-28');
    expect(resolveDate(january, period)?.iso).toBe('2027-01-03');
    expect(resolveDate(december, [])).toBeNull();
    // Two possible years: never guessed.
    expect(
      resolveDate(december, [{ from: '2025-12-01', to: '2026-12-31' }]),
    ).toBeNull();
    expect(
      readPeriods('01 DE NOVEMBRO DE 2026 a 30 DE NOVEMBRO DE 2026'),
    ).toEqual([{ from: '2026-11-01', to: '2026-11-30' }]);
  });

  it('asks every printed period, and refuses when they disagree', () => {
    const december = readLeadingDate('28 DEZ')?.date;
    if (december === undefined) throw new Error();
    const [last, current] = readPeriods(
      '01/12/2025 a 31/12/2025 e 01/12/2026 a 31/12/2026',
    );
    if (last === undefined || current === undefined) throw new Error();
    expect(resolveDate(december, [last, current])).toBeNull();
    expect(resolveDate(december, [current, current])?.iso).toBe('2026-12-28');
    expect(
      resolveDate(december, [{ from: '2026-01-01', to: '2026-01-31' }, current])
        ?.iso,
    ).toBe('2026-12-28');
  });

  it.each([
    ['05/12/2026 Compra 1500', true],
    ['Compra em 05 DEZ R$ 1.234,56', true],
    ['05/12/2026 Compra', false],
    ['01/12/2026 a 31/12/2026', false],
    ['Emitido em 05/12/2026 às 10:30 Página 1 de 3', false],
    ['Compra 1500', false],
  ])('tells whether %s has a date and a number', (text, expected) => {
    expect(hasDateAndNumber(text)).toBe(expected);
  });
});
