import type { StatementParseResult } from '@seshat/application';
import { describe, expect, it } from 'vitest';

import { OfxStatementParser } from '../ofx/ofx-statement-parser.js';

const parser = new OfxStatementParser();
type Entry = readonly [date: string, amount: string, memo: string];

const list = (entries: readonly Entry[]): string =>
  `<BANKTRANLIST>${entries
    .map(
      ([date, amount, memo], index) =>
        `<STMTTRN><TRNTYPE>OTHER</TRNTYPE><DTPOSTED>${date}000000[-3:BRT]</DTPOSTED><TRNAMT>${amount}</TRNAMT><FITID>SYN-${String(index)}</FITID><MEMO>${memo}</MEMO></STMTTRN>`,
    )
    .join('')}</BANKTRANLIST>`;
const account = (entries: readonly Entry[], currency = 'BRL'): string =>
  `<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>${currency}</CURDEF>${list(entries)}</STMTRS></STMTTRNRS></BANKMSGSRSV1>`;
const invoice = (entries: readonly Entry[]): string =>
  `<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>BRL</CURDEF>${list(entries)}</CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1>`;

function parse(
  body: string,
  bankTemplate: 'auto' | 'none' = 'auto',
  org = 'NU SINTETICA S.A.',
): StatementParseResult {
  const text = `OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nENCODING:UTF-8\n\n<OFX><SIGNONMSGSRSV1><SONRS><FI><ORG>${org}</ORG></FI></SONRS></SIGNONMSGSRSV1>${body}</OFX>`;
  return parser.parse({
    bankTemplate,
    bytes: new TextEncoder().encode(text),
    maxRows: 100,
  });
}
const purchase: Entry = ['20261231', '-82.35', 'Loja Sintetica'];

describe('Nubank OFX', () => {
  it('reads the account with its own signs, over the turn of the year', () => {
    const result = parse(
      account([
        ['20261231', '-10.00', 'Compra no débito - Loja Sintetica'],
        ['20270101', '25.00', 'Transferência recebida pelo Pix - Pessoa'],
      ]),
    );
    expect(result).toMatchObject({
      bankTemplate: {
        balanceCheck: { result: 'unavailable', rows: [] },
        confidence: 'high',
        evidence: ['institution_name', 'statement_type', 'value_format'],
        status: 'applied',
        template: 'nubank-account',
        version: 1,
      },
      ok: true,
      rows: [
        { amount: '-10.00', date: '2026-12-31' },
        { amount: '25.00', date: '2027-01-01' },
      ],
    });
    expect(result.ok && result.rows.some(({ issues }) => issues)).toBe(false);
  });

  it('reads invoice purchases and sends the rest to review', () => {
    const result = parse(
      invoice([
        purchase,
        ['20261231', '-1.20', 'IOF de "Loja Sintetica"'],
        ['20270101', '-5.00', 'Loja Sintetica'],
        ['20270102', '82.35', 'Pagamento recebido'],
        ['20270103', '3.00', 'Loja Sintetica'],
        ['20270104', '-9.00', 'Total da fatura'],
      ]),
    );
    expect(result.bankTemplate).toMatchObject({
      status: 'applied',
      template: 'nubank-card',
    });
    expect(result.ok && result.rows.map(({ issues }) => issues)).toEqual([
      undefined,
      undefined,
      undefined,
      ['card_payment'],
      ['card_credit'],
      ['card_entry_unclear'],
    ]);
  });

  it('gives no direction to an invoice with the signs turned around', () => {
    const result = parse(
      invoice([
        ['20261231', '82.35', 'Loja Sintetica'],
        ['20270102', '-82.35', 'Pagamento recebido'],
      ]),
    );
    expect(result.bankTemplate?.status).toBe('layout_changed');
    expect(result.ok && result.rows.map(({ issues }) => issues)).toEqual([
      ['ambiguous_sign'],
      ['ambiguous_sign'],
    ]);
  });

  it('is not used in another currency, nor for both products at once', () => {
    expect(parse(account([purchase], 'USD')).bankTemplate?.status).toBe(
      'layout_changed',
    );
    expect(
      parse(account([purchase]) + invoice([purchase])).bankTemplate?.status,
    ).toBe('layout_changed');
  });

  it('keeps the invoice entries blocked when the holder refuses it', () => {
    const result = parse(
      invoice([
        purchase,
        purchase,
        ['20270102', '82.35', 'Pagamento recebido'],
        ['20270103', '3.00', 'Loja Sintetica'],
        ['20270104', '-9.00', 'Total da fatura'],
      ]),
      'none',
    );
    expect(result.bankTemplate?.status).toBe('refused');
    expect(result.ok && result.rows.map(({ issues }) => issues)).toEqual([
      undefined,
      undefined,
      ['card_payment'],
      ['card_credit'],
      ['card_entry_unclear'],
    ]);
  });

  it('is not used for another bank or when the holder refuses it', () => {
    expect(
      parse(account([purchase]), 'auto', 'BANCO SINTETICO S.A.').bankTemplate,
    ).toBeUndefined();
    expect(parse(invoice([purchase]), 'none')).toMatchObject({
      bankTemplate: { status: 'refused' },
      ok: true,
    });
  });
});
