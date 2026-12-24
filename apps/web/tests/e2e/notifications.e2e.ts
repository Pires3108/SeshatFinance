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

// US-086 (ADR-054, ADR-067). The Gherkin journeys run against the real API and
// PostgreSQL; error, pagination and expired-session states use route fixtures.

/** The dev server compiles a page and its routes on their first use. */
const expect = baseExpect.configure({ timeout: 20_000 });

test.use({ locale: 'pt-BR' });

function panel(page: Page): Locator {
  return page.getByRole('region', { name: 'Suas notificações' });
}

function cards(page: Page): Locator {
  return panel(page).getByRole('listitem');
}

function openButton(scope: Locator): Locator {
  return scope.getByRole('button', { name: /^Abrir registro: /u });
}

function readButton(scope: Locator): Locator {
  return scope.getByRole('button', { name: /^Marcar como lida: /u });
}

function notice(
  scope: Locator,
  role: 'alert' | 'status',
  text: string,
): Locator {
  return scope.getByRole(role).filter({ hasText: text });
}

function preferencesPanel(page: Page): Locator {
  return page.getByRole('region', { name: 'Notificações', exact: true });
}

async function savePreferences(page: Page): Promise<void> {
  await preferencesPanel(page)
    .getByRole('button', { name: 'Salvar notificações' })
    .click();
}

async function expectNoHorizontalScroll(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
}

