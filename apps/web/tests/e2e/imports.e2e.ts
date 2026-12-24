import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
  type Response as PageResponse,
} from '@playwright/test';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';

import { acquireSharedApiPort, stopSharedApi } from './support/shared-api-port';

const apiUrl = 'http://localhost:3101';
const token = randomBytes(32).toString('base64url');
const cookie = `__Host-seshat_session=${token}`;
let container: StartedPostgreSqlContainer | undefined;
let api: ChildProcess | undefined;
let releaseApiPort: (() => Promise<void>) | undefined;

/** Synthetic statement: headers no alias matches, one row with a bad date. */
const csv = [
  'Quando;O que;Quanto;Codigo',
  '05/10/2026;Mercado do bairro;-45,90;A1',
  '06/10/2026;Salário sintético;3000,00;A2',
  '32/13/2026;Linha com data ruim;10,00;A3',
].join('\n');

/**
 * A minimal synthetic XLSX (ZIP of the workbook parts), built here because
 * the web app does not depend on the importers package. Cells are inline
 * strings or numbers; there are no shared strings or styles.
 */
function xlsx(
  sheets: readonly { name: string; rows: readonly (string | number)[][] }[],
): Buffer {
  const xml = (text: string): string =>
    text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
  const head = '<?xml version="1.0" encoding="UTF-8"?>';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const cell = (
    value: string | number,
    row: number,
    column: number,
  ): string => {
    const reference = `${String.fromCharCode(65 + column)}${String(row)}`;
    return typeof value === 'number'
      ? `<c r="${reference}"><v>${String(value)}</v></c>`
      : `<c r="${reference}" t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
  };
  const parts: [string, string][] = [
    [
      '[Content_Types].xml',
      `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets
        .map(
          (_, index) =>
            `<Override PartName="/xl/worksheets/sheet${String(index + 1)}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        )
        .join('')}</Types>`,
    ],
    [
      '_rels/.rels',
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      'xl/workbook.xml',
      `${head}<workbook xmlns="${main}" xmlns:r="${rel}"><workbookPr/><sheets>${sheets
        .map(
          (sheet, index) =>
            `<sheet name="${xml(sheet.name)}" sheetId="${String(index + 1)}" r:id="rId${String(index + 1)}"/>`,
        )
        .join('')}</sheets></workbook>`,
    ],
    [
      'xl/_rels/workbook.xml.rels',
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map(
          (_, index) =>
            `<Relationship Id="rId${String(index + 1)}" Type="${rel}/worksheet" Target="worksheets/sheet${String(index + 1)}.xml"/>`,
        )
        .join('')}</Relationships>`,
    ],
    ...sheets.map((sheet, index): [string, string] => [
      `xl/worksheets/sheet${String(index + 1)}.xml`,
      `${head}<worksheet xmlns="${main}"><sheetData>${sheet.rows
        .map(
          (values, rowIndex) =>
            `<row r="${String(rowIndex + 1)}">${values
              .map((value, column) => cell(value, rowIndex + 1, column))
              .join('')}</row>`,
        )
        .join('')}</sheetData></worksheet>`,
    ]),
  ];
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [entryName, text] of parts) {
    const raw = Buffer.from(text, 'utf8');
    const body = deflateRawSync(raw);
    const name = Buffer.from(entryName, 'utf8');
    const checksum = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.byteLength + name.byteLength + body.byteLength;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Synthetic workbook: a summary sheet first, the statement on the second. */
const workbook = xlsx([
  {
    name: 'Resumo',
    rows: [
      ['Observação', 'Contagem'],
      ['Planilha sintética', 2],
    ],
  },
  {
    name: 'Lançamentos',
    rows: [
      ['Quando', 'O que', 'Quanto', 'Codigo'],
      ['05/10/2026', 'Feira sintética', -45.9, 'X1'],
      ['06/10/2026', 'Bônus sintético', 3000, 'X2'],
    ],
  },
]);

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
      [
        randomUUID(),
        randomUUID(),
        createHash('sha256').update(token).digest('hex'),
      ],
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

/** A synthetic text PDF: pages of [text, x, y from the top]. */
function pdf(
  pages: readonly (readonly (readonly [string, number, number])[])[],
): Buffer {
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${String(4 + index * 2)} 0 R`).join(' ')}] /Count ${String(pages.length)} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ...pages.flatMap((texts, index) => {
      const content = texts
        .map(
          ([text, x, y]) =>
            `BT /F1 10 Tf 1 0 0 1 ${String(x)} ${String(842 - y)} Tm (${text.replace(/[()]/gu, '\\$&')}) Tj ET`,
        )
        .join('\n');
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${String(5 + index * 2)} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
        `<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`,
      ];
    }),
  ];
  let text = '%PDF-1.4\n';
  const offsets = bodies.map((body, index) => {
    const offset = text.length;
    text += `${String(index + 1)} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return Buffer.from(
    `${text}xref\n0 ${String(bodies.length + 1)}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${String(bodies.length + 1)} /Root 1 0 R >>\nstartxref\n${String(text.length)}\n%%EOF\n`,
    'latin1',
  );
}

test('a CSV with unknown headers is mapped, saved as a template, previewed without touching the balance and discarded', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name: 'Conta de importação',
      typeKey: 'checking-account',
      initialBalance: '1000.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      color: null,
      description: null,
      icon: null,
      institution: null,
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
  expect(await balance()).toMatchObject({ amount: '1000.00' });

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
  await page.goto('/importacoes');
  await expect(
    page.getByRole('heading', { name: 'Importar extrato' }),
  ).toBeVisible();

  // 1. Account and file.
  await page.getByLabel('Conta', { exact: true }).selectOption(account.id);
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'extrato-sintetico.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csv, 'utf8'),
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();

  // 2. No alias matched: map every column by hand.
  const mapping = page.getByRole('heading', { name: '2. Mapear colunas' });
  await expect(mapping).toBeVisible();
  await expect(mapping).toBeFocused();
  await expect(
    page.getByRole('cell', { name: 'Mercado do bairro' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  await expect(
    page.getByText('Revise o mapeamento: há campos obrigatórios'),
  ).toBeVisible();
  await page
    .getByLabel('Data (obrigatório)')
    .selectOption({ label: 'Coluna A – Quando' });
  await page
    .getByLabel('Descrição (obrigatório)')
    .selectOption({ label: 'Coluna B – O que' });
  await page
    .getByLabel('Valor (obrigatório)')
    .selectOption({ label: 'Coluna C – Quanto' });
  await page
    .getByLabel('Identificador externo (opcional)')
    .selectOption({ label: 'Coluna D – Codigo' });
  await page
    .getByLabel('Separador decimal')
    .selectOption({ label: 'Vírgula decimal (1.234,56)' });
  await page
    .getByLabel('Formato da data')
    .selectOption({ label: 'dd/mm/aaaa' });

  // Save the mapping as a template.
  await page.getByRole('button', { name: 'Salvar como modelo' }).click();
  await page.getByLabel('Nome do modelo').fill('Banco sintético');
  await page.getByRole('button', { name: 'Salvar modelo' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Modelo “Banco sintético” salvo.',
  );
  const templates = await request.get(
    `${apiUrl}/api/v1/import-mapping-templates`,
    { headers },
  );
  expect(await templates.json()).toMatchObject({
    items: [{ format: 'csv', name: 'Banco sintético' }],
  });

  // 3. Send.
  const uploaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/imports' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  const batch = (await uploadResponse.json()) as {
    id: string;
    mappingTemplateId: string | null;
  };
  expect(batch.mappingTemplateId).not.toBeNull();

  // 4. Preview rows and the row error.
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();
  await expect(
    page.getByText('Nada foi lançado ainda: a prévia não altera saldos.'),
  ).toBeVisible();
  const rows = page.getByRole('table', { name: /Linhas da prévia/u });
  await expect(rows.getByRole('row')).toHaveCount(4);
  const groceries = rows.getByRole('row').filter({
    hasText: 'Mercado do bairro',
  });
  await expect(groceries).toContainText('05/10/2026');
  await expect(groceries).toContainText('Despesa');
  await expect(groceries).toContainText('45,90 BRL');
  await expect(groceries).toContainText('A1');
  await expect(
    rows.getByRole('row').filter({ hasText: 'Salário sintético' }),
  ).toContainText('3.000,00 BRL');
  await expect(
    rows.getByRole('row').filter({ hasText: 'Linha com data ruim' }),
  ).toContainText('Data: data inválida.');

  // 5. Nothing was posted: the balance is unchanged.
  expect(await balance()).toMatchObject({ amount: '1000.00' });

  // 6. Discard.
  page.on('dialog', (dialog) => {
    void dialog.accept();
  });
  await page.getByRole('button', { name: 'Descartar' }).click();
  await expect(page.getByRole('status')).toContainText(
    'Importação descartada. Nada foi lançado.',
  );
  const discarded = await request.get(`${apiUrl}/api/v1/imports/${batch.id}`, {
    headers,
  });
  expect(await discarded.json()).toMatchObject({
    batch: { status: 'discarded' },
  });
  expect(await balance()).toMatchObject({ amount: '1000.00' });
});

test('an XLSX statement on the second sheet is mapped, saved as a template, previewed, remapped with the template and discarded', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name: 'Conta de planilha',
      typeKey: 'checking-account',
      initialBalance: '1000.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      color: null,
      description: null,
      icon: null,
      institution: null,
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
  expect(await balance()).toMatchObject({ amount: '1000.00' });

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
  await page.goto('/importacoes');
  await expect(
    page.getByRole('heading', { name: 'Importar extrato' }),
  ).toBeVisible();

  // 1. Account and file.
  await page.getByLabel('Conta', { exact: true }).selectOption(account.id);
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'extrato-sintetico.xlsx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: workbook,
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();

  // 2. The first sheet is shown; pick the statement sheet and map it.
  const mapping = page.getByRole('heading', { name: '2. Mapear colunas' });
  await expect(mapping).toBeVisible();
  await expect(mapping).toBeFocused();
  const sheet = page.getByLabel('Planilha', { exact: true });
  await expect(sheet).toHaveValue('Resumo');
  await expect(
    page.getByRole('cell', { name: 'Planilha sintética' }),
  ).toBeVisible();
  await sheet.selectOption('Lançamentos');
  await expect(
    page.getByRole('cell', { name: 'Feira sintética' }),
  ).toBeVisible();
  await page
    .getByLabel('Data (obrigatório)')
    .selectOption({ label: 'Coluna A – Quando' });
  await page
    .getByLabel('Descrição (obrigatório)')
    .selectOption({ label: 'Coluna B – O que' });
  await page
    .getByLabel('Valor (obrigatório)')
    .selectOption({ label: 'Coluna C – Quanto' });
  await page
    .getByLabel('Identificador externo (opcional)')
    .selectOption({ label: 'Coluna D – Codigo' });
  await page
    .getByLabel('Formato da data')
    .selectOption({ label: 'dd/mm/aaaa' });

  // Save the mapping, with its sheet, as a template.
  await page.getByRole('button', { name: 'Salvar como modelo' }).click();
  await page.getByLabel('Nome do modelo').fill('Planilha sintética');
  await page.getByRole('button', { name: 'Salvar modelo' }).click();
  await expect(
    page.getByText('Modelo “Planilha sintética” salvo.'),
  ).toBeVisible();
  const templates = (await (
    await request.get(`${apiUrl}/api/v1/import-mapping-templates`, {
      headers,
    })
  ).json()) as { items: { id: string; format: string }[] };
  const saved = templates.items.filter((item) => item.format === 'xlsx');
  expect(saved).toMatchObject([
    { name: 'Planilha sintética', mapping: { sheet: 'Lançamentos' } },
  ]);
  const templateId = saved[0]?.id;

  // 3. Send.
  const uploadedResponse = (): Promise<PageResponse> =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/imports' &&
        response.request().method() === 'POST',
    );
  const uploaded = uploadedResponse();
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  const batch = (await uploadResponse.json()) as {
    id: string;
    mappingTemplateId: string | null;
  };
  expect(batch.mappingTemplateId).toBe(templateId);

  // 4. Read-only preview of the second sheet.
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();
  await expect(
    page.getByText('Nada foi lançado ainda: a prévia não altera saldos.'),
  ).toBeVisible();
  const rows = page.getByRole('table', { name: /Linhas da prévia/u });
  await expect(rows.getByRole('row')).toHaveCount(3);
  const market = rows.getByRole('row').filter({ hasText: 'Feira sintética' });
  await expect(market).toContainText('05/10/2026');
  await expect(market).toContainText('Despesa');
  await expect(market).toContainText('45,90 BRL');
  await expect(market).toContainText('X1');
  await expect(
    rows.getByRole('row').filter({ hasText: 'Bônus sintético' }),
  ).toContainText('3.000,00 BRL');
  expect(await balance()).toMatchObject({ amount: '1000.00' });

  // 5. Change the mapping: move away from the sheet, then apply the template.
  await page.getByRole('button', { name: 'Alterar mapeamento' }).click();
  await expect(mapping).toBeVisible();
  await sheet.selectOption('Resumo');
  await expect(
    page.getByRole('cell', { name: 'Feira sintética' }),
  ).toBeHidden();
  await page.getByLabel('Modelo salvo').selectOption({
    label: 'Planilha sintética',
  });
  await page.getByRole('button', { name: 'Aplicar modelo' }).click();
  await expect(
    page.getByText('Modelo “Planilha sintética” aplicado.'),
  ).toBeVisible();
  await expect(sheet).toHaveValue('Lançamentos');
  await expect(
    page.getByRole('cell', { name: 'Feira sintética' }),
  ).toBeVisible();
  await expect(page.getByLabel('Data (obrigatório)')).toHaveValue('0');

  const resent = uploadedResponse();
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  const resendResponse = await resent;
  expect(resendResponse.status()).toBe(201);
  const remapped = (await resendResponse.json()) as {
    id: string;
    mappingTemplateId: string | null;
  };
  expect(remapped.id).not.toBe(batch.id);
  expect(remapped.mappingTemplateId).toBe(templateId);
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();
  await expect(
    page.getByText('Nada foi lançado ainda: a prévia não altera saldos.'),
  ).toBeVisible();
  await expect(rows.getByRole('row')).toHaveCount(3);
  // The replaced preview was discarded.
  const replaced = await request.get(`${apiUrl}/api/v1/imports/${batch.id}`, {
    headers,
  });
  expect(await replaced.json()).toMatchObject({
    batch: { status: 'discarded' },
  });
  expect(await balance()).toMatchObject({ amount: '1000.00' });

  // 6. Discard.
  page.on('dialog', (dialog) => {
    void dialog.accept();
  });
  await page.getByRole('button', { name: 'Descartar' }).click();
  await expect(
    page.getByText('Importação descartada. Nada foi lançado.'),
  ).toBeVisible();
  const discarded = await request.get(
    `${apiUrl}/api/v1/imports/${remapped.id}`,
    { headers },
  );
  expect(await discarded.json()).toMatchObject({
    batch: { status: 'discarded' },
  });
  expect(await balance()).toMatchObject({ amount: '1000.00' });
});

test('a CSV preview is corrected, a row excluded and the batch confirmed once, linked to its import', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name: 'Conta de confirmação',
      typeKey: 'checking-account',
      initialBalance: '1000.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      color: null,
      description: null,
      icon: null,
      institution: null,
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
  expect(await balance()).toMatchObject({ amount: '1000.00' });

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
  await page.goto('/importacoes');

  // 1–2. Upload the CSV with one bad-date row and map it by hand.
  await page.getByLabel('Conta', { exact: true }).selectOption(account.id);
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'extrato-confirmacao.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csv, 'utf8'),
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
  await expect(
    page.getByRole('heading', { name: '2. Mapear colunas' }),
  ).toBeVisible();
  await page
    .getByLabel('Data (obrigatório)')
    .selectOption({ label: 'Coluna A – Quando' });
  await page
    .getByLabel('Descrição (obrigatório)')
    .selectOption({ label: 'Coluna B – O que' });
  await page
    .getByLabel('Valor (obrigatório)')
    .selectOption({ label: 'Coluna C – Quanto' });
  await page
    .getByLabel('Identificador externo (opcional)')
    .selectOption({ label: 'Coluna D – Codigo' });
  await page
    .getByLabel('Separador decimal')
    .selectOption({ label: 'Vírgula decimal (1.234,56)' });
  await page
    .getByLabel('Formato da data')
    .selectOption({ label: 'dd/mm/aaaa' });
  const uploaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/imports' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  const batch = (await (await uploaded).json()) as { id: string };

  // 3. The bad row blocks the confirmation.
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();
  const rows = page.getByRole('table', { name: /Linhas da prévia/u });
  await expect(rows.getByRole('row')).toHaveCount(4);
  await expect(
    page.getByText('1 linha incluída com problemas em toda a importação.'),
  ).toBeVisible();
  const confirmOpen = page.getByRole('button', { name: 'Revisar e confirmar' });
  await expect(confirmOpen).toBeDisabled();

  // "Only rows to fix" keeps the bad row and hides the others.
  await page.getByLabel('Mostrar só linhas com problemas a resolver').check();
  await expect(rows.getByRole('row')).toHaveCount(2);
  await page.getByLabel('Mostrar só linhas com problemas a resolver').uncheck();

  // 4. Fix the date: the row becomes valid, the balance does not change.
  const fixed = rows.getByRole('row').filter({
    hasText: 'Linha com data ruim',
  });
  await fixed.getByRole('button', { name: /^Corrigir linha \d+$/u }).click();
  await expect(
    page.getByRole('heading', { name: /^Corrigir linha \d+$/u }),
  ).toBeFocused();
  await page.getByLabel('Data', { exact: true }).fill('2026-10-07');
  await expect(page.getByLabel('Valor (BRL)')).toHaveValue('10,00');
  await page.getByRole('button', { name: 'Salvar linha' }).click();
  await expect(page.getByRole('status')).toContainText(
    /Linha \d+ salva e sem problemas\./u,
  );
  await expect(fixed).toContainText('07/10/2026');
  await expect(fixed).toContainText('Válida (corrigida)');
  await expect(
    page.getByText('Nenhuma linha incluída tem problemas.'),
  ).toBeVisible();
  expect(await balance()).toMatchObject({ amount: '1000.00' });

  // 5. Exclude the groceries row.
  const groceries = rows.getByRole('row').filter({
    hasText: 'Mercado do bairro',
  });
  await groceries
    .getByRole('button', { name: /^Excluir a linha \d+ da importação$/u })
    .click();
  await expect(page.getByRole('status')).toContainText(
    /Linha \d+ excluída: não será lançada\./u,
  );
  await expect(groceries).toContainText('Excluída');
  await expect(
    groceries.getByRole('button', { name: /^Incluir de novo a linha \d+$/u }),
  ).toBeFocused();
  const effects = page.getByRole('table', {
    name: 'Efeito previsto por conta e moeda',
  });
  await expect(effects).toContainText('+3.010,00 BRL');
  expect(await balance()).toMatchObject({ amount: '1000.00' });
  await expect(
    page.getByText('Nada foi lançado ainda: a prévia não altera saldos.'),
  ).toBeVisible();

  // 6. Final summary, then confirm.
  await expect(confirmOpen).toBeEnabled();
  await confirmOpen.click();
  await expect(
    page.getByRole('heading', { name: 'Confirmar importação' }),
  ).toBeFocused();
  await expect(page.getByText('Serão registrados')).toContainText(
    '2 lançamentos',
  );
  const confirmed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/imports/${batch.id}/confirm` &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  const confirmResponse = await confirmed;
  expect(confirmResponse.status()).toBe(200);
  const confirmKey = confirmResponse.request().headers()['idempotency-key'];
  const confirmBody = confirmResponse.request().postData();
  expect(confirmKey).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  await expect(
    page.getByRole('heading', { name: '4. Importação confirmada' }),
  ).toBeFocused();
  await expect(page.getByRole('status')).toContainText(
    '2 lançamentos importados.',
  );
  await expect(
    page.getByRole('link', { name: 'Ver o extrato da conta' }),
  ).toHaveAttribute('href', `/contas/${account.id}/movimentacoes`);
  await expect(
    page.getByRole('button', { name: 'Confirmar importação' }),
  ).toHaveCount(0);

  // 7. The API recorded the entries once, linked to the batch.
  expect(await balance()).toMatchObject({ amount: '4010.00' });
  const after = await request.get(`${apiUrl}/api/v1/imports/${batch.id}`, {
    headers,
  });
  const afterBody = (await after.json()) as {
    batch: { status: string; version: number };
  };
  expect(afterBody.batch.status).toBe('confirmed');
  const client = new Client({
    connectionString: container?.getConnectionUri(),
  });
  await client.connect();
  try {
    const linked = await client.query<{ import_batch_id: string | null }>(
      'SELECT import_batch_id FROM transactions WHERE account_id = $1',
      [account.id],
    );
    expect(linked.rows).toHaveLength(2);
    for (const entry of linked.rows)
      expect(entry.import_batch_id).toBe(batch.id);
  } finally {
    await client.end();
  }

  // A retry with the same key replays the answer; a new key is refused.
  const replay = await request.post(
    `${apiUrl}/api/v1/imports/${batch.id}/confirm`,
    {
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Idempotency-Key': confirmKey ?? randomUUID(),
      },
      data: confirmBody ?? '{}',
    },
  );
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ importedCount: 2 });
  const again = await request.post(
    `${apiUrl}/api/v1/imports/${batch.id}/confirm`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { version: afterBody.batch.version },
    },
  );
  expect([409, 422]).toContain(again.status());
  expect(await balance()).toMatchObject({ amount: '4010.00' });
});

