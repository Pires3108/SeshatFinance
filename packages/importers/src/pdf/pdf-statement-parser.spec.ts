import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';

import { StatementReaderBusyError } from '@seshat/application';
import { describe, expect, it, vi } from 'vitest';

import {
  EXTRA_OBJECT_BASE,
  pdfFixture,
  type PdfFixtureOptions,
  type PdfPageFixture,
  type PdfTextFixture,
} from '../testing/pdf-builder.fixture.js';
import { PDF_MAX_OBJECTS, PDF_MAX_PAGES } from './pdf-limits.js';
import {
  PdfStatementParser,
  type PdfStatementParserOptions,
} from './pdf-statement-parser.js';

/** Each file starts a thread and loads the library, slow on a cold disk. */
vi.setConfig({ testTimeout: 60_000 });

/** The thread runs compiled code; the `test` script builds it first. */
const workerUrl = new URL('../../dist/pdf/pdf-worker.js', import.meta.url);
const parserOf = (
  options: PdfStatementParserOptions = {},
): PdfStatementParser => new PdfStatementParser({ workerUrl, ...options });

const header: readonly PdfTextFixture[] = [
  { text: 'Data', x: 40, y: 100 },
  { text: 'Descrição', x: 120, y: 100 },
  { text: 'Valor (R$)', x: 460, y: 100 },
];
const row = (
  y: number,
  date: string,
  description: string,
  value: string,
): PdfTextFixture[] => [
  { text: date, x: 40, y },
  { text: description, x: 120, y },
  { text: value, x: 465, y },
];
const statement: PdfPageFixture = {
  texts: [
    ...header,
    ...row(120, '05/12/2026', 'Mercado (sintético)', '-82,35'),
    ...row(134, '06/12/2026', 'Salário sintético', '+1.500,00'),
  ],
};
const parse = (
  bytes: Uint8Array,
  options: PdfStatementParserOptions = {},
): Promise<unknown> => parserOf(options).parse({ bytes, maxRows: 10_000 });
const refused = (reason: string): unknown => ({ ok: false, reason });

describe('bank templates in the reading thread (US-079)', () => {
  it('reads the encoded text of the bank, and honours a refusal', async () => {
    const bytes = pdfFixture([
      {
        texts: [
          { text: 'Instituição: Banco Inter,', x: 40, y: 54 },
          {
            text: '5 de Dezembro de 2026 Saldo do dia: R$ 100,00',
            x: 40,
            y: 130,
          },
          { text: 'Valor', x: 400, y: 130 },
          { text: 'Saldo por transação', x: 460, y: 130 },
          {
            text: 'Pix recebido: "Cp :00000000-Origem Sintetica"',
            x: 40,
            y: 144,
          },
          { text: 'R$ 100,00', x: 385, y: 144 },
          { text: 'R$ 100,00', x: 500, y: 144 },
        ],
      },
    ]);
    expect(await parse(bytes)).toMatchObject({
      bankTemplate: {
        balanceCheck: { result: 'matched' },
        status: 'applied',
        template: 'inter-account',
      },
      ok: true,
      rows: [{ amount: '100.00', date: '2026-12-05' }],
    });
    expect(
      await parserOf().parse({ bankTemplate: 'none', bytes, maxRows: 100 }),
    ).toMatchObject({ bankTemplate: { status: 'refused' } });
  });
});

