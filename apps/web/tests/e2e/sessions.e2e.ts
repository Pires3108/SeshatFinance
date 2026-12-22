import { expect, test, type Locator, type Page } from '@playwright/test';

// US-091 (ADR-065). Browser contract journeys with synthetic route fixtures:
// the server side of the revocation is proven in the API integration tests.

type Session = Readonly<{
  id: string;
  device: Readonly<{ browser: string | null; operatingSystem: string | null }>;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}>;

interface Server {
  sessions: readonly Session[];
  listStatus: number;
  /** When set, closures answer it and change nothing. */
  closureStatus: number | null;
  /** While pending, requests to the server wait for it. */
  hold: Promise<void>;
  closures: string[];
}

const current: Session = {
  id: '11111111-1111-4111-8111-111111111111',
  device: { browser: 'chrome', operatingSystem: 'windows' },
  createdAt: '2026-12-22T12:00:00.000Z',
  lastSeenAt: '2026-12-22T12:20:00.000Z',
  current: true,
};
const phone: Session = {
  id: '22222222-2222-4222-8222-222222222222',
  device: { browser: 'safari', operatingSystem: 'ios' },
  createdAt: '2026-12-22T11:00:00.000Z',
  lastSeenAt: '2026-12-22T12:10:00.000Z',
  current: false,
};
const unidentified: Session = {
  id: '33333333-3333-4333-8333-333333333333',
  device: { browser: null, operatingSystem: null },
  createdAt: '2026-12-22T10:00:00.000Z',
  lastSeenAt: '2026-12-22T12:05:00.000Z',
  current: false,
};

test.use({ locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });

async function mockServer(
  page: Page,
  sessions: readonly Session[] = [current, phone, unidentified],
): Promise<Server> {
  const server: Server = {
    sessions,
    listStatus: 200,
    closureStatus: null,
    hold: Promise.resolve(),
    closures: [],
  };
  await page.route(/\/api\/auth\/sessions(?:\/[\w-]+)?$/u, async (route) => {
    const request = route.request();
    const target = /\/sessions\/([\w-]+)$/u.exec(request.url())?.[1];
    if (request.method() === 'GET') {
      if (target === undefined) {
        const signedIn = server.sessions.some((session) => session.current);
        await route.fulfill({ status: signedIn ? 204 : 401, body: '' });
        return;
      }
      await server.hold;
      await route.fulfill(
        server.listStatus === 200
          ? { json: { items: server.sessions } }
          : { status: server.listStatus, json: { error: 'unavailable' } },
      );
      return;
    }
    expect(request.method()).toBe('DELETE');
    server.closures.push(target ?? '');
    await server.hold;
    if (server.closureStatus !== null) {
      await route.fulfill({
        status: server.closureStatus,
        json: { error: 'refused' },
      });
      return;
    }
    server.sessions = server.sessions.filter((session) => {
      if (target === 'all') return false;
      return target === 'others' ? session.current : session.id !== target;
    });
    await route.fulfill({ status: 204, body: '' });
  });
  return server;
}

function panel(page: Page): Locator {
  return page.getByRole('region', { name: 'Sessões ativas' });
}

function cards(page: Page): Locator {
  return panel(page).getByRole('listitem');
}

function closeButton(page: Page, position: string): Locator {
  return panel(page).getByRole('button', {
    name: new RegExp(`sessão ${position}:`, 'u'),
  });
}

function notice(page: Page, role: 'alert' | 'status', text: string): Locator {
  return panel(page).getByRole(role).filter({ hasText: text });
}

async function openSecurity(page: Page, count = 3): Promise<void> {
  await page.goto('/seguranca');
  await expect(cards(page)).toHaveCount(count);
}

/** Any later closure would reach the fixture and be counted. */
async function expectClosures(
  server: Server,
  expected: readonly string[],
): Promise<void> {
  await expect.poll(() => server.closures).toEqual(expected);
}

test('lists the active sessions and marks the one in use', async ({ page }) => {
  await mockServer(page);
  await openSecurity(page);

  const [first, second, third] = [0, 1, 2].map((index) =>
    cards(page).nth(index),
  ) as [Locator, Locator, Locator];
  await expect(first.getByRole('heading')).toHaveText(
    'Chrome no Windows Esta sessão',
  );
  await expect(first).toContainText(
    'Ao encerrar esta sessão, você sai deste aparelho.',
  );
  await expect(second.getByRole('heading')).toHaveText('Safari no iOS');
  await expect(third.getByRole('heading')).toHaveText(
    'Dispositivo não identificado',
  );
  await expect(
    panel(page).getByText('Esta sessão', { exact: true }),
  ).toHaveCount(1);
  // Times are shown in the time zone of the device.
  await expect(first.locator('time').first()).toHaveText('22/12/2026, 09:00');
  await expect(first.locator('time').last()).toHaveText('22/12/2026, 09:20');
  await expect(closeButton(page, '1 de 3')).toHaveAccessibleName(
    'Encerrar sessão 1 de 3: Chrome no Windows, entrada em 22/12/2026, 09:00, esta sessão',
  );
});