test('a digital PDF warns about the pages to check and is corrected before it can be confirmed', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name: 'Conta do PDF',
      typeKey: 'checking-account',
      initialBalance: '1000.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      color: null,
      description: null,
      icon: null,
      institution: null,
    },
  });
  expect(created.status()).toBe(201);
  const account = (await created.json()) as { id: string };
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
  await page.goto('/importacoes');
  await page.getByLabel('Conta', { exact: true }).selectOption(account.id);
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'extrato.pdf',
    mimeType: 'application/pdf',
    buffer: pdf([
      [
        ['Data', 40, 100],
        ['Historico', 120, 100],
        ['Valor (R$)', 460, 100],
        ['05/12/2026', 40, 120],
        ['Mercado do PDF', 120, 120],
        ['-82,35', 465, 120],
        ['06/12/2026', 40, 134],
        ['Deposito do PDF', 120, 134],
        ['+50,00', 465, 134],
        ['07/12/2026', 40, 148],
        ['Sem sinal no PDF', 120, 148],
        ['10,00', 465, 148],
      ],
      [
        ['Informacoes gerais', 40, 100],
        ['Total da Construcao', 120, 120],
        ['-5,00', 465, 120],
      ],
    ]),
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
  await expect(page.getByRole('heading', { name: '2. Enviar' })).toBeVisible();
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();
  await expect(
    page.getByText('Página 2: nenhum lançamento foi reconhecido.'),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Página 2: 1 linha com nome de saldo ou total não foi importada (linha 2, contando do topo).',
    ),
  ).toBeVisible();
  const rows = page.getByRole('table', { name: /Linhas da prévia/u });
  await expect(rows.getByRole('row')).toHaveCount(4);
  const unclear = rows.getByRole('row').filter({ hasText: 'Sem sinal no PDF' });
  await expect(unclear).toContainText(
    'o extrato não informa se é entrada ou saída',
  );
  await expect(unclear).toContainText('Leitura incerta');
  const confirmOpen = page.getByRole('button', { name: 'Revisar e confirmar' });
  await expect(confirmOpen).toBeDisabled();

  // The direction is not suggested: the holder chooses it.
  await unclear.getByRole('button', { name: /^Corrigir linha \d+$/u }).click();
  await expect(page.getByLabel('Tipo', { exact: true })).toHaveValue('');
  await page.getByLabel('Tipo', { exact: true }).selectOption('expense');
  await page.getByRole('button', { name: 'Salvar linha' }).click();
  await expect(unclear).toContainText('Válida (corrigida)');
  await confirmOpen.click();
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  await expect
    .poll(async (): Promise<unknown> =>
      (
        await request.get(`${apiUrl}/api/v1/accounts/${account.id}/balance`, {
          headers,
        })
      ).json(),
    )
    .toMatchObject({ amount: '957.65' });
});

