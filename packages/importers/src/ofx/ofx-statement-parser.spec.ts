import { readFileSync } from 'node:fs';

import { Currency, stageImportRow } from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import {
  normalizeOfxAmount,
  normalizeOfxDate,
  OfxStatementParser,
} from './ofx-statement-parser.js';

const parser = new OfxStatementParser();
const fixture = (name: string): Uint8Array =>
  readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url));
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const sgmlHeader =
  'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nENCODING:USASCII\nCHARSET:1252\n\n';

function bankStatement(transactions: string, currency = 'BRL'): string {
  return `${sgmlHeader}<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>${currency}<BANKTRANLIST>${transactions}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
}

describe('OfxStatementParser (US-072)', () => {
  it('reads an OFX 1.x bank statement with unclosed tags and Windows-1252', () => {
    expect(
      parser.parse({ bytes: fixture('bank-ofx1-cp1252.ofx'), maxRows: 10 }),
    ).toEqual({
      ok: true,
      rows: [
        {
          amount: '1500.00',
          counterpartyName: 'Synthetic Employer',
          currency: 'BRL',
          date: '2026-11-05',
          description: 'Synthetic salary',
          externalId: 'SYN-OFX1-0001',
          rowNumber: 1,
        },
        {
          amount: '-82.35',
          counterpartyName: null,
          currency: 'BRL',
          date: '2026-11-30',
          description: 'Synthetic café & bakery',
          externalId: 'SYN-OFX1-0002',
          rowNumber: 2,
        },
      ],
    });
  });

  it('reads an OFX 2.x credit card statement', () => {
    expect(
      parser.parse({ bytes: fixture('card-ofx2.ofx'), maxRows: 10 }),
    ).toEqual({
      ok: true,
      rows: [
        {
          amount: '-45.90',
          counterpartyName: 'Synthetic Market',
          currency: 'BRL',
          date: '2026-11-10',
          description: 'Synthetic groceries',
          externalId: 'SYN-OFX2-0001',
          rowNumber: 1,
        },
        {
          amount: '12.00',
          counterpartyName: null,
          currency: 'BRL',
          date: '2026-11-15',
          description: 'Synthetic refund',
          externalId: 'SYN-OFX2-0002',
          rowNumber: 2,
        },
      ],
    });
  });

  it.each([
    [
      'a DOCTYPE with an external entity (XXE)',
      '<?xml version="1.0"?><!DOCTYPE OFX [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><OFX><BANKMSGSRSV1></BANKMSGSRSV1></OFX>',
    ],
    [
      'a billion laughs entity expansion',
      '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]><OFX>&lol2;</OFX>',
    ],
    ['a lowercase doctype', 'OFXHEADER:100\n\n<!doctype ofx><OFX></OFX>'],
    [
      'a CDATA section',
      '<OFX><BANKMSGSRSV1><![CDATA[x]]></BANKMSGSRSV1></OFX>',
    ],
  ])('refuses %s as unsafe content', (_, text) => {
    expect(parser.parse({ bytes: encode(text), maxRows: 10 })).toEqual({
      ok: false,
      reason: 'unsafe_content',
    });
  });

  it('never expands unknown entity references', () => {
    const result = parser.parse({
      bytes: encode(
        bankStatement(
          '<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>A<MEMO>&xxe; &#65;&lt;</STMTTRN>',
        ),
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [{ description: '&xxe; A<' }],
    });
  });

  it('keeps FITID as the external id', () => {
    const result = parser.parse({
      bytes: encode(
        bankStatement(
          '<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>  2026110100001  <NAME>X</STMTTRN>',
        ),
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [{ externalId: '2026110100001' }],
    });
  });

  it('keeps the civil date as written, whatever the time zone', () => {
    expect(normalizeOfxDate('20261231233000.000[-12:BIT]')).toBe('2026-12-31');
    expect(normalizeOfxDate('20260101000000[+14:LINT]')).toBe('2026-01-01');
    expect(normalizeOfxDate('20260228')).toBe('2026-02-28');
    expect(normalizeOfxDate('20260228120000')).toBe('2026-02-28');
    expect(normalizeOfxDate('2026-02-28')).toBe('2026-02-28');
    expect(normalizeOfxDate('junk')).toBe('junk');
  });

  it('normalizes TRNAMT signs and decimal marks', () => {
    expect(normalizeOfxAmount('-10,50')).toBe('-10.50');
    expect(normalizeOfxAmount('+7.25')).toBe('7.25');
    expect(normalizeOfxAmount('-.5')).toBe('-0.5');
    expect(normalizeOfxAmount('100')).toBe('100');
    expect(normalizeOfxAmount('-')).toBe('-');
    expect(normalizeOfxAmount('1.234,56')).toBe('1.234,56');
  });

  it('reports the declared currency on each row for the domain to check', () => {
    const result = parser.parse({
      bytes: encode(
        bankStatement(
          '<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>A<NAME>X</STMTTRN><STMTTRN><DTPOSTED>20261102<TRNAMT>2.00<FITID>B<NAME>Y</STMTTRN>',
          'USD',
        ),
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [{ currency: 'USD' }, { currency: 'USD' }],
    });
  });

  it('reports unreadable, unrecognized, empty and oversized statements', () => {
    expect(
      parser.parse({ bytes: encode('OFXHEADER:100\n\nno body'), maxRows: 10 }),
    ).toEqual({ ok: false, reason: 'unreadable_content' });
    expect(
      parser.parse({
        bytes: encode('<OFX><SIGNONMSGSRSV1></SIGNONMSGSRSV1></OFX>'),
        maxRows: 10,
      }),
    ).toEqual({ ok: false, reason: 'unrecognized_layout' });
    expect(
      parser.parse({ bytes: encode(bankStatement('')), maxRows: 10 }),
    ).toEqual({ ok: false, reason: 'no_rows' });
    const three = bankStatement('<STMTTRN><TRNAMT>1</STMTTRN>'.repeat(3));
    expect(parser.parse({ bytes: encode(three), maxRows: 2 })).toEqual({
      ok: false,
      reason: 'too_many_rows',
    });
  });

  it('produces the same rows for the same bytes', () => {
    const bytes = fixture('bank-ofx1-cp1252.ofx');
    expect(parser.parse({ bytes, maxRows: 10 })).toEqual(
      parser.parse({ bytes: Uint8Array.from(bytes), maxRows: 10 }),
    );
  });

  it('strips comments in linear time and refuses an unclosed comment', () => {
    const commented = bankStatement(
      '<!-- synthetic note --><STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>A<!-- inline --><NAME>X</STMTTRN>',
    );
    expect(
      parser.parse({ bytes: encode(commented), maxRows: 10 }),
    ).toMatchObject({
      ok: true,
      rows: [{ description: 'X', externalId: 'A' }],
    });
    const hostile = `<OFX>${'<!--'.repeat((5 * 1024 * 1024) / 4)}`;
    const started = performance.now();
    expect(parser.parse({ bytes: encode(hostile), maxRows: 10 })).toEqual({
      ok: false,
      reason: 'unreadable_content',
    });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('closes an empty SGML leaf instead of nesting what follows', () => {
    const emptyStart = `${sgmlHeader}<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL<BANKTRANLIST><DTSTART><DTEND>20261130<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>A<NAME>X</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    expect(
      parser.parse({ bytes: encode(emptyStart), maxRows: 10 }),
    ).toMatchObject({ ok: true, rows: [{ externalId: 'A' }] });
    const emptyMemo = bankStatement(
      '<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>A<MEMO><NAME>Synthetic Shop</STMTTRN>',
    );
    expect(
      parser.parse({ bytes: encode(emptyMemo), maxRows: 10 }),
    ).toMatchObject({
      ok: true,
      rows: [{ counterpartyName: null, description: 'Synthetic Shop' }],
    });
  });

  it('keeps the rows of every statement, also around an empty leaf', () => {
    const statement = (id: string, extra: string): string =>
      `<STMTTRNRS><STMTRS><CURDEF>BRL<BANKTRANLIST>${extra}<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>${id}<NAME>X</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS>`;
    const text = `${sgmlHeader}<OFX><BANKMSGSRSV1>${statement('A', '<DTSTART>')}${statement('B', '')}</BANKMSGSRSV1></OFX>`;
    expect(parser.parse({ bytes: encode(text), maxRows: 10 })).toMatchObject({
      ok: true,
      rows: [{ externalId: 'A' }, { externalId: 'B', rowNumber: 2 }],
    });
  });

  it('reads bank and credit card sets in the same file, in order', () => {
    const text = `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL<BANKTRANLIST><STMTTRN><TRNAMT>-1.00<FITID>BANK<NAME>X</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>BRL<BANKTRANLIST><STMTTRN><TRNAMT>-2.00<FITID>CARD<NAME>Y</STMTTRN></BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
    expect(parser.parse({ bytes: encode(text), maxRows: 10 })).toMatchObject({
      ok: true,
      rows: [{ externalId: 'BANK' }, { externalId: 'CARD' }],
    });
  });

  it('accepts mixed-case tags', () => {
    const text = `<ofx><BankMsgsRsV1><stmttrnrs><StmtRs><curdef>BRL<banktranlist><StmtTrn><DtPosted>20261101<TrnAmt>-1.00<FitId>A<Name>X</StmtTrn></BankTranList></stmtrs></STMTTRNRS></bankmsgsrsv1></OFX>`;
    expect(parser.parse({ bytes: encode(text), maxRows: 10 })).toMatchObject({
      ok: true,
      rows: [{ amount: '-1.00', externalId: 'A' }],
    });
  });

  it('keeps a stray < inside an SGML value as text', () => {
    const text = bankStatement(
      '<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>A<MEMO>Synthetic A < B<NAME>X</STMTTRN>',
    );
    expect(parser.parse({ bytes: encode(text), maxRows: 10 })).toMatchObject({
      ok: true,
      rows: [{ counterpartyName: 'X', description: 'Synthetic A < B' }],
    });
  });

  it('reports a transaction CURRENCY so the domain flags a mismatch', () => {
    const text = bankStatement(
      '<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>A<NAME>X<CURRENCY><CURRATE>5.0<CURSYM>USD</CURRENCY></STMTTRN><STMTTRN><DTPOSTED>20261101<TRNAMT>-5.00<FITID>B<NAME>Y<ORIGCURRENCY><CURRATE>5.0<CURSYM>USD</ORIGCURRENCY></STMTTRN>',
    );
    const result = parser.parse({ bytes: encode(text), maxRows: 10 });
    expect(result).toMatchObject({
      ok: true,
      rows: [{ currency: 'USD' }, { currency: 'BRL' }],
    });
    const brl = Currency.create('BRL', 2);
    const [foreign] = result.ok ? result.rows : [];
    expect(
      foreign === undefined
        ? []
        : stageImportRow(foreign, brl).errors.map((error) => error.code),
    ).toEqual(['currency_mismatch']);
  });

  it('passes an exponent TRNAMT through for the domain to reject', () => {
    const result = parser.parse({
      bytes: encode(
        bankStatement(
          '<STMTTRN><DTPOSTED>20261101<TRNAMT>1E2<FITID>A<NAME>X</STMTTRN>',
        ),
      ),
      maxRows: 10,
    });
    const [row] = result.ok ? result.rows : [];
    expect(row?.amount).toBe('1E2');
    expect(
      row === undefined
        ? []
        : stageImportRow(row, Currency.create('BRL', 2)).errors.map(
            (error) => error.code,
          ),
    ).toEqual(['invalid_amount']);
  });
});
