import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  expect as baseExpect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';

import { acquireSharedApiPort, stopSharedApi } from './support/shared-api-port';

// US-085 (ADR-062) against the real API, database and worker process.

/** The dev server compiles a page and its routes on their first use. */
const expect = baseExpect.configure({ timeout: 20_000 });

test.use({ locale: 'pt-BR' });
test.describe.configure({ timeout: 240_000 });

const apiUrl = 'http://localhost:3101';
const cookieName = '__Host-seshat_session';
/** A synthetic key, made for this run only. */
const exportsOn = {
  EXPORT_FILE_KEYS: `e2e:${randomBytes(32).toString('base64url')}`,
  EXPORTS_ENABLED: 'true',
};
const exportsOff = { EXPORT_FILE_KEYS: '', EXPORTS_ENABLED: 'false' };

type Owner = Readonly<{ id: string; token: string }>;
type Listed = Readonly<{ id: string; status: string }>;

let container: StartedPostgreSqlContainer | undefined;
let api: ChildProcess | undefined;
let worker: ChildProcess | undefined;
let releaseApiPort: (() => Promise<void>) | undefined;
let sql: Client | undefined;

function database(): Readonly<{ client: Client; url: string }> {
  if (sql === undefined || container === undefined)
    throw new Error('The database is not ready.');
  return { client: sql, url: container.getConnectionUri() };
}

