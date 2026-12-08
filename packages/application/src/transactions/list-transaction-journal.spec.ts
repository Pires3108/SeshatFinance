import { Currency, Money, Transaction } from '@seshat/domain';
import { describe, expect, it, vi, type Mock } from 'vitest';

import {
  decodeJournalCursor,
  encodeJournalCursor,
  InvalidTransactionJournalCursorError,
  InvalidTransactionJournalQueryError,
  journalCursorOf,
  ListTransactionJournalUseCase,
  type JournalCursor,
  type JournalEntry,
  type TransactionJournalQuery,
  type TransactionJournalRead,
} from './list-transaction-journal.js';

const owner = '11111111-1111-4111-8111-111111111111';
const brl = Currency.create('BRL', 2);

function entry(
  id: string,
  kind: 'income' | 'expense',
  amount: string,
  currency = brl,
): JournalEntry {
  return {
    accountTrashed: false,
    cardSettlement: false,
    civilDate: '2026-11-10',
    occurredAtKey: '2026-11-10T15:00:00.123456Z',
    subscription: false,
    timeZone: 'America/Sao_Paulo',
    transaction: Transaction.create({
      accountId: '22222222-2222-4222-8222-222222222222',
      amount: Money.fromDecimal(amount, currency),
      createdAt: new Date('2026-11-10T15:00:00Z'),
      description: null,
      id,
      kind,
      occurredAt: new Date('2026-11-10T15:00:00Z'),
      ownerId: owner,
    }),
  };
}

type Reader = (
  query: TransactionJournalQuery,
) => Promise<TransactionJournalRead>;

function useCase(read: TransactionJournalRead = { entries: [], totals: [] }): {
  journal: ListTransactionJournalUseCase;
  readJournal: Mock<Reader>;
} {
  const readJournal = vi.fn<Reader>(() => Promise.resolve(read));
  return {
    journal: new ListTransactionJournalUseCase({ readJournal }),
    readJournal,
  };
}

