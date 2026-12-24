import { describe, expect, it } from 'vitest';

import { documentOf, type PrintedText } from '../testing/pdf-page.fixture.js';
import { genericPdfLayout } from './generic-pdf-layout.js';
import type { PdfDocumentText } from './pdf-document.js';

type Row = Readonly<{
  date: string | null;
  amount: string | null;
  description: string | null;
  confidence: string | undefined;
  issues: readonly unknown[];
}>;

function read(document: PdfDocumentText): Row[] {
  return genericPdfLayout.read(document).rows.map((row) => ({
    amount: row.amount,
    confidence: row.extraction?.confidence,
    date: row.date,
    description: row.description,
    issues: row.issues ?? [],
  }));
}

const header = (y: number, amount = 'Valor (R$)'): PrintedText[] => [
  { text: 'Data', x: 40, y },
  { text: 'Descrição', x: 120, y },
  { right: 540, text: amount, y },
];
const line = (
  y: number,
  date: string,
  description: string,
  value: string,
): PrintedText[] => [
  { text: date, x: 40, y },
  { text: description, x: 120, y },
  { right: 540, text: value, y },
];

describe('generic PDF layout: tables with a header', () => {
  it('reads columns by position, whatever the drawing order', () => {
    const texts = [
      ...header(100),
      ...line(120, '05/12/2026', 'Mercado sintético', '-82,35'),
      ...line(134, '06/12/2026', 'Salário sintético', '+1.500,00'),
    ];
    const expected = [
      {
        amount: '-82.35',
        confidence: 'high',
        date: '2026-12-05',
        description: 'Mercado sintético',
        issues: [],
      },
      {
        amount: '1500.00',
        confidence: 'high',
        date: '2026-12-06',
        description: 'Salário sintético',
        issues: [],
      },
    ];
    expect(read(documentOf(texts))).toEqual(expected);
    expect(read(documentOf([...texts].reverse()))).toEqual(expected);
  });

  it('keeps the page and position of each row', () => {
    const { rows } = genericPdfLayout.read(
      documentOf(
        [...header(100), ...line(120, '05/12/2026', 'Um', '-1,00')],
        line(90, '06/12/2026', 'Dois', '-2,00'),
      ),
    );
    expect(rows.map((row) => row.extraction)).toEqual([
      { confidence: 'high', page: 1, x: 40, y: 120 },
      { confidence: 'high', page: 2, x: 40, y: 90 },
    ]);
  });

  it('joins a description wrapped below its row, and stops at the footer', () => {
    const rows = read(
      documentOf([
        ...header(100),
        ...line(120, '05/12/2026', 'Transferência enviada', '-10,00'),
        { text: 'para pessoa sintética', x: 120, y: 131 },
        { text: 'conta 0001', x: 120, y: 142 },
        ...line(156, '06/12/2026', 'Mercado', '-20,00'),
        { text: 'Fale com o atendimento sintético', x: 120, y: 700 },
      ]),
    );
    expect(rows.map((row) => row.description)).toEqual([
      'Transferência enviada para pessoa sintética conta 0001',
      'Mercado',
    ]);
  });

  it('joins a description centered around its date', () => {
    const rows = read(
      documentOf([
        ...header(100),
        { text: 'Pagamento com', x: 120, y: 120 },
        { text: '05/12/2026', x: 40, y: 126 },
        { right: 540, text: '-10,00', y: 126 },
        { text: 'código sintético', x: 120, y: 132 },
        { text: 'Pix enviado', x: 120, y: 160 },
        { text: '06/12/2026', x: 40, y: 166 },
        { right: 540, text: '-20,00', y: 166 },
        { text: 'pessoa sintética', x: 120, y: 172 },
      ]),
    );
    expect(
      rows.map(({ amount, description }) => [description, amount]),
    ).toEqual([
      ['Pagamento com código sintético', '-10.00'],
      ['Pix enviado pessoa sintética', '-20.00'],
    ]);
  });

  it('pairs a value printed off its line and lowers the confidence', () => {
    const rows = read(
      documentOf([
        ...header(100),
        { text: '05/12/2026', x: 40, y: 130 },
        { text: 'Mercado', x: 120, y: 130 },
        { right: 540, text: '-10,00', y: 124 },
        { text: '06/12/2026', x: 40, y: 170 },
        { text: 'Farmácia', x: 120, y: 170 },
        { right: 540, text: '-20,00', y: 164 },
      ]),
    );
    expect(rows).toMatchObject([
      { amount: '-10.00', confidence: 'medium', description: 'Mercado' },
      { amount: '-20.00', confidence: 'medium', description: 'Farmácia' },
    ]);
  });

  it('flags both rows when a displaced value sits between them', () => {
    const rows = read(
      documentOf([
        ...header(100),
        { text: '05/12/2026', x: 40, y: 130 },
        { text: 'Mercado', x: 120, y: 130 },
        { right: 540, text: '-10,00', y: 140 },
        { text: '06/12/2026', x: 40, y: 150 },
        { text: 'Farmácia', x: 120, y: 150 },
      ]),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.amount).toBeNull();
      expect(row.issues).toContain('ambiguous_amount');
      expect(row.confidence).toBe('low');
    }
  });

  it('drops repeated page headers and footers and keeps similar rows', () => {
    const page = (number: number): PrintedText[] => [
      { text: 'Extrato sintético', x: 40, y: 30 },
      ...header(60),
      ...line(80, `0${String(number)}/12/2026`, 'Mensalidade', '-30,00'),
      { text: `Página ${String(number)} de 2`, x: 120, y: 820 },
    ];
    const rows = read(documentOf(page(1), page(2)));
    expect(rows.map(({ date, description }) => [date, description])).toEqual([
      ['2026-12-01', 'Mensalidade'],
      ['2026-12-02', 'Mensalidade'],
    ]);
  });

  it('continues a table and a wrapped description after a page break', () => {
    const rows = read(
      documentOf(
        [
          ...header(60),
          ...line(770, '05/12/2026', 'Transferência enviada', '-10,00'),
          { text: 'Página 1 de 2', x: 260, y: 820 },
        ],
        [
          { text: 'para pessoa sintética', x: 120, y: 60 },
          ...line(80, '06/12/2026', 'Mercado', '-20,00'),
          { text: 'Página 2 de 2', x: 260, y: 820 },
        ],
      ),
    );
    expect(rows).toMatchObject([
      {
        confidence: 'low',
        description: 'Transferência enviada para pessoa sintética',
      },
      { confidence: 'high', description: 'Mercado' },
    ]);
  });

  it('reads two tables side by side, one after the other', () => {
    const side = (
      left: number,
      y: number,
      cells: readonly [string, string, string],
    ): PrintedText[] => [
      { size: 7, text: cells[0], x: left, y },
      { size: 7, text: cells[1], x: left + 60, y },
      { right: left + 240, size: 7, text: cells[2], y },
    ];
    const titles = ['Data', 'Descrição', 'Valor R$'] as const;
    const rows = read(
      documentOf([
        ...side(30, 100, titles),
        ...side(310, 100, titles),
        ...side(30, 115, ['01/12/2026', 'Um', '-1,00']),
        ...side(310, 115, ['03/12/2026', 'Três', '-3,00']),
        ...side(30, 130, ['02/12/2026', 'Dois', '-2,00']),
      ]),
    );
    expect(
      rows.map(({ amount, description }) => [description, amount]),
    ).toEqual([
      ['Um', '-1.00'],
      ['Dois', '-2.00'],
      ['Três', '-3.00'],
    ]);
  });

  it('takes the direction from debit and credit columns', () => {
    const titles: PrintedText[] = [
      { text: 'Data', x: 40, y: 100 },
      { text: 'Histórico', x: 120, y: 100 },
      { right: 400, text: 'Débito (R$)', y: 100 },
      { right: 480, text: 'Crédito (R$)', y: 100 },
    ];
    const rows = read(
      documentOf([
        ...titles,
        { text: '05/12/2026', x: 40, y: 120 },
        { text: 'Mercado', x: 120, y: 120 },
        { right: 400, text: '10,00', y: 120 },
        { right: 480, text: '0,00', y: 120 },
        { text: '06/12/2026', x: 40, y: 134 },
        { text: 'Salário', x: 120, y: 134 },
        { right: 480, text: '20,00', y: 134 },
        { text: '07/12/2026', x: 40, y: 148 },
        { text: 'Os dois', x: 120, y: 148 },
        { right: 400, text: '1,00', y: 148 },
        { right: 480, text: '2,00', y: 148 },
      ]),
    );
    expect(rows.map(({ amount, issues }) => [amount, issues])).toEqual([
      ['-10.00', []],
      ['20.00', []],
      [null, ['conflicting_amount']],
    ]);
  });

  it('leaves balances and totals out of the rows', () => {
    const rows = read(
      documentOf([
        ...header(100),
        ...line(120, '04/12/2026', 'Saldo anterior', '100,00'),
        ...line(134, '05/12/2026', 'Total Pass academia', '-10,00'),
        ...line(148, '05/12/2026', 'Saldo do dia', '90,00'),
        { text: 'Total de saídas', x: 120, y: 162 },
        { right: 540, text: '-10,00', y: 162 },
      ]),
    );
    expect(rows.map((row) => row.description)).toEqual(['Total Pass academia']);
  });

  it('keeps an unreadable value or an incomplete line for the holder', () => {
    const rows = read(
      documentOf([
        ...header(100),
        ...line(120, '05/12/2026', 'Valor sem centavos', '1.234'),
        ...line(134, '31/02/2026', 'Dia impossível', '-10,00'),
        { text: '06/12/2026', x: 40, y: 200 },
        { text: 'Sem valor', x: 120, y: 200 },
        { text: 'Limite sintético', x: 120, y: 500 },
        { right: 540, text: '-5,00', y: 500 },
      ]),
    );
    expect(rows).toMatchObject([
      { amount: null, issues: ['invalid_amount'] },
      { amount: '-10.00', date: '2026-02-31' },
      { amount: null, date: '2026-12-06', description: 'Sem valor' },
      // Far from the table: the day above is not assumed.
      { amount: '-5.00', date: null },
    ]);
  });
});

