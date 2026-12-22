import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, test, type Request } from '@playwright/test';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';

import { acquireSharedApiPort, stopSharedApi } from './support/shared-api-port';

const apiUrl = 'http://localhost:3101';
const token = randomBytes(32).toString('base64url');
const cookie = `__Host-seshat_session=${token}`;
const userId = randomUUID();
let container: StartedPostgreSqlContainer | undefined;
let api: ChildProcess | undefined;
let releaseApiPort: (() => Promise<void>) | undefined;

/** Today in the profile time zone (the API default), as YYYY-MM-DD. */
function profileToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
  }).format(new Date());
}

function iso(year: number, month: number, day: number): string {
  return `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Monthly date on `day`, or the last valid day of that month. */
function monthly(year: number, month: number, day: number): string {
  const y = year + Math.floor((month - 1) / 12);
  const m = ((month - 1) % 12) + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return iso(y, m, Math.min(day, last));
}

function shift(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function br(date: string): string {
  const [year = '', month = '', day = ''] = date.split('-');
  return `${day}/${month}/${year}`;
}

/**
 * A monthly series on day 31 with 3 occurrences whose upcoming dates include
 * February (last valid day) and fit the 12-month horizon, with a one-day
 * margin on each side so a midnight run cannot flip the result.
 */
function scenario(): Readonly<{ startOn: string; upcoming: string[] }> {
  const today = profileToday();
  const [year = 0, month = 0, day = 0] = today.split('-').map(Number);
  const horizon = monthly(year + 1, month, day);
  const candidates: { startOn: string; upcoming: string[] }[] = [];
  for (const y of [year - 1, year, year + 1]) {
    for (const startMonth of [12, 1]) {
      const series = [0, 1, 2].map((n) => monthly(y, startMonth + n, 31));
      const upcoming = series.filter((date) => date > shift(today, 1));
      const startOn = series[0] ?? '';
      if (
        upcoming.length >= 2 &&
        upcoming.some((date) => date.slice(5, 7) === '02') &&
        series.every(
          (date) => date < shift(today, -1) || date > shift(today, 1),
        ) &&
        series.every((date) => date < shift(horizon, -1))
      )
        candidates.push({ startOn, upcoming });
    }
  }
  candidates.sort((a, b) => b.upcoming.length - a.upcoming.length);
  const chosen = candidates[0];
  if (chosen === undefined) {
    // A couple of days around late February have no such series in range.
    const startOn = monthly(year, month + 1, 31);
    return {
      startOn,
      upcoming: [0, 1, 2]
        .map((n) => monthly(year, month + 1 + n, 31))
        .filter((date) => date < shift(horizon, -1)),
    };
  }
  return chosen;
}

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
  await stopSharedApi(api, container, releaseApiPort);
});

test('a monthly recurrence on day 31 is reviewed, created with 3 occurrences, paused and projected without touching balances (US-059, US-060)', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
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
  const { startOn, upcoming } = scenario();
  const february = upcoming.find((date) => date.slice(5, 7) === '02');
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      color: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: null,
      icon: null,
      initialBalance: '1000.00',
      institution: null,
      name: 'Conta sintética',
      typeKey: 'checking-account',
    },
  });
  expect(created.status()).toBe(201);
  const account = (await created.json()) as { id: string };
  const balance = async (): Promise<unknown> =>
    (
      await request.get(`${apiUrl}/api/v1/accounts/${account.id}/balance`, {
        headers,
      })
    ).json();
  expect(await balance()).toMatchObject({
    amount: '1000.00',
    currencyCode: 'BRL',
  });

  await page.goto('/previsoes/recorrencias');
  await expect(page.getByText('Nenhuma recorrência registrada.')).toBeVisible();
  await page.getByRole('button', { name: 'Nova recorrência' }).click();
  const form = page.getByRole('form', { name: 'Nova recorrência' });
  await form.getByLabel('Tipo').selectOption('expense');
  await form.getByLabel('Descrição').fill('Aluguel do dia 31');
  await form.getByLabel('Valor').fill('1.500,00');
  await form.getByLabel('Frequência').selectOption('monthly');
  await form.getByLabel('Data de início').fill(startOn);
  await form.getByLabel('Término').selectOption('count');
  await form
    .getByLabel('Conta (opcional)')
    .selectOption({ label: 'Conta sintética (BRL)' });

  // Cenário: combinação impossível é recusada antes do envio.
  await form.getByLabel('Quantidade de ocorrências').fill('0');
  await form.getByRole('button', { name: 'Revisar recorrência' }).click();
  await expect(page.locator('main').getByRole('alert')).toContainText(
    'Informe a quantidade de ocorrências (de 1 a 9999).',
  );

  await form.getByLabel('Quantidade de ocorrências').fill('3');
  await expect(form.getByLabel('Dia inexistente no mês')).toHaveValue(
    'last-valid-day',
  );
  await form.getByRole('button', { name: 'Revisar recorrência' }).click();

  // Cenário: o resumo explica próxima ocorrência, limites, pausa e o aviso.
  const review = page.getByRole('region', {
    name: 'Confira antes de confirmar',
  });
  await expect(review).toContainText('Aluguel do dia 31 · Despesa');
  await expect(review).toContainText('1.500,00 BRL');
  await expect(review).toContainText('3 ocorrências');
  await expect(review).toContainText(
    `Próxima ocorrência${br(upcoming[0] ?? '')}`,
  );
  await expect(review).toContainText('pausar a partir de uma data');
  await expect(review).toContainText(
    'A Seshat apenas registra; nenhuma recorrência executa pagamentos ou recebimentos.',
  );
  await expect(
    review.getByRole('list', { name: 'Próximas ocorrências previstas' }),
  ).toHaveText(upcoming.map(br).join(''));
  await review.getByRole('button', { name: 'Confirmar recorrência' }).click();

  await expect(page.getByRole('status')).toContainText(
    'Recorrência registrada: Aluguel do dia 31',
  );
  const card = page
    .getByRole('list', { name: 'Recorrências' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Aluguel do dia 31' }) });
  await expect(card).toContainText('Despesa · 1.500,00 BRL · Mensal');
  await expect(card).toContainText('Situação: Ativa');
  const next = card.getByRole('list', {
    name: 'Próximas ocorrências de Aluguel do dia 31',
  });
  await expect(next.getByRole('listitem')).toHaveText(upcoming.map(br));
  if (february !== undefined) {
    // Dia 31 vira o último dia válido de fevereiro (28 ou 29).
    expect(['28', '29']).toContain(february.slice(8, 10));
    await expect(next).toContainText(br(february));
  }

  // Cenário: pausar a partir da segunda data tira as datas pausadas.
  const pauseFrom = upcoming[1] ?? upcoming[0] ?? startOn;
  await card.getByLabel('Pausar a partir de').fill(pauseFrom);
  await card.getByRole('button', { name: 'Pausar' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Recorrência pausada: Aluguel do dia 31',
  );
  // A pausa é futura: hoje a regra segue ativa e a pausa aparece agendada.
  await expect(card).toContainText(
    `Situação: Ativa · pausa agendada para ${br(pauseFrom)}`,
  );
  await expect(
    card.getByRole('list', {
      name: 'Alterações agendadas de Aluguel do dia 31',
    }),
  ).toHaveText(`Pausa a partir de ${br(pauseFrom)}`);
  await expect(next.getByRole('listitem')).toHaveText(
    upcoming.filter((date) => date < pauseFrom).map(br),
  );
  await expect(card.getByRole('button', { name: 'Retomar' })).toBeVisible();

  const rules = await request.get(`${apiUrl}/api/v1/recurrences`, {
    headers,
  });
  expect(await rules.json()).toMatchObject([
    {
      current: {
        amount: '1500.00',
        effectiveFrom: pauseFrom,
        frequency: 'monthly',
        missingDayPolicy: 'last-valid-day',
        occurrenceCount: 3,
        status: 'paused',
      },
      lifecycle: 'active',
      startOn,
    },
  ]);

  // Cenário (US-060): a previsão mostra as ocorrências como estimativa.
  const projected = upcoming.filter((date) => date < pauseFrom);
  await page.goto('/previsoes');
  await expect(
    page.getByRole('heading', { name: 'Previsões', level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole('note')).toHaveText(
    'Previsto — não altera seu saldo',
  );
  await page
    .getByRole('group', { name: 'Período da previsão' })
    .getByRole('button', { name: '12 meses' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Próximos 12 meses' }),
  ).toBeVisible();
  for (const date of projected) {
    const row = page.getByRole('row').filter({ hasText: br(date) });
    await expect(row).toContainText('Recorrência: Aluguel do dia 31');
    await expect(row).toContainText('Saída prevista');
    await expect(row).toContainText('1.500,00 BRL');
    await expect(row).toContainText('Previsto · Obrigatória');
  }
  const expenseTotal = ['0,00', '1.500,00', '3.000,00', '4.500,00'][
    projected.length
  ];
  if (projected.length > 0 && expenseTotal !== undefined)
    // Uma linha por moeda: entradas e saídas previstas, nunca somando moedas.
    await expect(
      page.getByRole('table', {
        name: 'Totais previstos no período, por moeda',
      }),
    ).toContainText(`BRL0,00 BRL${expenseTotal} BRL`);

  // Cenário: a janela mensal não passa do horizonte de 12 meses.
  await page
    .getByRole('group', { name: 'Período da previsão' })
    .getByRole('button', { name: 'Por mês' })
    .click();
  const nextMonth = page.getByRole('button', { name: 'Próximo mês' });
  await expect(
    page.getByRole('button', { name: 'Mês anterior' }),
  ).toBeDisabled();
  let steps = 0;
  while (await nextMonth.isEnabled()) {
    await nextMonth.click();
    steps += 1;
    await expect(page.getByText('Carregando previsão…')).toHaveCount(0);
    expect(steps).toBeLessThanOrEqual(12);
  }
  expect(steps).toBeGreaterThanOrEqual(11);
  await expect(nextMonth).toBeDisabled();
  await expect(page.locator('#forecast-period-title')).not.toHaveText(
    'Mês atual',
  );
  const [todayYear = 0, todayMonth = 0] = profileToday().split('-').map(Number);
  const pastHorizon = monthly(todayYear + 1, todayMonth + 1, 1);
  const outside = await request.get(
    `${apiUrl}/api/v1/forecast/occurrences?to=${pastHorizon}`,
    { headers },
  );
  expect(outside.status()).toBe(422);

  // Cenário: a recorrência não cria lançamento nem altera o saldo.
  const accounts = await request.get(`${apiUrl}/api/v1/accounts`, { headers });
  expect(await accounts.json()).toHaveLength(1);
  expect(await balance()).toMatchObject({
    amount: '1000.00',
    currencyCode: 'BRL',
  });
});

test('a future income is recorded as happened once, with an edited amount, and the record is undone (US-062)', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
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
  const today = profileToday();
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      color: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: null,
      icon: null,
      initialBalance: '1000.00',
      institution: null,
      name: 'Conta da realização',
      typeKey: 'checking-account',
    },
  });
  expect(created.status()).toBe(201);
  const account = (await created.json()) as { id: string };
  const balance = async (): Promise<unknown> =>
    (
      await request.get(`${apiUrl}/api/v1/accounts/${account.id}/balance`, {
        headers,
      })
    ).json();
  const entries = async (): Promise<unknown[]> =>
    (await (
      await request.get(
        `${apiUrl}/api/v1/accounts/${account.id}/transactions`,
        { headers },
      )
    ).json()) as unknown[];
  expect(await balance()).toMatchObject({
    amount: '1000.00',
    currencyCode: 'BRL',
  });
  const event = await request.post(`${apiUrl}/api/v1/forecast-events`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: {
      accountId: account.id,
      amount: '50.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Bônus esperado',
      dueOn: shift(today, 3),
      kind: 'income',
      mandatory: true,
    },
  });
  expect(event.status()).toBe(201);
  const { occurrenceId } = (await event.json()) as { occurrenceId: string };

  // Cenário: a previsão oferece "Registrar que aconteceu" na ocorrência.
  await page.goto('/previsoes');
  await page
    .getByRole('group', { name: 'Período da previsão' })
    .getByRole('button', { name: '12 meses' })
    .click();
  const row = page
    .getByRole('row')
    .filter({ hasText: 'Evento: Bônus esperado' });
  await expect(row).toContainText('50,00 BRL');
  await row.getByRole('button', { name: 'Registrar que aconteceu' }).click();
  const form = page.getByRole('form', {
    name: 'Registrar que aconteceu: Evento: Bônus esperado',
  });
  await expect(form.getByRole('note')).toHaveText(
    'Você está registrando algo que já aconteceu fora da Seshat. A Seshat não realiza pagamentos nem recebimentos.',
  );
  // Prefill: o valor previsto, a conta do evento e a data nunca no futuro.
  await expect(form.getByLabel('Valor (BRL)')).toHaveValue('50,00');
  await expect(form.getByLabel('Conta', { exact: true })).toHaveValue(
    account.id,
  );
  const occurredOn = form.getByLabel('Data em que aconteceu');
  await expect(occurredOn).toHaveValue(today);
  await expect(occurredOn).toHaveAttribute('max', today);

  // Cenário: o valor recebido difere do previsto.
  await form.getByLabel('Valor (BRL)').fill('55,00');
  await form.getByRole('button', { name: 'Revisar registro' }).click();
  await expect(form).toContainText(
    `Será registrada uma receita efetivada de 55,00 BRL em Conta da realização em ${br(today)}.`,
  );
  const isRealizationPost = (sent: Request): boolean =>
    sent.method() === 'POST' &&
    new URL(sent.url()).pathname ===
      `/api/forecast-occurrences/${occurrenceId}/realization`;
  let realizationPosts = 0;
  page.on('request', (sent) => {
    if (isRealizationPost(sent)) realizationPosts += 1;
  });
  const posted = page.waitForRequest(isRealizationPost);
  // Cenário: clique duplo não registra duas vezes.
  await form.getByRole('button', { name: 'Confirmar registro' }).dblclick();
  const sent = await posted;
  await expect(page.locator('#forecast-notice')).toHaveText(
    `Registrado que aconteceu: Bônus esperado. Receita de 55,00 BRL lançada em Conta da realização em ${br(today)}; a ocorrência saiu da previsão.`,
  );
  await expect(page.locator('#forecast-notice')).toBeFocused();
  // The projection is reread (the loading state starts in the same render
  // as the notice): wait for it to finish before looking for the row.
  await expect(page.getByText('Carregando previsão…')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Próximos 12 meses' }),
  ).toBeVisible();
  await expect(
    page.getByRole('row').filter({ hasText: 'Evento: Bônus esperado' }),
  ).toHaveCount(0);
  // The browser sent the record exactly once despite the double click.
  expect(realizationPosts).toBe(1);

  // Cenário: repetir a mesma tentativa (mesma Idempotency-Key) não duplica.
  const key = sent.headers()['idempotency-key'] ?? '';
  expect(key).not.toBe('');
  const replay = await request.post(
    `${apiUrl}/api/v1/forecast-occurrences/${occurrenceId}/realization`,
    {
      headers: { ...headers, 'Idempotency-Key': key },
      data: JSON.parse(sent.postData() ?? '{}') as unknown,
    },
  );
  expect(replay.ok()).toBe(true);
  // Uma nova tentativa é recusada: a ocorrência já foi resolvida.
  const again = await request.post(
    `${apiUrl}/api/v1/forecast-occurrences/${occurrenceId}/realization`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: JSON.parse(sent.postData() ?? '{}') as unknown,
    },
  );
  expect(again.status()).toBe(409);
  expect(await balance()).toMatchObject({
    amount: '1055.00',
    currencyCode: 'BRL',
  });
  expect(await entries()).toHaveLength(1);

  // Cenário: o evento realizado aparece em "Realizados" e o registro é desfeito.
  await page.goto('/previsoes/eventos');
  // The client renders the first list, so from here on the filter responds.
  await expect(page.getByText('Nenhum evento futuro ativo.')).toBeVisible();
  await page
    .getByRole('group', { name: 'Filtrar eventos futuros' })
    .getByRole('button', { name: 'Realizados' })
    .click();
  const card = page
    .getByRole('list', { name: 'Eventos futuros' })
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Bônus esperado' }) });
  await expect(card).toContainText('Situação: Realizado declarado');
  await expect(card.getByRole('button', { name: 'Editar' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Desfazer registro' }).click();
  await expect(card.getByRole('group')).toContainText(
    'A Seshat não realiza estornos: isso só desfaz o seu registro.',
  );
  await card
    .getByRole('button', { name: 'Confirmar e desfazer registro' })
    .click();
  await expect(page.locator('#feedback-page')).toHaveText(
    'Registro desfeito: Bônus esperado voltou para a previsão e o lançamento foi para a lixeira.',
  );
  await expect(
    page.getByText('Nenhum evento registrado como realizado.'),
  ).toBeVisible();
  expect(await balance()).toMatchObject({
    amount: '1000.00',
    currencyCode: 'BRL',
  });
  await page
    .getByRole('group', { name: 'Filtrar eventos futuros' })
    .getByRole('button', { name: 'Ativos' })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Bônus esperado' }),
  ).toBeVisible();
});

test('an overdue obligation reads "Vencida" and is rescheduled and discarded without touching the balance (US-063)', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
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
  const today = profileToday();
  const [year = 0, month = 0, day = 0] = today.split('-').map(Number);
  const lastAllowed = shift(monthly(year + 1, month, day), -1);
  const original = shift(today, -10);
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      color: null,
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: null,
      icon: null,
      initialBalance: '1000.00',
      institution: null,
      name: 'Conta do vencimento',
      typeKey: 'checking-account',
    },
  });
  expect(created.status()).toBe(201);
  const account = (await created.json()) as { id: string };
  const balance = async (): Promise<unknown> =>
    (
      await request.get(`${apiUrl}/api/v1/accounts/${account.id}/balance`, {
        headers,
      })
    ).json();
  const entries = async (): Promise<unknown[]> =>
    (await (
      await request.get(
        `${apiUrl}/api/v1/accounts/${account.id}/transactions`,
        { headers },
      )
    ).json()) as unknown[];
  const rule = await request.post(`${apiUrl}/api/v1/recurrences`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: {
      accountId: account.id,
      amount: '320.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      description: 'Condomínio vencido',
      frequency: 'monthly',
      kind: 'expense',
      mandatory: true,
      occurrenceCount: 1,
      startOn: original,
    },
  });
  expect(rule.status()).toBe(201);
  const unchanged = async (): Promise<void> => {
    expect(await balance()).toMatchObject({
      amount: '1000.00',
      currencyCode: 'BRL',
    });
    expect(await entries()).toHaveLength(0);
  };
  const settled = async (): Promise<void> => {
    await expect(page.getByText('Carregando pendências…')).toHaveCount(0);
    await expect(page.getByText('Carregando previsão…')).toHaveCount(0);
  };

  // Cenário (R-01, INV-024): a obrigação vencida aparece como "Vencida", em
  // texto, nas pendências da previsão.
  await page.goto('/previsoes');
  await expect(page.getByRole('heading', { name: 'Pendências' })).toBeVisible();
  await settled();
  const pendingRow = page
    .getByRole('region', {
      name: 'Tabela: Ocorrências vencidas que esperam uma decisão sua',
    })
    .getByRole('row')
    .filter({ hasText: 'Recorrência: Condomínio vencido' });
  await expect(pendingRow).toContainText(br(original));
  await expect(pendingRow.getByText('Vencida')).toBeVisible();
  await expect(pendingRow).toContainText(
    'obrigatória, continua pendente até você resolver',
  );

  // Cenário: reagendar para ontem é recusado pela API (422) com a mensagem
  // embaixo do campo de data.
  await pendingRow.getByRole('button', { name: /^Reagendar:/u }).click();
  const move = page.getByRole('form', {
    name: /^Reagendar: Recorrência: Condomínio vencido/u,
  });
  const newDate = move.getByLabel('Nova data');
  await expect(newDate).toBeFocused();
  await expect(newDate).toHaveAttribute('min', today);
  await expect(newDate).toHaveAttribute('max', lastAllowed);
  await newDate.fill(shift(today, -1));
  await move.getByRole('button', { name: 'Confirmar reagendamento' }).click();
  await expect(move.getByRole('alert')).toHaveText(
    `Escolha uma data entre ${br(today)} e ${br(lastAllowed)}: de hoje até 12 meses à frente.`,
  );
  await expect(newDate).toHaveAttribute('aria-invalid', 'true');

  // Cenário: reagendar dentro do horizonte não lança nada nem muda o saldo.
  const later = shift(today, 5);
  await newDate.fill(later);
  await move.getByRole('button', { name: 'Confirmar reagendamento' }).click();
  await expect(page.locator('#forecast-notice')).toHaveText(
    `Ocorrência reagendada: Condomínio vencido agora está prevista para ${br(later)}. Nada foi lançado e o saldo não mudou.`,
  );
  await settled();
  await expect(pendingRow).toHaveCount(0);
  await unchanged();

  // A ocorrência reagendada aparece na previsão com a data original.
  await page
    .getByRole('group', { name: 'Período da previsão' })
    .getByRole('button', { name: '12 meses' })
    .click();
  await settled();
  const movedRow = page
    .getByRole('row')
    .filter({ hasText: 'Recorrência: Condomínio vencido' });
  await expect(movedRow).toContainText(br(later));
  await expect(movedRow).toContainText(`Reagendada de ${br(original)}`);
  await expect(movedRow).toContainText('Previsto · Obrigatória');

  // Cenário: desfazer o reagendamento devolve a ocorrência às pendências.
  await movedRow
    .getByRole('button', { name: /^Desfazer reagendamento:/u })
    .click();
  await expect(page.locator('#forecast-notice')).toHaveText(
    `Reagendamento desfeito: Condomínio vencido voltou para a previsão em ${br(original)}.`,
  );
  await settled();
  await expect(pendingRow.getByText('Vencida')).toBeVisible();
  await unchanged();

  // Cenário: descartar pede confirmação, não lança nada e pode ser desfeito.
  await pendingRow.getByRole('button', { name: /^Descartar:/u }).click();
  const discard = page.getByRole('form', {
    name: /^Descartar: Recorrência: Condomínio vencido/u,
  });
  await expect(discard).toContainText(
    'Nenhum lançamento é criado e o saldo das contas não muda.',
  );
  await discard.getByRole('button', { name: 'Confirmar descarte' }).click();
  await expect(page.locator('#forecast-notice')).toHaveText(
    'Ocorrência descartada: Condomínio vencido. Nada foi lançado e o saldo não mudou.',
  );
  await settled();
  await expect(pendingRow).toHaveCount(0);
  await unchanged();
  await page
    .getByRole('button', { name: 'Desfazer descarte: Condomínio vencido' })
    .click();
  await expect(page.locator('#forecast-notice')).toHaveText(
    `Descarte desfeito: Condomínio vencido voltou para a previsão em ${br(original)}.`,
  );
  await settled();
  await expect(pendingRow.getByText('Vencida')).toBeVisible();
  await unchanged();
});