test('shows a single session without offering to close others', async ({
  page,
}) => {
  await mockServer(page, [current]);
  await openSecurity(page, 1);
  await expect(panel(page)).toContainText('Somente esta sessão está ativa.');
  await expect(
    page.getByRole('button', { name: 'Encerrar as outras sessões' }),
  ).toHaveCount(0);
});

test('closes one session and announces it', async ({ page }) => {
  const server = await mockServer(page);
  await openSecurity(page);
  await closeButton(page, '2 de 3').click();

  await expect(notice(page, 'status', 'Sessão encerrada.')).toBeFocused();
  await expect(cards(page)).toHaveCount(2);
  await expect(panel(page)).not.toContainText('Safari no iOS');
  await expect(cards(page).first()).toContainText('Esta sessão');
  await expect(page).toHaveURL(/\/seguranca$/u);
  await expectClosures(server, [phone.id]);
});

test('sends one request for a double click and blocks the other controls', async ({
  page,
}) => {
  const server = await mockServer(page);
  await openSecurity(page);
  const held = Promise.withResolvers<undefined>();
  server.hold = held.promise;

  const button = closeButton(page, '2 de 3');
  await button.dblclick();
  await expect(button).toHaveText('Encerrando…');
  await expect(button).toHaveAccessibleName(/^Encerrando… sessão 2 de 3:/u);
  for (const control of await panel(page).getByRole('button').all()) {
    await expect(control).toHaveAttribute('aria-disabled', 'true');
    // Forced: aria-disabled alone does not stop a click.
    await control.click({ force: true });
  }
  await expect(
    page.getByRole('heading', { name: 'Encerrar todas as sessões?' }),
  ).toHaveCount(0);

  held.resolve(undefined);
  await expect(notice(page, 'status', 'Sessão encerrada.')).toBeFocused();
  await expect(cards(page)).toHaveCount(2);
  await expectClosures(server, [phone.id]);
  await expect(closeButton(page, '2 de 2')).toHaveAttribute(
    'aria-disabled',
    'false',
  );
});

test('refreshes the list when the session had already ended', async ({
  page,
}) => {
  const server = await mockServer(page);
  await openSecurity(page);
  server.sessions = [current, unidentified];
  server.closureStatus = 404;
  await closeButton(page, '2 de 3').click();
  await expect(
    notice(
      page,
      'status',
      'Essa sessão não está mais ativa. Atualizamos a lista.',
    ),
  ).toBeFocused();
  await expect(cards(page)).toHaveCount(2);
});

test('does not claim a refreshed list when the reload fails', async ({
  page,
}) => {
  const server = await mockServer(page);
  await openSecurity(page);
  server.sessions = [current, unidentified];
  server.closureStatus = 404;
  server.listStatus = 503;
  await closeButton(page, '2 de 3').click();
  await expect(
    notice(page, 'status', 'Essa sessão não está mais ativa.'),
  ).toBeFocused();
  await expect(panel(page)).not.toContainText('Atualizamos a lista.');
  await expect(
    notice(page, 'alert', 'Não foi possível carregar suas sessões.'),
  ).toBeVisible();
  await expect(cards(page)).toHaveCount(0);

  server.listStatus = 200;
  await page.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(cards(page)).toHaveCount(2);
});

test('closes the other sessions and keeps the current one', async ({
  page,
}) => {
  const server = await mockServer(page);
  await openSecurity(page);
  await page
    .getByRole('button', { name: 'Encerrar as outras sessões' })
    .click();

  await expect(
    notice(page, 'status', 'As outras sessões foram encerradas.'),
  ).toBeFocused();
  await expect(cards(page)).toHaveCount(1);
  await expect(cards(page)).toContainText('Esta sessão');
  await expect(page).toHaveURL(/\/seguranca$/u);
  await expectClosures(server, ['others']);
});

