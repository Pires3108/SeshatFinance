import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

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

import { ownerToday } from './support/owner-time-zone';
import { acquireSharedApiPort, stopSharedApi } from './support/shared-api-port';

// US-087 (ADR-054, ADR-068). The records are created by the real API, and the
// notices by the trigger check and the job queue of the worker.

/** The dev server compiles a page and its routes on their first use. */
const expect = baseExpect.configure({ timeout: 20_000 });

test.use({ locale: 'pt-BR' });
test.describe.configure({ timeout: 240_000 });

const apiUrl = 'http://localhost:3101';
const cookieName = '__Host-seshat_session';
const brl = { currencyCode: 'BRL', currencyMinorUnitScale: 2 };
const DAY_MS = 86_400_000;

type Owner = Readonly<{ id: string; token: string }>;
type Item = Readonly<{ referenceDate: string; trigger: string }>;

let container: StartedPostgreSqlContainer | undefined;
let api: ChildProcess | undefined;
let releaseApiPort: (() => Promise<void>) | undefined;
let sql: Client | undefined;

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
  try {
    await sql?.end();
  } finally {
    await stopSharedApi(api, container, releaseApiPort);
  }
});

/** Registered after the launch, so what holds for them notifies. */
async function createOwner(): Promise<Owner> {
  if (sql === undefined) throw new Error('The database is not ready.');
  const id = randomUUID();
  await sql.query(
    'INSERT INTO user_profiles (id, updated_at) VALUES ($1, now())',
    [id],
  );
  return createSession(id);
}

/** Stands for a login, which needs the identity provider. */
async function createSession(id: string): Promise<Owner> {
  if (sql === undefined) throw new Error('The database is not ready.');
  const token = randomBytes(32).toString('base64url');
  await sql.query(
    'INSERT INTO user_sessions (id, user_id, token_hash, created_at, last_seen_at) VALUES ($1, $2, $3, now(), now())',
    [randomUUID(), id, createHash('sha256').update(token).digest('hex')],
  );
  return { id, token };
}

async function signIn(context: BrowserContext, owner: Owner): Promise<void> {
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
}

function headersOf(owner: Owner): Record<string, string> {
  return {
    Cookie: `${cookieName}=${owner.token}`,
    'Idempotency-Key': randomUUID(),
  };
}