async function startApi(environment: Record<string, string>): Promise<void> {
  await stopSharedApi(api, undefined, undefined);
  const started = spawn(
    process.execPath,
    [resolve(process.cwd(), '../api/dist/main.js')],
    {
      env: {
        ...process.env,
        ...environment,
        API_PORT: '3101',
        DATABASE_URL: database().url,
      },
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  api = started;
  await expect
    .poll(
      async () => {
        if (started.exitCode !== null)
          throw new Error('API exited before readiness');
        return fetch(`${apiUrl}/api/v1/health`)
          .then((response) => response.ok)
          .catch(() => false);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
}

/**
 * The worker as it runs in production, compiled by `tsx` because the e2e
 * build has no `apps/worker/dist`. Playwright sets NODE_ENV to `test`, which
 * would keep it from starting.
 */
function startWorker(): void {
  worker = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: resolve(process.cwd(), '../worker'),
    env: {
      ...process.env,
      ...exportsOn,
      DATABASE_URL: database().url,
      NODE_ENV: 'production',
      WORKER_PORT: '3102',
    },
    stdio: 'ignore',
    windowsHide: true,
  });
}

/** What a worker did not finish goes back to the queue after its lease. */
async function stopWorker(): Promise<void> {
  const running = worker;
  worker = undefined;
  if (running === undefined) return;
  if (running.exitCode !== null || running.signalCode !== null) return;
  await new Promise<void>((done) => {
    running.once('exit', () => {
      done();
    });
    running.kill('SIGKILL');
  });
}

test.beforeAll(async (): Promise<void> => {
  test.setTimeout(660_000);
  releaseApiPort = await acquireSharedApiPort();
  container = await new PostgreSqlContainer('postgres:17-alpine').start();
  sql = new Client({ connectionString: container.getConnectionUri() });
  await sql.connect();
  const migrations = resolve(
    process.cwd(),
    '../../packages/database/prisma/migrations',
  );
  for (const directory of (await readdir(migrations)).sort()) {
    if (!/^\d/u.test(directory)) continue;
    await sql.query(
      await readFile(resolve(migrations, directory, 'migration.sql'), 'utf8'),
    );
  }
  await startApi(exportsOn);
});

test.afterEach(stopWorker);

test.afterAll(async (): Promise<void> => {
  try {
    await stopWorker();
    await sql?.end();
  } finally {
    await stopSharedApi(api, container, releaseApiPort);
  }
});

async function signedInOwner(context: BrowserContext): Promise<Owner> {
  const { client } = database();
  const owner = {
    id: randomUUID(),
    token: randomBytes(32).toString('base64url'),
  };
  await client.query(
    'INSERT INTO user_profiles (id, updated_at) VALUES ($1, now())',
    [owner.id],
  );
  await client.query(
    'INSERT INTO user_sessions (id, user_id, token_hash, created_at, last_seen_at) VALUES ($1, $2, $3, now(), now())',
    [
      randomUUID(),
      owner.id,
      createHash('sha256').update(owner.token).digest('hex'),
    ],
  );
  await context.addCookies([
    {
      name: cookieName,
      value: owner.token,
      domain: 'localhost',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  return owner;
}

async function addTag(owner: Owner, name: string): Promise<void> {
  await database().client.query(
    'INSERT INTO tags (id, owner_id, name, updated_at) VALUES ($1, $2, $3, now())',
    [randomUUID(), owner.id, name],
  );
}

async function listed(
  request: APIRequestContext,
  owner: Owner,
): Promise<readonly Listed[]> {
  const response = await request.get(`${apiUrl}/api/v1/exports`, {
    headers: { Cookie: `${cookieName}=${owner.token}` },
  });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: readonly Listed[] }).items;
}

function cards(page: Page): Locator {
  return page
    .getByRole('region', { name: 'Suas exportações' })
    .locator('.account-card');
}

async function open(page: Page): Promise<void> {
  await page.goto('/exportacoes');
  await expect(
    page.getByRole('heading', { name: 'Pedir uma exportação' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Pedir exportação' }),
  ).toBeVisible();
}

async function ask(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(page.getByText(/^Exportação pedida\./u)).toBeFocused();
}

async function confirmDeletion(page: Page): Promise<void> {
  await cards(page)
    .first()
    .getByRole('button', { name: /^Excluir exportação/u })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Excluir esta exportação?' }),
  ).toBeFocused();
  await page.getByRole('button', { name: 'Sim, excluir' }).click();
}

test('an export is requested, followed, downloaded without showing its link and deleted', async ({
  context,
  page,
  request,
}) => {
  const owner = await signedInOwner(context);
  await addTag(owner, 'Etiqueta sintética');
  const urls: string[] = [];
  page.on('request', (sent) => urls.push(sent.url()));
  await open(page);
  await expect(page.getByText('Você ainda não tem exportações.')).toBeVisible();
  await expect(
    page.getByText('o e-mail e o telefone completos dos seus contatos'),
  ).toBeVisible();
  await expect(page.getByLabel('Incluir registros arquivados')).toBeChecked();
  await expect(
    page.getByLabel('Incluir registros da lixeira'),
  ).not.toBeChecked();
  await expect(
    page.getByText('todas as suas entidades entram no arquivo'),
  ).toBeVisible();
  await expect(page.getByText('XLSX')).toHaveCount(0);

  // An invalid period is explained next to its field.
  await page.getByLabel('De', { exact: true }).fill('2026-12-02');
  await page.getByLabel('Até (inclusive)').fill('2026-12-01');
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(page.getByLabel('De', { exact: true })).toBeFocused();
  await expect(
    page.getByLabel('De', { exact: true }),
  ).toHaveAccessibleDescription(
    'A data final deve ser igual ou posterior à inicial.',
  );
  await page.getByLabel('De', { exact: true }).fill('');
  await page.getByLabel('Até (inclusive)').fill('');

  await page.getByLabel('JSON', { exact: true }).check();
  await ask(page);
  await expect(cards(page)).toHaveCount(1);
  await expect(cards(page)).toContainText('Na fila');
  await expect(cards(page)).toContainText('Com arquivados, sem lixeira');

  // One at a time for each holder.
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(
    page.getByText('Você já tem uma exportação em andamento.'),
  ).toBeVisible();
  expect(await listed(request, owner)).toHaveLength(1);

  // The page follows the worker by itself.
  startWorker();
  await expect(cards(page)).toContainText('Pronta para baixar', {
    timeout: 120_000,
  });
  await expect(
    page.getByText('Sua exportação está pronta para baixar.'),
  ).toBeVisible();
  await expect(cards(page)).toContainText('Disponível até');

  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: /^Baixar exportação/u }).click();
  const file = await downloading;
  expect(file.suggestedFilename()).toMatch(
    /^seshat-exportacao-\d{4}-\d{2}-\d{2}\.json$/u,
  );
  const content = await readFile(await file.path(), 'utf8');
  expect(content).toContain('Etiqueta sintética');
  expect(() => JSON.parse(content) as unknown).not.toThrow();
  await expect(
    page.getByText(/^Arquivo entregue ao navegador\./u),
  ).toBeVisible();

  // The signed link stays on the server.
  expect(urls.some((url) => url.endsWith('/download'))).toBe(true);
  expect(urls.filter((url) => /signature|expires=/u.test(url))).toEqual([]);
  expect(new URL(page.url()).search).toBe('');
  const stored = await page.evaluate(() =>
    JSON.stringify([localStorage, sessionStorage]),
  );
  expect(stored).not.toMatch(/signature|expires=/u);

  // Cancelling keeps it; confirming deletes it.
  const erase = page.getByRole('button', { name: /^Excluir exportação/u });
  await erase.click();
  await page.keyboard.press('Escape');
  await expect(erase).toBeFocused();
  expect(await listed(request, owner)).toHaveLength(1);
  await confirmDeletion(page);
  await expect(page.getByText('Exportação excluída.')).toBeFocused();
  await expect(cards(page)).toHaveCount(0);
  expect(await listed(request, owner)).toEqual([]);
});

test('the same request after a deletion creates another export', async ({
  context,
  page,
  request,
}) => {
  const owner = await signedInOwner(context);
  const keys: (string | undefined)[] = [];
  page.on('request', (sent) => {
    if (sent.method() === 'POST' && sent.url().endsWith('/api/exports'))
      keys.push(sent.headers()['idempotency-key']);
  });
  await open(page);

  // The answer is lost after the server created the export: same key.
  await page.route(
    '**/api/exports',
    async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback();
        return;
      }
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(
    page.getByText('o mesmo pedido não será duplicado'),
  ).toBeVisible();
  await ask(page);
  const before = await listed(request, owner);
  expect(before).toHaveLength(1);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);

  await confirmDeletion(page);
  await expect(page.getByText('Exportação excluída.')).toBeFocused();
  await ask(page);
  await expect(cards(page)).toHaveCount(1);
  const again = await listed(request, owner);
  expect(again).toHaveLength(1);
  expect(again[0]?.id).not.toBe(before[0]?.id);
  expect(new Set(keys).size).toBe(2);
});

test('a lost answer and a failed read never hide or duplicate an export', async ({
  context,
  page,
  request,
}) => {
  const owner = await signedInOwner(context);
  await open(page);
  let loseAnswer = true;
  let failReads = false;
  await page.route('**/api/exports', async (route) => {
    if (route.request().method() === 'POST' && loseAnswer) {
      loseAnswer = false;
      await route.fetch();
      await route.abort();
    } else if (route.request().method() === 'GET' && failReads)
      await route.abort();
    else await route.continue();
  });

  // The export of the lost answer is shown without another request.
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(cards(page)).toHaveCount(1);
  const [lost] = await listed(request, owner);
  const deleted = await request.delete(
    `${apiUrl}/api/v1/exports/${lost?.id ?? ''}`,
    { headers: { Cookie: `${cookieName}=${owner.token}` } },
  );
  expect(deleted.status()).toBe(204);

  // Repeating it finds the deleted export: said, and nothing is created.
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(
    page.getByText(/^Seu pedido anterior já tinha sido recebido/u),
  ).toBeFocused();
  await expect(cards(page)).toHaveCount(0);
  expect(await listed(request, owner)).toEqual([]);

  // Accepted, but the list cannot be read: it is read again by itself.
  failReads = true;
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(page.getByText(/^O servidor recebeu o pedido/u)).toBeFocused();
  await expect(page.getByText('Você ainda não tem exportações.')).toHaveCount(
    0,
  );
  await expect(
    page.getByRole('button', { name: 'Atualizar lista' }),
  ).toBeVisible();
  failReads = false;
  await expect(cards(page)).toHaveCount(1, { timeout: 60_000 });
  expect(await listed(request, owner)).toHaveLength(1);
});

test('a file shorter than announced is not saved', async ({
  context,
  page,
}) => {
  await signedInOwner(context);
  const now = Date.now();
  await page.route('**/api/exports', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            completedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 86_400_000).toISOString(),
            failureCode: null,
            format: 'json',
            id: 'c722103a-e28a-482c-b6e9-e3320d8a44e3',
            recordsTotal: 1,
            recordsWritten: 1,
            requestedAt: new Date(now).toISOString(),
            selection: {
              from: null,
              sets: ['tags'],
              states: ['active', 'archived'],
              timeZone: 'America/Sao_Paulo',
              toExclusive: null,
            },
            sizeBytes: 900,
            status: 'done',
          },
        ],
      },
    }),
  );
  await page.route('**/api/exports/*/download', (route) =>
    route.fulfill({
      body: '{"data":',
      contentType: 'application/json',
      headers: {
        'Content-Disposition':
          'attachment; filename="seshat-exportacao-2026-12-24.json"',
      },
    }),
  );
  const saved: string[] = [];
  page.on('download', (file) => saved.push(file.suggestedFilename()));
  await open(page);
  await page.getByRole('button', { name: /^Baixar exportação/u }).click();
  await expect(
    page.getByText(/^O download foi interrompido e nenhum arquivo foi salvo/u),
  ).toBeFocused();
  await page.waitForTimeout(1_000);
  expect(saved).toEqual([]);
});

