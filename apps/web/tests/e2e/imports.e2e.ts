import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

import {
  expect,
  test,
  type Locator,
  type Page,
  type PlaywrightTestArgs,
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

/** A signed-in holder with a new account and the file chosen and analysed. */
async function analyse(
  {
    context,
    page,
    request,
  }: Pick<PlaywrightTestArgs, 'context' | 'page' | 'request'>,
  account: Readonly<{ name: string; typeKey: string }>,
  file: Readonly<{ name: string; mimeType: string; buffer: Buffer }>,
): Promise<string> {
  const created = await request.post(`${apiUrl}/api/v1/accounts`, {
    headers: { Cookie: cookie },
    data: {
      ...account,
      initialBalance: '0.00',
      currencyCode: 'BRL',
      currencyMinorUnitScale: 2,
      color: null,
      description: null,
      icon: null,
      institution: null,
    },
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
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
  await page.getByLabel('Conta', { exact: true }).selectOption(id);
  await page.getByLabel('Arquivo do extrato').setInputFiles(file);
  await page.getByRole('button', { name: 'Analisar arquivo' }).click();
  return id;
}

async function sendForPreview(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  await expect(
    page.getByRole('heading', { name: '3. Prévia da importação' }),
  ).toBeVisible();
  return page.getByRole('table', { name: /Linhas da prévia/u });
}

/** Maps date, description and amount by the position of their columns. */
async function mapColumns(
  page: Page,
  columns: readonly [date: string, description: string, amount: string],
): Promise<void> {
  const [date, description, amount] = columns;
  await page.getByLabel('Data (obrigatório)').selectOption(date);
  await page.getByLabel('Descrição (obrigatório)').selectOption(description);
  await page.getByLabel('Valor (obrigatório)').selectOption(amount);
  await page.getByLabel('Separador decimal').selectOption('pt-BR');
}

const invoiceFile = {
  name: 'fatura.csv',
  mimeType: 'text/csv',
  buffer: Buffer.from(
    [
      'date,title,amount',
      '2026-12-04,Loja sintetica da fatura,"82,35"',
      '2026-12-05,Pagamento recebido,"- 82,35"',
    ].join('\n'),
  ),
};

test('a Nubank invoice is read by its bank template, which the holder may refuse before or after the preview (US-079)', async ({
  page,
  context,
  request,
}) => {
  await analyse(
    { context, page, request },
    { name: 'Cartao da fatura', typeKey: 'credit-card' },
    invoiceFile,
  );
  await expect(page.getByRole('heading', { name: '2. Enviar' })).toBeVisible();
  const used = 'Modelo usado: Nubank, fatura do cartão (versão 1).';
  const reading = page.getByRole('status').filter({ hasText: /modelo/iu });
  await expect(reading).toContainText(used);

  // Without the template, the holder maps the columns; the change is announced.
  const refuse = page.getByRole('button', {
    name: 'Não usar o modelo do banco',
  });
  await refuse.click();
  await expect(
    page.getByRole('heading', { name: '2. Mapear colunas' }),
  ).toBeVisible();
  await expect(
    page.getByText('O arquivo será lido sem o modelo do banco.'),
  ).toHaveAttribute('role', 'status');
  await expect(reading).toContainText('mapeie-a em “Tipo”');
  await page.getByRole('button', { name: 'Usar o modelo do banco' }).click();

  const rows = await sendForPreview(page);
  const purchase = rows.getByRole('row').filter({ hasText: 'Loja sintetica' });
  await expect(purchase).toContainText('Despesa');
  await expect(
    rows.getByRole('row').filter({ hasText: 'Pagamento' }),
  ).toContainText('pagamento da fatura');
  await expect(
    page.getByText('registradas em Cartões não são comparadas'),
  ).toBeVisible();
  const confirmOpen = page.getByRole('button', { name: 'Revisar e confirmar' });
  await expect(confirmOpen).toBeDisabled();

  // Refused from the preview: no direction is presumed, so none is turned.
  await refuse.click();
  await expect(
    page.getByRole('heading', { name: '2. Mapear colunas' }),
  ).toBeVisible();
  await mapColumns(page, ['0', '1', '2']);
  await sendForPreview(page);
  await expect(
    page.getByText('mas não foi usado, como você escolheu.'),
  ).toBeVisible();
  await expect(purchase).toContainText(
    'o extrato não informa se é entrada ou saída',
  );
  await expect(purchase).not.toContainText('Receita');
  await expect(confirmOpen).toBeDisabled();
});

test('an invoice sent to a checking account fails without offering to refuse the template (US-079)', async ({
  page,
  context,
  request,
}) => {
  await analyse(
    { context, page, request },
    { name: 'Conta sem cartao', typeKey: 'checking-account' },
    invoiceFile,
  );
  await page.getByRole('button', { name: 'Enviar e ver a prévia' }).click();
  await expect(
    page.getByText('Este arquivo é uma fatura de cartão.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Descartar' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Não usar o modelo do banco' }),
  ).toHaveCount(0);
});

const interRecords = (valueTitle: string): Buffer =>
  Buffer.from(
    [
      'Extrato Conta Corrente',
      'Conta ;00000000',
      'Período ;01/12/2026 a 31/12/2026',
      'Saldo ;70,00',
      `Data Lançamento;Histórico;Descrição;${valueTitle};Saldo`,
      '04/12/2026;Pix recebido;Origem sintetica;100,00;100,00',
      '05/12/2026;Pix enviado;Mercado sintetico;-30,00;70,00',
    ].join('\n'),
  );

const accountStatements = [
  {
    file: {
      name: 'inter.csv',
      mimeType: 'text/csv',
      buffer: interRecords('Valor'),
    },
    label: 'Inter, conta corrente',
  },
  {
    file: {
      name: 'inter.pdf',
      mimeType: 'application/pdf',
      buffer: pdf([
        [
          ['Instituição: Banco Inter,', 40, 54],
          ['4 de Dezembro de 2026 Saldo do dia: R$ 100,00', 40, 130],
          ['Valor', 400, 130],
          ['Saldo por transação', 455, 130],
          ['Pix recebido: "Origem sintetica"', 40, 144],
          ['R$ 100,00', 380, 144],
          ['R$ 100,00', 500, 144],
          ['5 de Dezembro de 2026 Saldo do dia: R$ 70,00', 40, 170],
          ['Pix enviado: "Mercado sintetico"', 40, 184],
          ['-R$ 30,00', 380, 184],
          ['R$ 70,00', 505, 184],
        ],
      ]),
    },
    label: 'Inter, conta corrente',
  },
  {
    file: {
      name: 'mercado-pago.pdf',
      mimeType: 'application/pdf',
      buffer: pdf([
        [
          ['EXTRATO DE CONTA', 220, 40],
          ['Saldo inicial: R$ 0,00', 40, 90],
          ['Entradas: R$ 100,00', 220, 90],
          ['Saldo final: R$ 70,00', 420, 90],
          ['Saidas: R$ -30,00', 220, 104],
          ['Data', 40, 150],
          ['Descrição', 110, 150],
          ['ID da operação', 290, 150],
          ['Valor', 405, 150],
          ['Saldo', 515, 150],
          ['04-12-2026', 40, 180],
          ['Pix recebido Origem sintetica', 110, 180],
          ['100000000001', 290, 180],
          ['R$ 100,00', 385, 180],
          ['R$ 100,00', 495, 180],
          ['05-12-2026', 40, 210],
          ['Pagamento Mercado sintetico', 110, 210],
          ['100000000002', 290, 210],
          ['R$ -30,00', 385, 210],
          ['R$ 70,00', 500, 210],
          ['Data de geração: 31-12-2026', 40, 250],
          ['Mercado Pago Sintetico. CNPJ 00.000.000/0000-00', 40, 270],
        ],
      ]),
    },
    label: 'Mercado Pago, conta',
  },
] as const;

for (const { file, label } of accountStatements) {
  test(`${file.name} is read by its bank template and checked against its balances (US-079)`, async ({
    page,
    context,
    request,
  }) => {
    await analyse(
      { context, page, request },
      { name: `Conta ${file.name}`, typeKey: 'checking-account' },
      file,
    );
    await expect(
      page.getByRole('heading', { name: '2. Enviar' }),
    ).toBeVisible();
    const rows = await sendForPreview(page);
    await expect(
      page.getByText(`Modelo usado: ${label} (versão 1).`),
    ).toBeVisible();
    await expect(
      page.getByText('Os saldos e totais impressos conferem'),
    ).toBeVisible();
    await expect(rows.getByRole('row')).toHaveCount(3);
    const income = rows.getByRole('row').filter({ hasText: 'Origem' });
    await expect(income).toContainText('Receita');
    await expect(income).toContainText('100,00 BRL');
    const expense = rows.getByRole('row').filter({ hasText: 'Mercado' });
    await expect(expense).toContainText('05/12/2026');
    await expect(expense).toContainText('Despesa');
    await expect(expense).toContainText('30,00 BRL');
    await expect(
      page.getByRole('button', { name: 'Revisar e confirmar' }),
    ).toBeEnabled();
  });
}

test('a layout the template does not know falls back to the manual mapping (US-079)', async ({
  page,
  context,
  request,
}) => {
  await analyse(
    { context, page, request },
    { name: 'Conta de layout novo', typeKey: 'checking-account' },
    {
      name: 'inter-novo.csv',
      mimeType: 'text/csv',
      buffer: interRecords('Quantia'),
    },
  );
  await expect(
    page.getByRole('heading', { name: '2. Mapear colunas' }),
  ).toBeVisible();
  const warning = 'mas o layout não é o que o modelo conhece';
  await expect(page.getByText(warning)).toBeVisible();
  await page.getByLabel('Linha do cabeçalho').fill('5');
  await mapColumns(page, ['0', '2', '3']);
  const rows = await sendForPreview(page);
  await expect(page.getByText(warning)).toBeVisible();
  await expect(rows.getByRole('row')).toHaveCount(3);
  await expect(
    rows.getByRole('row').filter({ hasText: 'Mercado' }),
  ).toContainText('Despesa');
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
