import {
  CivilDate,
  Currency,
  Loan,
  Money,
  type LoanDirection,
  type LoanStatus,
} from '@seshat/domain';
import { describe, expect, it, vi } from 'vitest';

import {
  InvalidLoanFilterError,
  ListLoansUseCase,
  matchesLoanFilters,
  summarizeLoans,
  SummarizeLoansUseCase,
  type LoanCalendar,
  type LoanRepository,
  type LoanView,
} from './manage-loan.js';

const owner = '11111111-1111-4111-8111-111111111111';
const counterparty = '22222222-2222-4222-8222-222222222222';
const brl = Currency.create('BRL', 2);
const usd = Currency.create('USD', 2);

function view(
  input: Readonly<{
    id: string;
    status?: LoanStatus;
    direction?: LoanDirection;
    count?: number;
    contractedOn?: string;
    principal?: Money;
    paid?: string;
    counterpartyId?: string | null;
  }>,
): LoanView {
  const principal = input.principal ?? Money.fromDecimal('300.00', brl);
  const loan = Loan.create({
    businessDayRule: 'none',
    contractedOn: CivilDate.parse(input.contractedOn ?? '2026-01-05'),
    count: input.count ?? 3,
    counterpartyId: input.counterpartyId ?? null,
    createdAt: new Date('2026-01-05T12:00:00.000Z'),
    description: 'Empréstimo',
    direction: input.direction ?? 'payable',
    firstDueOn: CivilDate.parse('2026-04-05'),
    id: input.id,
    isHoliday: () => false,
    ownerId: owner,
    principal,
    profile: 'constant',
    rate: null,
  });
  const paid = Money.fromDecimal(input.paid ?? '0', principal.currency);
  return {
    events: [],
    loan,
    state: {
      credit: Money.fromMinorUnits(0n, principal.currency),
      installments: [],
      paidTotal: paid,
      pending: principal.subtract(paid),
      reversedEventIds: [],
      status: input.status ?? 'active',
    },
  };
}

const views = [
  view({ id: 'a', paid: '100.00' }),
  view({ count: 1, direction: 'receivable', id: 'b', status: 'settled' }),
  view({ contractedOn: '2026-03-10', counterpartyId: counterparty, id: 'c' }),
  view({
    id: 'd',
    principal: Money.fromDecimal('50.00', usd),
    status: 'renegotiated',
  }),
];

function ids(filters: Parameters<typeof matchesLoanFilters>[1]): string[] {
  return views
    .filter((item) => matchesLoanFilters(item, filters))
    .map((item) => item.loan.toSnapshot().id);
}

describe('loan filters and totals (US-069, ADR-049)', () => {
  it('combines status, direction, counterparty, period, installment and payment', () => {
    expect(ids({})).toEqual(['a', 'b', 'c', 'd']);
    expect(ids({ status: 'active' })).toEqual(['a', 'c']);
    expect(ids({ direction: 'receivable' })).toEqual(['b']);
    expect(ids({ counterpartyId: counterparty.toUpperCase() })).toEqual(['c']);
    expect(
      ids({ contractedFrom: '2026-03-01', contractedTo: '2026-04-01' }),
    ).toEqual(['c']);
    expect(ids({ contractedTo: '2026-03-10' })).toEqual(['a', 'b', 'd']);
    expect(ids({ installment: false })).toEqual(['b']);
    expect(ids({ installment: true, paymentDeclared: true })).toEqual(['a']);
    expect(ids({ paymentDeclared: false, status: 'active' })).toEqual(['c']);
  });

  it('sums each currency on its own', () => {
    expect(
      summarizeLoans(views).map((total) => ({
        count: total.count,
        currency: total.principal.currency.code,
        paid: total.paidTotal.toDecimal(),
        pending: total.pending.toDecimal(),
        principal: total.principal.toDecimal(),
        total: total.total.toDecimal(),
      })),
    ).toEqual([
      {
        count: 3,
        currency: 'BRL',
        paid: '100.00',
        pending: '800.00',
        principal: '900.00',
        total: '900.00',
      },
      {
        count: 1,
        currency: 'USD',
        paid: '0.00',
        pending: '50.00',
        principal: '50.00',
        total: '50.00',
      },
    ]);
  });

  it('reads every owned loan when filtering and refuses an inverted period', async () => {
    const listForOwner = vi.fn<LoanRepository['listForOwner']>(() =>
      Promise.resolve(views.map(({ loan, events }) => ({ events, loan }))),
    );
    const calendar = {
      today: () => Promise.resolve(CivilDate.parse('2026-01-06')),
    } as unknown as LoanCalendar;
    const list = new ListLoansUseCase(
      { listForOwner } as unknown as LoanRepository,
      calendar,
    );
    await new SummarizeLoansUseCase(list).execute(owner, {
      direction: 'payable',
    });
    expect(listForOwner).toHaveBeenCalledWith(owner, { all: true });
    await expect(
      new SummarizeLoansUseCase(list).execute(owner, {
        contractedFrom: '2026-02-01',
        contractedTo: '2026-02-01',
      }),
    ).rejects.toBeInstanceOf(InvalidLoanFilterError);
    await expect(
      list.execute(owner, { filters: { contractedFrom: '2026-02-30' } }),
    ).rejects.toBeInstanceOf(InvalidLoanFilterError);
  });
});
