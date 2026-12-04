import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, test, type APIRequestContext } from '@playwright/test';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';

import { acquireSharedApiPort, stopApi } from './support/shared-api-port';

const apiUrl = 'http://localhost:3101';
const token = randomBytes(32).toString('base64url');
const cookie = `__Host-seshat_session=${token}`;
const userId = randomUUID();
let container: StartedPostgreSqlContainer | undefined;
let api: ChildProcess | undefined;
let releaseApiPort: (() => Promise<void>) | undefined;

test.beforeAll(async (): Promise<void> => {
  test.setTimeout(660_000);
  releaseApiPort = await acquireSharedApiPort();
  container = await new PostgreSqlContainer('postgres:17-alpine').start();
  const client = new Client({ connectionString: container.getConnectionUri() });
  await client.connect();
  try {
    const migrations = resolve(
      process.cwd(),
      '../../packages/database/prisma/migrations',
    );
    for (const directory of (await readdir(migrations)).sort()) {
      if (/^\d/u.test(directory)) {
        await client.query(
          await readFile(
            resolve(migrations, directory, 'migration.sql'),
            'utf8',
          ),
        );
      }
    }
    await client.query(
      'INSERT INTO user_sessions (id, user_id, token_hash, created_at, last_seen_at) VALUES ($1, $2, $3, now(), now())',
      [randomUUID(), userId, createHash('sha256').update(token).digest('hex')],
    );
    await client.query(
      'INSERT INTO user_profiles (id, updated_at) VALUES ($1, now())',
      [userId],
    );
  } finally {
    await client.end();
  }
  api = spawn(
    process.execPath,
    [resolve(process.cwd(), '../api/dist/main.js')],
    {
      env: {
        ...process.env,
        API_PORT: '3101',
        DATABASE_URL: container.getConnectionUri(),
      },
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  await expect
    .poll(
      async () => {
        if (api?.exitCode !== null)
          throw new Error('API exited before readiness');
        return fetch(`${apiUrl}/api/v1/health`)
          .then((response) => response.ok)
          .catch(() => false);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
});

test.afterAll(async (): Promise<void> => {
  await stopApi(api);
  await container?.stop();
  await releaseApiPort?.();
});

async function createAccount(
  request: APIRequestContext,
  name: string,
  initialBalance: string,
  currencyCode: string,
): Promise<string> {
  const response = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers: { Cookie: cookie },
    data: {
      name,
      typeKey: 'savings-account',
      initialBalance,
      currencyCode,
      currencyMinorUnitScale: 2,
      color: null,
      description: null,
      icon: null,
      institution: null,
    },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

test('shows current wealth with reserve, card debt and missing FX coverage (US-066)', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(60_000);
  const current = page.getByRole('region', { name: 'Patrimônio atual' });
  await page.goto('/visao-geral');
  await expect(current.getByRole('alert')).toContainText(
    'Entre para consultar seu patrimônio.',
  );
  await expect(current.getByRole('article')).toHaveCount(0);

  await context.addCookies([
    {
      name: '__Host-seshat_session',
      value: token,
      domain: 'localhost',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);

  const { promise: pending, resolve: releaseRequest } =
    Promise.withResolvers<undefined>();
  const overviewEndpoint = '**/api/wealth-overview';
  await page.route(overviewEndpoint, async (route) => {
    await pending;
    await route.fulfill({ status: 503, json: { error: 'unavailable' } });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  try {
    await expect(current.getByRole('status')).toHaveText(
      'Carregando patrimônio…',
    );
  } finally {
    releaseRequest(undefined);
  }
  await expect(current.getByRole('alert')).toHaveText(
    'Não foi possível carregar seu patrimônio.',
  );
  await page.unroute(overviewEndpoint);
  await current.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(current.getByRole('status')).toHaveText(
    'Ainda não há registros para calcular seu patrimônio.',
  );

  await createAccount(request, 'Conta em dólar', '80.00', 'USD');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const netWorth = current.getByRole('article', { name: 'Patrimônio líquido' });
  await expect(netWorth).toContainText('Indisponível');
  await expect(netWorth).not.toContainText('0,00 BRL');
  await expect(netWorth).toContainText('Itens sem cotação: 1');
  await expect(netWorth).toContainText('80,00 USD · Sem cotação');

  const headers = { Cookie: cookie };
  const accountId = await createAccount(request, 'Poupança', '100.00', 'BRL');
  const reserve = await request.put(
    `${apiUrl}/api/v1/accounts/${accountId}/reserve`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { amount: '30.00', expectedVersion: 0 },
    },
  );
  expect(reserve.status()).toBe(200);

  const card = await request.post(`${apiUrl}/api/v1/credit-cards`, {
    headers,
    data: {
      brand: 'Visa',
      closingDay: 28,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      dueDay: 7,
      limit: '1000.00',
      name: 'Cartão do patrimônio',
      paymentAccountId: accountId,
    },
  });
  expect(card.status()).toBe(201);
  const { id: cardId } = (await card.json()) as { id: string };
  const purchase = await request.post(
    `${apiUrl}/api/v1/credit-cards/${cardId}/purchases`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: {
        amount: '20.00',
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: 'Compra registrada',
        occurredAt: new Date().toISOString(),
      },
    },
  );
  expect(purchase.status()).toBe(201);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(current.getByRole('article')).toHaveCount(5);
  for (const [label, amount, coverage] of [
    ['Saldo disponível', '70,00 BRL', 'Parcial'],
    ['Dinheiro guardado', '30,00 BRL', 'Completa'],
    ['Saldo investido', '0,00 BRL', 'Completa'],
    ['Dívidas', '20,00 BRL', 'Completa'],
    ['Patrimônio líquido', '80,00 BRL', 'Parcial'],
  ] as const) {
    const metric = current.getByRole('article', { name: label });
    await expect(metric).toContainText(amount);
    await expect(metric).toContainText(coverage);
    await expect(metric.locator('time')).toHaveAttribute(
      'datetime',
      /^\d{4}-\d{2}-\d{2}T/u,
    );
  }

  const quote = await request.post(`${apiUrl}/api/v1/manual-exchange-quotes`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: {
      effectiveAt: new Date().toISOString(),
      rate: '5',
      source: 'Cotação de teste',
      sourceCurrencyCode: 'USD',
      targetCurrencyCode: 'BRL',
    },
  });
  expect(quote.status()).toBe(201);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(netWorth).toContainText('480,00 BRL');
  await expect(netWorth).toContainText('Completa');
  await expect(netWorth).toContainText('80,00 USD');
  await page.setViewportSize({ width: 390, height: 844 });
  const quoteDetails = netWorth.getByText(
    'Cotações usadas em patrimônio líquido',
  );
  await expect
    .poll(async () => (await quoteDetails.boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(24);
  await quoteDetails.click();
  await expect(
    netWorth.getByText('USD → BRL: 5', { exact: false }),
  ).toBeVisible();
  await expect(
    netWorth.getByText('Fonte: Cotação de teste', { exact: false }),
  ).toBeVisible();
});
