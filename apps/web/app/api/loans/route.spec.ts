import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET as purchases } from '../cards/[cardId]/purchases/route';
import { GET as purchaseTotals } from '../cards/[cardId]/purchases/totals/route';
import { GET as loans } from './route';
import { GET as loanTotals } from './totals/route';

const session = `__Host-seshat_session=${'a'.repeat(43)}`;
const CARD = '1f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';
const PARTY = '2f0e3c2a-6a43-4c1e-9d55-0a1b2c3d4e5f';

function browserRequest(path: string): Request {
  return new Request(`http://localhost:3000${path}`, {
    headers: { cookie: session },
  });
}

const card = { params: Promise.resolve({ cardId: CARD }) };

afterEach(() => vi.unstubAllGlobals());

describe('loan filters', () => {
  it.each([
    ['list', loans, '/api/v1/loans'],
    ['totals', loanTotals, '/api/v1/loans/totals'],
  ] as const)('forwards the %s filters', async (_, handler, path) => {
    const fetch = vi.fn().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', fetch);
    const search = `status=active&direction=payable&counterpartyId=${PARTY}&contractedFrom=2026-01-01&contractedTo=2026-12-31&installment=true&paymentDeclared=false`;

    const response = await handler(browserRequest(`/api/loans?${search}`));

    expect(response.status).toBe(200);
    const [url] = fetch.mock.calls[0] as [URL];
    expect(url.pathname).toBe(path);
    expect(url.search).toBe(`?${search}`);
  });

  it('forwards the unfiltered list without a query', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', fetch);

    await loans(browserRequest('/api/loans'));

    const [url] = fetch.mock.calls[0] as [URL];
    expect(url.search).toBe('');
  });

  it.each([
    'description=casa',
    'status=closed',
    'counterpartyId=abc',
    `counterpartyId=${PARTY}&counterpartyId=${PARTY}`,
    'contractedFrom=01-01-2026',
  ])('refuses %s', async (search) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const response = await loanTotals(
      browserRequest(`/api/loans/totals?${search}`),
    );

    expect(response.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('card purchase filters', () => {
  it.each([
    ['list', purchases, `/api/v1/credit-cards/${CARD}/purchases`],
    ['totals', purchaseTotals, `/api/v1/credit-cards/${CARD}/purchases/totals`],
  ] as const)('forwards the %s filters', async (_, handler, path) => {
    const fetch = vi.fn().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', fetch);
    const search =
      'cycleFrom=2026-01-10&cycleTo=2026-06-10&installment=true&invoiceStatus=closed&settlementDeclared=false';

    const response = await handler(
      browserRequest(`/api/cards/${CARD}/purchases?${search}`),
      card,
    );

    expect(response.status).toBe(200);
    const [url] = fetch.mock.calls[0] as [URL];
    expect(url.pathname).toBe(path);
    expect(url.search).toBe(`?${search}`);
  });

  it.each(['amount=10.00', 'invoiceStatus=paid', 'cycleClosesOn=x'])(
    'refuses %s',
    async (search) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);

      const response = await purchaseTotals(
        browserRequest(`/api/cards/${CARD}/purchases/totals?${search}`),
        card,
      );

      expect(response.status).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