test('closes every session only after the confirmation', async ({ page }) => {
  const server = await mockServer(page);
  await openSecurity(page);
  const trigger = page.getByRole('button', {
    name: 'Encerrar todas as sessões',
  });
  const confirmation = page.getByRole('group', {
    name: 'Encerrar todas as sessões?',
  });

  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(confirmation).toHaveAccessibleDescription(
    'Isso também encerra a sessão deste aparelho. Você precisará entrar novamente.',
  );
  await expect(confirmation.getByRole('heading')).toBeFocused();
  await confirmation.getByRole('button', { name: 'Cancelar' }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(cards(page)).toHaveCount(3);
  await expectClosures(server, []);

  await trigger.click();
  await confirmation
    .getByRole('button', { name: 'Sim, encerrar todas' })
    .dblclick();
  await page.waitForURL('**/entrar');
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await expectClosures(server, ['all']);
});

test('closing the current session leads to the login', async ({ page }) => {
  const server = await mockServer(page);
  await openSecurity(page);
  await closeButton(page, '1 de 3').click();
  await page.waitForURL('**/entrar');
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible();
  await expect(page.getByText('Sessão ativa.')).toHaveCount(0);
  await expectClosures(server, [current.id]);
});

test('an expired session shows no list and links to the login', async ({
  page,
}) => {
  const server = await mockServer(page);
  server.listStatus = 401;
  await page.goto('/seguranca');
  const expired = notice(
    page,
    'alert',
    'Sua sessão terminou ou foi encerrada.',
  );
  await expect(expired).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await expect(panel(page).getByRole('button')).toHaveCount(0);
  await expect(expired.getByRole('link')).toHaveAttribute('href', '/entrar');
});

test('a session that expires during a closure hides the list', async ({
  page,
}) => {
  const server = await mockServer(page);
  await openSecurity(page);
  server.closureStatus = 401;
  await page
    .getByRole('button', { name: 'Encerrar as outras sessões' })
    .click();
  await expect(
    notice(page, 'alert', 'Sua sessão terminou ou foi encerrada.'),
  ).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Sessões ativas' }),
  ).toBeFocused();
});

test('a failed load can be tried again', async ({ page }) => {
  const server = await mockServer(page);
  server.listStatus = 503;
  await page.goto('/seguranca');
  await expect(
    notice(page, 'alert', 'Não foi possível carregar suas sessões.'),
  ).toBeVisible();

  const held = Promise.withResolvers<undefined>();
  server.hold = held.promise;
  server.listStatus = 200;
  await page.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(notice(page, 'status', 'Carregando sessões…')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Sessões ativas' }),
  ).toBeFocused();
  held.resolve(undefined);
  await expect(cards(page)).toHaveCount(3);
});

test('a failed closure keeps the session listed and can be tried again', async ({
  page,
}) => {
  const server = await mockServer(page);
  await openSecurity(page);
  server.closureStatus = 503;
  await closeButton(page, '2 de 3').click();
  const failure = notice(page, 'alert', 'Não foi possível encerrar.');
  await expect(failure).toBeFocused();
  await expect(cards(page)).toHaveCount(3);

  // The same goes for all sessions: a failure must not look like a sign-out.
  await page.getByRole('button', { name: 'Encerrar todas as sessões' }).click();
  await page.getByRole('button', { name: 'Sim, encerrar todas' }).click();
  await expect(failure).toBeFocused();
  await expect(page).toHaveURL(/\/seguranca$/u);

  server.closureStatus = null;
  await closeButton(page, '2 de 3').click();
  await expect(notice(page, 'status', 'Sessão encerrada.')).toBeFocused();
  await expect(failure).toHaveCount(0);
  await expect(cards(page)).toHaveCount(2);
  await expectClosures(server, [phone.id, 'all', phone.id]);
});

test('works with the keyboard alone', async ({ page }) => {
  const server = await mockServer(page);
  await openSecurity(page);
  const trigger = page.getByRole('button', {
    name: 'Encerrar todas as sessões',
  });

  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('link', { name: 'Pular para o conteúdo' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(closeButton(page, '1 de 3')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(closeButton(page, '2 de 3')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(notice(page, 'status', 'Sessão encerrada.')).toBeFocused();

  for (const control of [
    closeButton(page, '1 de 2'),
    closeButton(page, '2 de 2'),
    page.getByRole('button', { name: 'Encerrar as outras sessões' }),
    trigger,
  ]) {
    await page.keyboard.press('Tab');
    await expect(control).toBeFocused();
  }
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { name: 'Encerrar todas as sessões?' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('button', { name: 'Sim, encerrar todas' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await page.waitForURL('**/entrar');
  await expectClosures(server, [phone.id, 'all']);
});

test('fits a 320-pixel viewport without horizontal scrolling', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockServer(page, [
    {
      ...current,
      device: { browser: 'samsung_internet', operatingSystem: null },
    },
    { ...phone, device: { browser: null, operatingSystem: 'chrome_os' } },
    unidentified,
  ]);
  await openSecurity(page);
  await page.getByRole('button', { name: 'Encerrar todas as sessões' }).click();
  await expect(
    page.getByRole('button', { name: 'Sim, encerrar todas' }),
  ).toBeVisible();

  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
  for (const control of await panel(page).getByRole('button').all()) {
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    if (box === null) continue;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(box.height).toBeGreaterThanOrEqual(24);
  }
});