async function read<Body>(
  request: APIRequestContext,
  owner: Owner,
  path: string,
): Promise<Body> {
  const response = await request.get(`${apiUrl}/api/v1${path}`, {
    headers: headersOf(owner),
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as Body;
}

async function create<Body = { id: string }>(
  request: APIRequestContext,
  owner: Owner,
  path: string,
  data: object,
): Promise<Body> {
  const response = await request.post(`${apiUrl}/api/v1${path}`, {
    data: { ...brl, ...data },
    headers: headersOf(owner),
  });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as Body;
}

async function createAccount(
  request: APIRequestContext,
  owner: Owner,
  initialBalance: string,
): Promise<string> {
  const { id } = await create(request, owner, '/accounts', {
    color: null,
    description: null,
    icon: null,
    initialBalance,
    institution: null,
    name: 'Conta sintética',
    typeKey: 'checking-account',
  });
  return id;
}

async function createGoal(
  request: APIRequestContext,
  owner: Owner,
  deadline: string,
): Promise<void> {
  await create(request, owner, '/goals', {
    deadline,
    links: [],
    mode: 'free',
    name: 'Meta sintética',
    target: '500.00',
  });
}

/** What the center holds, as `trigger date`, in a stable order. */
async function noticesOf(
  request: APIRequestContext,
  owner: Owner,
): Promise<readonly string[]> {
  const { items } = await read<{ items: readonly Item[] }>(
    request,
    owner,
    '/notifications',
  );
  return items.map((item) => `${item.trigger} ${item.referenceDate}`).sort();
}

/**
 * Checks the triggers of every user at one instant and runs the waiting jobs,
 * in a process of its own, with the code of the worker. `tsx` compiles that
 * code, because the e2e build has no `apps/worker/dist`.
 */
async function runWorker(at: Date): Promise<void> {
  if (container === undefined) throw new Error('The database is not ready.');
  const script = `
    import { randomUUID } from 'node:crypto';
    import {
      DeliverPendingNotificationUseCase,
      notificationDeliveryJob,
    } from '@seshat/application';
    import {
      createPrismaClient,
      PrismaJobQueue,
      PrismaNotificationRepository,
    } from '@seshat/database';
    import { WorkerJobRunner } from './src/job-runner.ts';
    import { JobHandlerRegistry } from './src/jobs/job-handler-registry.ts';
    import { JobWorker } from './src/jobs/job-worker.ts';
    import { deliverNotificationHandler } from './src/notifications/deliver-notification-handler.ts';
    import {
      checkNotificationTriggers,
      createNotificationTriggers,
    } from './src/notifications/notification-triggers.ts';
    const client = createPrismaClient(process.env.DATABASE_URL);
    const clock = { now: () => new Date(process.env.CHECK_AT) };
    const ids = { generate: () => randomUUID() };
    const problems = [];
    await checkNotificationTriggers(
      createNotificationTriggers(client, clock, ids),
      ({ failures }) => {
        if (Object.keys(failures).length > 0) problems.push(failures);
      },
    );
    const worker = new JobWorker(
      new PrismaJobQueue(client, clock),
      new JobHandlerRegistry().register(
        notificationDeliveryJob,
        deliverNotificationHandler(
          new DeliverPendingNotificationUseCase(
            new PrismaNotificationRepository(client), clock, ids,
          ),
        ),
      ),
      clock,
      ids,
      new WorkerJobRunner(() => undefined),
      (event) => problems.push(event),
      () => process.exit(1),
    );
    while (await worker.runOnce());
    await client.$disconnect();
    process.stdout.write(JSON.stringify(problems));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    {
      cwd: resolve(process.cwd(), '../worker'),
      env: {
        ...process.env,
        CHECK_AT: at.toISOString(),
        DATABASE_URL: container.getConnectionUri(),
      },
      windowsHide: true,
    },
  );
  expect(stdout).toBe('[]');
}

function br(date: string): string {
  return date.split('-').reverse().join('/');
}

function cards(page: Page): Locator {
  return page
    .getByRole('region', { name: 'Suas notificações' })
    .getByRole('listitem');
}

async function openNotice(page: Page, text: string): Promise<void> {
  await page.goto('/notificacoes');
  await page.getByRole('button', { name: `Abrir registro: ${text}` }).click();
}

test('an unconfirmed obligation gives one notice per threshold and stays pending', async ({
  context,
  page,
  request,
}) => {
  const owner = await createOwner();
  // Registered before an exact due instant that arrives during the test.
  const dueAt = new Date(Date.now() + 15_000);
  const dueOn = ownerToday(dueAt);
  await create(request, owner, '/forecast-events', {
    amount: '80.00',
    description: 'Obrigação sintética',
    dueAt: dueAt.toISOString(),
    dueOn,
    kind: 'expense',
    mandatory: true,
  });
  const soon = `obligation_due_soon ${dueOn}`;
  const overdue = `obligation_overdue ${dueOn}`;
  await runWorker(new Date(dueAt.getTime() - 1));
  expect(await noticesOf(request, owner)).toEqual([soon]);

  await expect
    .poll(() => Date.now(), { timeout: 30_000 })
    .toBeGreaterThan(dueAt.getTime());
  // Two workers at once, and then a retry on the next day.
  await Promise.all([runWorker(new Date()), runWorker(new Date())]);
  expect(await noticesOf(request, owner)).toEqual([soon, overdue]);
  await runWorker(new Date(Date.now() + DAY_MS));
  expect(await noticesOf(request, owner)).toEqual([soon, overdue]);

  await signIn(context, owner);
  await page.goto('/notificacoes');
  await expect(cards(page)).toHaveCount(2);
  await openNotice(page, `Uma obrigação venceu em ${br(dueOn)}.`);
  await page.waitForURL('**/previsoes/eventos');
  await expect(
    page.getByRole('listitem').filter({ hasText: 'Obrigação sintética' }),
  ).toContainText('Vencida — continua pendente até você resolver');

  // INV-024, and the pending list of US-063 (SESHAT-79).
  await page.goto('/previsoes');
  const pending = page
    .getByRole('region', {
      name: 'Tabela: Ocorrências vencidas que esperam uma decisão sua',
    })
    .getByRole('row')
    .filter({ hasText: 'Evento: Obrigação sintética' });
  await expect(pending).toHaveCount(1);
  await expect(pending.getByText('Vencida')).toBeVisible();
  await expect(pending).toContainText(
    'obrigatória, continua pendente até você resolver',
  );
});

test('a settled invoice gives no debt notice when its due date arrives', async ({
  context,
  page,
  request,
}) => {
  const owner = await createOwner();
  const accountId = await createAccount(request, owner, '1000.00');
  type Invoice = Readonly<{ closesOn: string; dueOn: string }>;
  const createPaidInvoice = async (
    name: string,
    paid: string,
  ): Promise<Invoice> => {
    const card = await create(request, owner, '/credit-cards', {
      brand: 'Elo',
      closingDay: 28,
      dueDay: 7,
      limit: '1000.00',
      name,
      paymentAccountId: accountId,
    });
    const { cycleClosesOn } = await create<{ cycleClosesOn: string }>(
      request,
      owner,
      `/credit-cards/${card.id}/purchases`,
      {
        amount: '100.00',
        description: 'Compra sintética',
        occurredAt: new Date().toISOString(),
      },
    );
    const path = `/credit-cards/${card.id}/invoices/${cycleClosesOn}`;
    await create(request, owner, `${path}/settlements`, {
      accountId,
      amount: paid,
      paidAt: new Date().toISOString(),
    });
    return read<Invoice>(request, owner, path);
  };
  const settled = await createPaidInvoice('Cartão quitado', '100.00');
  const partial = await createPaidInvoice('Cartão parcial', '40.00');

  // The day the window of 3 days opens, and the due date itself.
  for (const { dueOn } of [settled, partial]) {
    const due = new Date(`${dueOn}T15:00:00Z`);
    await runWorker(new Date(due.getTime() - 3 * DAY_MS));
    await runWorker(due);
  }
  // Only the debt that remains notifies (INV-018), and once.
  expect(await noticesOf(request, owner)).toEqual([
    `invoice_due_soon ${partial.dueOn}`,
  ]);

  await signIn(context, owner);
  await page.goto('/notificacoes');
  await expect(cards(page)).toHaveCount(1);
  await openNotice(page, `Uma fatura de cartão vence em ${br(partial.dueOn)}.`);
  await page.waitForURL('**/cartoes');
  const invoiceOf = (card: string, { closesOn }: Invoice): Locator =>
    page
      .getByRole('region', { name: `Faturas do ${card}` })
      .getByRole('listitem')
      .filter({ hasText: `Fatura de ${br(closesOn)}` });
  await expect(
    invoiceOf('Cartão quitado', settled).locator('.invoice-state'),
  ).toHaveText('Quitada');
  await expect(invoiceOf('Cartão parcial', partial)).toContainText(
    'Restante: 60,00 BRL',
  );
});

test('goal notices switched off give none when a deadline is near', async ({
  context,
  page,
  request,
}) => {
  const owner = await createOwner();
  await signIn(context, owner);
  await page.goto('/preferencias');
  const preferences = page.getByRole('region', {
    exact: true,
    name: 'Notificações',
  });
  const goals = preferences.getByRole('checkbox', { name: 'Meta' });
  await expect(goals).toBeChecked();
  await goals.uncheck();
  await preferences
    .getByRole('button', { name: 'Salvar notificações' })
    .click();
  await expect(
    preferences
      .getByRole('status')
      .filter({ hasText: 'Preferências de notificações salvas.' }),
  ).toBeFocused();

  const now = new Date();
  const today = ownerToday(now);
  const deadline = ownerToday(new Date(now.getTime() + 2 * DAY_MS));
  // The same goal of someone with the type on shows that it was due a notice.
  const other = await createOwner();
  await createGoal(request, owner, deadline);
  await createGoal(request, other, deadline);
  await createAccount(request, owner, '-10.00');
  await runWorker(now);
  await runWorker(now);
  expect(await noticesOf(request, other)).toEqual([
    `goal_deadline_soon ${deadline}`,
  ]);
  // The types that are still on keep notifying.
  expect(await noticesOf(request, owner)).toEqual([
    `balance_negative ${today}`,
  ]);

  await page.goto('/notificacoes');
  await expect(cards(page)).toHaveCount(1);
  await expect(cards(page)).toContainText('Saldo negativo');
});

test('a balance that turns negative notifies its owner once and stays as it was', async ({
  browser,
  context,
  page,
  request,
}) => {
  const owner = await createOwner();
  const other = await createOwner();
  const accountId = await createAccount(request, owner, '50.00');
  await runWorker(new Date());
  expect(await noticesOf(request, owner)).toEqual([]);

  await create(request, owner, `/accounts/${accountId}/transactions`, {
    amount: '80.00',
    categoryId: null,
    description: 'Despesa sintética',
    kind: 'expense',
    observations: null,
    occurredAt: new Date().toISOString(),
  });
  const facts = (): Promise<readonly unknown[]> =>
    Promise.all(
      ['', '/balance', '/transactions'].map((path) =>
        read(request, owner, `/accounts/${accountId}${path}`),
      ),
    );
  const before = await facts();
  expect(before[1]).toMatchObject({ amount: '-30.00' });
  const now = new Date();
  const notice = `balance_negative ${ownerToday(now)}`;
  await runWorker(now);
  // The episode goes on: neither a retry nor another day repeats the notice.
  await runWorker(now);
  await runWorker(new Date(now.getTime() + DAY_MS));
  expect(await noticesOf(request, owner)).toEqual([notice]);
  expect(await noticesOf(request, other)).toEqual([]);
  expect(await facts()).toEqual(before);

  await signIn(context, owner);
  await page.goto('/notificacoes');
  await expect(cards(page)).toHaveCount(1);
  // The notice has neither the amount nor the name of the account (ADR-054).
  await expect(cards(page)).not.toContainText('30,00');
  await expect(cards(page)).not.toContainText('Conta sintética');
  await openNotice(
    page,
    `O saldo de uma conta ficou negativo em ${br(ownerToday(now))}.`,
  );
  await page.waitForURL(`**/contas/${accountId}`);
  await expect(page.getByText('-30,00 BRL').first()).toBeVisible();

  // Another user of the same database sees none of it (INV-036).
  const otherContext = await browser.newContext();
  try {
    await signIn(otherContext, other);
    const otherPage = await otherContext.newPage();
    await otherPage.goto('/notificacoes');
    await expect(
      otherPage.getByRole('region', { name: 'Suas notificações' }),
    ).toContainText('Você não tem notificações.');
    await expect(cards(otherPage)).toHaveCount(0);
  } finally {
    await otherContext.close();
  }
});

test('closing all sessions gives one security notice at the next sign-in', async ({
  browser,
  context,
  page,
  request,
}) => {
  const owner = await createOwner();
  const elsewhere = await createSession(owner.id);
  await signIn(context, owner);
  const otherContext = await browser.newContext();
  let closedFrom: string;
  let closedUntil: string;
  try {
    await signIn(otherContext, elsewhere);
    const otherPage = await otherContext.newPage();
    const otherCenter = otherPage.getByRole('region', {
      name: 'Suas notificações',
    });
    await otherPage.goto('/notificacoes');
    await expect(otherCenter).toContainText('Você não tem notificações.');

    await page.goto('/seguranca');
    const sessions = page.getByRole('region', { name: 'Sessões ativas' });
    await expect(sessions.getByRole('listitem')).toHaveCount(2);
    await sessions
      .getByRole('button', { name: 'Encerrar todas as sessões' })
      .click();
    closedFrom = ownerToday();
    await sessions.getByRole('button', { name: 'Sim, encerrar todas' }).click();
    await page.waitForURL('**/entrar');
    closedUntil = ownerToday();

    // The other browser lost its access too.
    await otherPage.reload();
    await expect(otherCenter.getByRole('alert')).toContainText(
      'Sua sessão terminou ou foi encerrada.',
    );
  } finally {
    await otherContext.close();
  }

  const again = await createSession(owner.id);
  expect(await noticesOf(request, again)).toEqual([]);
  await runWorker(new Date());
  await runWorker(new Date());
  const notices = await noticesOf(request, again);
  // The day may turn while the sessions are being closed.
  const date = notices[0]?.split(' ')[1] ?? '';
  expect([closedFrom, closedUntil]).toContain(date);
  expect(notices).toEqual([`all_sessions_revoked ${date}`]);

  await signIn(context, again);
  await page.goto('/notificacoes');
  const text = `Todas as sessões da sua conta foram encerradas em ${br(date)}.`;
  await expect(cards(page)).toHaveCount(1);
  await expect(cards(page).getByRole('heading')).toHaveText(`${text} Não lida`);
  await expect(cards(page)).toContainText('Segurança · Recebida em');
  await openNotice(page, text);
  await page.waitForURL('**/seguranca');
  // Only the new session is open.
  await expect(
    page.getByRole('region', { name: 'Sessões ativas' }).getByRole('listitem'),
  ).toHaveCount(1);
});
