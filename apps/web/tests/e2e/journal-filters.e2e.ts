import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from '@playwright/test';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';

import { acquireSharedApiPort, stopApi } from './support/shared-api-port';

/**
 * US-069 / SESHAT-85: combinable journal filters against the real API.
 * Every record is synthetic and created through the API.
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

/** Today in the default profile zone (America/Sao_Paulo). */
function profileToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
  }).format(new Date());
}

function nextDay(date: string): string {
  const value = new Date(`${date}T12:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}

async function createAccount(
  request: APIRequestContext,
  name: string,
  currencyCode = 'BRL',
): Promise<string> {
  const response = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name,
      typeKey: 'checking-account',
      initialBalance: '0.00',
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

async function createCategory(
  request: APIRequestContext,
  name: string,
): Promise<string> {
  const response = await request.post(`${apiUrl}/api/v1/categories`, {
    headers,
    data: { name, parentCategoryId: null },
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
    categoryId?: string;
    currencyCode?: string;
  }>,
): Promise<void> {
  const response = await request.post(
    `${apiUrl}/api/v1/accounts/${accountId}/transactions`,
    {
      headers,
      data: {
        amount: entry.amount,
        categoryId: entry.categoryId ?? null,
        currencyCode: entry.currencyCode ?? 'BRL',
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

function journalItems(page: Page): ReturnType<Page['getByRole']> {
  return page
    .getByRole('region', { name: 'Movimentações' })
    .getByRole('listitem');
}

function totals(page: Page): ReturnType<Page['getByRole']> {
  return page.getByRole('region', { name: 'Totais da seleção' });
}

function status(page: Page): ReturnType<Page['getByRole']> {
  return page.locator('main').getByRole('status');
}

test('combines account, category and month into their intersection with per-currency totals (US-069)', async ({
  page,
  request,
}) => {
  const main = await createAccount(request, 'Conta principal');
  const reserve = await createAccount(request, 'Conta reserva');
  const dollars = await createAccount(request, 'Conta dólar', 'USD');
  const housing = await createCategory(request, 'Habitação');
  const leisure = await createCategory(request, 'Diversão');
  await record(request, main, {
    description: 'Aluguel março',
    amount: '1500.00',
    kind: 'expense',
    occurredAt: '2025-03-05T13:00:00.000Z',
    categoryId: housing,
  });
  await record(request, main, {
    description: 'Cinema',
    amount: '80.00',
    kind: 'expense',
    occurredAt: '2025-03-06T13:00:00.000Z',
    categoryId: leisure,
  });
  await record(request, reserve, {
    description: 'Condomínio reserva',
    amount: '200.00',
    kind: 'expense',
    occurredAt: '2025-03-07T13:00:00.000Z',
    categoryId: housing,
  });
  await record(request, main, {
    description: 'Reembolso moradia',
    amount: '100.00',
    kind: 'income',
    occurredAt: '2025-03-08T13:00:00.000Z',
    categoryId: housing,
  });
  await record(request, dollars, {
    description: 'Software em dólar',
    amount: '10.00',
    kind: 'expense',
    occurredAt: '2025-03-09T13:00:00.000Z',
    currencyCode: 'USD',
  });
  await record(request, main, {
    description: 'Aluguel abril',
    amount: '1500.00',
    kind: 'expense',
    occurredAt: '2025-04-05T13:00:00.000Z',
    categoryId: housing,
  });

  // Scenario: the temporal view links to the combinable journal.
  await page.goto('/movimentacoes');
  await page.getByRole('link', { name: 'Filtrar e ordenar' }).click();
  await expect(page).toHaveURL(/visao=filtros/u);
  await expect(page.getByLabel('Mês', { exact: true })).not.toHaveValue('');

  // Scenario: month picker, then account and category combined with AND.
  await page.getByLabel('Mês', { exact: true }).fill('2025-03');
  await expect(status(page)).toHaveText('5 movimentações encontradas.');
  await page.locator('summary', { hasText: 'Contas' }).click();
  await page
    .getByRole('checkbox', { name: 'Conta principal', exact: true })
    .check();
  await page.locator('summary', { hasText: 'Categorias' }).click();
  await page.getByRole('checkbox', { name: 'Habitação', exact: true }).check();

  await expect(status(page)).toHaveText('2 movimentações encontradas.');
  await expect(journalItems(page)).toHaveCount(2);
  await expect(journalItems(page)).toContainText([
    'Aluguel março',
    'Reembolso moradia',
  ]);
  await expect(totals(page)).toContainText('Entradas: 100,00 BRL');
  await expect(totals(page)).toContainText('Saídas: 1.500,00 BRL');
  await expect(totals(page)).toContainText('Saldo: -1.400,00 BRL');
  await expect(totals(page)).not.toContainText('USD');

  // The URL keeps ids and dates only, and restores the selection.
  const url = new URL(page.url());
  expect(url.searchParams.get('from')).toBe('2025-03-01');
  expect(url.searchParams.get('to')).toBe('2025-04-01');
  expect(url.searchParams.getAll('accountId')).toEqual([main]);
  expect(url.searchParams.getAll('categoryId')).toEqual([housing]);
  expect(page.url()).not.toMatch(/Aluguel|1500|Habitação/u);
  await page.reload();
  await expect(status(page)).toHaveText('2 movimentações encontradas.');
  const chips = page.getByRole('region', { name: 'Filtros aplicados' });
  await expect(chips).toContainText('Conta: Conta principal');
  await expect(chips).toContainText('Categoria: Habitação');

  // Scenario: removing one chip keeps the other filter.
  await chips
    .getByRole('button', { name: 'Remover filtro Categoria: Habitação' })
    .click();
  await expect(status(page)).toHaveText('3 movimentações encontradas.');
  await expect(journalItems(page)).toContainText([
    'Aluguel março',
    'Cinema',
    'Reembolso moradia',
  ]);

  // Scenario: "Limpar filtros" keeps the month and shows each currency apart.
  await chips.getByRole('button', { name: 'Limpar filtros' }).click();
  await expect(status(page)).toHaveText('5 movimentações encontradas.');
  await expect(totals(page)).toContainText('Saídas: 1.780,00 BRL');
  await expect(totals(page)).toContainText('Saídas: 10,00 USD');
  expect(new URL(page.url()).searchParams.get('from')).toBe('2025-03-01');

  // Scenario: ordering by signed amount, descending, groups by currency.
  await page.getByLabel('Ordenar por').selectOption('amount');
  await page.getByLabel('Ordem').selectOption('desc');
  await expect(journalItems(page).first()).toContainText('Reembolso moradia');
  await expect(journalItems(page)).toContainText([
    'Reembolso moradia',
    'Cinema',
    'Condomínio reserva',
    'Aluguel março',
    'Software em dólar',
  ]);
});

test('filters are keyboard operable and an empty selection says so', async ({
  page,
}) => {
  await page.goto('/movimentacoes?visao=filtros&from=2025-03-01&to=2025-04-01');
  await expect(status(page)).toHaveText('5 movimentações encontradas.');

  const categories = page.locator('summary', { hasText: 'Categorias' });
  await categories.focus();
  await page.keyboard.press('Enter');
  const leisure = page.getByRole('checkbox', { name: 'Diversão', exact: true });
  await expect(leisure).toBeVisible();
  await leisure.focus();
  await page.keyboard.press('Space');
  await expect(leisure).toBeChecked();
  await expect(status(page)).toHaveText('1 movimentação encontrada.');

  await page.getByLabel('Tipo', { exact: true }).focus();
  await page.getByLabel('Tipo', { exact: true }).selectOption('income');
  await expect(status(page)).toHaveText('Nenhuma movimentação encontrada.');
  await expect(
    page.getByText('Nenhuma movimentação corresponde a esta seleção.'),
  ).toBeVisible();
  await expect(totals(page)).toContainText('Sem valores na seleção.');

  const remove = page.getByRole('button', {
    name: 'Remover filtro Tipo: Receitas',
  });
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(status(page)).toHaveText('1 movimentação encontrada.');
  await expect(
    page.getByRole('region', { name: 'Filtros aplicados' }),
  ).toBeFocused();
});

test('load more pages entries with equal dates, each exactly once, with stable totals', async ({
  page,
  request,
}) => {
  const batch = await createAccount(request, 'Conta lotes');
  const descriptions = Array.from(
    { length: 52 },
    (_, index) => `Lote ${String(index + 1).padStart(2, '0')}`,
  );
  for (const description of descriptions)
    await record(request, batch, {
      description,
      amount: '1.00',
      kind: 'expense',
      occurredAt: '2025-05-10T12:00:00.000Z',
    });

  await page.goto(
    `/movimentacoes?visao=filtros&from=2025-05-01&to=2025-06-01&accountId=${batch}`,
  );
  await expect(status(page)).toHaveText('Exibindo 50 de 52 movimentações.');
  await expect(journalItems(page)).toHaveCount(50);
  await expect(totals(page)).toContainText('Saídas: 52,00 BRL');
  await expect(totals(page)).toContainText('52 movimentações');

  await page.getByRole('button', { name: 'Carregar mais' }).click();
  await expect(status(page)).toHaveText('52 movimentações encontradas.');
  await expect(journalItems(page)).toHaveCount(52);
  await expect(page.getByRole('button', { name: 'Carregar mais' })).toHaveCount(
    0,
  );
  await expect(totals(page)).toContainText('Saídas: 52,00 BRL');
  const texts = await journalItems(page).allTextContents();
  for (const description of descriptions)
    expect(
      texts.filter((text) => text.includes(description)),
      description,
    ).toHaveLength(1);
});

test('the subscription marker flows from the recurrence to the recorded entry', async ({
  page,
  request,
}) => {
  const account = await createAccount(request, 'Conta assinaturas');
  const today = profileToday();
  const created = await request.post(`${apiUrl}/api/v1/recurrences`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: {
      accountId: account,
      amount: '39.90',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Streaming de vídeo',
      frequency: 'monthly',
      kind: 'expense',
      mandatory: true,
      startOn: today,
      subscription: true,
    },
  });
  expect(created.status()).toBe(201);
  const rule = (await created.json()) as {
    id: string;
    current: { subscription: boolean };
  };
  expect(rule.current.subscription).toBe(true);

  await page.goto('/previsoes/recorrencias');
  await expect(
    page.locator('li.recurrence-card').filter({
      hasText: 'Streaming de vídeo',
    }),
  ).toContainText('Assinatura');

  const window = await request.get(
    `${apiUrl}/api/v1/forecast/occurrences?from=${today}&to=${nextDay(today)}`,
    { headers },
  );
  expect(window.ok()).toBe(true);
  const { occurrences } = (await window.json()) as {
    occurrences: { id: string; ruleId: string | null }[];
  };
  const occurrence = occurrences.find((item) => item.ruleId === rule.id);
  expect(occurrence).toBeDefined();
  const realized = await request.post(
    `${apiUrl}/api/v1/forecast-occurrences/${occurrence?.id ?? ''}/realization`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { accountId: account, amount: '39.90', occurredOn: today },
    },
  );
  expect(realized.status()).toBe(201);

  await page.goto(
    `/movimentacoes?visao=filtros&accountId=${account}&subscription=true`,
  );
  await expect(status(page)).toHaveText('1 movimentação encontrada.');
  const entry = journalItems(page).filter({ hasText: 'Streaming de vídeo' });
  await expect(entry).toContainText('Assinatura');
  await expect(entry).toContainText('39,90 BRL');

  await page.getByLabel('Assinatura', { exact: true }).selectOption('false');
  await expect(status(page)).toHaveText('Nenhuma movimentação encontrada.');
});