describe('generic PDF layout: day headings and lines without a header', () => {
  it('dates the rows below a day heading and marks them as derived', () => {
    const rows = read(
      documentOf([
        { text: 'Valor', x: 420, y: 100 },
        { text: 'Saldo por transação', x: 480, y: 100 },
        { text: '1 de dezembro de 2026 Saldo do dia: R$ 90,00', x: 40, y: 100 },
        { text: 'Pix enviado: "pessoa sintética"', x: 40, y: 120 },
        { right: 445, text: '-R$ 10,00', y: 120 },
        { right: 570, text: 'R$ 90,00', y: 120 },
        { text: '2 de dezembro de 2026 Saldo do dia: R$ 95,00', x: 40, y: 140 },
        { text: 'Pix recebido: "pessoa sintética"', x: 40, y: 160 },
        { right: 445, text: 'R$ 5,00', y: 160 },
        { right: 570, text: 'R$ 95,00', y: 160 },
      ]),
    );
    expect(rows).toMatchObject([
      {
        amount: '-10.00',
        confidence: 'medium',
        date: '2026-12-01',
        issues: [],
      },
      // No sign printed: the running balance proves the direction.
      { amount: '5.00', confidence: 'medium', date: '2026-12-02', issues: [] },
    ]);
  });

  it('reads dated lines without any header, drawn as one string', () => {
    const rows = read(
      documentOf([
        { text: 'Conta sintética - valores em reais', x: 40, y: 60 },
        { text: '05/12/2026  Mercado sintético      -10,00', x: 40, y: 100 },
        { text: '06/12/2026  Farmácia sintética     -20,00', x: 40, y: 114 },
      ]),
    );
    expect(rows).toMatchObject([
      {
        amount: '-10.00',
        date: '2026-12-05',
        description: 'Mercado sintético',
      },
      {
        amount: '-20.00',
        date: '2026-12-06',
        description: 'Farmácia sintética',
      },
    ]);
  });

  it('accepts an inferred balance column only when the arithmetic agrees', () => {
    const page = (balances: readonly [string, string, string]): PrintedText[] =>
      balances.flatMap((balance, index) => [
        { text: `0${String(index + 1)}/12/2026`, x: 40, y: 100 + index * 14 },
        { text: 'Mercado', x: 120, y: 100 + index * 14 },
        { right: 440, text: '-R$ 10,00', y: 100 + index * 14 },
        { right: 540, text: balance, y: 100 + index * 14 },
      ]);
    expect(
      read(documentOf(page(['R$ 90,00', 'R$ 80,00', 'R$ 70,00']))).map(
        (row) => row.issues,
      ),
    ).toEqual([[], [], []]);
    for (const row of read(
      documentOf(page(['R$ 11,00', 'R$ 47,00', 'R$ 3,00'])),
    )) {
      expect(row.issues).toContain('ambiguous_amount');
    }
  });

  it('recognizes nothing in ordinary text', () => {
    const reading = genericPdfLayout.read(
      documentOf([{ text: 'Contrato sintético de serviços', x: 40, y: 100 }]),
    );
    expect(reading).toEqual({ leftOut: [], recognized: false, rows: [] });
  });

  it('recognizes a table without movements', () => {
    const reading = genericPdfLayout.read(documentOf(header(100)));
    expect(reading).toEqual({ leftOut: [], recognized: true, rows: [] });
  });
});

