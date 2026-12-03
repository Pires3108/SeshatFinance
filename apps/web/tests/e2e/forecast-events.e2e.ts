import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';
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

/** Today in the profile time zone (the API default), as YYYY-MM-DD. */
function profileToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    day: '2-digit',
    month: '2-digit',
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
  }).format(new Date());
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

test('future events: an optional income is projected without touching the balance, an undated one never expires, and both round-trip reschedule, archive and trash (US-061)', async ({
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
  // Days ahead, so a run near midnight cannot make the event overdue.
  const dueOn = shift(today, 10);
  const movedOn = shift(today, 20);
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

  await page.goto('/previsoes/eventos');
  await expect(
    page.getByRole('heading', { name: 'Eventos futuros', level: 1 }),
  ).toBeVisible();
  await expect(page.getByText('Nenhum evento futuro ativo.')).toBeVisible();
  await expect(page.locator('main')).toContainText(
    'Cadastrar um evento não cria lançamento nem altera saldo.',
  );

  // Cenário: receita opcional de 100,00 BRL registrada com data.
  await page.getByRole('button', { name: 'Novo evento' }).click();
  let form = page.getByRole('form', { name: 'Novo evento futuro' });
  await form.getByLabel('Tipo').selectOption('income');
  await form.getByLabel('Descrição').fill('Bônus opcional');
  await form.getByLabel('Valor').fill('100,00');
  await form.getByLabel('Obrigatoriedade').selectOption('optional');
  await form.getByLabel('Data', { exact: true }).fill(dueOn);
  await form.getByRole('button', { name: 'Registrar evento' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Evento registrado: Bônus opcional',
  );
  const list = page.getByRole('list', { name: 'Eventos futuros' });
  const bonus = list
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Bônus opcional' }) });
  await expect(bonus).toContainText('Entrada prevista · 100,00 BRL · Opcional');
  await expect(bonus).toContainText(`Vencimento: ${br(dueOn)}`);
  await expect(bonus).toContainText('Situação: Previsto');

  // Cenário: evento opcional sem data não é arquivado com o tempo.
  await page.getByRole('button', { name: 'Novo evento' }).click();
  form = page.getByRole('form', { name: 'Novo evento futuro' });
  await form.getByLabel('Tipo').selectOption('expense');
  await form.getByLabel('Descrição').fill('Presente sem data');
  await form.getByLabel('Valor').fill('80,00');
  await form.getByLabel('Obrigatoriedade').selectOption('optional');
  await form.getByLabel('Vencimento').selectOption('none');
  await form.getByRole('button', { name: 'Registrar evento' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Evento registrado: Presente sem data',
  );
  const gift = list
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Presente sem data' }) });
  await expect(gift).toContainText('Vencimento: Sem data');
  await expect(gift).toContainText('Situação: Sem data — não expira');
  // Datados primeiro, sem data por último.
  await expect(list.getByRole('heading', { level: 2 })).toHaveText([
    'Bônus opcional',
    'Presente sem data',
  ]);

  // Cenário: a previsão mostra o evento datado, e não o sem data.
  await page.goto('/previsoes');
  await page
    .getByRole('group', { name: 'Período da previsão' })
    .getByRole('button', { name: '12 meses' })
    .click();
  const row = page
    .getByRole('row')
    .filter({ hasText: 'Evento: Bônus opcional' });
  await expect(row).toContainText(br(dueOn));
  await expect(row).toContainText('Entrada prevista');
  await expect(row).toContainText('100,00 BRL');
  await expect(row).toContainText('Previsto · Opcional');
  await expect(page.getByText('Evento: Presente sem data')).toHaveCount(0);
  await expect(page.getByRole('note')).toHaveText(
    'Previsto — não altera seu saldo',
  );
  // O saldo atual não muda.
  expect(await balance()).toMatchObject({
    amount: '1000.00',
    currencyCode: 'BRL',
  });

  // Cenário: reagendar com horário, arquivar e restaurar.
  await page.goto('/previsoes/eventos');
  await gift.getByRole('button', { name: 'Reagendar' }).click();
  const move = page.getByRole('form', { name: 'Reagendar Presente sem data' });
  await move.getByLabel('Novo vencimento').selectOption('date');
  await move.getByLabel('Data', { exact: true }).fill(movedOn);
  await move.getByLabel('Horário (opcional)').fill('14:30');
  await move.getByRole('button', { name: 'Salvar novo vencimento' }).click();
  await expect(gift.getByRole('status')).toHaveText(
    'Evento reagendado: Presente sem data',
  );
  await expect(gift).toContainText(`Vencimento: ${br(movedOn)} às 14:30`);
  await expect(gift).toContainText('Situação: Previsto');

  await gift.getByRole('button', { name: 'Arquivar' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Evento arquivado: Presente sem data',
  );
  await expect(gift).toHaveCount(0);
  const filters = page.getByRole('group', { name: 'Filtrar eventos futuros' });
  await filters.getByRole('button', { name: 'Arquivados' }).click();
  await expect(gift).toContainText(`Vencimento: ${br(movedOn)} às 14:30`);
  await gift.getByRole('button', { name: 'Restaurar' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Evento restaurado: Presente sem data',
  );
  await expect(page.getByText('Nenhum evento arquivado.')).toBeVisible();
  await filters.getByRole('button', { name: 'Ativos' }).click();
  await expect(gift).toBeVisible();

  // Cenário: mover para a lixeira pede confirmação e pode ser desfeito.
  await bonus.getByRole('button', { name: 'Mover para a lixeira' }).click();
  await bonus
    .getByRole('button', { name: 'Confirmar e mover para a lixeira' })
    .click();
  await expect(page.getByRole('status')).toContainText(
    'Evento movido para a lixeira: Bônus opcional',
  );
  await filters.getByRole('button', { name: 'Lixeira' }).click();
  await bonus.getByRole('button', { name: 'Restaurar da lixeira' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Evento restaurado da lixeira: Bônus opcional',
  );

  const stored = (await (
    await request.get(`${apiUrl}/api/v1/forecast-events`, { headers })
  ).json()) as { description: string; dueOn: string | null }[];
  expect(stored.map((item) => item.description).sort()).toEqual([
    'Bônus opcional',
    'Presente sem data',
  ]);
  expect(
    stored.find((item) => item.description === 'Presente sem data'),
  ).toMatchObject({ dueOn: movedOn });
  expect(await balance()).toMatchObject({
    amount: '1000.00',
    currencyCode: 'BRL',
  });
});

test('isolates simulated hypotheses and compares two scenarios to the copied projection (US-065)', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(90_000);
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
  const original = await request.post(`${apiUrl}/api/v1/forecast-events`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: {
      accountId: null,
      amount: '100.00',
      categoryId: null,
      costCenterId: null,
      counterpartyName: null,
      currencyCode: 'USD',
      currencyMinorUnitScale: 2,
      description: 'Receita para simulação',
      dueAt: null,
      dueOn: shift(profileToday(), 14),
      kind: 'income',
      mandatory: false,
      subcategoryId: null,
    },
  });
  expect(original.status()).toBe(201);

  const stableForecast = async (): Promise<unknown> => {
    const response = await request.get(
      `${apiUrl}/api/v1/forecast/occurrences`,
      { headers },
    );
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const baseBefore = await stableForecast();

  await page.goto('/previsoes');
  await page.getByRole('link', { name: 'Cenários', exact: true }).click();
  await expect(page.getByRole('note')).toContainText('Simulação');
  await expect(page.getByText('Você ainda não tem cenários.')).toBeVisible();

  for (const name of ['Otimista', 'Conservador']) {
    const createForm = page.getByRole('form', { name: 'Criar cenário' });
    await createForm.getByLabel('Nome do cenário').fill(name);
    await createForm.getByRole('button', { name: 'Criar cenário' }).click();
    await expect(
      page.getByRole('heading', { name: `Hipóteses de ${name}` }),
    ).toBeVisible();
  }

  const selected = page.getByLabel('Cenário aberto');
  const conservativeId = await selected.inputValue();
  const conservativeUrl = `${apiUrl}/api/v1/forecast/scenarios/${conservativeId}`;
  const conservativeBefore = (await (
    await request.get(conservativeUrl, { headers })
  ).json()) as unknown;
  await selected.selectOption({
    label: await selected
      .locator('option')
      .filter({ hasText: /^Otimista/u })
      .innerText(),
  });
  const optimisticId = await selected.inputValue();
  await expect(
    page.getByRole('heading', { name: 'Hipóteses de Otimista' }),
  ).toBeVisible();

  await page
    .getByLabel('Comparar também com')
    .selectOption({ label: 'Conservador' });
  const usdIncome = page
    .getByRole('region', { name: 'Comparação de totais por moeda' })
    .getByRole('row')
    .filter({ hasText: 'USD' })
    .filter({ hasText: 'Entradas' });
  await expect(usdIncome.getByRole('cell')).toHaveText([
    'Entradas',
    '100,00 USD',
    '100,00 USD',
    '100,00 USD',
  ]);

  const edit = page.getByRole('button', {
    name: /^Editar Receita para simulação/u,
  });
  await edit.focus();
  await page.keyboard.press('Enter');
  const editor = page.getByRole('form', {
    name: 'Editar hipótese de Receita para simulação',
  });
  const amount = editor.getByLabel('Valor (USD)');
  await expect(amount).toBeFocused();
  await amount.fill('250,00');
  await editor.getByRole('button', { name: 'Salvar hipótese' }).click();
  await expect(usdIncome.getByRole('cell')).toHaveText([
    'Entradas',
    '100,00 USD',
    '250,00 USD',
    '100,00 USD',
  ]);
  await expect(page.getByRole('note')).toContainText('Simulação');
  await expect(
    page.getByRole('button', { name: 'Registrar que aconteceu' }),
  ).toHaveCount(0);
  expect(await stableForecast()).toEqual(baseBefore);
  expect(
    await (await request.get(conservativeUrl, { headers })).json(),
  ).toEqual(conservativeBefore);

  await selected.selectOption(conservativeId);
  await expect(
    page.getByRole('heading', { name: 'Hipóteses de Conservador' }),
  ).toBeVisible();
  await selected.selectOption(optimisticId);
  await expect(
    page.getByRole('heading', { name: 'Hipóteses de Otimista' }),
  ).toBeVisible();
  await expect(usdIncome.getByRole('cell')).toHaveText([
    'Entradas',
    '100,00 USD',
    '250,00 USD',
  ]);
  await edit.click();
  const newDate = shift(profileToday(), 21);
  await editor.getByLabel('Data prevista').fill(newDate);
  await editor.getByLabel('Recorrência').selectOption('monthly');
  await editor.getByLabel('Incluir na simulação').uncheck();
  await editor.getByRole('button', { name: 'Salvar hipótese' }).click();
  const revisedRow = page.getByRole('row').filter({ has: edit });
  await expect(revisedRow).toContainText(br(newDate));
  await expect(revisedRow).toContainText('Mensal');
  await expect(revisedRow).toContainText('Removida');
  await expect(usdIncome.getByRole('cell')).toHaveText([
    'Entradas',
    '100,00 USD',
    '0,00 USD',
  ]);
  const deleteTrigger = page.getByRole('button', {
    name: 'Excluir cenário',
    exact: true,
  });
  await deleteTrigger.click();
  await expect(
    page.getByRole('button', { name: 'Cancelar', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(deleteTrigger).toBeFocused();
  await page.keyboard.press('Enter');
  await page
    .getByRole('button', { name: 'Confirmar exclusão do cenário' })
    .click();
  await expect(page.getByRole('status')).toContainText('Cenário excluído.');
  await expect(page.getByLabel('Nome do cenário')).toBeFocused();
  await expect(
    selected.locator('option').filter({ hasText: /^Otimista/u }),
  ).toHaveCount(0);

  expect(await stableForecast()).toEqual(baseBefore);
  expect(
    await (await request.get(conservativeUrl, { headers })).json(),
  ).toEqual(conservativeBefore);
  expect(
    (
      await request.get(`${apiUrl}/api/v1/forecast/scenarios/${optimisticId}`, {
        headers,
      })
    ).status(),
  ).toBe(404);
});
