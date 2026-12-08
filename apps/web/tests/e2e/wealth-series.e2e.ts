import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
} from '@playwright/test';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';

import { acquireSharedApiPort, stopApi } from './support/shared-api-port';

/**
 * US-067 / SESHAT-83: monthly and yearly series with an accessible chart and
 * its equivalent table, against the real API. Every record is synthetic and
 * created through the API.
 */
const apiUrl = 'http://localhost:3101';
const token = randomBytes(32).toString('base64url');
const cookie = `__Host-seshat_session=${token}`;
const headers = { Cookie: cookie };
const userId = randomUUID();
let container: StartedPostgreSqlContainer | undefined;
let api: ChildProcess | undefined;
let releaseApiPort: (() => Promise<void>) | undefined;

test.describe.configure({ mode: 'serial' });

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

test.beforeEach(async ({ context }) => {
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
});

async function createAccount(
  request: APIRequestContext,
  name: string,
): Promise<string> {
  const response = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name,
      typeKey: 'checking-account',
      initialBalance: '0.00',
      currencyCode: 'BRL',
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

async function record(
  request: APIRequestContext,
  accountId: string,
  entry: Readonly<{
    description: string;
    amount: string;
    kind: 'income' | 'expense';
    occurredAt: string;
  }>,
): Promise<void> {
  const response = await request.post(
    `${apiUrl}/api/v1/accounts/${accountId}/transactions`,
    {
      headers,
      data: {
        amount: entry.amount,
        categoryId: null,
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: entry.description,
        kind: entry.kind,
        observations: null,
        occurredAt: entry.occurredAt,
      },
    },
  );
  expect(response.status()).toBe(201);
}

function seriesSection(page: Page): Locator {
  return page.getByRole('region', { name: 'Evolução mensal e anual' });
}

function seriesTable(page: Page, caption: string): Locator {
  return seriesSection(page).getByRole('table', { name: caption });
}

/** The money cells of a row: Receitas, Gastos, Resultado, Saldo, ... */
function rowCells(table: Locator, period: string): Locator {
  return table
    .getByRole('row')
    .filter({
      has: table.page().getByRole('rowheader', { name: period, exact: true }),
    })
    .getByRole('cell');
}

const PERIOD = 'from=2025-03-01&to=2025-05-01';

test('an owner without records sees the friendly empty state', async ({
  page,
}) => {
  await page.goto(`/visao-geral?granularity=month&${PERIOD}`);
  const section = seriesSection(page);

  await expect(
    section.getByText('Ainda não há valores para mostrar neste período.', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(section.getByRole('img')).toHaveCount(0);
  await expect(section.getByRole('table')).toHaveCount(0);
});

test('shows the chart and its table by month and by year, filtered by account (US-067)', async ({
  page,
  request,
}) => {
  const main = await createAccount(request, 'Conta série principal');
  const reserve = await createAccount(request, 'Conta série reserva');
  await record(request, main, {
    description: 'Salário série',
    amount: '1000.00',
    kind: 'income',
    occurredAt: '2025-03-05T13:00:00.000Z',
  });
  await record(request, main, {
    description: 'Mercado série',
    amount: '250.00',
    kind: 'expense',
    occurredAt: '2025-03-10T13:00:00.000Z',
  });
  await record(request, main, {
    description: 'Aluguel série',
    amount: '300.00',
    kind: 'expense',
    occurredAt: '2025-04-05T13:00:00.000Z',
  });
  await record(request, reserve, {
    description: 'Rendimento série',
    amount: '200.00',
    kind: 'income',
    occurredAt: '2025-04-12T13:00:00.000Z',
  });

  await page.goto(`/visao-geral?granularity=month&${PERIOD}`);
  const section = seriesSection(page);
  const currency = section.getByRole('region', { name: 'BRL', exact: true });

  // Scenario: the chart is an accessible image described by its table.
  const chart = currency.getByRole('img', { name: /^Gráfico mensal em BRL/u });
  await expect(chart).toBeVisible();
  const monthly = seriesTable(page, 'Valores mensais em BRL');
  await expect(monthly).toBeVisible();
  await expect(chart).toHaveAttribute(
    'aria-describedby',
    (await monthly.getAttribute('id')) ?? '',
  );
  await expect(currency.getByLabel('Legenda do gráfico')).toContainText(
    'Saldo (linha tracejada)',
  );

  // Scenario: one row per month with exact pt-BR values.
  await expect(monthly.getByRole('rowheader')).toHaveText([
    'março de 2025',
    'abril de 2025',
  ]);
  await expect(rowCells(monthly, 'março de 2025').nth(0)).toHaveText(
    '1.000,00 BRL',
  );
  await expect(rowCells(monthly, 'março de 2025').nth(1)).toHaveText(
    '250,00 BRL',
  );
  await expect(rowCells(monthly, 'março de 2025').nth(2)).toHaveText(
    '750,00 BRL',
  );
  await expect(rowCells(monthly, 'março de 2025').nth(3)).toHaveText(
    '750,00 BRL',
  );
  await expect(rowCells(monthly, 'abril de 2025').nth(0)).toHaveText(
    '200,00 BRL',
  );
  await expect(rowCells(monthly, 'abril de 2025').nth(1)).toHaveText(
    '300,00 BRL',
  );
  await expect(rowCells(monthly, 'abril de 2025').nth(2)).toHaveText(
    '-100,00 BRL',
  );
  await expect(rowCells(monthly, 'abril de 2025').nth(3)).toHaveText(
    '650,00 BRL',
  );

  // Scenario: switching to yearly sums both months in one clipped bucket.
  await section.getByRole('radio', { name: 'Anual', exact: true }).check();
  const yearly = seriesTable(page, 'Valores anuais em BRL');
  const year = '2025 (01/03/2025 a 30/04/2025)';
  await expect(yearly.getByRole('rowheader')).toHaveText([year]);
  await expect(rowCells(yearly, year).nth(0)).toHaveText('1.200,00 BRL');
  await expect(rowCells(yearly, year).nth(1)).toHaveText('550,00 BRL');
  await expect(rowCells(yearly, year).nth(3)).toHaveText('650,00 BRL');
  await expect(
    currency.getByRole('img', { name: /^Gráfico anual em BRL/u }),
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.get('granularity')).toBe('year');

  // Scenario: the account filter narrows income, expense and balance.
  await section.locator('summary', { hasText: 'Contas' }).click();
  await section
    .getByRole('checkbox', { name: 'Conta série principal', exact: true })
    .check();
  await expect(rowCells(yearly, year).nth(0)).toHaveText('1.000,00 BRL');
  await expect(rowCells(yearly, year).nth(1)).toHaveText('550,00 BRL');
  await expect(rowCells(yearly, year).nth(3)).toHaveText('450,00 BRL');
  const url = new URL(page.url());
  expect(url.searchParams.getAll('accountId')).toEqual([main]);
  expect(page.url()).not.toMatch(/série|1000|Conta/u);

  // Scenario: back to monthly, the filter and the period are kept.
  await section.getByRole('radio', { name: 'Mensal', exact: true }).check();
  await expect(rowCells(monthly, 'abril de 2025').nth(0)).toHaveText(
    '0,00 BRL',
  );
  await expect(rowCells(monthly, 'abril de 2025').nth(2)).toHaveText(
    '-300,00 BRL',
  );
  await expect(rowCells(monthly, 'abril de 2025').nth(3)).toHaveText(
    '450,00 BRL',
  );

  // Scenario: a period above the monthly cap is explained before any request.
  await section.getByLabel('De', { exact: true }).fill('2020-01-01');
  await section
    .getByLabel('Até (inclusive)', { exact: true })
    .fill('2025-04-30');
  await section.getByRole('button', { name: 'Aplicar período' }).click();
  await expect(section.getByRole('alert')).toHaveText(
    'O período tem 64 meses. Escolha no máximo 36 meses ou use a visão anual.',
  );
  await expect(section.getByRole('table')).toHaveCount(0);
  await section.getByRole('radio', { name: 'Anual', exact: true }).check();
  await expect(yearly.getByRole('rowheader')).toHaveCount(6);
  await expect(section.getByRole('alert')).toHaveCount(0);
});