describe('PdfStatementParser (US-077)', () => {
  it.each<[string, PdfFixtureOptions]>([
    ['plain', {}],
    ['compressed', { compress: true }],
    ['encrypted with an empty password', { userPassword: '' }],
  ])('reads a digital statement, %s', async (_name, options) => {
    const bytes = pdfFixture([statement], options);
    const before = Uint8Array.from(bytes);
    expect(await parse(bytes)).toMatchObject({
      document: { notices: [], pageCount: 1 },
      ok: true,
      rows: [
        {
          amount: '-82.35',
          currency: 'BRL',
          date: '2026-12-05',
          description: 'Mercado (sintético)',
          extraction: { confidence: 'high', page: 1, x: 40, y: 120 },
          rowNumber: 1,
        },
        { amount: '1500.00', date: '2026-12-06', rowNumber: 2 },
      ],
    });
    expect(bytes).toEqual(before);
  });

  it('reads a rotated page in the position it is shown', async () => {
    // The page is shown rotated by 90°: x runs up the sheet.
    const operators = (statement.texts ?? [])
      .map(
        ({ text, x, y }) =>
          `BT /F1 10 Tf 0 1 -1 0 ${String(y)} ${String(x)} Tm (${text.replace(/[()]/gu, '')}) Tj ET`,
      )
      .join('\n');
    expect(await parse(pdfFixture([{ operators, rotate: 90 }]))).toMatchObject({
      ok: true,
      rows: [{ amount: '-82.35' }, { amount: '1500.00' }],
    });
  });

  it('gives each unusable file its own refusal', async () => {
    const good = pdfFixture([statement]);
    expect(
      await parse(pdfFixture([statement], { userPassword: 'synthetic' })),
    ).toEqual(refused('password_protected'));
    // No text at all: only OCR could read it (US-078).
    expect(
      await parse(
        pdfFixture([{ images: [{ height: 800, width: 595, x: 0, y: 0 }] }]),
      ),
    ).toEqual(refused('no_extractable_text'));
    expect(await parse(pdfFixture([{}]))).toEqual(
      refused('no_extractable_text'),
    );
    // Cut in the middle: never read as a shorter statement.
    expect(await parse(good.slice(0, good.length - 60))).toEqual(
      refused('unreadable_content'),
    );
    expect(await parse(good.slice(0, good.length / 2))).toEqual(
      refused('unreadable_content'),
    );
    expect(
      await parse(new TextEncoder().encode('%PDF-1.7\nnothing\n%%EOF')),
    ).toEqual(refused('unreadable_content'));
    expect(
      await parse(new TextEncoder().encode('data;valor\n01/12/2026;1,00')),
    ).toEqual(refused('unreadable_content'));
    expect(
      await parse(
        pdfFixture([{ texts: [{ text: 'Contrato', x: 40, y: 100 }] }]),
      ),
    ).toEqual(refused('unrecognized_layout'));
    expect(await parse(pdfFixture([{ texts: header }]))).toEqual(
      refused('no_rows'),
    );
  }, 60_000);

  it('reports pages without rows, with relevant images or unreadable', async () => {
    const broken: PdfPageFixture = {
      content: Buffer.from(
        '<< /Length 20 /Filter /FlateDecode >>\nstream\nnot deflate at all!!\nendstream',
      ),
    };
    const logo = { height: 40, width: 120, x: 40, y: 20 };
    const result = await parse(
      pdfFixture([
        { ...statement, images: [logo] },
        { images: [{ height: 800, width: 595, x: 0, y: 0 }] },
        {
          images: [{ height: 800, width: 595, x: 0, y: 0 }],
          texts: [{ text: 'Rodapé sintético', x: 40, y: 800 }],
        },
        { ...statement, images: [{ height: 300, width: 500, x: 40, y: 300 }] },
        // Too large to decode: warned about, not ignored.
        { ...statement, images: [{ ...logo, pixels: 3000 }] },
        broken,
      ]),
    );
    expect(result).toMatchObject({
      document: {
        notices: [
          { page: 2, reason: 'no_rows' },
          { page: 3, reason: 'no_rows' },
          { page: 4, reason: 'images' },
          { page: 5, reason: 'images' },
          { page: 6 },
        ],
        pageCount: 6,
      },
      ok: true,
    });
  });

  it.each<[string, number, 'middle' | 'value', PdfFixtureOptions]>([
    ['short', 2, 'middle', {}],
    ['long', 120, 'middle', {}],
    ['short, with another value,', 2, 'value', {}],
    ['short and encrypted', 2, 'value', { userPassword: '' }],
    ['long and encrypted', 120, 'middle', { userPassword: '' }],
  ])(
    'reports a %s page damaged in the middle as unreadable',
    async (_name, count, damaged, options) => {
      const rowsOf = (seed: string): PdfPageFixture => ({
        texts: [
          ...header,
          ...Array.from({ length: count }, (_, index) =>
            row(
              115 + index * 6,
              '05/12/2026',
              // Hard to compress, so that the long page is really long.
              createHash('sha256')
                .update(seed + String(index))
                .digest('hex'),
              '-82,35',
            ),
          ).flat(),
        ],
      });
      const file = (last: PdfPageFixture): Uint8Array =>
        pdfFixture([rowsOf('a'), last], {
          ...options,
          compress: true,
        });
      expect(await parse(file(rowsOf('b')))).toMatchObject({
        document: { notices: [], pageCount: 2 },
        rows: { length: count * 2 },
      });
      const result = await parse(file({ ...rowsOf('b'), damaged }));
      expect(result).toMatchObject({
        document: { notices: [{ page: 2, reason: 'unreadable' }] },
        ok: true,
        rows: { length: count },
      });
      // The library's own words never come along.
      expect(JSON.stringify(result)).not.toMatch(/flate|encoding/iu);
    },
  );

  const flate = (data: string, entries = ''): string =>
    `<< ${entries} /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n${data}\nendstream`;
  const noDeflate = 'not deflate at all!!';
  const extra = `${String(EXTRA_OBJECT_BASE)} 0 R`;

  it.each<[string, PdfFixtureOptions]>([
    ['an object no page uses', { objects: [flate(noDeflate)] }],
    ['an empty stream', { objects: [flate('')], page: `/Resources2 ${extra}` }],
    [
      'a color profile',
      {
        objects: [flate(noDeflate, '/N 3')],
        page: `/Group << /S /Transparency /CS [/ICCBased ${extra}] >>`,
      },
    ],
  ])('reads a file whose only damage is in %s', async (_name, options) => {
    expect(await parse(pdfFixture([statement], options))).toMatchObject({
      document: { notices: [] },
      ok: true,
      rows: { length: 2 },
    });
  });

  it('reads the empty content of a page as a page without rows', async () => {
    expect(
      await parse(
        pdfFixture([statement, { content: Buffer.from(flate(''), 'latin1') }]),
      ),
    ).toMatchObject({
      document: { notices: [{ page: 2, reason: 'no_rows' }] },
      ok: true,
    });
  });

  it('condemns the pages that use a damaged object of their text', async () => {
    // The fixture has no other way to give one page its own resources.
    expect(
      await parse(
        pdfFixture([statement], {
          objects: [flate(noDeflate, '/Type /CMap')],
          page: `/Private << /ToUnicode ${extra} >>`,
        }),
      ),
    ).toEqual(refused('unreadable_content'));
  });

  it.each(['F1', 'A', 'B', 'AA', 'Dest'])(
    'condemns only the page whose font, named /%s, maps its text by a damaged object',
    async (name) => {
      const map = deflateSync(
        'begincmap 1 beginbfchar <38> <0039> endbfchar endcmap',
      );
      const last = map.length - 1;
      const file = (final: number): Uint8Array => {
        map[last] = final;
        return pdfFixture(
          [
            statement,
            {
              ...statement,
              font: { name, reference: `${String(EXTRA_OBJECT_BASE)} 0 R` },
            },
          ],
          {
            objects: [
              `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode ${String(EXTRA_OBJECT_BASE + 1)} 0 R >>`,
              flate(map.toString('latin1')),
            ],
          },
        );
      };
      const whole = map[last] ?? 0;
      expect(await parse(file(whole))).toMatchObject({
        document: { notices: [] },
        rows: { length: 4 },
      });
      expect(await parse(file(whole ^ 0xff))).toMatchObject({
        document: { notices: [{ page: 2, reason: 'unreadable' }] },
        ok: true,
        rows: { length: 2 },
      });
    },
  );

  it('condemns a damaged form that describes a shading of its own', async () => {
    expect(
      await parse(
        pdfFixture([statement], {
          objects: [
            flate(
              noDeflate,
              '/Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /Shading << /S1 << /ShadingType 2 >> >> >>',
            ),
          ],
          page: `/Private << /X1 ${extra} >>`,
        }),
      ),
    ).toEqual(refused('unreadable_content'));
  });

  it('refuses a file whose only page is damaged', async () => {
    expect(
      await parse(
        pdfFixture([{ ...statement, damaged: 'middle' }], { compress: true }),
      ),
    ).toEqual(refused('unreadable_content'));
  });

  it('warns about text drawn at an angle, which is not read', async () => {
    const vertical = 'BT /F1 10 Tf 0 1 -1 0 30 400 Tm (05/12 -9,00) Tj ET';
    expect(
      await parse(pdfFixture([{ ...statement, operators: vertical }])),
    ).toMatchObject({
      document: { notices: [{ page: 1, reason: 'slanted_text' }] },
      rows: { length: 2 },
    });
  });

  it('stops at the row limit of the import', async () => {
    expect(
      await parserOf().parse({ bytes: pdfFixture([statement]), maxRows: 1 }),
    ).toEqual(refused('too_many_rows'));
  });
});