test('suspected and exact duplicates are compared, block the confirmation until decided and never touch the existing entries', async ({
  page,
  context,
  request,
}) => {
  const headers = { Cookie: cookie };
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name: 'Conta de duplicidades',
      typeKey: 'checking-account',
      initialBalance: '1000.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      color: null,
      description: null,
      icon: null,
      institution: null,
    },
  });
  expect(created.status()).toBe(201);
  const account = (await created.json()) as { id: string };
  const record = async (
    kind: 'income' | 'expense',
    amount: string,
    description: string,
    occurredAt: string,
  ): Promise<string> => {
    const response = await request.post(
      `${apiUrl}/api/v1/accounts/${account.id}/transactions`,
      {
        headers,
        data: {
          amount,
          currencyCode: 'BRL',
          currencyMinorUnitScale: 2,
          description,
          kind,
          observations: null,
          occurredAt,
        },
      },
    );
    expect(response.status()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  // Same date, kind, amount and description as the file's row A1: suspected.
  const market = await record(
    'expense',
    '45.90',
    'Mercado do bairro',
    '2026-10-05T12:00:00.000Z',
  );
  // Another description, but the file's row A2 carries its external id: exact.
  const salary = await record(
    'income',
    '3000.00',
    'Salário de outubro',
    '2026-10-06T12:00:00.000Z',
  );
  const database = async <T>(
    run: (client: Client) => Promise<T>,
  ): Promise<T> => {
    const client = new Client({
      connectionString: container?.getConnectionUri(),
    });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };
  // No API lets a manual entry carry an external id: set by SQL, it stands in for an earlier import.
  await database((client) =>
    client.query('UPDATE transactions SET external_id = $1 WHERE id = $2', [
      'A2',
      salary,
    ]),
  );
  interface Entry {
    id: string;
    description: string | null;
    amount: string;
    version: number;
    updated_at: Date;
    external_id: string | null;
    import_batch_id: string | null;
  }
  const entries = (): Promise<Entry[]> =>
    database(
      async (client) =>
        (
          await client.query<Entry>(
            'SELECT id, description, amount_minor_units::text AS amount, version, updated_at, external_id, import_batch_id FROM transactions WHERE account_id = $1 ORDER BY description',
            [account.id],
          )
        ).rows,
    );
  const existing = await entries();
  expect(existing).toHaveLength(2);
  const balance = async (): Promise<unknown> =>
    (
      await request.get(`${apiUrl}/api/v1/accounts/${account.id}/balance`, {
        headers,
      })
    ).json();
  expect(await balance()).toMatchObject({ amount: '3954.10' });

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
  await page.goto('/importacoes');

  // 1–2. Upload a statement whose first two rows repeat recorded entries.
  const statement = [
    'Quando;O que;Quanto;Codigo',
    '05/10/2026;Mercado do bairro;-45,90;A1',
    '06/10/2026;Salário sintético;3000,00;A2',
    '07/10/2026;Padaria sintética;-12,00;A5',
  ].join('\n');
  await page.getByLabel('Conta', { exact: true }).selectOption(account.id);
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'extrato-duplicidades.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(statement, 'utf8'),
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
  await expect(
    page.getByRole('heading', { name: '2. Mapear colunas' }),
  ).toBeVisible();
  await page
    .getByLabel('Data (obrigatório)')
    .selectOption({ label: 'Coluna A – Quando' });
  await page
    .getByLabel('Descrição (obrigatório)')
    .selectOption({ label: 'Coluna B – O que' });
  await page
    .getByLabel('Valor (obrigatório)')
    .selectOption({ label: 'Coluna C – Quanto' });
  await page
    .getByLabel('Identificador externo (opcional)')
    .selectOption({ label: 'Coluna D – Codigo' });
  await page
    .getByLabel('Separador decimal')
    .selectOption({ label: 'Vírgula decimal (1.234,56)' });
  await page
    .getByLabel('Formato da data')
    .selectOption({ label: 'dd/mm/aaaa' });
  const uploaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/imports' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  const batch = (await (await uploaded).json()) as { id: string };

  // 3. Both suspicions are shown, none discarded, and they block confirming.
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();
  const rows = page.getByRole('table', { name: /Linhas da prévia/u });
  await expect(rows.getByRole('row')).toHaveCount(4);
  await expect(
    page.getByText('2 possíveis duplicidades a decidir em toda a importação.'),
  ).toBeVisible();
  const groceries = rows.getByRole('row').filter({
    hasText: 'Mercado do bairro',
  });
  const wages = rows.getByRole('row').filter({ hasText: 'Salário sintético' });
  await expect(groceries).toContainText('Possível duplicidade: a decidir');
  await expect(wages).toContainText(
    'Duplicidade (mesmo identificador externo): a decidir',
  );
  const confirmOpen = page.getByRole('button', { name: 'Revisar e confirmar' });
  await expect(confirmOpen).toBeDisabled();
  await expect(
    page.getByText('Há 2 possíveis duplicidades sem decisão.'),
  ).toBeVisible();

  // "Only duplicates to decide" keeps the two suspicious rows.
  const onlyUndecided = page.getByLabel('Mostrar só duplicidades a decidir');
  await onlyUndecided.check();
  await expect(rows.getByRole('row')).toHaveCount(3);
  await onlyUndecided.uncheck();

  // 4. Compare the suspected row side by side and keep both.
  await groceries
    .getByRole('button', { name: /^Comparar e decidir a linha \d+$/u })
    .click();
  await expect(
    page.getByRole('heading', { name: /^Comparar linha \d+$/u }),
  ).toBeFocused();
  const comparison = page.getByRole('table', {
    name: /comparada com: Lançamento já registrado na conta/u,
  });
  await expect(
    comparison.getByRole('row').filter({ hasText: 'Valor' }),
  ).toContainText('Coincide (critério da regra)');
  await expect(
    comparison.getByRole('row').filter({ hasText: 'Descrição' }),
  ).toContainText('Mercado do bairro');
  await page.getByRole('button', { name: 'Salvar decisão' }).click();
  await expect(
    page.getByText('Escolha o que fazer com esta linha.'),
  ).toBeVisible();
  await page.getByRole('radio', { name: /^Manter ambas/u }).check();
  await page.getByLabel('Motivo (opcional)').fill('Duas compras no mesmo dia');
  await page.getByRole('button', { name: 'Salvar decisão' }).click();
  await expect(page.getByRole('status')).toContainText(
    /Linha \d+: decisão “Manter ambas” salva\./u,
  );
  await expect(groceries).toContainText('Possível duplicidade: Manter ambas');

  // 5. The exact one: keep the existing entry.
  await wages
    .getByRole('button', { name: /^Comparar e decidir a linha \d+$/u })
    .click();
  await expect(
    page.getByRole('table', {
      name: /comparada com: Lançamento já registrado na conta/u,
    }),
  ).toContainText('A2');
  await page.getByRole('radio', { name: /^Manter a existente/u }).check();
  await page.getByRole('button', { name: 'Salvar decisão' }).click();
  await expect(page.getByRole('status')).toContainText(
    /Linha \d+: decisão “Manter a existente” salva\./u,
  );
  await expect(wages).toContainText('Mantida a existente: não será lançada');
  await expect(
    page.getByText('Nenhuma possível duplicidade a decidir.'),
  ).toBeVisible();
  expect(await balance()).toMatchObject({ amount: '3954.10' });

  // 6. Confirm: two entries recorded, the kept row skipped.
  await expect(confirmOpen).toBeEnabled();
  await confirmOpen.click();
  await expect(
    page.getByRole('heading', { name: 'Confirmar importação' }),
  ).toBeFocused();
  const willRecord = page.getByText('Serão registrados');
  await expect(willRecord).toContainText('2 lançamentos');
  await expect(willRecord).toContainText(
    '1 linha mantida como existente não será importada.',
  );
  const confirmed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/imports/${batch.id}/confirm` &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  const confirmResponse = await confirmed;
  expect(confirmResponse.status()).toBe(200);
  expect(await confirmResponse.json()).toMatchObject({
    importedCount: 2,
    skippedCount: 1,
  });
  await expect(
    page.getByRole('heading', { name: '4. Importação confirmada' }),
  ).toBeFocused();
  await expect(page.getByRole('status')).toContainText(
    '2 lançamentos importados. 1 linha mantida como existente não foi importada.',
  );

  // 7. The existing entries are intact; the new ones are linked to the batch.
  expect(await balance()).toMatchObject({ amount: '3896.20' });
  const after = await entries();
  expect(after).toHaveLength(4);
  for (const before of existing)
    expect(after.find((entry) => entry.id === before.id)).toEqual(before);
  const imported = after.filter((entry) => entry.import_batch_id !== null);
  expect(imported.map((entry) => entry.description).sort()).toEqual([
    'Mercado do bairro',
    'Padaria sintética',
  ]);
  for (const entry of imported) {
    expect(entry.import_batch_id).toBe(batch.id);
    expect([market, salary]).not.toContain(entry.id);
  }
  expect(
    after.filter((entry) => entry.description === 'Salário sintético'),
  ).toHaveLength(0);
});

/* Reversal of a confirmed batch (US-080). */

const reversalCsv = [
  'Quando;O que;Quanto;Codigo',
  '05/10/2026;Mercado sintético;-45,90;R1',
  '06/10/2026;Salário sintético;3000,00;R2',
  '07/10/2026;Padaria sintética;-12,00;R3',
].join('\n');
const headers = { Cookie: cookie };

async function signIn(context: BrowserContext): Promise<void> {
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
}

async function createAccount(
  request: APIRequestContext,
  name: string,
): Promise<string> {
  const response = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers,
    data: {
      name,
      typeKey: 'checking-account',
      initialBalance: '1000.00',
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

async function balanceOf(
  request: APIRequestContext,
  accountId: string,
): Promise<string> {
  const response = await request.get(
    `${apiUrl}/api/v1/accounts/${accountId}/balance`,
    { headers },
  );
  return ((await response.json()) as { amount: string }).amount;
}

/** Uploads the synthetic statement straight to the API, in preview. */
async function stageBatch(
  request: APIRequestContext,
  accountId: string,
  fileName = 'extrato-reversao.csv',
  content = reversalCsv,
): Promise<{ id: string; version: number }> {
  const response = await request.post(`${apiUrl}/api/v1/imports`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    multipart: {
      accountId,
      mapping: JSON.stringify({
        columns: { amount: 2, date: 0, description: 1, externalId: 3 },
        dateFormat: 'dd/mm/yyyy',
        decimalConvention: 'pt-BR',
        headerRow: 1,
        version: 1,
      }),
      file: {
        name: fileName,
        mimeType: 'text/csv',
        buffer: Buffer.from(content, 'utf8'),
      },
    },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as { id: string; version: number };
}

async function postBatch(
  request: APIRequestContext,
  batch: { id: string; version: number },
  action: 'confirm' | 'reverse',
): Promise<{ id: string; version: number }> {
  const response = await request.post(
    `${apiUrl}/api/v1/imports/${batch.id}/${action}`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: {
        version: batch.version,
        // The synthetic statement has three entries.
        ...(action === 'reverse' ? { confirmedCount: 3 } : {}),
      },
    },
  );
  expect(response.status()).toBe(200);
  return ((await response.json()) as { batch: { id: string; version: number } })
    .batch;
}

/** The entries a batch recorded, by description. */
async function entryIds(batchId: string): Promise<Map<string, string>> {
  const client = new Client({
    connectionString: container?.getConnectionUri(),
  });
  await client.connect();
  try {
    const result = await client.query<{ id: string; description: string }>(
      'SELECT id, description FROM transactions WHERE import_batch_id = $1',
      [batchId],
    );
    return new Map(result.rows.map((row) => [row.description, row.id]));
  } finally {
    await client.end();
  }
}

async function changeLifecycle(
  request: APIRequestContext,
  transactionId: string,
  action: 'archive' | 'move-to-trash',
): Promise<void> {
  const response = await request.patch(
    `${apiUrl}/api/v1/transactions/${transactionId}/lifecycle`,
    { headers, data: { action } },
  );
  expect(response.ok()).toBe(true);
}

/** Chooses the synthetic statement and asks for its analysis. */
async function analyzeStatement(page: Page, fileName: string): Promise<void> {
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: fileName,
    mimeType: 'text/csv',
    buffer: Buffer.from(reversalCsv, 'utf8'),
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
}

/** Maps the columns of the synthetic statement by hand. */
async function mapColumns(page: Page): Promise<void> {
  await page
    .getByLabel('Data (obrigatório)')
    .selectOption({ label: 'Coluna A – Quando' });
  await page
    .getByLabel('Descrição (obrigatório)')
    .selectOption({ label: 'Coluna B – O que' });
  await page
    .getByLabel('Valor (obrigatório)')
    .selectOption({ label: 'Coluna C – Quanto' });
  await page
    .getByLabel('Separador decimal')
    .selectOption({ label: 'Vírgula decimal (1.234,56)' });
  await page
    .getByLabel('Formato da data')
    .selectOption({ label: 'dd/mm/aaaa' });
}

/** Analyzes the synthetic statement and maps it, ready to be sent. */
async function mapThroughScreen(
  page: Page,
  accountId: string,
  fileName: string,
): Promise<void> {
  await page.goto('/importacoes');
  await page.getByLabel('Conta', { exact: true }).selectOption(accountId);
  await analyzeStatement(page, fileName);
  await mapColumns(page);
}

/** Uploads the synthetic statement through the screen, up to the preview. */
async function uploadThroughScreen(
  page: Page,
  accountId: string,
  fileName: string,
): Promise<{ id: string; version: number }> {
  await mapThroughScreen(page, accountId, fileName);
  return sendStatement(page);
}

/** Sends the mapped statement; the batch the API staged. */
async function sendStatement(
  page: Page,
): Promise<{ id: string; version: number }> {
  const uploaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/imports' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  return (await (await uploaded).json()) as { id: string; version: number };
}

/** The row of a file in the import history. */
function historyRow(page: Page, fileName: string): Locator {
  return page
    .getByRole('table', { name: 'Histórico de importações' })
    .getByRole('row')
    .filter({ hasText: fileName });
}

/** Says that the upload of a replaced file is still running. */
function previousUpload(page: Page): Locator {
  return page.getByRole('status').filter({
    hasText:
      'O envio anterior continua. Se for concluído, aparecerá no histórico.',
  });
}

/** Where the owner types how many entries the reversal withdraws. */
function reversalCount(page: Page): Locator {
  return page.getByLabel(/^Digite a quantidade de lançamentos a reverter/u);
}

/** Holds a response until the test lets it go. */
function gate(): { open: () => void; opened: Promise<void> } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolveGate) => {
    open = resolveGate;
  });
  return { open, opened };
}

/** No horizontal page scroll at the supported widths. */
async function expectNoOverflow(page: Page): Promise<void> {
  const original = page.viewportSize();
  for (const width of [390, 1024, 1366]) {
    await page.setViewportSize({ height: 900, width });
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow, `overflow at ${String(width)}px`).toBeLessThanOrEqual(0);
  }
  if (original !== null) await page.setViewportSize(original);
}

test('a confirmed import shows its impact, is blocked by a refund and is reversed once even when the response is lost', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta de reversão');
  await signIn(context);

  // Confirm through the screen to reach the reversal from the outcome.
  const { id: batchId } = await uploadThroughScreen(
    page,
    accountId,
    'extrato-reversao.csv',
  );
  await page.getByRole('button', { name: 'Revisar e confirmar' }).click();
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  await expect(
    page.getByRole('heading', { name: '4. Importação confirmada' }),
  ).toBeVisible();
  expect(await balanceOf(request, accountId)).toBe('3942.10');

  // One entry archived, one in the trash, and a refund of the expense.
  const entries = await entryIds(batchId);
  const market = entries.get('Mercado sintético') ?? '';
  await changeLifecycle(
    request,
    entries.get('Salário sintético') ?? '',
    'archive',
  );
  await changeLifecycle(
    request,
    entries.get('Padaria sintética') ?? '',
    'move-to-trash',
  );
  const refunded = await request.post(
    `${apiUrl}/api/v1/transactions/${market}/refunds`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: {
        accountId,
        amount: '20.00',
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: 'Reembolso sintético',
        occurredAt: '2026-10-08T12:00:00.000Z',
      },
    },
  );
  expect(refunded.status()).toBe(201);
  const refund = (await refunded.json()) as { entryTransactionId: string };
  expect(await balanceOf(request, accountId)).toBe('3974.10');

  // 1. The refund prevents the reversal: explained, linked, no action.
  const refundLink =
    /^Abrir o lançamento: Receita · 20,00 BRL · Reembolso sintético \(08\/10\/2026\), ligado a Mercado sintético/u;
  await page
    .getByRole('link', { name: 'Ver impacto e reverter a importação' })
    .click();
  // The dev server compiles the page and its route on the first visit.
  await expect(page).toHaveURL(`/importacoes/${batchId}/reverter`, {
    timeout: 30_000,
  });
  await expect(
    page.getByRole('heading', { name: 'O que impede a reversão' }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Reembolso' })).toBeVisible();
  await expect(page.getByRole('link', { name: refundLink })).toHaveAttribute(
    'href',
    `/contas/${accountId}/movimentacoes#${refund.entryTransactionId}`,
  );
  await expect(
    page.getByText('Se a despesa estiver na lixeira', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Continuar para a confirmação' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Reverter importação' }),
  ).toHaveCount(0);
  await expectNoOverflow(page);
  expect(await balanceOf(request, accountId)).toBe('3974.10');

  // The link reaches the refund in the journal.
  await page.getByRole('link', { name: refundLink }).click();
  const refundCard = page.locator(`[id="${refund.entryTransactionId}"]`);
  await expect(refundCard).toBeFocused({ timeout: 30_000 });
  await expect(refundCard).toContainText('Reembolso sintético');
  await page.goBack();
  await expect(
    page.getByRole('heading', { name: 'O que impede a reversão' }),
  ).toBeVisible();

  // 2. Once the refund is in the trash, the impact offers the reversal.
  await changeLifecycle(request, refund.entryTransactionId, 'move-to-trash');
  expect(await balanceOf(request, accountId)).toBe('3954.10');
  await page.getByRole('button', { name: 'Verificar de novo' }).click();
  await expect(
    page.getByRole('heading', { name: 'Impacto da reversão' }),
  ).toBeFocused();
  await expect(
    page.getByText('Serão revertidos 3 lançamentos desta importação.', {
      exact: false,
    }),
  ).toContainText('arquivados e os que estão na lixeira');
  await expect(
    page.getByText('1 lançamento que está na lixeira não poderá mais', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    page.getByText('Nada é desfeito no banco', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText('não tem restauração em 30 dias', { exact: false }),
  ).toBeVisible();

  // 3. Explicit confirmation; cancelling gives the focus back.
  const open = page.getByRole('button', {
    name: 'Continuar para a confirmação',
  });
  await open.click();
  await expect(
    page.getByRole('heading', { name: 'Confirmar reversão' }),
  ).toBeFocused();
  await page.getByRole('button', { name: 'Cancelar' }).click();
  await expect(open).toBeFocused();
  await open.click();
  const submit = page.getByRole('button', { name: 'Reverter importação' });
  await expect(submit).toBeDisabled();
  await reversalCount(page).fill('3');
  await expect(submit).toBeEnabled();
  await expectNoOverflow(page);

  // 4. The first response is lost after the API reversed the batch.
  const keys: (string | undefined)[] = [];
  await page.route(`**/api/imports/${batchId}/reverse`, async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 1) {
      expect((await route.fetch()).status()).toBe(200);
      await route.abort('connectionreset');
      return;
    }
    await route.continue();
  });
  await submit.click();
  const lost = page.getByText('Não foi possível saber se a reversão', {
    exact: false,
  });
  await expect(lost).toBeFocused({ timeout: 30_000 });
  expect(await balanceOf(request, accountId)).toBe('1000.00');

  // 5. The retry reuses the key and shows the original result.
  await submit.click();
  await expect(
    page.getByRole('heading', { name: 'Importação revertida' }),
  ).toBeFocused();
  await expect(page.getByRole('status')).toContainText(
    '3 lançamentos revertidos.',
  );
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeDefined();
  expect(keys[1]).toBe(keys[0]);
  await expect(page.getByText('Revertida', { exact: true })).toBeVisible();
  expect(await balanceOf(request, accountId)).toBe('1000.00');
  await expectNoOverflow(page);

  // 6. A later visit shows the reversed batch and no action.
  await page.reload();
  await expect(page.getByRole('status')).toContainText(
    'Esta importação está revertida.',
  );
  await expect(page.getByText('Revertida', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Continuar para a confirmação' }),
  ).toHaveCount(0);
});