describe('generic PDF layout: no line disappears in silence', () => {
  const leftOut = (...pages: PrintedText[][]): unknown =>
    genericPdfLayout.read(documentOf(...pages)).leftOut;

  it('names, per page, the lines that may not be a balance or a total', () => {
    const texts = [
      ...header(100),
      ...line(120, '05/12/2026', 'Mercado sintético', '-10,00'),
      ...line(134, '05/12/2026', 'Total da Construção', '-20,00'),
      ...line(148, '05/12/2026', 'Saldo de salário', '+30,00'),
    ];
    expect(read(documentOf(texts))).toHaveLength(1);
    expect(leftOut(texts, header(100), texts)).toEqual([
      { page: 1, summary: [3, 4], unmatched: [] },
      { page: 3, summary: [3, 4], unmatched: [] },
    ]);
  });

  it.each([
    'Saldo do dia',
    'Saldo anterior',
    'Saldo em 05/12/2026',
    'Saldo do dia 05 DEZ',
    'Total de saídas',
    'Subtotal do período',
  ])('says nothing about %s, which is only a balance or a total', (label) => {
    expect(
      leftOut([
        ...header(100),
        ...line(120, '05/12/2026', 'Mercado', '-10,00'),
        ...line(134, '05/12/2026', label, '-20,00'),
      ]),
    ).toEqual([]);
  });

  it('names a day balance printed on the line of a movement', () => {
    // The day heading, its balance and a movement drawn on one line.
    const texts: PrintedText[] = [
      { text: 'Valor', x: 420, y: 100 },
      { text: 'Saldo por transação', x: 480, y: 100 },
      { text: '9 de dezembro de 2026 Saldo do dia: R$ 90,00', x: 40, y: 120 },
      { right: 445, text: '-R$ 10,00', y: 120 },
      { right: 570, text: 'R$ 80,00', y: 120 },
      { text: 'Pix enviado', x: 40, y: 140 },
      { right: 445, text: '-R$ 5,00', y: 140 },
      { right: 570, text: 'R$ 75,00', y: 140 },
      // The same balance alone says nothing new.
      { text: '10 de dezembro de 2026 Saldo do dia: R$ 75,00', x: 40, y: 160 },
    ];
    expect(leftOut(texts)).toEqual([{ page: 1, summary: [2], unmatched: [] }]);
  });

  it('names a balance whose only value is in the column of movements', () => {
    expect(
      leftOut([
        ...header(100),
        { right: 640, text: 'Saldo', y: 100 },
        ...line(120, '05/12/2026', 'Mercado', '-10,00'),
        ...line(134, '05/12/2026', 'Saldo do dia', '-20,00'),
        { text: 'Saldo do dia', x: 120, y: 148 },
        { right: 640, text: '70,00', y: 148 },
      ]),
    ).toEqual([{ page: 1, summary: [3], unmatched: [] }]);
  });

  it.each(['Total', 'TOTAL', 'Subtotal', 'Saldo'])(
    'does not take a dated %s alone for a sum',
    (label) => {
      expect(
        leftOut([
          ...header(100),
          ...line(120, '05/12/2026', 'Mercado', '-10,00'),
          ...line(134, '05/12/2026', label, '-150,00'),
          { text: label, x: 120, y: 148 },
          { right: 540, text: '-160,00', y: 148 },
        ]),
      ).toEqual([{ page: 1, summary: [3], unmatched: [] }]);
    },
  );

  it('loses no purchase at a shop named "Total" with a number', () => {
    const purchase = (y: number): PrintedText[] =>
      line(y, '05/12/2026', 'TOTAL 0123', '-150,00');
    const texts = [...purchase(60), ...header(100), ...purchase(120)];
    expect(read(documentOf(texts))).toMatchObject([
      { amount: '-150.00', description: 'TOTAL 0123' },
    ]);
    expect(leftOut(texts)).toEqual([{ page: 1, summary: [], unmatched: [1] }]);
    // The number may be in a column of its own.
    expect(
      leftOut([
        ...header(100),
        { text: 'ID', x: 300, y: 100 },
        ...line(120, '05/12/2026', 'Mercado', '-10,00'),
        ...line(134, '05/12/2026', 'TOTAL', '-150,00'),
        { text: '0123', x: 300, y: 134 },
      ]),
    ).toEqual([{ page: 1, summary: [3], unmatched: [] }]);
  });

  it('keeps a value that no column took out of the description above', () => {
    const texts = [
      ...header(100),
      ...line(120, '05/12/2026', 'Mercado', '-10,00'),
      { text: 'Farmácia', x: 120, y: 132 },
      { right: 400, text: '-7,00', y: 132 },
      ...line(200, '06/12/2026', 'Padaria', '-20,00'),
      { text: 'continuação', x: 120, y: 212 },
    ];
    expect(read(documentOf(texts))).toMatchObject([
      { amount: '-10.00', confidence: 'low', description: 'Mercado' },
      { confidence: 'high', description: 'Padaria continuação' },
    ]);
    expect(leftOut(texts)).toEqual([{ page: 1, summary: [], unmatched: [3] }]);
  });

  it('names the values below a day above the first header, not the totals box', () => {
    const box: PrintedText[] = [
      { text: 'Entradas', x: 40, y: 40 },
      { right: 200, text: '1.000,00', y: 40 },
      { text: 'Saídas', x: 300, y: 40 },
      { right: 460, text: '500,00', y: 40 },
    ];
    const movement = (y: number): PrintedText[] => [
      { text: 'Compra', x: 120, y },
      { right: 540, text: '-10,00', y },
    ];
    const table = [
      ...header(200),
      ...line(220, '06/12/2026', 'Mercado', '-10,00'),
    ];
    expect(
      leftOut([
        ...box,
        { text: '05 DEZ', x: 40, y: 60 },
        ...movement(74),
        ...movement(88),
        ...table,
      ]),
    ).toEqual([{ page: 1, summary: [], unmatched: [3, 4] }]);
    // The date or the period of the statement above its totals.
    for (const date of ['31/12/2026', '01/12/2026 a 31/12/2026']) {
      expect(leftOut([{ text: date, x: 40, y: 20 }, ...box, ...table])).toEqual(
        [],
      );
    }
  });

  it('names the values right below the header, with or without movements', () => {
    const stray = (y: number): PrintedText[] => [
      { text: 'Compra', x: 120, y },
      { right: 400, text: '-7,00', y },
    ];
    expect(
      leftOut(
        [
          ...header(100),
          ...stray(120),
          ...line(200, '06/12/2026', 'Mercado', '-10,00'),
        ],
        [...header(100), ...stray(120), ...stray(180), ...stray(240)],
      ),
    ).toEqual([
      { page: 1, summary: [], unmatched: [2] },
      { page: 2, summary: [], unmatched: [2, 3, 4] },
    ]);
  });

  it('keeps a credit whose column was taken for the balance', () => {
    const debit = (y: number, value: string): PrintedText[] => [
      { text: '05/12/2026', x: 40, y },
      { text: 'Compra', x: 120, y },
      { right: 400, text: value, y },
    ];
    const texts = [
      ...debit(100, '10,00'),
      ...debit(114, '20,00'),
      { text: '06/12/2026', x: 40, y: 128 },
      { text: 'Salário', x: 120, y: 128 },
      { right: 520, text: '1.500,00', y: 128 },
      // Only a date and the value in the last column.
      { text: '07/12/2026', x: 40, y: 142 },
      { right: 520, text: '30,00', y: 142 },
    ];
    const rows = read(documentOf(texts));
    expect(rows).toHaveLength(4);
    expect(rows.slice(2)).toMatchObject([
      {
        amount: null,
        date: '2026-12-06',
        description: 'Salário',
        issues: ['ambiguous_amount'],
      },
      { amount: null, date: '2026-12-07', issues: ['ambiguous_amount'] },
    ]);
    expect(leftOut(texts)).toEqual([]);
  });

  it('keeps a dated line whose value has no cents, without a header', () => {
    const texts = [
      ...line(100, '05/12/2026', 'Mercado', '-10,00'),
      ...line(114, '06/12/2026', 'Aluguel', '1500'),
      { text: '07/12/2026 Condomínio 800', x: 40, y: 128 },
      { text: '08/12/2026 Aviso sintético', x: 40, y: 142 },
    ];
    expect(read(documentOf(texts))).toMatchObject([
      { amount: '-10.00' },
      { amount: null, date: '2026-12-06', issues: ['invalid_amount'] },
      { amount: null, date: '2026-12-07', description: 'Condomínio 800' },
    ]);
    expect(leftOut(texts)).toEqual([]);
  });

  it('counts the movements printed above the first header', () => {
    expect(
      leftOut([
        { text: 'Período: 01/12/2026 a 31/12/2026', x: 40, y: 40 },
        ...line(60, '04/12/2026', 'Compra anterior', '-10,00'),
        ...line(74, '04/12/2026', 'Outra compra', '-5,00'),
        ...header(100),
        ...line(120, '05/12/2026', 'Mercado', '-10,00'),
      ]),
    ).toEqual([{ page: 1, summary: [], unmatched: [2, 3] }]);
  });

  it('counts a value among the movements that no column took', () => {
    expect(
      leftOut([
        ...header(100),
        ...line(120, '05/12/2026', 'Mercado', '-10,00'),
        { text: 'Compra deslocada', x: 250, y: 170 },
        { right: 400, text: '-7,00', y: 170 },
        ...line(220, '06/12/2026', 'Farmácia', '-20,00'),
      ]),
    ).toEqual([{ page: 1, summary: [], unmatched: [3] }]);
  });

  it('takes no dated line with a number for a repeated header or footer', () => {
    const page = [
      ...header(60),
      ...line(80, '05/12/2026', 'Aluguel sintético', '1500'),
    ];
    expect(read(documentOf(page, page))).toHaveLength(2);
  });

  it('counts nothing when every line became a row', () => {
    expect(
      leftOut([
        { text: 'Emitido em 31/12/2026 às 10:30', x: 40, y: 40 },
        ...header(100),
        ...line(120, '05/12/2026', 'Mercado', '-10,00'),
        { text: 'continuação 05/12 parcela 3', x: 120, y: 132 },
      ]),
    ).toEqual([]);
  });
});

