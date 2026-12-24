import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

/** Synthetic PDF bytes for tests only; never shipped in dist. */
export type PdfTextFixture = Readonly<{
  text: string;
  /** Points from the left edge. */
  x: number;
  /** Baseline, in points from the top edge. */
  y: number;
  size?: number;
}>;

export type PdfPageFixture = Readonly<{
  texts?: readonly PdfTextFixture[];
  /** Images as boxes from the top-left corner, in points. */
  images?: readonly Readonly<{
    x: number;
    y: number;
    width: number;
    height: number;
    /** Declared pixels per side (default 8, with real data). */
    pixels?: number;
  }>[];
  rotate?: 0 | 90 | 180 | 270;
  /** The font of the page: its resource name and the object it is. */
  font?: Readonly<{ name: string; reference: string }>;
  /** Extra operators appended to the content stream. */
  operators?: string;
  /**
   * With `compress`: `middle` flips a byte in the middle of the compressed
   * content; `value` changes `82,35` into `92,35` and nothing else, which
   * only the checksum shows.
   */
  damaged?: 'middle' | 'value';
  /** Replaces the whole content stream object body. */
  content?: Uint8Array;
}>;

export type PdfFixtureOptions = Readonly<{
  compress?: boolean;
  /** RC4 40-bit encryption; '' opens without a password. */
  userPassword?: string;
  /** Extra entries of the document catalog. */
  catalog?: string;
  /** Extra indirect objects, numbered from 9001. */
  objects?: readonly string[];
  /** A false /Count in the page tree. */
  declaredPages?: number;
  /** Extra entries of every page dictionary. */
  page?: string;
}>;

export const PAGE_WIDTH = 595;
export const PAGE_HEIGHT = 842;
export const EXTRA_OBJECT_BASE = 9001;

const passwordPadding = Buffer.from(
  '28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a',
  'hex',
);

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const state = Array.from({ length: 256 }, (_, index) => index);
  const at = (index: number): number => state[index] ?? 0;
  const swap = (left: number, right: number): void => {
    const kept = at(left);
    state[left] = at(right);
    state[right] = kept;
  };
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + at(i) + (key[i % key.length] ?? 0)) & 0xff;
    swap(i, j);
  }
  let i = 0;
  j = 0;
  return Buffer.from(
    data.map((value) => {
      i = (i + 1) & 0xff;
      j = (j + at(i)) & 0xff;
      swap(i, j);
      return value ^ at((at(i) + at(j)) & 0xff);
    }),
  );
}

const md5 = (...parts: readonly Uint8Array[]): Buffer =>
  createHash('md5').update(Buffer.concat(parts)).digest();

function padded(password: string): Buffer {
  return Buffer.concat([
    Buffer.from(password, 'latin1'),
    passwordPadding,
  ]).subarray(0, 32);
}

function escapeText(text: string): string {
  return text.replace(/[\\()]/gu, (character) => `\\${character}`);
}