test('a balance adjustment recorded while the reversal is being confirmed prevents it, and loading failures are recoverable', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta conciliada');
  const batch = await postBatch(
    request,
    await stageBatch(request, accountId),
    'confirm',
  );
  await signIn(context);

  // The first read fails; trying again recovers.
  const impactPattern = `**/api/imports/${batch.id}/reversal-impact`;
  await page.route(impactPattern, (route) =>
    route.fulfill({ json: { error: 'unavailable' }, status: 503 }),
  );
  await page.goto(`/importacoes/${batch.id}/reverter`);
  await expect(
    page.getByText('Não foi possível carregar a importação.'),
  ).toBeVisible();
  await page.unroute(impactPattern);
  await page.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(
    page.getByRole('heading', { name: 'Impacto da reversão' }),
  ).toBeFocused();
  await page
    .getByRole('button', { name: 'Continuar para a confirmação' })
    .click();
  await reversalCount(page).fill('3');

  // Meanwhile the balance is reconciled, counting on the imported entries.
  const adjusted = await request.post(
    `${apiUrl}/api/v1/accounts/${accountId}/balance-adjustments`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: {
        justification: 'Conferência sintética',
        occurredAt: '2026-10-09T12:00:00.000Z',
        reportedBalance: '3900.00',
      },
    },
  );
  expect(adjusted.status()).toBe(201);
  const adjustment = (await adjusted.json()) as { transactionId: string };

  await page.getByRole('button', { name: 'Reverter importação' }).click();
  const refusal = page.getByText('Nada foi revertido: um registro feito', {
    exact: false,
  });
  await expect(refusal).toBeFocused({ timeout: 30_000 });
  await expect(
    page.getByRole('heading', { name: 'Ajuste de saldo' }),
  ).toBeVisible();
  await expect(
    page.getByText('Isso muda o saldo da conta', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Reverter importação' }),
  ).toHaveCount(0);
  expect(await balanceOf(request, accountId)).toBe('3900.00');

  // An expired session says so and offers to sign in again.
  await page.route(impactPattern, (route) =>
    route.fulfill({ json: { error: 'unauthorized' }, status: 401 }),
  );
  await page.getByRole('button', { name: 'Verificar de novo' }).click();
  await expect(
    page.getByText('Seu acesso expirou.', { exact: false }),
  ).toBeFocused();
  await expect(
    page.getByRole('link', { name: 'Entre novamente' }),
  ).toHaveAttribute('href', '/entrar');

  // The link reaches the adjustment, named in pt-BR; trashing it there
  // changes the balance and clears the way.
  await page.unroute(impactPattern);
  await page.reload();
  await page
    .getByRole('link', {
      name: 'Abrir o lançamento: Despesa · 42,10 BRL · Ajuste de saldo (09/10/2026)',
    })
    .click();
  const card = page.locator(`[id="${adjustment.transactionId}"]`);
  await expect(card).toBeFocused({ timeout: 30_000 });
  await expect(card).toContainText('Ajuste de saldo');
  await expect(card).not.toContainText('Balance reconciliation');
  await card.getByRole('button', { name: 'Mover para a lixeira' }).click();
  await expect(
    page.getByText('Movimentação movida para a lixeira.', { exact: false }),
  ).toBeVisible({ timeout: 30_000 });
  expect(await balanceOf(request, accountId)).toBe('3942.10');
  await page.goBack();
  await expect(
    page.getByRole('button', { name: 'Continuar para a confirmação' }),
  ).toBeVisible();
});

