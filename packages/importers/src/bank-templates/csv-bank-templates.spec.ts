import type {
  StatementParseResult,
  StatementPreviewResult,
} from '@seshat/application';
import type { ImportMapping } from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import { CsvStatementParser } from '../csv/csv-statement-parser.js';

const parser = new CsvStatementParser();
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

function parse(
  text: string,
  bankTemplate: 'auto' | 'none' = 'auto',
): StatementParseResult {
  return parser.parse({ bankTemplate, bytes: encode(text), maxRows: 100 });
}
function read(text: string): Extract<StatementParseResult, { ok: true }> {
  const result = parse(text);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

const interTitles = 'Data Lançamento;Histórico;Descrição;Valor;Saldo';
const inter = (closing: string, ...lines: string[]): string =>
  [
    ' Extrato Conta Corrente ',
    'Conta ;00000000',
    'Período ;30/12/2026 a 02/01/2027',
    `Saldo ;${closing}`,
    interTitles,
    ...lines,
  ].join('\n');

describe('Inter account CSV', () => {
  const lines = [
    '30/12/2026;Pix recebido;Origem Sintetica;1.000,00;1.100,00',
    '31/12/2026;Pix enviado ;Destino Sintetico;-1.150,00;-50,00',
    '02/01/2027;Pix recebido;Origem Sintetica;60,00;10,00',
  ];

  it('reads the table under the preamble, over the turn of the year', () => {
    const result = read(inter('10,00', ...lines));
    expect(result.bankTemplate).toEqual({
      balanceCheck: { result: 'matched', rows: [] },
      confidence: 'medium',
      evidence: ['column_titles', 'document_title', 'header_fields'],
      status: 'applied',
      template: 'inter-account',
      version: 1,
    });
    expect(result.rows).toEqual([
      {
        amount: '1000.00',
        currency: 'BRL',
        date: '2026-12-30',
        description: 'Pix recebido - Origem Sintetica',
        rowNumber: 1,
      },
      {
        amount: '-1150.00',
        currency: 'BRL',
        date: '2026-12-31',
        description: 'Pix enviado - Destino Sintetico',
        rowNumber: 2,
      },
      {
        amount: '60.00',
        currency: 'BRL',
        date: '2027-01-02',
        description: 'Pix recebido - Origem Sintetica',
        rowNumber: 3,
      },
    ]);
  });

  it('follows the balance with the newest row first too', () => {
    expect(
      read(inter('10,00', ...[...lines].reverse())).bankTemplate?.balanceCheck,
    ).toEqual({ result: 'matched', rows: [] });
  });

  it('points to a missing row and to a wrong closing balance', () => {
    const missing = read(inter('10,00', lines[0] ?? '', lines[2] ?? ''));
    expect(missing.bankTemplate?.balanceCheck).toEqual({
      result: 'mismatched',
      rows: [2],
    });
    expect(read(inter('11,00', ...lines)).bankTemplate?.balanceCheck).toEqual({
      result: 'mismatched',
      rows: [3],
    });
  });

  it('asks for the direction when the balance moves the other way', () => {
    const { rows } = read(
      inter(
        '-50,00',
        lines[0] ?? '',
        '31/12/2026;Pix enviado;Destino Sintetico;1.150,00;-50,00',
      ),
    );
    expect(rows.map(({ issues }) => issues)).toEqual([
      undefined,
      ['ambiguous_sign'],
    ]);
  });

  it('keeps every record, unreadable ones as rows to fix', () => {
    const { rows } = read(
      inter(
        '10,00',
        lines[0] ?? '',
        '31/12/2026;Tarifa;Sintetica;abc;1,00',
        'x;y',
      ),
    );
    expect(rows.map(({ issues }) => issues)).toEqual([
      undefined,
      ['invalid_amount'],
      ['invalid_row'],
    ]);
  });

  it('is not used when the columns changed or the holder refuses it', () => {
    const changed = inter('10,00', ...lines).replace(
      interTitles,
      'Data Lançamento;Histórico;Descrição;Saldo;Valor',
    );
    expect(parse(changed).bankTemplate).toMatchObject({
      status: 'layout_changed',
      template: 'inter-account',
    });
    expect(parse(inter('10,00', ...lines), 'none').bankTemplate).toMatchObject({
      status: 'refused',
    });
  });

  it('is not used for the file of another bank', () => {
    expect(
      parse('Data;Descrição;Valor\n30/12/2026;Mercado;-10,00').bankTemplate,
    ).toBeUndefined();
  });
});

const invoice = (...lines: string[]): string =>
  ['date,title,amount', ...lines].join('\n');
const purchase = '2026-12-30,Loja Sintetica,"82,35"';

describe('Nubank card invoice CSV', () => {
  it('reads purchases and their IOF as separate expenses', () => {
    const result = read(
      invoice(
        purchase,
        '2026-12-31,"IOF de ""Loja Parcela 2/3""","1,20"',
        '2027-01-02,Loja Sintetica,"1.000,00"',
      ),
    );
    expect(result.bankTemplate).toEqual({
      balanceCheck: { result: 'unavailable', rows: [] },
      confidence: 'medium',
      evidence: ['column_titles', 'value_format'],
      status: 'applied',
      template: 'nubank-card',
      version: 1,
    });
    expect(result.rows).toEqual([
      {
        amount: '-82.35',
        currency: 'BRL',
        date: '2026-12-30',
        description: 'Loja Sintetica',
        rowNumber: 1,
      },
      {
        amount: '-1.20',
        currency: 'BRL',
        date: '2026-12-31',
        description: 'IOF de "Loja Parcela 2/3"',
        rowNumber: 2,
      },
      {
        amount: '-1000.00',
        currency: 'BRL',
        date: '2027-01-02',
        description: 'Loja Sintetica',
        rowNumber: 3,
      },
    ]);
  });

  it.each([
    ['the payment', 'Pagamento recebido', '- 82,35', 'card_payment'],
    ['a refund', 'Loja Sintetica', '- 10,00', 'card_credit'],
    ['a refund by name', 'Estorno de compra', '-10,00', 'card_credit'],
    ['the invoice total', 'Total da fatura', '82,35', 'card_entry_unclear'],
    ['an earlier balance', 'Saldo anterior', '82,35', 'card_entry_unclear'],
    [
      'an installment',
      'Loja Sintetica - Parcela 2/3',
      '82,35',
      'card_entry_unclear',
    ],
  ])('sends %s to review, never as an expense', (_, title, amount, issue) => {
    const { bankTemplate, rows } = read(
      invoice(purchase, purchase, `2026-12-31,${title},"${amount}"`),
    );
    expect(bankTemplate?.status).toBe('applied');
    expect(rows[0]?.issues).toBeUndefined();
    expect(rows[2]?.issues).toEqual([issue]);
  });

  it('gives no direction when the bank turned the signs around', () => {
    const result = parse(
      invoice(
        '2026-12-30,Loja Sintetica,"-82,35"',
        '2026-12-31,Pagamento recebido,"82,35"',
      ),
    );
    expect(result.bankTemplate?.status).toBe('layout_changed');
    expect(
      !result.ok ||
        result.rows.every(({ issues }) => issues?.includes('ambiguous_sign')),
    ).toBe(true);
  });

  it('leaves every direction to the holder who refuses it or maps the columns', () => {
    const text = invoice(
      purchase,
      '2026-12-31,Pagamento recebido,"-82,35"',
      '2026-12-31,Loja Sintetica,"-3,00"',
      purchase,
    );
    const mapping: ImportMapping = {
      columns: { amount: 2, date: 0, description: 1 },
      dateFormat: 'yyyy-mm-dd',
      decimalConvention: 'pt-BR',
      headerRow: 1,
      version: 1,
    };
    for (const bankTemplate of ['auto', 'none'] as const) {
      const result = parser.parse({
        bankTemplate,
        bytes: encode(text),
        mapping,
        maxRows: 100,
      });
      expect(result.bankTemplate?.status).toBe('refused');
      expect(result.ok && result.rows.map(({ issues }) => issues)).toEqual(
        Array.from({ length: 4 }, () => ['ambiguous_sign']),
      );
    }
  });
});

describe('direction of a CSV that only resembles an invoice', () => {
  const read = (
    header: string,
    lines: readonly string[],
    columns: ImportMapping['columns'],
  ): StatementParseResult =>
    parser.parse({
      bytes: encode([header, ...lines].join('\n')),
      mapping: {
        columns,
        dateFormat: 'yyyy-mm-dd',
        decimalConvention: 'pt-BR',
        headerRow: 1,
        version: 1,
      },
      maxRows: 100,
    });
  const facts = (
    result: StatementParseResult,
  ): (readonly [string | null, unknown])[] =>
    result.ok ? result.rows.map(({ amount, issues }) => [amount, issues]) : [];

  // Another application names the extra columns; a known header does not.
  it.each([
    ['layout_changed', 'date,title,amount,type'],
    ['refused', 'date,title,amount'],
  ])('takes it from a mapped kind, row by row (%s)', (status, header) => {
    const result = read(
      header,
      [
        '2026-12-30,Loja Sintetica,"82,35",debit',
        '2026-12-30,Salario Sintetico,"10,00",Receita',
        '2026-12-30,Sem tipo,"5,00",',
        '2026-12-30,Tipo em branco,"5,00","  "',
      ],
      { amount: 2, date: 0, description: 1, kind: 3 },
    );
    expect(result.bankTemplate?.status).toBe(status);
    expect(facts(result)).toEqual([
      ['-82.35', undefined],
      ['10.00', undefined],
      ['5.00', ['ambiguous_sign']],
      ['5.00', ['ambiguous_sign']],
    ]);
  });

  it.each([
    ['layout_changed', 'date,title,amount,debit,credit'],
    ['refused', 'date,title,amount'],
  ])('takes it from the debit and credit columns (%s)', (status, header) => {
    const result = read(
      header,
      [
        '2026-12-30,Loja Sintetica,"82,35","82,35",',
        '2026-12-30,Salario Sintetico,"10,00",,"10,00"',
      ],
      { credit: 4, date: 0, debit: 3, description: 1 },
    );
    expect(result.bankTemplate?.status).toBe(status);
    expect(facts(result)).toEqual([
      ['-82.35', undefined],
      ['10.00', undefined],
    ]);
  });
});

describe('CSV preview with a bank template', () => {
  it('tells which template the upload would use', () => {
    const preview = (text: string): StatementPreviewResult =>
      parser.preview({ bytes: encode(text) });
    expect(preview(invoice(purchase))).toMatchObject({
      bankTemplate: { status: 'applied', template: 'nubank-card' },
      ok: true,
    });
    expect(preview('data,descricao,valor\n')).not.toHaveProperty(
      'bankTemplate',
    );
  });
});