test('an expired or already deleted export is explained, also on a narrow screen', async ({
  context,
  page,
  request,
}) => {
  await page.setViewportSize({ height: 800, width: 320 });
  const owner = await signedInOwner(context);
  await open(page);
  await ask(page);
  startWorker();
  await expect(cards(page)).toContainText('Pronta para baixar', {
    timeout: 120_000,
  });
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);

  // It expires while the page still shows it as ready.
  const [ready] = await listed(request, owner);
  await database().client.query(
    `UPDATE export_requests SET
       completed_at = completed_at - interval '24 hours',
       expires_at = expires_at - interval '24 hours'
     WHERE id = $1`,
    [ready?.id],
  );
  await page.getByRole('button', { name: /^Baixar exportação/u }).click();
  await expect(
    page.getByText('Este arquivo não está mais disponível'),
  ).toBeFocused();
  await expect(cards(page)).toContainText('Expirada');
  await expect(
    page.getByRole('button', { name: /^Baixar exportação/u }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: /^Pedir de novo/u }),
  ).toBeVisible();

  // Deleted elsewhere before this page asks for the same.
  const deleted = await request.delete(
    `${apiUrl}/api/v1/exports/${ready?.id ?? ''}`,
    { headers: { Cookie: `${cookieName}=${owner.token}` } },
  );
  expect(deleted.status()).toBe(204);
  await confirmDeletion(page);
  await expect(
    page.getByText('Esta exportação já não existia. A lista foi atualizada.'),
  ).toBeFocused();
  await expect(cards(page)).toHaveCount(0);
});