test('a preview whose batch was reversed elsewhere no longer says that nothing was posted', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta de outra aba');
  await signIn(context);
  const batch = await uploadThroughScreen(
    page,
    accountId,
    'extrato-reversao.csv',
  );
  const exclude = page
    .getByRole('button', { name: /^Excluir a linha \d+ da importação$/u })
    .first();
  await expect(exclude).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Alterar mapeamento' }),
  ).toBeVisible();

  const confirmed = await postBatch(request, batch, 'confirm');
  await postBatch(request, confirmed, 'reverse');
  await exclude.click();

  await expect(
    page.getByText('foi confirmada e depois revertida', { exact: false }),
  ).toBeVisible();
  await expect(page.getByText('Nada foi lançado ainda')).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Alterar mapeamento' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Importar outro arquivo' }),
  ).toBeVisible();
  expect(await balanceOf(request, accountId)).toBe('1000.00');
});

test('a stale version is explained even when the impact cannot be read again, the next attempt uses a new key, and a double click sends one request', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta de conflito');
  const batch = await postBatch(
    request,
    await stageBatch(request, accountId),
    'confirm',
  );
  await signIn(context);
  await page.goto(`/importacoes/${batch.id}/reverter`);
  const open = page.getByRole('button', {
    name: 'Continuar para a confirmação',
  });
  const count = reversalCount(page);
  const submit = page.getByRole('button', { name: 'Reverter importação' });
  await expect(open).toBeVisible({ timeout: 30_000 });

  // No API changes a confirmed batch but its reversal, so the conflict is
  // simulated; the last request of this test reaches the real API.
  const sent: { key: string | undefined; version: number }[] = [];
  const reversePattern = `**/api/imports/${batch.id}/reverse`;
  await page.route(reversePattern, async (route) => {
    const body = route.request().postDataJSON() as { version: number };
    sent.push({
      key: route.request().headers()['idempotency-key'],
      version: body.version,
    });
    await route.fulfill({
      json: { code: 'IMPORT_BATCH_VERSION_CONFLICT', error: 'conflict' },
      status: 409,
    });
  });
  const impactPattern = `**/api/imports/${batch.id}/reversal-impact`;
  await page.route(impactPattern, (route) =>
    route.fulfill({ json: { error: 'unavailable' }, status: 503 }),
  );
  await open.click();
  await count.fill('3');
  await submit.click();

  // The refusal stays although the refresh failed, without its hint.
  const refusal = page.getByText('mudou em outra aba ou sessão', {
    exact: false,
  });
  await expect(refusal).toBeFocused();
  await expect(refusal).not.toContainText('O impacto foi atualizado');
  await expect(
    page.getByText('Não foi possível carregar a importação.'),
  ).toBeVisible();

  // The refreshed impact carries a newer version.
  await page.unroute(impactPattern);
  await page.route(impactPattern, async (route) => {
    const response = await route.fetch();
    const impact = (await response.json()) as { batch: { version: number } };
    impact.batch.version += 1;
    await route.fulfill({ json: impact, response });
  });
  await page.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(refusal).toContainText('O impacto foi atualizado');
  await open.click();
  await count.fill('3');
  await submit.click();
  await expect(refusal).toBeFocused();
  expect(sent).toHaveLength(2);
  expect(sent[1]?.version).toBe((sent[0]?.version ?? 0) + 1);
  expect(sent[0]?.key).toBeDefined();
  expect(sent[1]?.key).toBeDefined();
  expect(sent[1]?.key).not.toBe(sent[0]?.key);
  expect(await balanceOf(request, accountId)).toBe('3942.10');

  // Two clicks in the same tick send a single request.
  await page.unroute(reversePattern);
  await page.unroute(impactPattern);
  await page.reload();
  await open.click();
  await count.fill('3');
  let requests = 0;
  page.on('request', (outgoing) => {
    if (new URL(outgoing.url()).pathname === `/api/imports/${batch.id}/reverse`)
      requests += 1;
  });
  await submit.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(
    page.getByRole('heading', { name: 'Importação revertida' }),
  ).toBeFocused({ timeout: 30_000 });
  expect(requests).toBe(1);
  expect(await balanceOf(request, accountId)).toBe('1000.00');
});

test('a batch reversed elsewhere during the confirmation is shown as reversed', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta revertida fora');
  const batch = await postBatch(
    request,
    await stageBatch(request, accountId),
    'confirm',
  );
  await signIn(context);
  await page.goto(`/importacoes/${batch.id}/reverter`);
  await page
    .getByRole('button', { name: 'Continuar para a confirmação' })
    .click({ timeout: 30_000 });
  await reversalCount(page).fill('3');
  await postBatch(request, batch, 'reverse');
  await page.getByRole('button', { name: 'Reverter importação' }).click();
  await expect(
    page.getByRole('heading', { name: 'Importação revertida' }),
  ).toBeFocused({ timeout: 30_000 });
  await expect(page.getByRole('status')).toContainText(
    'Esta importação está revertida.',
  );
  await expect(page.getByText('Revertida', { exact: true })).toBeVisible();
  expect(await balanceOf(request, accountId)).toBe('1000.00');
});

