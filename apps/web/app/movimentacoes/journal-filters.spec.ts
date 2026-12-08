import { describe, expect, it } from 'vitest';

import {
  addDays,
  civilToday,
  clearFilters,
  countMessage,
  emptyFilters,
  filterChips,
  hasActiveFilters,
  isJournalPage,
  journalQuery,
  monthPeriod,
  pageQuery,
  parseFilters,
  perIdFilter,
  periodLabel,
  periodMonth,
  shiftMonth,
  toggleId,
  totalLines,
  type JournalFilters,
} from './journal-filters';

const ACCOUNT = '1f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const OTHER_ACCOUNT = '2f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const CATEGORY = '3f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';

function filtersOf(search: string): JournalFilters {
  return parseFilters(new URLSearchParams(search));
}

describe('page URL filter state', () => {
  it('round-trips ids, dates, enums and flags through the page URL', () => {
    const search = [
      'visao=filtros',
      'from=2026-11-01',
      'to=2026-12-01',
      `accountId=${OTHER_ACCOUNT}`,
      `accountId=${ACCOUNT}`,
      `categoryId=${CATEGORY}`,
      'kind=expense',
      'subscription=true',
      'debt=false',
      'installment=true',
      'lifecycle=trashed',
      'sort=amount',
      'direction=desc',
    ].join('&');

    const filters = filtersOf(search);

    expect(filters).toEqual({
      from: '2026-11-01',
      to: '2026-12-01',
      ids: {
        ...emptyFilters().ids,
        accountId: [ACCOUNT, OTHER_ACCOUNT],
        categoryId: [CATEGORY],
      },
      kind: 'expense',
      flags: { subscription: 'true', debt: 'false', installment: 'true' },
      trashed: true,
      sort: 'amount',
      direction: 'desc',
    });
    expect(filtersOf(pageQuery(filters))).toEqual(filters);
  });

  it('accepts the record shape Next.js gives a page', () => {
    expect(
      parseFilters({
        from: '2026-11-01',
        to: '2026-12-01',
        accountId: [ACCOUNT, ACCOUNT.toUpperCase()],
        kind: 'income',
        visao: 'filtros',
      }),
    ).toMatchObject({
      from: '2026-11-01',
      ids: { accountId: [ACCOUNT] },
      kind: 'income',
    });
  });

  it('ignores unknown and sensitive keys and never writes them back', () => {
    const filters = filtersOf(
      'visao=filtros&from=2026-11-01&to=2026-12-01&amount=150.00&description=Aluguel&cursor=date~asc~x~y&name=Conta&limit=200',
    );

    expect(filters).toEqual({
      ...emptyFilters(),
      from: '2026-11-01',
      to: '2026-12-01',
    });
    const query = pageQuery(filters);
    expect(query).toBe('visao=filtros&from=2026-11-01&to=2026-12-01');
    expect(query).not.toMatch(/amount|description|cursor|name|limit|150/u);
  });

  it('drops malformed, repeated or impossible values', () => {
    const filters = filtersOf(
      [
        'from=2026-02-30',
        'to=2026-03-01',
        'accountId=not-a-uuid',
        `accountId=${ACCOUNT}`,
        'kind=transfer',
        'kind=income',
        'subscription=yes',
        'lifecycle=active',
        'sort=description',
        'direction=up',
      ].join('&'),
    );

    expect(filters).toEqual({
      ...emptyFilters(),
      ids: { ...emptyFilters().ids, accountId: [ACCOUNT] },
    });
    expect(filtersOf('from=2026-12-01&to=2026-12-01').from).toBeNull();
    expect(filtersOf('from=2026-12-01').from).toBeNull();
  });

  it('keeps at most 50 distinct ids per filter', () => {
    const ids = Array.from(
      { length: 60 },
      (_, index) =>
        `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    const filters = filtersOf(ids.map((id) => `tagId=${id}`).join('&'));
    expect(filters.ids.tagId).toHaveLength(50);
  });
});

describe('journal route query', () => {
  it('always names the ordering and the page size and adds the cursor', () => {
    const filters = filtersOf(
      `from=2026-11-01&to=2026-12-01&accountId=${ACCOUNT}`,
    );
    expect(journalQuery(filters, null)).toBe(
      `from=2026-11-01&to=2026-12-01&accountId=${ACCOUNT}&sort=date&direction=asc&limit=50`,
    );
    expect(
      journalQuery(filters, 'date~asc~2026-11-02T10:00:00.000000Z~id'),
    ).toContain('&cursor=date%7Easc%7E2026-11-02T10%3A00%3A00.000000Z%7Eid');
  });

  it('waits for the period', () => {
    expect(journalQuery(emptyFilters(), null)).toBeNull();
  });
});

describe('filter changes', () => {
  const base = filtersOf(
    `from=2026-11-01&to=2026-12-01&accountId=${ACCOUNT}&kind=income&debt=true&lifecycle=trashed&sort=amount`,
  );

  it('names each filter as a removable chip', () => {
    const names = perIdFilter<ReadonlyMap<string, string>>(() => new Map());
    const chips = filterChips(base, {
      ...names,
      accountId: new Map([[ACCOUNT, 'Conta corrente']]),
    });

    expect(chips.map((chip) => chip.label)).toEqual([
      'Conta: Conta corrente',
      'Tipo: Receitas',
      'Somente pagamentos de dívida',
      'Ver lixeira',
    ]);
    const withoutAccount = chips[0]?.remove(base);
    expect(withoutAccount?.ids.accountId).toEqual([]);
    expect(withoutAccount?.kind).toBe('income');
  });

  it('clears filters but keeps the period and the ordering', () => {
    const cleared = clearFilters(base);
    expect(hasActiveFilters(base)).toBe(true);
    expect(hasActiveFilters(cleared)).toBe(false);
    expect(cleared).toMatchObject({
      from: '2026-11-01',
      to: '2026-12-01',
      sort: 'amount',
    });
  });

  it('toggles an id on and off', () => {
    const added = toggleId(base, 'categoryId', CATEGORY);
    expect(added.ids.categoryId).toEqual([CATEGORY]);
    expect(toggleId(added, 'categoryId', CATEGORY).ids.categoryId).toEqual([]);
  });
});

describe('periods', () => {
  it('maps a month to its half-open period and back', () => {
    expect(monthPeriod('2026-12')).toEqual({
      from: '2026-12-01',
      to: '2027-01-01',
    });
    expect(monthPeriod('2026-13')).toBeNull();
    expect(periodMonth(filtersOf('from=2026-02-01&to=2026-03-01'))).toBe(
      '2026-02',
    );
    expect(periodMonth(filtersOf('from=2026-02-01&to=2026-02-15'))).toBeNull();
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('keeps years below 100 instead of mapping them to the 1900s', () => {
    expect(monthPeriod('0050-03')).toEqual({
      from: '0050-03-01',
      to: '0050-04-01',
    });
    expect(monthPeriod('0099-12')).toEqual({
      from: '0099-12-01',
      to: '0100-01-01',
    });
    expect(shiftMonth('0050-01', -1)).toBe('0049-12');
    expect(shiftMonth('0099-12', 1)).toBe('0100-01');
  });

  it('labels a custom period with its inclusive last day', () => {
    expect(periodLabel(filtersOf('from=2026-02-01&to=2026-02-15'))).toBe(
      '01/02/2026 a 14/02/2026',
    );
  });

  it("reads today in the holder's time zone", () => {
    const instant = new Date('2026-12-01T02:00:00.000Z');
    expect(civilToday('America/Sao_Paulo', instant)).toBe('2026-11-30');
    expect(civilToday('UTC', instant)).toBe('2026-12-01');
  });
});

describe('totals', () => {
  it('formats one line per currency and never adds currencies', () => {
    const lines = totalLines([
      {
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        inflow: '1500.5',
        outflow: '2000.00',
        net: '-499.50',
        count: 3,
      },
      {
        currencyCode: 'JPY',
        currencyMinorUnitScale: 0,
        inflow: '1000',
        outflow: '0',
        net: '1000',
        count: 1,
      },
    ]);

    expect(lines).toEqual([
      {
        currencyCode: 'BRL',
        inflow: '1.500,50 BRL',
        outflow: '2.000,00 BRL',
        net: '-499,50 BRL',
        count: 3,
      },
      {
        currencyCode: 'JPY',
        inflow: '1.000 JPY',
        outflow: '0 JPY',
        net: '1.000 JPY',
        count: 1,
      },
    ]);
  });

  it('announces counts only', () => {
    expect(countMessage(0, 0)).toBe('Nenhuma movimentação encontrada.');
    expect(countMessage(1, 1)).toBe('1 movimentação encontrada.');
    expect(countMessage(50, 120)).toBe('Exibindo 50 de 120 movimentações.');
    expect(countMessage(120, 120)).toBe('120 movimentações encontradas.');
    // With "Ver lixeira" the list holds only the trash.
    expect(countMessage(0, 0, true)).toBe(
      'Nenhuma movimentação na lixeira encontrada.',
    );
    expect(countMessage(1, 1, true)).toBe(
      '1 movimentação na lixeira encontrada.',
    );
    expect(countMessage(50, 120, true)).toBe(
      'Exibindo 50 de 120 movimentações na lixeira.',
    );
  });
});

describe('isJournalPage', () => {
  const item = {
    id: ACCOUNT,
    accountId: OTHER_ACCOUNT,
    amount: '10.00',
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    kind: 'expense',
    occurredAt: '2026-11-02T13:00:00.000Z',
    civilDate: '2026-11-02',
    timeZone: 'America/Sao_Paulo',
    description: 'Streaming',
    counterpartyName: null,
    lifecycle: 'active',
    subscription: true,
    cardSettlement: false,
    accountTrashed: false,
  };
  const total = {
    currencyCode: 'BRL',
    currencyMinorUnitScale: 2,
    inflow: '0.00',
    outflow: '10.00',
    net: '-10.00',
    count: 1,
  };

  it('accepts the API page and refuses malformed amounts or markers', () => {
    expect(
      isJournalPage({ items: [item], totals: [total], nextCursor: null }),
    ).toBe(true);
    expect(
      isJournalPage({
        items: [{ ...item, amount: 10 }],
        totals: [total],
        nextCursor: null,
      }),
    ).toBe(false);
    expect(
      isJournalPage({
        items: [{ ...item, subscription: 'yes' }],
        totals: [total],
        nextCursor: null,
      }),
    ).toBe(false);
    expect(
      isJournalPage({
        items: [],
        totals: [{ ...total, net: '1e3' }],
        nextCursor: null,
      }),
    ).toBe(false);
    expect(isJournalPage({ items: [], totals: [], nextCursor: '' })).toBe(
      false,
    );
  });
});