describe('generic PDF layout: nothing ambiguous is guessed', () => {
  it('flags a sign that denies its debit or credit column', () => {
    const rows = read(
      documentOf([
        { text: 'Data', x: 40, y: 100 },
        { text: 'Histórico', x: 120, y: 100 },
        { right: 400, text: 'Débito (R$)', y: 100 },
        { right: 480, text: 'Crédito (R$)', y: 100 },
        { text: '05/12/2026', x: 40, y: 120 },
        { text: 'Estorno', x: 120, y: 120 },
        { right: 400, text: '+10,00', y: 120 },
        { text: '06/12/2026', x: 40, y: 134 },
        { text: 'Ajuste', x: 120, y: 134 },
        { right: 480, text: '-20,00', y: 134 },
      ]),
    );
    expect(rows.map(({ issues }) => issues)).toEqual([
      ['conflicting_kind'],
      ['conflicting_kind'],
    ]);
  });

  it('flags a value without a sign or a balance to prove it', () => {
    expect(
      read(
        documentOf([
          ...header(100),
          ...line(120, '05/12/2026', 'Compra', '10,00'),
          // On a card invoice this is money back, on an account money out.
          ...line(134, '06/12/2026', 'Estorno', '-20,00'),
        ]),
      ),
    ).toMatchObject([
      { amount: '10.00', confidence: 'low', issues: ['ambiguous_sign'] },
      { amount: '-20.00', confidence: 'low', issues: ['ambiguous_sign'] },
    ]);
    // A printed plus shows that the minus is money out.
    expect(
      read(
        documentOf([
          ...header(100),
          ...line(120, '05/12/2026', 'Compra', '10,00'),
          ...line(134, '06/12/2026', 'Mercado', '-20,00'),
          ...line(148, '07/12/2026', 'Salário', '+30,00'),
        ]),
      ).map(({ issues }) => issues),
    ).toEqual([['ambiguous_sign'], [], []]);
  });

  it('proves nothing when a balance fits both reading orders', () => {
    const titles: PrintedText[] = [
      ...header(100).slice(0, 2),
      { right: 440, text: 'Valor (R$)', y: 100 },
      { right: 540, text: 'Saldo', y: 100 },
    ];
    const row = (y: number, balance: string): PrintedText[] => [
      { text: '05/12/2026', x: 40, y },
      { text: 'Movimento', x: 120, y },
      { right: 440, text: '10,00', y },
      { right: 540, text: balance, y },
    ];
    for (const item of read(
      documentOf([...titles, ...row(120, '100,00'), ...row(134, '110,00')]),
    )) {
      expect(item.issues).toEqual(['ambiguous_sign']);
    }
    // An opening balance settles the order.
    expect(
      read(
        documentOf([
          ...titles,
          { text: 'Saldo anterior', x: 120, y: 110 },
          { right: 540, text: '110,00', y: 110 },
          ...row(124, '100,00'),
          ...row(138, '110,00'),
        ]),
      ).map(({ amount, issues }) => [amount, issues]),
    ).toEqual([
      ['-10.00', []],
      ['10.00', []],
    ]);
  });

  it('flags a value whose currency is not stated, or stated twice', () => {
    const bare = documentOf([
      ...header(100, 'Valor'),
      ...line(120, '05/12/2026', 'Compra', '-10,00'),
    ]);
    expect(read(bare)).toMatchObject([
      { amount: '-10.00', issues: ['ambiguous_currency'] },
    ]);
    const mixed = documentOf([
      ...header(100, 'Valor'),
      ...line(120, '05/12/2026', 'Compra', '-R$ 10,00'),
      ...line(134, '06/12/2026', 'Compra fora', '-US$ 5,00'),
      ...line(148, '07/12/2026', 'Sem moeda', '-3,00'),
      ...line(162, '08/12/2026', 'Só cifrão', '-$ 3,00'),
    ]);
    expect(
      genericPdfLayout
        .read(mixed)
        .rows.map((row) => [row.currency, row.issues ?? []]),
    ).toEqual([
      ['BRL', []],
      ['USD', []],
      [null, ['ambiguous_currency']],
      [null, ['ambiguous_currency']],
    ]);
  });

  it('flags a date without a year unless the period settles it', () => {
    const rows = (period: string): Row[] =>
      read(
        documentOf([
          { text: period, x: 40, y: 60 },
          ...header(100),
          ...line(120, '05/12', 'Compra', '-10,00'),
        ]),
      );
    expect(rows('Extrato')).toMatchObject([
      { date: null, issues: ['ambiguous_date'] },
    ]);
    expect(rows('Período: 01/12/2026 a 31/12/2026')).toMatchObject([
      { confidence: 'medium', date: '2026-12-05', issues: [] },
    ]);
    // Last year's summary comes first: the year is not taken from it.
    expect(
      rows('Resumo 01/01/2025 a 31/12/2025 Atual 01/12/2026 a 31/12/2026'),
    ).toMatchObject([{ date: null, issues: ['ambiguous_date'] }]);
  });
});