/** Builds a PDF with one Helvetica font, real offsets and optional RC4. */
export function pdfFixture(
  pages: readonly PdfPageFixture[],
  options: PdfFixtureOptions = {},
): Uint8Array {
  const id = Buffer.alloc(16, 7);
  const permissions = Buffer.from([0xfc, 0xff, 0xff, 0xff]);
  const encrypted = options.userPassword !== undefined;
  const owner = rc4(
    md5(padded('synthetic-owner')).subarray(0, 5),
    padded(options.userPassword ?? ''),
  );
  const key = md5(
    padded(options.userPassword ?? ''),
    owner,
    permissions,
    id,
  ).subarray(0, 5);

  const bodies = new Map<number, Buffer>();
  const add = (number: number, body: string | Buffer): void => {
    bodies.set(
      number,
      typeof body === 'string' ? Buffer.from(body, 'latin1') : body,
    );
  };
  const stream = (number: number, dict: string, data: Uint8Array): void => {
    const suffix = Buffer.from([number & 0xff, number >> 8, 0, 0, 0]);
    const bytes = encrypted
      ? rc4(md5(key, suffix).subarray(0, 10), data)
      : data;
    add(
      number,
      Buffer.concat([
        Buffer.from(
          `<< ${dict} /Length ${String(bytes.length)} >>\nstream\n`,
          'latin1',
        ),
        bytes,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
  };

  let next = 4;
  const kids: string[] = [];
  for (const page of pages) {
    const pageNumber = next;
    const contentNumber = next + 1;
    next += 2;
    const images: string[] = [];
    const font = page.font ?? { name: 'F1', reference: '3 0 R' };
    const operators = [
      ...(page.texts ?? []).map(
        (item) =>
          `BT /${font.name} ${String(item.size ?? 10)} Tf 1 0 0 1 ${String(item.x)} ${String(PAGE_HEIGHT - item.y)} Tm (${escapeText(item.text)}) Tj ET`,
      ),
      ...(page.images ?? []).map((image, index) => {
        const pixels = image.pixels ?? 8;
        stream(
          next,
          `/Type /XObject /Subtype /Image /Width ${String(pixels)} /Height ${String(pixels)} /ColorSpace /DeviceGray /BitsPerComponent 8`,
          Buffer.alloc(image.pixels === undefined ? 64 : 1, 0x7f),
        );
        images.push(`/I${String(index)} ${String(next)} 0 R`);
        next += 1;
        return `q ${String(image.width)} 0 0 ${String(image.height)} ${String(image.x)} ${String(PAGE_HEIGHT - image.y - image.height)} cm /I${String(index)} Do Q`;
      }),
      page.operators ?? '',
    ].join('\n');
    if (page.content === undefined) {
      const raw = Buffer.from(operators, 'latin1');
      if (options.compress === true) {
        const data = deflateSync(
          raw,
          page.damaged === 'value' ? { level: 0 } : {},
        );
        if (page.damaged === 'value') data.write('9', data.indexOf('82,35'));
        if (page.damaged === 'middle') {
          const middle = Math.floor(data.length / 2);
          data[middle] = (data[middle] ?? 0) ^ 0xff;
        }
        stream(contentNumber, '/Filter /FlateDecode', data);
      } else stream(contentNumber, '', raw);
    } else add(contentNumber, Buffer.from(page.content));
    add(
      pageNumber,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(PAGE_WIDTH)} ${String(PAGE_HEIGHT)}] /Rotate ${String(page.rotate ?? 0)} /Contents ${String(contentNumber)} 0 R /Resources << /Font << /${font.name} ${font.reference} >> /XObject << ${images.join(' ')} >> >> ${options.page ?? ''} >>`,
    );
    kids.push(`${String(pageNumber)} 0 R`);
  }
  add(1, `<< /Type /Catalog /Pages 2 0 R ${options.catalog ?? ''} >>`);
  add(
    2,
    `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${String(options.declaredPages ?? pages.length)} >>`,
  );
  add(
    3,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );
  (options.objects ?? []).forEach((body, index) => {
    add(EXTRA_OBJECT_BASE + index, body);
  });

  const chunks: Buffer[] = [
    Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1'),
  ];
  let offset = chunks[0]?.length ?? 0;
  const entries: string[] = ['0 1\n0000000000 65535 f \n'];
  for (const [number, body] of [...bodies].sort(([a], [b]) => a - b)) {
    entries.push(
      `${String(number)} 1\n${String(offset).padStart(10, '0')} 00000 n \n`,
    );
    const object = Buffer.concat([
      Buffer.from(`${String(number)} 0 obj\n`, 'latin1'),
      body,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    chunks.push(object);
    offset += object.length;
  }
  const hex = (value: Uint8Array): string => Buffer.from(value).toString('hex');
  const encryption = encrypted
    ? `/Encrypt << /Filter /Standard /V 1 /R 2 /O <${hex(owner)}> /U <${hex(rc4(key, passwordPadding))}> /P -4 >> `
    : '';
  chunks.push(
    Buffer.from(
      `xref\n${entries.join('')}trailer\n<< /Size ${String(Math.max(...bodies.keys()) + 1)} /Root 1 0 R ${encryption}/ID [<${hex(id)}> <${hex(id)}>] >>\nstartxref\n${String(offset)}\n%%EOF\n`,
      'latin1',
    ),
  );
  return new Uint8Array(Buffer.concat(chunks));
}
