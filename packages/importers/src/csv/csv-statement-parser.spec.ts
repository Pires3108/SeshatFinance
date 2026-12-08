import { describe, expect, it } from 'vitest';

import {
  CsvStatementParser,
  detectCsvDecimalConvention,
  normalizeCsvAmount,
  normalizeCsvDate,
} from './csv-statement-parser.js';

const parser = new CsvStatementParser();
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('CsvStatementParser (US-071)', () => {
  it('reads a comma-separated statement with ISO dates and dot decimals', () => {
    const result = parser.parse({
      bytes: encode(
        'data,descricao,valor,identificador\n2026-11-01,Synthetic salary,1500.00,ext-1\n2026-11-02,"Synthetic, store",-10.5,\n',
      ),
      maxRows: 10,
    });
    expect(result).toEqual({
      ok: true,
      rows: [
        {
          amount: '1500.00',
          counterpartyName: null,
          date: '2026-11-01',
          description: 'Synthetic salary',
          externalId: 'ext-1',
          rowNumber: 1,
        },
        {
          amount: '-10.5',
          counterpartyName: null,
          date: '2026-11-02',
          description: 'Synthetic, store',
          externalId: '',
          rowNumber: 2,
        },
      ],
    });
  });

  it('reads a semicolon pt-BR statement with BOM and accented header', () => {
    const result = parser.parse({
      bytes: encode(
        '﻿Data;Descrição;Valor;Favorecido\r\n30/11/2026;Synthetic rent;-1.234,56;Synthetic Owner\r\n',
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [
        {
          amount: '-1234.56',
          counterpartyName: 'Synthetic Owner',
          date: '2026-11-30',
          description: 'Synthetic rent',
        },
      ],
    });
  });

  it('decodes Windows-1252 text', () => {
    const bytes = Uint8Array.from([
      ...encode('data;descricao;valor\n2026-11-01;Caf'),
      0xe9,
      ...encode(';-3,00\n'),
    ]);
    expect(parser.parse({ bytes, maxRows: 10 })).toMatchObject({
      ok: true,
      rows: [{ description: 'Café' }],
    });
  });

  it('keeps formula-like cells as text and never evaluates them', () => {
    const result = parser.parse({
      bytes: encode(
        'data,descricao,valor\n2026-11-01,"=HYPERLINK(""http://x"")",=1+1\n2026-11-01,@SUM(A1),+5\n',
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [
        { amount: '=1+1', description: '=HYPERLINK("http://x")' },
        { amount: '5', description: '@SUM(A1)' },
      ],
    });
  });

  it('reports an unrecognized layout, no rows and too many rows', () => {
    expect(
      parser.parse({ bytes: encode('a,b,c\n1,2,3\n'), maxRows: 10 }),
    ).toEqual({ ok: false, reason: 'unrecognized_layout' });
    expect(
      parser.parse({ bytes: encode('data,descricao,valor\n'), maxRows: 10 }),
    ).toEqual({ ok: false, reason: 'no_rows' });
    const many = `data,descricao,valor\n${'2026-11-01,x,1\n'.repeat(4)}`;
    expect(parser.parse({ bytes: encode(many), maxRows: 3 })).toEqual({
      ok: false,
      reason: 'too_many_rows',
    });
    expect(parser.parse({ bytes: encode(many), maxRows: 4 })).toMatchObject({
      ok: true,
    });
  });

  it('reports malformed quoting as unreadable content', () => {
    expect(
      parser.parse({
        bytes: encode('data,descricao,valor\n2026-11-01,"open,1\n'),
        maxRows: 10,
      }),
    ).toEqual({ ok: false, reason: 'unreadable_content' });
  });

  it('reads a dot-decimal file without scaling three-decimal values', () => {
    const result = parser.parse({
      bytes: encode(
        'data;descricao;valor\n2026-11-01;A;0.500\n2026-11-02;B;12.345\n2026-11-03;C;-7.5\n2026-11-04;D;1500\n',
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [
        { amount: '0.500' },
        { amount: '12.345' },
        { amount: '-7.5' },
        { amount: '1500' },
      ],
    });
  });

  it('reads a comma-separated file as dot decimal by default', () => {
    expect(
      parser.parse({
        bytes: encode('data,descricao,valor\n2026-11-01,A,1.234\n'),
        maxRows: 10,
      }),
    ).toMatchObject({ ok: true, rows: [{ amount: '1.234' }] });
  });

  it('reads a pt-BR file with thousands separators', () => {
    const result = parser.parse({
      bytes: encode(
        'data;descricao;valor\n2026-11-01;A;1.234,56\n2026-11-02;B;12.345\n2026-11-03;C;-0,50\n',
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [{ amount: '1234.56' }, { amount: '12345' }, { amount: '-0.50' }],
    });
  });

  it('never guesses a lone or mixed ambiguous amount', () => {
    const lone = parser.parse({
      bytes: encode(
        'data;descricao;valor\n2026-11-01;A;1.234\n2026-11-02;B;10\n',
      ),
      maxRows: 10,
    });
    expect(lone).toMatchObject({
      ok: true,
      rows: [{ amount: '1.234' }, { amount: '10' }],
    });
    const mixed = parser.parse({
      bytes: encode(
        'data;descricao;valor\n2026-11-01;A;10,50\n2026-11-02;B;7.25\n2026-11-03;C;1.234\n2026-11-04;D;3\n',
      ),
      maxRows: 10,
    });
    expect(mixed).toMatchObject({
      ok: true,
      rows: [
        { amount: '10,50' },
        { amount: '7.25' },
        { amount: '1.234' },
        { amount: '3' },
      ],
    });
  });

  it('detects one decimal convention per file', () => {
    expect(detectCsvDecimalConvention(['1.234,56', '10'], ';')).toBe('pt-BR');
    expect(detectCsvDecimalConvention(['12.345', '7.5'], ';')).toBe('dot');
    expect(detectCsvDecimalConvention(['1.234'], ',')).toBe('dot');
    expect(detectCsvDecimalConvention(['1.234'], ';')).toBe('unknown');
    expect(detectCsvDecimalConvention(['1,50', '2.50'], ';')).toBe('unknown');
  });

  it('normalizes amounts and dates conservatively', () => {
    expect(normalizeCsvAmount('R$ 1.234,56', 'pt-BR')).toBe('1234.56');
    expect(normalizeCsvAmount('-R$ 10,00', 'pt-BR')).toBe('-10.00');
    expect(normalizeCsvAmount('1.234', 'pt-BR')).toBe('1234');
    expect(normalizeCsvAmount('1.234', 'dot')).toBe('1.234');
    expect(normalizeCsvAmount('1.234', 'unknown')).toBe('1.234');
    expect(normalizeCsvAmount('+5', 'unknown')).toBe('5');
    expect(normalizeCsvAmount('10.50', 'dot')).toBe('10.50');
    expect(normalizeCsvAmount('10.50', 'pt-BR')).toBe('10.50');
    expect(normalizeCsvAmount('1,2,3', 'pt-BR')).toBe('1,2,3');
    expect(normalizeCsvAmount('  ', 'dot')).toBeNull();
    expect(normalizeCsvDate('01/02/2026')).toBe('2026-02-01');
    expect(normalizeCsvDate('2026-02-01')).toBe('2026-02-01');
    expect(normalizeCsvDate('1/2/26')).toBe('1/2/26');
  });
});