test('a goal contribution and the refund of a trashed expense prevent the reversal, each with its own steps', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta com vínculos');
  const refundAccountId = await createAccount(request, 'Conta do reembolso');
  const batch = await postBatch(
    request,
    await stageBatch(request, accountId),
    'confirm',
  );
  const entries = await entryIds(batch.id);
  const market = entries.get('Mercado sintético') ?? '';
  const salary = entries.get('Salário sintético') ?? '';
  const goal = await request.post(`${apiUrl}/api/v1/goals`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: {
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      links: [],
      mode: 'free',
      name: 'Meta sintética',
      target: '500.00',
    },
  });
  expect(goal.status()).toBe(201);
  const goalId = ((await goal.json()) as { id: string }).id;
  const contributed = await request.put(
    `${apiUrl}/api/v1/goal-contributions/${salary}`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { expectedVersion: 0, lines: [{ amount: '100.00', goalId }] },
    },
  );
  expect(contributed.ok()).toBe(true);
  const refunded = await request.post(
    `${apiUrl}/api/v1/transactions/${market}/refunds`,
    {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: {
        accountId: refundAccountId,
        amount: '20.00',
        currencyCode: 'BRL',
        currencyMinorUnitScale: 2,
        description: 'Reembolso sintético',
        occurredAt: '2026-10-08T12:00:00.000Z',
      },
    },
  );
  expect(refunded.status()).toBe(201);
  const refund = (await refunded.json()) as { entryTransactionId: string };
  await changeLifecycle(request, market, 'move-to-trash');
  const before = await balanceOf(request, accountId);

  await signIn(context);
  // The impact does not wait for the name of the blocking entry.
  const names = gate();
  await page.route(
    `**/api/transactions/${refund.entryTransactionId}`,
    async (route) => {
      await names.opened;
      await route.continue();
    },
  );
  await page.goto(`/importacoes/${batch.id}/reverter`);
  await expect(
    page.getByRole('heading', { name: 'O que impede a reversão' }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    page.getByRole('link', {
      name: /^Abrir as movimentações da conta: Reembolso ou compensação/u,
    }),
  ).toBeVisible();
  names.open();
  await expect(
    page.getByRole('heading', { name: 'Contribuição para meta' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: /^Abrir a meta: Salário sintético/u }),
  ).toHaveAttribute('href', `/metas#${goalId}`);
  await expect(page.getByRole('heading', { name: 'Reembolso' })).toBeVisible();
  await expect(
    page.getByText('Se a despesa estiver na lixeira', { exact: false }),
  ).toContainText('lançamento do reembolso');
  // The refund was recorded in another account: the link goes there.
  await expect(
    page.getByRole('link', {
      name: /^Abrir o lançamento: Receita · 20,00 BRL · Reembolso sintético/u,
    }),
  ).toHaveAttribute(
    'href',
    `/contas/${refundAccountId}/movimentacoes#${refund.entryTransactionId}`,
  );
  await expect(
    page.getByRole('button', { name: 'Continuar para a confirmação' }),
  ).toHaveCount(0);
  await expectNoOverflow(page);
  expect(await balanceOf(request, accountId)).toBe(before);
});

test('an import left in preview is found in the history, resumed, confirmed and reversed, and the list follows its status', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(180_000);
  const accountId = await createAccount(request, 'Conta do histórico');
  await signIn(context);
  const { id: batchId } = await uploadThroughScreen(
    page,
    accountId,
    'extrato-historico.csv',
  );
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();

  // Leave and come back: the preview is in the list and can be resumed.
  await page.goto('/contas');
  await page.goto('/importacoes');
  const row = page
    .getByRole('table', { name: 'Histórico de importações' })
    .getByRole('row')
    .filter({ hasText: 'extrato-historico.csv' });
  await expect(row).toContainText('Prévia pronta', { timeout: 30_000 });
  await expect(row).toContainText('Conta do histórico');
  await expect(row).toContainText('3 linhas: 3 válidas');
  await expect(row).toContainText('Enviada em');
  await expectNoOverflow(page);
  await row.getByRole('button', { name: /^Continuar revisão/u }).click();
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeFocused();
  await expect(page.getByText('Conta: Conta do histórico')).toBeVisible();
  await expect(
    page.getByRole('table', { name: /Linhas da prévia/u }).getByRole('row'),
  ).toHaveCount(4);
  await expect(
    page.getByRole('button', { name: 'Alterar mapeamento' }),
  ).toHaveCount(0);

  // Leaving the resumed preview keeps it; resume again and confirm.
  await page.getByRole('button', { name: 'Voltar às importações' }).click();
  await expect(row).toContainText('Prévia pronta');
  await row.getByRole('button', { name: /^Continuar revisão/u }).click();
  await page.getByRole('button', { name: 'Revisar e confirmar' }).click();
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  await expect(
    page.getByRole('heading', { name: '4. Importação confirmada' }),
  ).toBeFocused();
  expect(await balanceOf(request, accountId)).toBe('3942.10');

  // Leave again: the confirmed batch leads to its reversal.
  await page.goto('/contas');
  await page.goto('/importacoes');
  await expect(row).toContainText('Confirmada em');
  const reversal = row.getByRole('link', { name: /^Ver impacto e reverter/u });
  await expect(reversal).toHaveAttribute(
    'href',
    `/importacoes/${batchId}/reverter`,
  );
  await reversal.click();
  await page
    .getByRole('button', { name: 'Continuar para a confirmação' })
    .click({ timeout: 30_000 });
  await reversalCount(page).fill('3');
  await page.getByRole('button', { name: 'Reverter importação' }).click();
  await expect(
    page.getByRole('heading', { name: 'Importação revertida' }),
  ).toBeFocused({ timeout: 30_000 });
  expect(await balanceOf(request, accountId)).toBe('1000.00');

  await page.getByRole('link', { name: 'Importar um arquivo' }).click();
  await expect(row).toContainText('Revertida em', { timeout: 30_000 });
  await expect(row.getByRole('link')).toHaveCount(0);
  await expect(row.getByRole('button')).toHaveCount(0);
});

test('the import history is paged by keyboard and explains empty, failed and expired states', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta de páginas');
  for (let index = 0; index < 11; index += 1)
    await stageBatch(request, accountId);
  await signIn(context);
  await page.goto('/importacoes');
  const heading = page.getByRole('heading', {
    name: 'Histórico de importações',
  });
  const rows = page
    .getByRole('table', { name: 'Histórico de importações' })
    .getByRole('row');
  await expect(rows).toHaveCount(11, { timeout: 30_000 });
  const newer = page.getByRole('button', { name: 'Mais recentes' });
  const older = page.getByRole('button', { name: 'Mais antigas' });
  await expect(newer).toBeDisabled();
  await older.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(/^Mostrando 11–/u)).toBeVisible();
  await expect(heading).toBeFocused();

  // A failed page keeps the list and can be tried again.
  const pattern = /\/api\/imports\?/u;
  await page.route(pattern, (route) =>
    route.fulfill({ json: { error: 'unavailable' }, status: 503 }),
  );
  await newer.click();
  const failure = page.getByText(
    'Não foi possível carregar o histórico de importações.',
  );
  await expect(failure).toBeVisible();
  await expect(rows.nth(1)).toBeVisible();
  await page.unroute(pattern);
  await failure.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(page.getByText(/^Mostrando 1–10 de/u)).toBeVisible();
  await expect(failure).toHaveCount(0);

  // A page that arrives after a preview was resumed changes nothing.
  const late = gate();
  await page.route(/\/api\/imports\?offset=10/u, async (route) => {
    await late.opened;
    await route.continue();
  });
  await older.click();
  await rows
    .nth(1)
    .getByRole('button', { name: /^Continuar revisão/u })
    .click();
  const preview = page.getByRole('heading', {
    name: '3. Prévia da importação',
  });
  await expect(preview).toBeFocused();
  const arrived = page.waitForResponse(/\/api\/imports\?offset=10/u);
  late.open();
  await (await arrived).finished();
  await expect(
    page.getByRole('button', { name: 'Revisar e confirmar' }),
  ).toBeVisible();
  await expect(preview).toBeFocused();
  await page.getByRole('button', { name: 'Voltar às importações' }).click();
  await expect(page.getByText(/^Mostrando 1–10 de/u)).toBeVisible();

  await page.route(pattern, (route) =>
    route.fulfill({ json: { items: [], limit: 10, offset: 0, totalCount: 0 } }),
  );
  await page.reload();
  await expect(page.getByText('Nenhuma importação ainda.')).toBeVisible();

  await page.unroute(pattern);
  await page.route(pattern, (route) =>
    route.fulfill({ json: { error: 'unauthorized' }, status: 401 }),
  );
  await page.reload();
  await expect(page.getByText('Seu acesso expirou.')).toBeFocused();
});

test('a resumed preview offers the confirmation only after its rows and summary load', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta da retomada');
  const batch = await stageBatch(request, accountId, 'extrato-retomada.csv');
  const detailsResponse = await request.get(
    `${apiUrl}/api/v1/imports/${batch.id}`,
    { headers },
  );
  const staged = (await detailsResponse.json()) as {
    rows: { items: { id: string; description: string }[] };
  };
  const market = staged.rows.items.find(
    (row) => row.description === 'Mercado sintético',
  );
  const excluded = await request.post(
    `${apiUrl}/api/v1/imports/${batch.id}/rows/${market?.id ?? ''}/exclude`,
    { headers, data: { version: batch.version } },
  );
  expect(excluded.ok()).toBe(true);

  await signIn(context);
  await page.goto('/importacoes');
  await expect(
    page.getByText('Uma prévia sem alterações por 7 dias é descartada', {
      exact: false,
    }),
  ).toBeVisible();
  const pattern = new RegExp(`/api/imports/${batch.id}\\?`, 'u');
  await page.route(pattern, (route) =>
    route.fulfill({ json: { error: 'unavailable' }, status: 503 }),
  );
  await historyRow(page, 'extrato-retomada.csv')
    .getByRole('button', { name: /^Continuar revisão/u })
    .click({ timeout: 30_000 });
  const failure = page.getByText(
    'Não foi possível carregar as linhas da prévia.',
  );
  await expect(failure).toBeVisible();
  await expect(page.getByText('extrato-retomada.csv')).toBeVisible();
  const confirm = page.getByRole('button', { name: 'Revisar e confirmar' });
  await expect(confirm).toHaveCount(0);
  await expect(page.getByText('Pronto para confirmar')).toHaveCount(0);

  await page.unroute(pattern);
  await failure.getByRole('button', { name: 'Tentar novamente' }).click();
  await expect(
    page.getByText('Pronto para confirmar: 2 lançamentos.'),
  ).toBeVisible();
  await expect(
    page.getByText('O arquivo não fica guardado.', { exact: false }),
  ).toBeVisible();
  await confirm.click();
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  await expect(
    page.getByRole('heading', { name: '4. Importação confirmada' }),
  ).toBeFocused();
  // Without the excluded 45.90 expense.
  expect(await balanceOf(request, accountId)).toBe('3988.00');
});