describe('PdfStatementParser against hostile files', () => {
  it('ignores scripts, attachments, links and forms', async () => {
    // The reading runs in another realm, so only a real server can tell.
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    const at = (index: number): string =>
      `${String(EXTRA_OBJECT_BASE + index)} 0 R`;
    const bytes = pdfFixture([statement], {
      catalog: `/OpenAction ${at(0)} /Names << /JavaScript << /Names [(a) ${at(0)}] >> /EmbeddedFiles << /Names [(b) ${at(1)}] >> >> /AcroForm << /Fields [${at(4)}] /XFA ${at(3)} >>`,
      objects: [
        '<< /S /JavaScript /JS (globalThis.pwned = true; app.alert\\(1\\)) >>',
        `<< /Type /Filespec /F (evil.exe) /EF << /F ${at(3)} >> >>`,
        `<< /Length 0 /F << /FS /URL /F (${url}) >> >>\nstream\n\nendstream`,
        '<< /Type /EmbeddedFile /Length 11 >>\nstream\nMZ-attached\nendstream',
        '<< /Type /Annot /Subtype /Widget /FT /Tx /T (campo) /V (07/12/2026 Formulario -999,00) /Rect [40 40 400 60] >>',
        `<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /A << /S /URI /URI (${url}) >> >>`,
      ],
      page: `/Annots [${at(4)} ${at(5)}]`,
    });
    const result = (await parse(bytes)) as Readonly<{
      rows: readonly unknown[];
    }>;
    expect(result.rows).toHaveLength(2);
    expect(JSON.stringify(result)).not.toMatch(/999|evil|attached/u);
    expect(requests).toBe(0);
    expect(globalThis).not.toHaveProperty('pwned');
    await new Promise((resolve) => server.close(resolve));
  });

  it('refuses too many pages, real or declared', async () => {
    const many = Array.from({ length: PDF_MAX_PAGES + 1 }, () => ({}));
    expect(await parse(pdfFixture(many))).toEqual(
      refused('resource_limit_exceeded'),
    );
    // A false count is replaced by the pages that exist.
    expect(
      await parse(pdfFixture([statement], { declaredPages: 2_000_000_000 })),
    ).toMatchObject({
      document: { notices: [], pageCount: 1 },
      ok: true,
      rows: [{ amount: '-82.35' }, { amount: '1500.00' }],
    });
  });

  it('refuses too many objects before the library sees them', async () => {
    const objects = Buffer.from(
      '1 0 obj null endobj\n'.repeat(PDF_MAX_OBJECTS),
    );
    const bytes = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      objects,
      Buffer.from(pdfFixture([statement])),
    ]);
    expect(await parse(bytes)).toEqual(refused('resource_limit_exceeded'));
    const streams = pdfFixture([statement], {
      objects: ['<< /Type /ObjStm /N 900000 /First 5 /Length 0 >>'],
    });
    expect(await parse(streams)).toEqual(refused('resource_limit_exceeded'));
  });

  it('stops a compression bomb within its memory and time', async () => {
    // 4 GiB of spaces cannot be built in a test: 600 MiB, deflated twice.
    const inner = deflateSync(Buffer.alloc(600 * 1024 * 1024, 0x20));
    const outer = deflateSync(inner);
    const bytes = pdfFixture([
      {
        content: Buffer.concat([
          Buffer.from(
            `<< /Length ${String(outer.length)} /Filter [/FlateDecode /FlateDecode] >>\nstream\n`,
          ),
          outer,
          Buffer.from('\nendstream'),
        ]),
      },
    ]);
    expect(bytes.length).toBeLessThan(100_000);
    const before = process.memoryUsage().rss;
    const started = performance.now();
    expect(await parse(bytes)).toEqual(refused('resource_limit_exceeded'));
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(process.memoryUsage().rss - before).toBeLessThan(700 * 1024 * 1024);
  }, 60_000);

  it('survives deep nesting and self-reference', async () => {
    const nested = pdfFixture([statement], {
      catalog: `/Deep ${'['.repeat(200_000)}${']'.repeat(200_000)}`,
    });
    expect(await parse(nested)).toHaveProperty('ok');
    const operators = pdfFixture([
      { operators: '['.repeat(200_000) + ' TJ', texts: header },
    ]);
    expect(await parse(operators)).toHaveProperty('ok');
    const loop = pdfFixture([statement], {
      objects: [
        `<< /Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /X ${String(EXTRA_OBJECT_BASE)} 0 R >> >> /Length 5 >>\nstream\n/X Do\nendstream`,
      ],
      page: `/Resources << /XObject << /X ${String(EXTRA_OBJECT_BASE)} 0 R >> >>`,
    });
    expect(await parse(loop)).toHaveProperty('ok');
  }, 60_000);

  it('ends a reading that runs out of time and frees its slot', async () => {
    const parser = parserOf({
      maxConcurrentReads: 1,
      maxQueuedReads: 1,
      timeoutMilliseconds: 1,
    });
    const bytes = pdfFixture([statement]);
    const input = { bytes, maxRows: 10 };
    const first = parser.parse(input);
    const second = parser.parse(input);
    await expect(parser.parse(input)).rejects.toBeInstanceOf(
      StatementReaderBusyError,
    );
    expect(await first).toEqual(refused('resource_limit_exceeded'));
    expect(await second).toEqual(refused('resource_limit_exceeded'));
    expect(await parser.parse(input)).toEqual(
      refused('resource_limit_exceeded'),
    );
  });

  it('keeps the request thread free while a file is read', async () => {
    const texts = Array.from({ length: 50 }, (_, index) =>
      row(120 + index * 13, '05/12/2026', 'Mercado sintético', '-1,00'),
    ).flat();
    const bytes = pdfFixture(
      Array.from({ length: 100 }, () => ({ texts: [...header, ...texts] })),
    );
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 5);
    const result = (await parse(bytes)) as Readonly<{
      rows: readonly unknown[];
    }>;
    clearInterval(timer);
    expect(result.rows).toHaveLength(5000);
    expect(ticks).toBeGreaterThan(5);
  }, 60_000);

  it('writes nothing about the file to the output', async () => {
    const log = vi.spyOn(console, 'log');
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    await parse(pdfFixture([statement], { userPassword: 'synthetic' }));
    await parse(pdfFixture([statement]));
    const printed = [...log.mock.calls, ...out.mock.calls, ...err.mock.calls]
      .flat()
      .map(String)
      .join('');
    expect(printed).not.toMatch(/sintético|82,35|canvas/u);
    vi.restoreAllMocks();
  });
});