test.describe('against the real API and PostgreSQL', () => {
  test.describe.configure({ timeout: 180_000 });

  const apiUrl = 'http://localhost:3101';
  const cookieName = '__Host-seshat_session';
  let container: StartedPostgreSqlContainer | undefined;
  let api: ChildProcess | undefined;
  let releaseApiPort: (() => Promise<void>) | undefined;
  let sql: Client | undefined;

  type Owner = Readonly<{ id: string; token: string }>;
  type Trigger = Readonly<{
    trigger: 'balance_negative' | 'goal_deadline_soon';
    source: Readonly<
      { kind: 'account'; accountId: string } | { kind: 'goal'; goalId: string }
    >;
    referenceDate: string;
  }>;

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

  /** A new holder with a session, so no test depends on another. */
  async function createOwner(): Promise<Owner> {
    if (sql === undefined) throw new Error('The database is not ready.');
    const owner = {
      id: randomUUID(),
      token: randomBytes(32).toString('base64url'),
    };
    await sql.query(
      'INSERT INTO user_profiles (id, updated_at) VALUES ($1, now())',
      [owner.id],
    );
    await sql.query(
      'INSERT INTO user_sessions (id, user_id, token_hash, created_at, last_seen_at) VALUES ($1, $2, $3, now(), now())',
      [
        randomUUID(),
        owner.id,
        createHash('sha256').update(owner.token).digest('hex'),
      ],
    );
    return owner;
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

  async function createAccount(
    request: APIRequestContext,
    owner: Owner,
    name: string,
  ): Promise<string> {
    const response = await request.post(`${apiUrl}/api/v1/accounts`, {
      headers: headersOf(owner),
      data: {
        name,
        typeKey: 'checking-account',
        initialBalance: '1234.50',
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

  async function createGoal(
    request: APIRequestContext,
    owner: Owner,
  ): Promise<string> {
    const response = await request.post(`${apiUrl}/api/v1/goals`, {
      headers: headersOf(owner),
      data: {
        name: 'Meta sintética',
        mode: 'free',
        links: [],
        target: '500.00',
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        deadline: ownerToday(),
      },
    });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  /**
   * Nothing decides triggers yet (US-087). A separate process records and
   * delivers one with the use cases the worker runs, which the web app may
   * not import. Returns the state of the mark.
   */
  async function trigger(owner: Owner, event: Trigger): Promise<string> {
    if (container === undefined) throw new Error('The database is not ready.');
    const script = `
      import { randomUUID } from 'node:crypto';
      import {
        DeliverPendingNotificationUseCase,
        JobFactory,
        RecordNotificationTriggerUseCase,
      } from '@seshat/application';
      import {
        createPrismaClient,
        PrismaNotificationRepository,
      } from '@seshat/database';
      import { CivilDate } from '@seshat/domain';
      const event = JSON.parse(process.env.TRIGGER);
      const client = createPrismaClient(process.env.DATABASE_URL);
      const marks = new PrismaNotificationRepository(client);
      const clock = { now: () => new Date() };
      const ids = { generate: () => randomUUID() };
      const mark = await new RecordNotificationTriggerUseCase(
        marks, new JobFactory(clock, ids), clock, ids,
      ).execute({
        ...event,
        referenceDate: CivilDate.parse(event.referenceDate),
      });
      await new DeliverPendingNotificationUseCase(marks, clock, ids)
        .execute(mark.markId);
      await client.$disconnect();
      process.stdout.write(mark.state);
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '--eval', script],
      {
        cwd: resolve(process.cwd(), '../api'),
        env: {
          ...process.env,
          DATABASE_URL: container.getConnectionUri(),
          TRIGGER: JSON.stringify({ ...event, ownerId: owner.id }),
        },
        windowsHide: true,
      },
    );
    return stdout;
  }

  function negativeBalance(accountId: string): Trigger {
    return {
      trigger: 'balance_negative',
      source: { accountId, kind: 'account' },
      referenceDate: ownerToday(),
    };
  }

  test('opens the own notification on its record and marks it as read', async ({
    browser,
    context,
    page,
    request,
  }) => {
    const owner = await createOwner();
    const accountId = await createAccount(request, owner, 'Conta sintética');
    expect(await trigger(owner, negativeBalance(accountId))).toBe('pending');
    await signIn(context, owner);

    await page.goto('/visao-geral');
    await page
      .getByRole('banner')
      .getByRole('link', { name: 'Notificações, 1 não lida', exact: true })
      .click();
    await page.waitForURL('**/notificacoes');
    await expect(cards(page)).toHaveCount(1);
    // The notice names neither the account nor an amount (ADR-054).
    await expect(panel(page)).toContainText(
      'O saldo de uma conta ficou negativo em',
    );
    await expect(panel(page)).not.toContainText('Conta sintética');
    await expect(panel(page)).not.toContainText('1.234,50');

    await openButton(cards(page)).click();
    await page.waitForURL(`**/contas/${accountId}`);
    await expect(
      page.getByRole('heading', { name: 'Conta sintética' }),
    ).toBeVisible();
    await expect(page.getByText('1.234,50 BRL')).toBeVisible();

    // Opening did not mark it as read.
    await page.goto('/notificacoes');
    await expect(panel(page)).toContainText('1 notificação não lida.');
    await readButton(cards(page)).click();
    await expect(panel(page)).toContainText('Nenhuma notificação não lida.');
    await page.reload();
    await expect(cards(page).getByRole('heading')).toHaveText(/ Lida$/u);
    await expect(readButton(cards(page))).toHaveCount(0);

    const balance = await request.get(
      `${apiUrl}/api/v1/accounts/${accountId}/balance`,
      { headers: headersOf(owner) },
    );
    expect(await balance.json()).toMatchObject({ amount: '1234.50' });

    // Another user of the same database sees none of it.
    const otherContext = await browser.newContext();
    try {
      await signIn(otherContext, await createOwner());
      const otherPage = await otherContext.newPage();
      await otherPage.goto('/notificacoes');
      await expect(panel(otherPage)).toContainText(
        'Você não tem notificações.',
      );
      await expect(cards(otherPage)).toHaveCount(0);
    } finally {
      await otherContext.close();
    }
  });

  test('refuses a record whose access ended after the notification', async ({
    context,
    page,
    request,
  }) => {
    const owner = await createOwner();
    const accountId = await createAccount(request, owner, 'Conta sigilosa');
    await trigger(owner, negativeBalance(accountId));
    await signIn(context, owner);
    await page.goto('/notificacoes');
    await expect(cards(page)).toHaveCount(1);

    // The page is already open when the record leaves the user's reach.
    const trashed = await request.patch(
      `${apiUrl}/api/v1/accounts/${accountId}/lifecycle`,
      { headers: headersOf(owner), data: { action: 'move-to-trash' } },
    );
    expect(trashed.status()).toBe(200);
    const answered = page.waitForResponse(/\/api\/notifications\/.+\/target$/u);
    await openButton(cards(page)).click();
    expect(await (await answered).json()).toEqual({ status: 'unavailable' });
    await expect(
      notice(
        cards(page),
        'status',
        'Registro indisponível. Não é possível abri-lo agora.',
      ),
    ).toBeFocused();
    await expect(page).toHaveURL(/\/notificacoes$/u);
    await expect(page.locator('body')).not.toContainText('Conta sigilosa');
    await expect(page.locator('body')).not.toContainText('1.234,50');

    // The same answer for a record that belongs to someone else.
    const other = await createOwner();
    const foreignId = await createAccount(request, other, 'Conta alheia');
    await trigger(owner, negativeBalance(foreignId));
    await page.reload();
    await expect(cards(page)).toHaveCount(2);
    const newest = cards(page).first();
    await openButton(newest).click();
    await expect(
      notice(newest, 'status', 'Registro indisponível.'),
    ).toBeFocused();
    await expect(page.locator('body')).not.toContainText('Conta alheia');
  });

  test('a type switched off creates no notification, even after switching it on', async ({
    context,
    page,
    request,
  }) => {
    const owner = await createOwner();
    const goalId = await createGoal(request, owner);
    const accountId = await createAccount(request, owner, 'Conta sintética');
    const deadline: Trigger = {
      trigger: 'goal_deadline_soon',
      source: { goalId, kind: 'goal' },
      referenceDate: ownerToday(),
    };
    await signIn(context, owner);

    await page.goto('/preferencias');
    const saved = notice(
      preferencesPanel(page),
      'status',
      'Preferências de notificações salvas.',
    );
    const goals = preferencesPanel(page).getByRole('checkbox', {
      name: 'Meta',
    });
    await expect(goals).toBeChecked();
    await goals.uncheck();
    await savePreferences(page);
    await expect(saved).toBeFocused();

    expect(await trigger(owner, deadline)).toBe('suppressed');
    // A type still on keeps notifying, which also proves the list is current.
    expect(await trigger(owner, negativeBalance(accountId))).toBe('pending');
    await page.goto('/notificacoes');
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page)).toContainText('Saldo negativo');

    await page.goto('/preferencias');
    await expect(goals).not.toBeChecked();
    await goals.check();
    await savePreferences(page);
    await expect(saved).toBeFocused();
    expect(await trigger(owner, deadline)).toBe('suppressed');
    await page.goto('/notificacoes');
    await expect(cards(page)).toHaveCount(1);

    // Only the next event of the type notifies.
    const tomorrow = ownerToday(new Date(Date.now() + 24 * 60 * 60 * 1000));
    expect(await trigger(owner, { ...deadline, referenceDate: tomorrow })).toBe(
      'pending',
    );
    await page.reload();
    await expect(cards(page)).toHaveCount(2);
    await expect(cards(page).first()).toContainText(
      'O prazo de uma meta termina em',
    );
  });
});

test.describe('with route fixtures', () => {
  interface Item {
    id: string;
    type: string;
    trigger: string;
    referenceDate: string;
    createdAt: string;
    readAt: string | null;
  }

  interface Server {
    items: Item[];
    /** Served after the first page of the whole list. */
    older: Item[];
    listStatus: number;
    actionStatus: number;
    reads: string[];
  }

  function item(position: number, trigger: string, type: string): Item {
    return {
      id: `0000000${String(position)}-0000-4000-8000-000000000000`,
      type,
      trigger,
      referenceDate: '2026-12-22',
      createdAt: '2026-12-22T12:00:00.000Z',
      readAt: null,
    };
  }

  async function mockServer(page: Page): Promise<Server> {
    const server: Server = {
      items: [
        item(1, 'obligation_overdue', 'obligation'),
        item(2, 'balance_negative', 'negative_balance'),
      ],
      older: [],
      listStatus: 200,
      actionStatus: 200,
      reads: [],
    };
    await page.route(/\/api\/notifications(?:[/?]|$)/u, async (route) => {
      const url = new URL(route.request().url());
      const [, id, action] =
        /\/notifications\/([\w-]+)\/(read|target)$/u.exec(url.pathname) ?? [];
      if (action !== undefined) {
        const found = server.items.find((entry) => entry.id === id);
        if (action === 'read') server.reads.push(id ?? '');
        if (server.actionStatus !== 200 || found === undefined) {
          await route.fulfill({
            status: found === undefined ? 404 : server.actionStatus,
            json: { error: 'refused' },
          });
          return;
        }
        if (action === 'read') found.readAt = '2026-12-22T13:00:00.000Z';
        await route.fulfill({
          json: action === 'read' ? found : { status: 'unavailable' },
        });
        return;
      }
      if (server.listStatus !== 200) {
        await route.fulfill({
          status: server.listStatus,
          json: { error: 'refused' },
        });
        return;
      }
      const unread = server.items.filter((entry) => entry.readAt === null);
      if (url.pathname.endsWith('/unread-count')) {
        await route.fulfill({ json: { unread: unread.length } });
        return;
      }
      const onlyUnread = url.searchParams.get('unread') === 'true';
      if (url.searchParams.has('cursor')) {
        await route.fulfill({
          json: { items: server.older, nextCursor: null },
        });
        return;
      }
      await route.fulfill({
        json: {
          items: onlyUnread ? unread : server.items,
          nextCursor: !onlyUnread && server.older.length > 0 ? 'a~b' : null,
        },
      });
    });
    return server;
  }

  async function openCenter(page: Page, count = 2): Promise<void> {
    await page.goto('/notificacoes');
    await expect(cards(page)).toHaveCount(count);
  }

  test('works with the keyboard alone and keeps the focus on the item', async ({
    page,
  }) => {
    const server = await mockServer(page);
    await openCenter(page);
    const first = cards(page).first();

    await page.keyboard.press('Tab');
    await expect(
      page.getByRole('link', { name: 'Pular para o conteúdo' }),
    ).toBeFocused();
    await page.keyboard.press('Enter');
    for (const control of [
      page.getByRole('main').getByRole('link', { name: 'Preferências' }),
      panel(page).getByRole('button', { name: 'Todas' }),
      panel(page).getByRole('button', { name: 'Não lidas', exact: true }),
      openButton(first),
    ]) {
      await page.keyboard.press('Tab');
      await expect(control).toBeFocused();
    }
    // Two buttons with the same text are told apart by their names.
    await expect(openButton(first)).toHaveAccessibleName(
      'Abrir registro: Uma obrigação venceu em 22/12/2026.',
    );
    await expect(openButton(cards(page).nth(1))).toHaveAccessibleName(
      'Abrir registro: O saldo de uma conta ficou negativo em 22/12/2026.',
    );
    await page.keyboard.press('Enter');
    await expect(
      notice(first, 'status', 'Registro indisponível.'),
    ).toBeFocused();

    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(readButton(first)).toBeFocused();
    await page.keyboard.press('Space');
    // The button is gone, so the focus goes to the item it was about.
    await expect(first.getByRole('heading')).toBeFocused();
    await expect(first.getByRole('heading')).toHaveText(
      'Uma obrigação venceu em 22/12/2026. Lida',
    );
    await expect(panel(page)).toContainText('1 notificação não lida.');
    expect(server.reads).toEqual([server.items[0]?.id]);
  });

  test('fits 320 px and filters the unread ones', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    const server = await mockServer(page);
    // A code this page does not know still has a neutral text.
    server.items.push(item(3, 'mystery', 'security'));
    await openCenter(page, 3);
    await expect(cards(page).nth(2)).toContainText(
      'Há uma notificação sobre um dos seus registros, com data de 22/12/2026.',
    );
    await expectNoHorizontalScroll(page);

    await readButton(cards(page).first()).click();
    await expect(panel(page)).toContainText('2 notificações não lidas.');
    const unread = panel(page).getByRole('button', {
      name: 'Não lidas',
      exact: true,
    });
    await unread.click();
    await expect(unread).toHaveAttribute('aria-pressed', 'true');
    await expect(cards(page)).toHaveCount(2);

    server.items = [];
    await panel(page).getByRole('button', { name: 'Todas' }).click();
    await expect(
      notice(panel(page), 'status', 'Você não tem notificações.'),
    ).toBeVisible();
    await expectNoHorizontalScroll(page);
  });

  test('a password change says what to do and opens the security page', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    const server = await mockServer(page);
    server.items = [
      item(1, 'password_changed', 'security'),
      item(2, 'mystery', 'security'),
    ];
    await page.route(/\/api\/notifications\/[\w-]+\/target$/u, (route) =>
      route.fulfill({
        json: { status: 'available', target: { kind: 'security' } },
      }),
    );
    await openCenter(page);
    const changed = cards(page).first();
    await expect(changed.getByRole('heading')).toHaveText(
      'A senha da sua conta foi alterada em 22/12/2026. Não lida',
    );
    await expect(changed).toContainText('Segurança · Recebida em');
    await expect(
      changed.getByRole('link', { name: 'Redefina sua senha' }),
    ).toHaveAttribute('href', '/recuperar-senha');
    // A code this page does not know gets no advice.
    await expect(cards(page).nth(1).getByRole('link')).toHaveCount(0);
    await expectNoHorizontalScroll(page);

    await openButton(changed).click();
    await page.waitForURL('**/seguranca');
  });

  test('loads older notifications and moves the focus to the first of them', async ({
    page,
  }) => {
    const server = await mockServer(page);
    server.older = [item(4, 'goal_deadline_soon', 'goal')];
    await openCenter(page);
    const more = panel(page).getByRole('button', { name: 'Carregar mais' });

    server.listStatus = 503;
    await more.click();
    await expect(
      notice(
        panel(page),
        'alert',
        'Não foi possível carregar mais notificações.',
      ),
    ).toBeFocused();
    await expect(cards(page)).toHaveCount(2);

    server.listStatus = 200;
    await more.click();
    await expect(cards(page)).toHaveCount(3);
    await expect(cards(page).nth(2).getByRole('heading')).toBeFocused();
    await expect(more).toHaveCount(0);
  });

  test('a failed load and a failed reading can be tried again', async ({
    page,
  }) => {
    const server = await mockServer(page);
    server.listStatus = 503;
    await page.goto('/notificacoes');
    await expect(
      notice(
        panel(page),
        'alert',
        'Não foi possível carregar suas notificações.',
      ),
    ).toBeVisible();
    server.listStatus = 200;
    await panel(page).getByRole('button', { name: 'Tentar novamente' }).click();
    await expect(cards(page)).toHaveCount(2);

    const first = cards(page).first();
    server.actionStatus = 503;
    await readButton(first).click();
    const failure = notice(
      first,
      'alert',
      'Não foi possível marcar como lida. Tente novamente.',
    );
    await expect(failure).toBeFocused();
    await expect(first.getByRole('heading')).toHaveText(/ Não lida$/u);

    server.actionStatus = 200;
    await readButton(first).click();
    await expect(first.getByRole('heading')).toHaveText(/ Lida$/u);
    await expect(failure).toHaveCount(0);
  });

  test('a late first count does not replace the newer one', async ({
    page,
  }) => {
    await mockServer(page);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    let counted = false;
    await page.route('**/api/notifications/unread-count', async (route) => {
      requests += 1;
      // The dev server mounts twice: every count before the reading is old.
      const old = !counted;
      if (old) await held;
      await route
        .fulfill({ json: { unread: old ? 2 : 1 } })
        .catch(() => undefined);
    });
    await openCenter(page);
    await expect.poll(() => requests).toBeGreaterThan(0);
    counted = true;
    await readButton(cards(page).first()).click();
    await expect(panel(page)).toContainText('1 notificação não lida.');

    const late = page.waitForResponse('**/api/notifications/unread-count');
    release();
    await late;
    // Gives a wrong update the time to appear.
    await page.waitForTimeout(500);
    await expect(panel(page)).toContainText('1 notificação não lida.');
  });

  test('removes a notification that no longer exists', async ({ page }) => {
    const server = await mockServer(page);
    await openCenter(page);
    server.items = server.items.slice(1);
    await openButton(cards(page).first()).click();
    await expect(
      notice(
        panel(page),
        'status',
        'Essa notificação não está mais disponível.',
      ),
    ).toBeFocused();
    await expect(cards(page)).toHaveCount(1);
  });

  test('an ended session hides the notifications and links to the login', async ({
    page,
  }) => {
    const server = await mockServer(page);
    await openCenter(page);
    const expired = notice(
      panel(page),
      'alert',
      'Sua sessão terminou ou foi encerrada.',
    );

    server.actionStatus = 401;
    await openButton(cards(page).first()).click();
    await expect(expired).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Suas notificações' }),
    ).toBeFocused();
    await expect(cards(page)).toHaveCount(0);

    server.listStatus = 401;
    await page.reload();
    await expect(expired).toBeVisible();
    await expect(cards(page)).toHaveCount(0);
    await expect(expired.getByRole('link')).toHaveAttribute('href', '/entrar');
  });

  test('shows the unread count in the header of the main pages', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 320, height: 800 });
    let unread: number | null = 0;
    await page.route('**/api/notifications/unread-count', async (route) => {
      await route.fulfill(
        unread === null
          ? { status: 503, json: { error: 'unavailable' } }
          : { json: { unread } },
      );
    });
    const link = (name: string): Locator =>
      page.getByRole('banner').getByRole('link', { name, exact: true });
    for (const path of [
      '/visao-geral',
      '/contas',
      '/movimentacoes',
      '/movimentacoes?visao=filtros',
    ]) {
      unread = 3;
      await page.goto(path);
      await expect(link('Notificações, 3 não lidas')).toBeVisible();
      expect(
        await page
          .getByRole('banner')
          .evaluate((header) => header.scrollWidth - header.clientWidth),
      ).toBeLessThanOrEqual(0);
      // A failure hides the number and keeps the link.
      unread = null;
      const failed = page.waitForResponse('**/api/notifications/unread-count');
      await page.reload();
      await failed;
      await expect(link('Notificações')).toHaveAttribute(
        'href',
        '/notificacoes',
      );
    }
    unread = 120;
    await page.reload();
    await expect(link('Notificações, 120 não lidas')).toContainText('99+');
  });

  test('a preference conflict shows the current values and can be saved again', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    let version = 1;
    let types: Record<string, boolean> = {
      negative_balance: true,
      card_invoice: true,
      obligation: true,
      goal: true,
    };
    const sent: (string | undefined)[] = [];
    await page.route('**/api/users/me/profile', (route) =>
      route.fulfill({ json: { timeZone: 'America/Sao_Paulo' } }),
    );
    await page.route('**/api/notification-preferences', async (route) => {
      const request = route.request();
      if (request.method() === 'PUT') {
        const match = request.headers()['if-match'];
        sent.push(match);
        if (match !== `"${String(version)}"`) {
          await route.fulfill({ status: 409, json: { error: 'conflict' } });
          return;
        }
        ({ types } = request.postDataJSON() as { types: typeof types });
        version += 1;
      }
      await route.fulfill({ json: { types, security: true, version } });
    });
    await page.goto('/preferencias');
    const section = preferencesPanel(page);
    const goals = section.getByRole('checkbox', { name: 'Meta' });
    const obligations = section.getByRole('checkbox', { name: 'Obrigação' });

    // Security is stated as always on and has no control.
    await expect(section.getByRole('checkbox')).toHaveCount(4);
    await expect(section).toContainText('Segurança: sempre ligada.');
    await expect(section).toContainText(
      'quando a senha da sua conta é alterada e quando todas as sessões são encerradas',
    );
    await expect(
      section.getByRole('checkbox', { name: /Segurança/u }),
    ).toHaveCount(0);
    await expectNoHorizontalScroll(page);

    // Another window saved in the meantime.
    version = 5;
    types = { ...types, obligation: false };
    await goals.focus();
    await page.keyboard.press('Space');
    await expect(goals).not.toBeChecked();
    await savePreferences(page);
    await expect(
      notice(section, 'alert', 'foram alteradas em outra janela'),
    ).toBeFocused();
    await expect(obligations).not.toBeChecked();
    await expect(goals).toBeChecked();

    await goals.uncheck();
    await savePreferences(page);
    await expect(
      notice(section, 'status', 'Preferências de notificações salvas.'),
    ).toBeFocused();
    expect(sent).toEqual(['"1"', '"5"']);
    expect(types).toMatchObject({ goal: false, obligation: false });
  });
});