test('late responses never replace the preview on screen nor change what is confirmed', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const lateAccountId = await createAccount(request, 'Conta A atrasada');
  const accountId = await createAccount(request, 'Conta B retomada');
  const lateBatch = await stageBatch(request, lateAccountId, 'lote-a.csv');
  const batch = await stageBatch(request, accountId, 'lote-b.csv');
  await signIn(context);

  const rowsOfA = gate();
  const patternOfA = new RegExp(`/api/imports/${lateBatch.id}\\?`, 'u');
  await page.route(patternOfA, async (route) => {
    await rowsOfA.opened;
    await route.continue();
  });
  const analysis = gate();
  await page.route('**/api/imports/inspect', async (route) => {
    await analysis.opened;
    await route.continue();
  });

  await page.goto('/importacoes');
  await historyRow(page, 'lote-a.csv')
    .getByRole('button', { name: /^Continuar revisão/u })
    .click({ timeout: 30_000 });
  await expect(page.getByText('Conta: Conta A atrasada')).toBeVisible();
  await page.getByRole('button', { name: 'Voltar às importações' }).click();

  // A file analysis is still running when the other preview is resumed.
  await page.getByLabel('Conta', { exact: true }).selectOption(accountId);
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'outro.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(reversalCsv, 'utf8'),
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
  await expect(
    page.getByRole('button', { name: 'Analisando arquivo…' }),
  ).toBeDisabled();
  await historyRow(page, 'lote-b.csv')
    .getByRole('button', { name: /^Continuar revisão/u })
    .click();
  await expect(
    page.getByRole('button', { name: 'Revisar e confirmar' }),
  ).toBeVisible();

  const arrived = Promise.all([
    page.waitForResponse(patternOfA),
    page.waitForResponse('**/api/imports/inspect'),
  ]);
  rowsOfA.open();
  analysis.open();
  // The page drops these responses without reading their bodies, so they never
  // reach `finished()`: waiting for the headers is as far as they go.
  for (const response of await arrived) expect(response.ok()).toBe(true);
  // Give a wrong handler the time to change the screen.
  await page.waitForTimeout(500);
  await expect(page.getByText('Conta: Conta B retomada')).toBeVisible();
  await expect(page.getByText('lote-b.csv')).toBeVisible();
  await expect(page.getByText('lote-a.csv')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^2\. /u })).toHaveCount(0);

  await page.getByRole('button', { name: 'Revisar e confirmar' }).click();
  const sent = page.waitForRequest(/\/api\/imports\/[^/]+\/confirm$/u);
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  expect(new URL((await sent).url()).pathname).toBe(
    `/api/imports/${batch.id}/confirm`,
  );
  await expect(
    page.getByRole('heading', { name: '4. Importação confirmada' }),
  ).toBeFocused();
  expect(await balanceOf(request, accountId)).toBe('3942.10');
  expect(await balanceOf(request, lateAccountId)).toBe('1000.00');
});

test('the history explains failed and discarded imports and an account that is no longer active', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const archivedId = await createAccount(request, 'Conta antiga');
  const activeId = await createAccount(request, 'Conta do próximo envio');
  await stageBatch(request, archivedId, 'conta-arquivada.csv');
  await stageBatch(
    request,
    activeId,
    'sem-linhas.csv',
    'Quando;O que;Quanto;Codigo',
  );
  const abandoned = await stageBatch(request, activeId, 'descartado.csv');
  const discarded = await request.post(
    `${apiUrl}/api/v1/imports/${abandoned.id}/discard`,
    { headers, data: {} },
  );
  expect(discarded.ok()).toBe(true);
  const archived = await request.patch(
    `${apiUrl}/api/v1/accounts/${archivedId}/lifecycle`,
    { headers, data: { action: 'archive' } },
  );
  expect(archived.ok()).toBe(true);

  await signIn(context);
  const inactive = /\/api\/accounts\?lifecycle=archived/u;
  await page.route(inactive, (route) =>
    route.fulfill({ json: { error: 'unavailable' }, status: 503 }),
  );
  await page.goto('/importacoes');
  const row = historyRow(page, 'conta-arquivada.csv');
  await expect(row).toContainText('Nome da conta indisponível', {
    timeout: 30_000,
  });
  // The retry in a preview goes away while it loads: the heading gets focus.
  await row.getByRole('button', { name: /^Continuar revisão/u }).click();
  const nameRetry = page.getByRole('button', {
    name: 'Carregar o nome de novo',
  });
  await nameRetry.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeFocused();
  await expect(nameRetry).toBeVisible();
  await page.getByRole('button', { name: 'Voltar às importações' }).click();
  await expect(row).toContainText('Nome da conta indisponível');

  await page.unroute(inactive);
  await page.getByRole('button', { name: 'Carregar os nomes de novo' }).click();
  await expect(row).toContainText('Conta antiga (arquivada)');

  const failed = historyRow(page, 'sem-linhas.csv');
  await expect(failed).toContainText(
    'Falhou: O arquivo não tem linhas para importar.',
  );
  await expect(failed.getByRole('button')).toHaveCount(0);
  const gone = historyRow(page, 'descartado.csv');
  await expect(gone).toContainText('Descartada em');
  await expect(gone.getByRole('button')).toHaveCount(0);
  await expect(gone.getByRole('link')).toHaveCount(0);

  // Resuming warns about the account and keeps the one chosen for uploads.
  const choice = page.getByLabel('Conta', { exact: true });
  await choice.selectOption(activeId);
  await row.getByRole('button', { name: /^Continuar revisão/u }).click();
  await expect(page.getByText('Conta: Conta antiga (arquivada)')).toBeVisible();
  await expect(
    page.getByText('Esta conta está arquivada.', { exact: false }),
  ).toBeVisible();
  await expectNoOverflow(page);
  await page.getByRole('button', { name: 'Voltar às importações' }).click();
  await expect(choice).toHaveValue(activeId);
});

/** Saves the mapping on screen as a template, holding the answer. */
async function saveTemplateHeld(
  page: Page,
  name: string,
): Promise<{ release: () => Promise<void> }> {
  const answer = gate();
  const stored = gate();
  await page.route('**/api/import-mapping-templates', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    stored.open();
    await answer.opened;
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Salvar como modelo' }).click();
  await page.getByLabel('Nome do modelo').fill(name);
  await page.getByRole('button', { name: 'Salvar modelo' }).click();
  await expect(page.getByRole('button', { name: 'Salvando…' })).toBeDisabled();
  await stored.opened;
  return {
    release: async () => {
      const arrived = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/import-mapping-templates') &&
          response.request().method() === 'POST',
      );
      answer.open();
      const response = await arrived;
      expect(response.status()).toBe(201);
      await response.finished();
    },
  };
}

test('a template saved before a column changed does not replace the mapping that is sent', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta do modelo atrasado');
  await signIn(context);
  await mapThroughScreen(page, accountId, 'modelo-atrasado.csv');
  const save = await saveTemplateHeld(page, 'Modelo atrasado');
  await page
    .getByLabel('Descrição (obrigatório)')
    .selectOption({ label: 'Coluna D – Codigo' });
  await save.release();
  await expect(page.getByText('Modelo “Modelo atrasado” salvo.')).toBeVisible();
  await expect(page.getByLabel('Modelo salvo')).toContainText(
    'Modelo atrasado',
  );
  await expect(page.getByText('Mapeamento do modelo')).toHaveCount(0);

  const uploaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/imports' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  expect(await (await uploaded).json()).toMatchObject({
    mapping: { columns: { description: 3 } },
    mappingTemplateId: null,
  });
  await expect(
    page
      .getByRole('table', { name: /Linhas da prévia/u })
      .getByRole('row')
      .nth(1),
  ).toContainText('R1');
});

test('a template saved for a file that was replaced is listed once and not applied', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta do arquivo trocado');
  await signIn(context);
  await mapThroughScreen(page, accountId, 'primeiro.csv');
  const save = await saveTemplateHeld(page, 'Modelo do primeiro arquivo');
  await analyzeStatement(page, 'segundo.csv');
  const option = page
    .getByLabel('Modelo salvo')
    .getByRole('option', { name: 'Modelo do primeiro arquivo' });
  await expect(option).toHaveCount(1);
  await save.release();
  // The save is over once a new one can start.
  await page.getByRole('button', { name: 'Salvar como modelo' }).click();
  await page.getByLabel('Nome do modelo').fill('Outro modelo');
  await expect(
    page.getByRole('button', { name: 'Salvar modelo' }),
  ).toBeEnabled();
  await expect(option).toHaveCount(1);
  await expect(page.getByText('Mapeamento do modelo')).toHaveCount(0);
  await expect(page.getByText(/^Modelo “.*” salvo\.$/u)).toHaveCount(0);
  await expect(page.getByLabel('Data (obrigatório)')).toHaveValue('');
});

test('a file replaced while the previous one is being sent stays on screen, and the history shows the sent one', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta do envio retido');
  await signIn(context);
  await mapThroughScreen(page, accountId, 'enviado-primeiro.csv');

  const upload = gate();
  const stored = gate();
  await page.route(/\/api\/imports$/u, async (route) => {
    const response = await route.fetch();
    stored.open();
    await upload.opened;
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  await expect(page.getByRole('button', { name: 'Enviando…' })).toBeDisabled();
  const account = page.getByLabel('Conta', { exact: true });
  await expect(account).toBeDisabled();
  await expect(page.getByLabel('Descrição (obrigatório)')).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Salvar como modelo' }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Analisar arquivo' }),
  ).toBeDisabled();

  // The list is read before the first batch exists for the page: hold it.
  await stored.opened;
  const listed = /\/api\/imports\?/u;
  await page.route(listed, (route) =>
    route.fulfill({ json: { items: [], limit: 10, offset: 0, totalCount: 0 } }),
  );
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'escolhido-depois.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(reversalCsv, 'utf8'),
  });
  await expect(page.getByText('Nenhuma importação ainda.')).toBeVisible();
  const pending = previousUpload(page);
  await expect(pending).toBeVisible();
  await expect(account).toBeEnabled();
  // It is still being sent when the file is replaced once more.
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'escolhido-por-ultimo.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(reversalCsv, 'utf8'),
  });
  await expect(pending).toBeVisible();
  const history = page.getByRole('heading', {
    name: 'Histórico de importações',
  });
  await history.evaluate((element) => {
    element.setAttribute('data-same-list', 'true');
  });
  await account.focus();
  await page.unroute(listed);
  upload.open();
  await expect(historyRow(page, 'enviado-primeiro.csv')).toContainText(
    'Prévia pronta',
  );
  await expect(pending).toHaveCount(0);
  // The list was read again in place, and nothing else moved.
  await expect(history).toHaveAttribute('data-same-list', 'true');
  await expect(account).toBeFocused();
  await expect(account).toHaveValue(accountId);
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toHaveCount(0);

  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
  await expect(
    page.getByRole('heading', { name: '2. Mapear colunas' }),
  ).toBeFocused();
  expect(await balanceOf(request, accountId)).toBe('1000.00');
});

