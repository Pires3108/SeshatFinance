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

async function createGoal(
  request: APIRequestContext,
  name: string,
): Promise<string> {
  const response = await request.post(`${apiUrl}/api/v1/goals`, {
    headers: { Cookie: cookie, 'Idempotency-Key': randomUUID() },
    data: {
      name,
      mode: 'free',
      target: '500.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      deadline: null,
      links: [],
    },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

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

test('keyboard search finds an own goal by a partial accented term and opens it (US-068)', async ({
  page,
  request,
}) => {
  const goalId = await createGoal(request, 'Viagem à Praia');
  await page.goto('/visao-geral');
  await page.getByRole('link', { name: 'Pesquisar' }).click();
  await expect(page).toHaveURL(/\/pesquisa$/u);

  const term = page.getByLabel('Termo da pesquisa');
  await term.focus();
  await page.keyboard.type('a');
  await page.keyboard.press('Enter');
  await expect(
    page.getByText('Digite pelo menos 2 caracteres para pesquisar.'),
  ).toBeVisible();
  await expect(term).toBeFocused();

  await page.keyboard.type(' PRAÍ');
  const sent = page.waitForRequest(
    (candidate) =>
      candidate.url().endsWith('/api/search') && candidate.method() === 'POST',
  );
  await page.keyboard.press('Enter');
  const searchRequest = await sent;
  expect(searchRequest.url()).not.toMatch(/pra/iu);
  expect(searchRequest.postDataJSON()).toEqual({
    term: 'a PRAÍ',
    includeTrash: false,
  });
  await expect(page.locator('main').getByRole('status')).toHaveText(
    '1 resultado encontrado.',
  );
  const goals = page.getByRole('region', { name: 'Metas' });
  const result = goals.getByRole('link', { name: /Viagem à Praia/u });
  await expect(result).toContainText('Meta');
  expect(page.url()).not.toMatch(/pra/iu);

  await result.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/metas#${goalId}$`, 'u'));
  await expect(page.locator(`[id="${goalId}"]`)).toBeFocused();
  await expect(page.locator(`[id="${goalId}"]`)).toContainText(
    'Viagem à Praia',
  );
});

test('a search without matches shows the empty state with a hint', async ({
  page,
}) => {
  await page.goto('/pesquisa');
  await page.getByLabel('Termo da pesquisa').fill('xyzzy-sem-registro');
  await page.getByLabel('Termo da pesquisa').press('Enter');
  await expect(page.locator('main').getByRole('status')).toHaveText(
    'Nenhum resultado encontrado.',
  );
  await expect(
    page.getByText('Nenhum resultado para esta pesquisa.'),
  ).toBeVisible();
  await expect(
    page.getByText('Confira a grafia ou use apenas um trecho do nome.', {
      exact: false,
    }),
  ).toBeVisible();
});

test('failed and rate-limited searches can be retried', async ({
  page,
  request,
}) => {
  await createGoal(request, 'Reserva de emergência');
  await page.route('**/api/search', (route) =>
    route.fulfill({ status: 500, json: { error: 'unavailable' } }),
  );
  await page.goto('/pesquisa');
  await page.getByLabel('Termo da pesquisa').fill('emergencia');
  await page.getByLabel('Termo da pesquisa').press('Enter');
  await expect(page.locator('main').getByRole('alert')).toContainText(
    'Não foi possível pesquisar agora.',
  );

  await page.unroute('**/api/search');
  await page.route('**/api/search', (route) =>
    route.fulfill({ status: 429, json: { error: 'rate_limited' } }),
  );
  await page.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(page.locator('main').getByRole('alert')).toContainText(
    'Muitas pesquisas em pouco tempo.',
  );

  await page.unroute('**/api/search');
  await page.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: /Reserva de emergência/u }),
  ).toBeVisible();
});

test('trashed records appear only when the trash is included', async ({
  page,
  request,
}) => {
  const accountId = await createAccount(
    request,
    'Conta descartada sintética',
    '10.00',
    'BRL',
  );
  for (const action of ['archive', 'move-to-trash']) {
    const changed = await request.patch(
      `${apiUrl}/api/v1/accounts/${accountId}/lifecycle`,
      { headers: { Cookie: cookie }, data: { action } },
    );
    expect(changed.status()).toBe(200);
  }

  await page.goto('/pesquisa');
  await page.getByLabel('Termo da pesquisa').fill('descartada sint');
  await page.getByLabel('Termo da pesquisa').press('Enter');
  await expect(page.locator('main').getByRole('status')).toHaveText(
    'Nenhum resultado encontrado.',
  );

  await page.getByLabel('Incluir itens da lixeira').check();
  const trashed = page.getByRole('link', {
    name: /Conta descartada sintética/u,
  });
  await expect(trashed).toContainText('Na lixeira');
  await expect(trashed).toHaveAttribute('href', `/contas/${accountId}`);

  await page.getByLabel('Incluir itens da lixeira').uncheck();
  await expect(page.locator('main').getByRole('status')).toHaveText(
    'Nenhum resultado encontrado.',
  );
  await expect(trashed).toHaveCount(0);
});

test('a trashed transaction opens the journal trash focused on it', async ({
  page,
  request,
}) => {
  const accountId = await createAccount(
    request,
    'Conta do recibo sintético',
    '10.00',
    'BRL',
  );
  const created = await request.post(
    `${apiUrl}/api/v1/accounts/${accountId}/transactions`,
    {
      headers: { Cookie: cookie },
      data: {
        amount: '1.00',
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: 'Recibo descartado sintético',
        kind: 'expense',
        observations: null,
        occurredAt: '2026-01-05T12:00:00.000Z',
      },
    },
  );
  expect(created.status()).toBe(201);
  const transactionId = ((await created.json()) as { id: string }).id;
  const trashed = await request.patch(
    `${apiUrl}/api/v1/transactions/${transactionId}/lifecycle`,
    { headers: { Cookie: cookie }, data: { action: 'move-to-trash' } },
  );
  expect(trashed.status()).toBe(200);

  await page.goto('/pesquisa');
  await page.getByLabel('Incluir itens da lixeira').check();
  await page.getByLabel('Termo da pesquisa').fill('recibo descartado');
  await page.getByLabel('Termo da pesquisa').press('Enter');
  const result = page.getByRole('link', {
    name: /Recibo descartado sintético/u,
  });
  await expect(result).toHaveAttribute(
    'href',
    `/contas/${accountId}/movimentacoes?lifecycle=trashed#${transactionId}`,
  );

  await result.click();
  await expect(page.getByLabel('Mostrar')).toHaveValue('trashed');
  await expect(page.locator(`[id="${transactionId}"]`)).toBeFocused();
});

test('arrow keys move focus between results without leaving the list', async ({
  page,
  request,
}) => {
  await createGoal(request, 'Teclado alfa');
  await createGoal(request, 'Teclado beta');
  await page.goto('/pesquisa');
  const term = page.getByLabel('Termo da pesquisa');
  await term.fill('teclado');
  await term.press('Enter');
  await expect(page.locator('main').getByRole('status')).toHaveText(
    '2 resultados encontrados.',
  );

  const results = page.getByRole('region', { name: 'Metas' }).getByRole('link');
  await results.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(results.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(results.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(results.first()).toBeFocused();
});
