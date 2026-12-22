import { expect, test } from '@playwright/test';

const realized = {
  id: '3c5a5404-7f4e-4f4b-a2d8-cb00f406d63a',
  occurrenceId: '4d5a5404-7f4e-4f4b-a2d8-cb00f406d63a',
  realizedTransactionId: '5e5a5404-7f4e-4f4b-a2d8-cb00f406d63a',
  accountId: null,
  amount: '50.00',
  categoryId: null,
  costCenterId: null,
  counterpartyName: null,
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  description: 'Evento realizado',
  dueAt: null,
  dueOn: '2026-11-03',
  kind: 'income',
  lifecycle: 'active',
  mandatory: true,
  status: 'upcoming',
  subcategoryId: null,
  timeZone: 'America/Sao_Paulo',
  version: 1,
};

test('a late response of the previous filter never replaces the realized events', async ({
  page,
}) => {
  const activeUrl = '/api/forecast-events?lifecycle=active';
  let activeRequested = 0;
  let activeCancelled = 0;
  let releaseActive = (): void => undefined;
  const activeHeld = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });
  page.on('requestfailed', (request) => {
    if (request.url().endsWith(activeUrl)) activeCancelled += 1;
  });
  await page.route(`**${activeUrl}`, async (route) => {
    activeRequested += 1;
    await activeHeld;
    await route.fulfill({ json: [] }).catch(() => undefined);
  });
  await page.route(
    '**/api/forecast-events?lifecycle=realized',
    async (route) => {
      await route.fulfill({ json: [realized] });
    },
  );

  await page.goto('/previsoes/eventos');
  await expect.poll(() => activeRequested).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Realizados' }).click();
  const card = page
    .getByRole('list', { name: 'Eventos futuros' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Evento realizado' }) });
  await expect(card).toContainText('Situação: Realizado declarado');

  // No request of the old filter is left to answer, so releasing them now
  // cannot empty the list.
  await expect.poll(() => activeCancelled).toBe(activeRequested);
  releaseActive();
  await expect(card).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Realizados' }),
  ).toHaveAttribute('aria-pressed', 'true');
});