test('paging a preview repeats the page that failed and waits for a review or the confirmation', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta de duas páginas');
  const content = [
    'Quando;O que;Quanto;Codigo',
    ...Array.from(
      { length: 60 },
      (_, index) =>
        `05/10/2026;Compra sintética ${String(index + 1)};-${String(index + 1)},00;P${String(index + 1)}`,
    ),
  ].join('\n');
  const batch = await stageBatch(
    request,
    accountId,
    'duas-paginas.csv',
    content,
  );
  await signIn(context);
  await page.goto('/importacoes');
  await historyRow(page, 'duas-paginas.csv')
    .getByRole('button', { name: /^Continuar revisão/u })
    .click({ timeout: 30_000 });
  const next = page.getByRole('button', { name: 'Próximas linhas' });
  const previous = page.getByRole('button', { name: 'Linhas anteriores' });

  const secondPage = new RegExp(`/api/imports/${batch.id}\\?offset=50`, 'u');
  await page.route(secondPage, (route) =>
    route.fulfill({ json: { error: 'unavailable' }, status: 503 }),
  );
  await next.click();
  const retry = page
    .getByText('Não foi possível carregar as linhas da prévia.')
    .getByRole('button', { name: 'Tentar novamente' });
  await expect(retry).toBeVisible();
  await page.unroute(secondPage);
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeFocused();
  await expect(page.getByText('Página 2 de 2')).toBeVisible();
  await expect(previous).toBeEnabled();

  // Rows of the page being left cannot be changed while the next one loads.
  const exclude = page
    .getByRole('table', { name: /Linhas da prévia/u })
    .getByRole('row')
    .filter({ hasText: 'Compra sintética 60' })
    .getByRole('button', { name: /^Excluir a linha/u });
  let exclusions = 0;
  const exclusion = gate();
  await page.route('**/exclude', async (route) => {
    exclusions += 1;
    await exclusion.opened;
    await route.continue();
  });
  const firstPage = new RegExp(`/api/imports/${batch.id}\\?offset=0&`, 'u');
  const paging = gate();
  await page.route(firstPage, async (route) => {
    await paging.opened;
    await route.continue();
  });
  await previous.click();
  await expect(exclude).toHaveAttribute('aria-disabled', 'true');
  await exclude.press('Enter');
  paging.open();
  await expect(page.getByText('Página 1 de 2')).toBeVisible();
  expect(exclusions).toBe(0);
  await next.click();
  await expect(page.getByText('Página 2 de 2')).toBeVisible();

  await exclude.click();
  await expect(previous).toBeDisabled();
  exclusion.open();
  await expect(
    page.getByText(/^Linha \d+ excluída: não será lançada\.$/u),
  ).toBeVisible();
  await expect(previous).toBeEnabled();

  const confirmation = gate();
  await page.route('**/confirm', async (route) => {
    await confirmation.opened;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Revisar e confirmar' }).click();
  await page.getByRole('button', { name: 'Confirmar importação' }).click();
  await expect(
    page.getByRole('button', { name: 'Confirmando…' }),
  ).toBeVisible();
  await expect(previous).toBeDisabled();
  confirmation.open();
  await expect(
    page.getByRole('heading', { name: '4. Importação confirmada' }),
  ).toBeFocused();
  // 1000.00 less 1 + 2 + … + 59.
  expect(await balanceOf(request, accountId)).toBe('-770.00');
});

test('a statement cannot be sent while it is analyzed again', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta da nova análise');
  await signIn(context);
  await mapThroughScreen(page, accountId, 'analisado-duas-vezes.csv');
  const send = page.getByRole('button', { name: 'Enviar e ver a prévia' });
  await expect(send).toBeEnabled();
  const analysis = gate();
  await page.route('**/api/imports/inspect', async (route) => {
    await analysis.opened;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
  await expect(send).toBeDisabled();
  analysis.open();
  await expect(send).toBeEnabled();
  // The new analysis starts the mapping over.
  await expect(page.getByLabel('Data (obrigatório)')).toHaveValue('');
});

test('another statement chosen after reopening the mapping keeps the first preview', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta de dois extratos');
  await signIn(context);
  const first = await uploadThroughScreen(page, accountId, 'extrato-um.csv');
  await page.getByRole('button', { name: 'Alterar mapeamento' }).click();
  await analyzeStatement(page, 'extrato-dois.csv');
  await mapColumns(page);
  const second = await sendStatement(page);
  expect(second.id).not.toBe(first.id);
  await expect(
    page.getByRole('button', { name: 'Revisar e confirmar' }),
  ).toBeVisible();
  const kept = await request.get(`${apiUrl}/api/v1/imports/${first.id}`, {
    headers,
  });
  expect(await kept.json()).toMatchObject({ batch: { status: 'preview' } });
});

test('a row review answered after its batch was left says nothing about the new one', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta da revisão atrasada');
  await signIn(context);
  await uploadThroughScreen(page, accountId, 'revisao-atrasada.csv');
  const answer = gate();
  const stored = gate();
  await page.route('**/exclude', async (route) => {
    const response = await route.fetch();
    stored.open();
    await answer.opened;
    await route.fulfill({ response });
  });
  const exclude = page
    .getByRole('table', { name: /Linhas da prévia/u })
    .getByRole('row')
    .filter({ hasText: 'Mercado sintético' })
    .getByRole('button', { name: /^Excluir a linha/u });
  await exclude.click();
  await stored.opened;
  await page.getByRole('button', { name: 'Alterar mapeamento' }).click();
  await sendStatement(page);
  await expect(page.getByText(/^Pronto para confirmar: 3/u)).toBeVisible();
  const heading = page.getByRole('heading', {
    name: '3. Prévia da importação',
  });
  await expect(heading).toBeFocused();
  await expect(exclude).toHaveAttribute('aria-disabled', 'true');

  // The actions are free again once the late answer has been handled.
  answer.open();
  await expect(exclude).toHaveAttribute('aria-disabled', 'false');
  await expect(page.getByText(/^Linha \d+ excluída/u)).toHaveCount(0);
  await expect(page.getByText(/^Pronto para confirmar: 3/u)).toBeVisible();
  await expect(heading).toBeFocused();
});

test('the reversal asks for the number of entries by keyboard, warns about the edited ones and asks again when it changed', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta da quantidade');
  const batch = await postBatch(
    request,
    await stageBatch(request, accountId),
    'confirm',
  );
  const entries = await entryIds(batch.id);
  const market = entries.get('Mercado sintético') ?? '';
  const bakery = entries.get('Padaria sintética') ?? '';
  const edited = await request.patch(
    `${apiUrl}/api/v1/transactions/${market}`,
    {
      headers,
      data: {
        amount: '50.00',
        description: 'Mercado corrigido',
        kind: 'expense',
        observations: null,
        occurredAt: '2026-10-05T12:00:00.000Z',
      },
    },
  );
  expect(edited.status()).toBe(200);
  await changeLifecycle(request, bakery, 'move-to-trash');
  expect(await balanceOf(request, accountId)).toBe('3950.00');

  await signIn(context);
  await page.goto(`/importacoes/${batch.id}/reverter`);
  await expect(
    page.getByText('1 lançamento foi editado depois da importação', {
      exact: false,
    }),
  ).toContainText('também será revertido', { timeout: 30_000 });
  await expect(
    page.getByText('O único caminho de volta é importar o arquivo de novo.', {
      exact: false,
    }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Continuar para a confirmação' })
    .press('Enter');
  await expect(
    page.getByRole('heading', { name: 'Confirmar reversão' }),
  ).toBeFocused();

  const bodies: unknown[] = [];
  page.on('request', (outgoing) => {
    if (new URL(outgoing.url()).pathname === `/api/imports/${batch.id}/reverse`)
      bodies.push(outgoing.postDataJSON());
  });
  const count = reversalCount(page);
  const submit = page.getByRole('button', { name: 'Reverter importação' });
  await page.keyboard.press('Tab');
  await expect(count).toBeFocused();
  await expect(count).toHaveAccessibleName(/\(3\)/u);
  await expect(submit).toBeDisabled();

  // A wrong count is explained, and Enter sends nothing.
  await page.keyboard.type('4');
  await expect(count).toHaveAttribute('aria-invalid', 'true');
  await expect(count).toHaveAccessibleDescription(
    /A quantidade digitada não confere\. A reverter: 3 lançamentos\./u,
  );
  await expect(submit).toBeDisabled();
  await page.keyboard.press('Enter');
  await expect(count).toBeFocused();
  await expectNoOverflow(page);
  await page.keyboard.press('Backspace');
  await page.keyboard.type('3');
  await expect(count).toHaveAttribute('aria-invalid', 'false');
  await expect(submit).toBeEnabled();
  expect(bodies).toHaveLength(0);

  // Meanwhile the trashed entry is eliminated: one less to reverse.
  const eliminated = await request.post(
    `${apiUrl}/api/v1/transactions/${bakery}/elimination`,
    { headers, data: { confirmation: bakery } },
  );
  expect(eliminated.status()).toBe(204);
  await count.press('Enter');
  const refusal = page.getByText('Nada foi revertido: a quantidade digitada', {
    exact: false,
  });
  await expect(refusal).toBeFocused({ timeout: 30_000 });
  await expect(refusal).toContainText('digite a quantidade de novo');
  await expect(count).toHaveAccessibleName(/\(2\)/u);
  await expect(count).toHaveValue('');
  await expect(submit).toBeDisabled();
  expect(await balanceOf(request, accountId)).toBe('3950.00');

  // The new count is asked for, typed and sent. The field keeps the focus
  // meanwhile, without accepting changes or sending again.
  const reversal = gate();
  await page.route(`**/api/imports/${batch.id}/reverse`, async (route) => {
    await reversal.opened;
    await route.continue();
  });
  await count.focus();
  await page.keyboard.type('2');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Revertendo…' })).toBeVisible();
  await expect(count).toBeFocused();
  await expect(count).not.toBeEditable();
  await page.keyboard.type('5');
  await page.keyboard.press('Enter');
  await expect(count).toHaveValue('2');
  reversal.open();
  await expect(
    page.getByRole('heading', { name: 'Importação revertida' }),
  ).toBeFocused({ timeout: 30_000 });
  await expect(page.getByRole('status')).toContainText(
    '2 lançamentos revertidos. 1 já tinha sido eliminado antes.',
  );
  await expect(refusal).toHaveCount(0);
  expect(bodies).toEqual([
    { confirmedCount: 3, version: batch.version },
    { confirmedCount: 2, version: batch.version },
  ]);
  expect(await balanceOf(request, accountId)).toBe('1000.00');
});

test('the note about a replaced upload goes away when that upload fails', async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const accountId = await createAccount(request, 'Conta do envio com erro');
  await signIn(context);
  await mapThroughScreen(page, accountId, 'envio-com-erro.csv');
  const upload = gate();
  await page.route(/\/api\/imports$/u, async (route) => {
    await upload.opened;
    await route.fulfill({ json: { error: 'unavailable' }, status: 503 });
  });
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  await expect(page.getByRole('button', { name: 'Enviando…' })).toBeDisabled();
  await page.getByLabel('Arquivo do extrato').setInputFiles({
    name: 'depois-do-erro.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(reversalCsv, 'utf8'),
  });
  const pending = previousUpload(page);
  await expect(pending).toBeVisible();
  upload.open();
  await expect(pending).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Analisar arquivo' }),
  ).toBeEnabled();
});