describe('journal cursor (US-069, ADR-049)', () => {
  const dateCursor: JournalCursor = {
    direction: 'desc',
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    occurredAt: '2026-11-30T23:59:59.999999Z',
    sort: 'date',
  };
  const amountCursor: JournalCursor = {
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    direction: 'asc',
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    signedMinorUnits: -123_456_789_012_345_678_901_234_567_890n,
    sort: 'amount',
  };

  it('round-trips date and amount positions, negative amounts included', () => {
    expect(
      decodeJournalCursor(encodeJournalCursor(dateCursor), 'date', 'desc'),
    ).toEqual(dateCursor);
    expect(
      decodeJournalCursor(encodeJournalCursor(amountCursor), 'amount', 'asc'),
    ).toEqual(amountCursor);
  });

  it.each([
    ['another sort', encodeJournalCursor(dateCursor), 'amount', 'desc'],
    ['another direction', encodeJournalCursor(dateCursor), 'date', 'asc'],
    [
      'milliseconds only',
      'date~asc~2026-11-30T23:59:59.999Z~aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'date',
      'asc',
    ],
    [
      'an impossible date',
      'date~asc~2026-02-30T00:00:00.000000Z~aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'date',
      'asc',
    ],
    [
      'an upper-case id',
      'date~asc~2026-11-30T00:00:00.000000Z~AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      'date',
      'asc',
    ],
    ['an extra part', `${encodeJournalCursor(dateCursor)}~x`, 'date', 'desc'],
    [
      'a leading zero',
      'amount~asc~BRL~2~-0100~bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'amount',
      'asc',
    ],
    [
      'negative zero',
      'amount~asc~BRL~2~-0~bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'amount',
      'asc',
    ],
    [
      'a lower-case currency',
      'amount~asc~brl~2~1~bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'amount',
      'asc',
    ],
    [
      'a scale above 18',
      'amount~asc~BRL~19~1~bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'amount',
      'asc',
    ],
    [
      'a decimal amount',
      'amount~asc~BRL~2~1.5~bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'amount',
      'asc',
    ],
    [
      'too long',
      `amount~asc~BRL~2~${'9'.repeat(1_100)}~bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
      'amount',
      'asc',
    ],
  ] as const)('refuses %s', (_label, value, sort, direction) => {
    expect(() => decodeJournalCursor(value, sort, direction)).toThrow(
      InvalidTransactionJournalCursorError,
    );
  });

  it('positions an amount cursor on the signed amount of the entry', () => {
    const expense = entry(
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      'expense',
      '12.34',
    );
    expect(journalCursorOf(expense, 'amount', 'desc')).toEqual({
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      direction: 'desc',
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      signedMinorUnits: -1234n,
      sort: 'amount',
    });
    expect(journalCursorOf(expense, 'date', 'asc')).toEqual({
      direction: 'asc',
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      occurredAt: '2026-11-10T15:00:00.123456Z',
      sort: 'date',
    });
  });
});

describe('ListTransactionJournalUseCase (US-069)', () => {
  it('defaults to date ascending, 50 per page, and reads one extra row', async () => {
    const { journal, readJournal } = useCase();
    const page = await journal.execute({
      actorId: owner,
      from: '2026-11-01',
      to: '2026-12-01',
    });
    expect(page).toMatchObject({
      direction: 'asc',
      limit: 50,
      nextCursor: null,
      sort: 'date',
    });
    expect(readJournal).toHaveBeenCalledWith(
      expect.objectContaining({ after: null, limit: 51, ownerId: owner }),
    );
  });

  it('returns the page size and a cursor on its last entry when more exist', async () => {
    const entries = [
      entry('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'income', '1.00'),
      entry('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'expense', '2.00'),
      entry('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'expense', '3.00'),
    ];
    const { journal } = useCase({ entries, totals: [] });
    const page = await journal.execute({
      actorId: owner,
      direction: 'desc',
      from: '2026-11-01',
      limit: 2,
      sort: 'amount',
      to: '2026-12-01',
    });
    expect(page.entries).toHaveLength(2);
    expect(page.nextCursor).toBe(
      'amount~desc~BRL~2~-200~bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    );
  });

  it('normalizes and deduplicates filter ids and passes every filter', async () => {
    const { journal, readJournal } = useCase();
    await journal.execute({
      accountIds: [
        'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ],
      actorId: owner,
      categoryIds: [],
      debt: true,
      from: '2026-11-01',
      installment: false,
      kind: 'expense',
      lifecycle: 'trashed',
      subscription: true,
      to: '2026-12-01',
    });
    const query = readJournal.mock.calls[0]?.[0];
    expect(query?.filters).toMatchObject({
      accountIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      categoryIds: undefined,
      debt: true,
      installment: false,
      kind: 'expense',
      lifecycle: 'trashed',
      subscription: true,
    });
    expect(query?.filters.from.toString()).toBe('2026-11-01');
  });

  it.each([
    [{ from: '2026-12-01', to: '2026-12-01' }],
    [{ from: '2026-12-02', to: '2026-12-01' }],
    [{ from: '2026-02-30', to: '2026-03-01' }],
    [{ from: '0001-01-01', to: '2026-03-01' }],
    [{ limit: 0 }],
    [{ limit: 201 }],
    [{ limit: 1.5 }],
    [{ accountIds: ['not-a-uuid'] }],
    [
      {
        tagIds: Array.from(
          { length: 51 },
          (_, index) =>
            `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString().padStart(12, '0')}`,
        ),
      },
    ],
  ])('refuses an invalid query %#', async (overrides) => {
    const { journal, readJournal } = useCase();
    await expect(
      journal.execute({
        actorId: owner,
        from: '2026-11-01',
        to: '2026-12-01',
        ...overrides,
      }),
    ).rejects.toBeInstanceOf(InvalidTransactionJournalQueryError);
    expect(readJournal).not.toHaveBeenCalled();
  });

  it('refuses a malformed cursor before reading', async () => {
    const { journal, readJournal } = useCase();
    await expect(
      journal.execute({
        actorId: owner,
        cursor: 'date~asc~nope',
        from: '2026-11-01',
        to: '2026-12-01',
      }),
    ).rejects.toBeInstanceOf(InvalidTransactionJournalCursorError);
    expect(readJournal).not.toHaveBeenCalled();
  });
});
