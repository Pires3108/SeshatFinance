import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { JsonStatementParser } from './json-statement-parser.js';

const parser = new JsonStatementParser();
const encode = (value: unknown): Uint8Array =>
  new TextEncoder().encode(
    typeof value === 'string' ? value : JSON.stringify(value),
  );
const document = (transactions: unknown[], extra: object = {}): unknown => ({
  currency: 'BRL',
  format: 'seshat-import',
  transactions,
  version: 1,
  ...extra,
});

describe('JsonStatementParser (US-072)', () => {
  it('reads a valid v1 document with the sign given by kind', () => {
    const bytes = readFileSync(
      new URL('../../test/fixtures/statement-v1.json', import.meta.url),
    );
    expect(parser.parse({ bytes, maxRows: 10 })).toEqual({
      ok: true,
      rows: [
        {
          amount: '1500.00',
          counterpartyName: 'Synthetic Employer',
          currency: 'BRL',
          date: '2026-11-05',
          description: 'Synthetic salary',
          externalId: 'SYN-JSON-1',
          rowNumber: 1,
        },
        {
          amount: '-1234.56',
          counterpartyName: null,
          currency: 'BRL',
          date: '2026-11-30',
          description: 'Synthetic rent',
          externalId: null,
          rowNumber: 2,
        },
      ],
    });
  });

  it('reports a number amount as a row error and never reads it', () => {
    const result = parser.parse({
      bytes: encode(
        '{"format":"seshat-import","version":1,"currency":"BRL","transactions":[{"date":"2026-11-01","description":"x","amount":0.1,"kind":"expense"}]}',
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [{ amount: null, issues: ['amount_must_be_string'] }],
    });
  });

  it('reports invalid fields of a row by code', () => {
    const result = parser.parse({
      bytes: encode(
        document([
          {
            amount: '-5.00',
            counterparty: 7,
            date: 20261101,
            description: ['x'],
            externalId: true,
            kind: 'transfer',
          },
          { amount: '1', date: '2026-11-01', description: 'x' },
          'not an object',
        ]),
      ),
      maxRows: 10,
    });
    expect(result).toMatchObject({
      ok: true,
      rows: [
        {
          issues: [
            'invalid_date',
            'invalid_description',
            'invalid_external_id',
            'invalid_counterparty_name',
            'invalid_kind',
            'invalid_amount',
          ],
          rowNumber: 1,
        },
        { issues: ['missing_kind'], rowNumber: 2 },
        { issues: ['invalid_row'], rowNumber: 3 },
      ],
    });
  });

  it.each([
    ['an array root', [], 'unrecognized_layout'],
    ['another format', { format: 'other', version: 1 }, 'unrecognized_layout'],
    ['an unknown version', document([], { version: 2 }), 'unsupported_version'],
    ['a string version', document([], { version: '1' }), 'unsupported_version'],
    [
      'a bad currency',
      document([], { currency: 'real' }),
      'unrecognized_layout',
    ],
    [
      'transactions that are not a list',
      document([], { transactions: {} }),
      'unrecognized_layout',
    ],
    ['no transactions', document([]), 'no_rows'],
    ['malformed JSON', '{"format":', 'unreadable_content'],
  ])('fails the whole file safely for %s', (_, value, reason) => {
    expect(parser.parse({ bytes: encode(value), maxRows: 10 })).toEqual({
      ok: false,
      reason,
    });
  });

  it('enforces the row limit', () => {
    const item = {
      amount: '1',
      date: '2026-11-01',
      description: 'x',
      kind: 'income',
    };
    expect(
      parser.parse({ bytes: encode(document([item, item, item])), maxRows: 2 }),
    ).toEqual({ ok: false, reason: 'too_many_rows' });
  });
});