test('limits and failures are explained from simulated answers', async ({
  context,
  page,
}) => {
  await signedInOwner(context);
  let status = 'failed';
  let reads = 0;
  await page.route('**/api/exports', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        json: { code: 'EXPORT_QUEUE_FULL', error: 'rate_limited' },
        status: 429,
      });
      return;
    }
    reads += 1;
    await route.fulfill({
      json: {
        items: [
          {
            completedAt: null,
            expiresAt: null,
            failureCode: status === 'failed' ? 'too_many_records' : null,
            format: 'csv',
            id: randomUUID(),
            recordsTotal: status === 'failed' ? null : 5000,
            recordsWritten: status === 'failed' ? 0 : 1200,
            requestedAt: new Date().toISOString(),
            selection: {
              from: null,
              sets: ['transactions'],
              states: ['active', 'archived'],
              timeZone: 'America/Sao_Paulo',
              toExclusive: null,
            },
            sizeBytes: null,
            status,
          },
        ],
      },
    });
  });
  await open(page);
  await expect(cards(page)).toContainText('passou de 200 mil registros');
  await expect(
    page.getByRole('button', { name: /^Pedir de novo/u }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Pedir exportação' }).click();
  await expect(
    page.getByText('O servidor está com muitas exportações em andamento.'),
  ).toBeVisible();

  // Nothing in progress: the list is not read again by itself.
  const before = reads;
  await page.waitForTimeout(12_000);
  expect(reads).toBe(before);

  status = 'running';
  await page.getByRole('button', { name: 'Atualizar lista' }).click();
  await expect(cards(page)).toContainText('1.200 de 5.000 registros.');
  await expect(page.getByRole('progressbar')).toHaveAttribute('value', '1200');
});

test('a server with exports off offers no action', async ({
  context,
  page,
}) => {
  await signedInOwner(context);
  await startApi(exportsOff);
  await page.goto('/exportacoes');
  await expect(
    page.getByRole('heading', { name: 'Exportação indisponível' }),
  ).toBeVisible();
  await expect(
    page.getByText('A exportação de dados está desligada neste servidor.'),
  ).toBeVisible();
  await expect(page.getByRole('main').getByRole('button')).toHaveCount(0);
});
