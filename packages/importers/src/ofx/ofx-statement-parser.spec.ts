import { readFileSync } from 'node:fs';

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
});
