import { inflateSync } from 'node:zlib';

import { PDF_MAX_INFLATED_BYTES } from './pdf-limits.js';

/**
 * The library reads a damaged compressed stream up to the damage and goes
 * on as if it were whole, so movements would vanish, or change, in silence.
 * Two checks cover it: `damagedPages` inflates the streams found in the
 * file; `watchDecompression` checks what the library itself decompresses,
 * for the encrypted or encoded ones only it can reach.
 */
export type StreamDamage = Readonly<{
  /** Object numbers of the pages whose own content is damaged. */
  pages: ReadonlySet<number>;
  /** Damage in something shared, or whose page cannot be told. */
  everyPage: boolean;
}>;

export class InflatedSizeError extends Error {}

/** Whole, checksum included; bytes after the end are tolerated. */
function inflate(bytes: Uint8Array, maxBytes: number): Buffer | null {
  try {
    return inflateSync(bytes, { maxOutputLength: Math.max(1, maxBytes) });
  } catch (error) {
    const code = (error as Readonly<{ code?: unknown }>).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') throw new InflatedSizeError();
    return null;
  }
}

/** `/Contents` of the page objects in a piece of PDF syntax. */
function contentsOf(dictionary: string): number[] {
  const value = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/u.exec(
    dictionary,
  )?.[1];
  return [...(value ?? '').matchAll(/(\d+)\s+\d+\s+R/gu)].map((match) =>
    Number.parseInt(match[1] ?? '', 10),
  );
}

/** The objects inside a decompressed object stream. */
function objectsIn(
  dictionary: string,
  data: Buffer,
): { number: number; body: string }[] {
  const numberOf = (key: string): number =>
    Number.parseInt(
      new RegExp(`/${key}\\s+(\\d{1,9})`, 'u').exec(dictionary)?.[1] ?? '0',
      10,
    );
  const first = numberOf('First');
  const head = data.subarray(0, first).toString('latin1').match(/\d+/gu) ?? [];
  const entries = Array.from(
    { length: Math.min(numberOf('N'), Math.floor(head.length / 2)) },
    (_, index) => ({
      number: Number.parseInt(head[index * 2] ?? '', 10),
      offset: Number.parseInt(head[index * 2 + 1] ?? '', 10),
    }),
  );
  return entries.map(({ number, offset }, index) => ({
    body: data
      .subarray(
        first + offset,
        first + (entries[index + 1]?.offset ?? data.length),
      )
      .toString('latin1'),
    number,
  }));
}

/** Its content never becomes text or a position of text. */
const harmlessStream =
  /\/Subtype\s*\/Image\b|\/Type\s*\/(?:Metadata|EmbeddedFile)\b/u;
const flateFirst = /\/Filter\s*(?:\[\s*)?\/(?:FlateDecode|Fl)\b/u;
const MAX_DICTIONARY_BYTES = 4096;

export function damagedPages(bytes: Uint8Array): StreamDamage {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Encrypted bytes cannot be judged here; the watch below does it.
  if (view.includes('/Encrypt')) return { everyPage: false, pages: new Set() };
  const damaged = new Set<number>();
  const pageOf = new Map<number, number[]>();
  const readObject = (number: number, body: string): void => {
    for (const content of contentsOf(body)) {
      pageOf.set(content, [...(pageOf.get(content) ?? []), number]);
    }
  };
  let everyPage = false;
  let left = PDF_MAX_INFLATED_BYTES;
  for (let at = view.indexOf(' obj'); at !== -1;) {
    const number = Number.parseInt(
      /(\d{1,9})\s+\d{1,5}$/u.exec(
        view.subarray(Math.max(0, at - 16), at).toString('latin1'),
      )?.[1] ?? '',
      10,
    );
    const start = at + 4;
    const end = view.indexOf('endobj', start);
    const limit = end === -1 ? view.length : end;
    const head = view
      .subarray(start, Math.min(limit, start + MAX_DICTIONARY_BYTES))
      .toString('latin1');
    const opening = /\bstream\r?\n/u.exec(head);
    const dictionary = opening === null ? head : head.slice(0, opening.index);
    readObject(number, dictionary);
    let next = limit;
    if (opening !== null) {
      const from = start + opening.index + opening[0].length;
      const close = view.indexOf('endstream', from);
      const to = close === -1 ? view.length : close;
      next = to;
      if (flateFirst.test(dictionary) && !harmlessStream.test(dictionary)) {
        const data = inflate(view.subarray(from, to), left);
        if (data === null) damaged.add(number);
        else {
          left -= data.length;
          if (/\/Type\s*\/ObjStm\b/u.test(dictionary)) {
            for (const object of objectsIn(dictionary, data)) {
              readObject(object.number, object.body);
            }
          }
        }
      }
    }
    at = view.indexOf(' obj', next);
  }
  const pages = new Set<number>();
  for (const number of damaged) {
    const owners = pageOf.get(number);
    // A font, a form or an object stream may serve any page.
    if (owners === undefined) everyPage = true;
    else for (const page of owners) pages.add(page);
  }
  return { everyPage, pages };
}

export interface DecompressionWatch {
  /** Something decompressed since the last `reset` was damaged. */
  sawDamage(): boolean;
  reset(): void;
}

/**
 * Replaces the thread's `DecompressionStream` by one that remembers a
 * failure. The native one also refuses bytes left after the end, which are
 * common and harmless, so a failure is judged again by `inflate`.
 */
export function watchDecompression(): DecompressionWatch {
  let damaged = false;
  const Native = globalThis.DecompressionStream;
  class WatchedDecompressionStream {
    public readonly readable: unknown;
    public readonly writable: unknown;

    public constructor(format: 'deflate') {
      const native = new Native(format);
      let input = new Uint8Array(0);
      this.writable = {
        getWriter: (): unknown => {
          const writer = native.writable.getWriter();
          return {
            close: (): Promise<void> => writer.close(),
            write: (bytes: Uint8Array<ArrayBuffer>): Promise<void> => {
              input = bytes;
              return writer.write(bytes);
            },
          };
        },
      };
      this.readable = {
        getReader: (): unknown => {
          const reader = native.readable.getReader();
          return {
            read: async (): Promise<unknown> => {
              try {
                return await reader.read();
              } catch (error) {
                damaged ||= inflate(input, PDF_MAX_INFLATED_BYTES) === null;
                throw error;
              }
            },
          };
        },
      };
    }
  }
  Object.defineProperty(globalThis, 'DecompressionStream', {
    configurable: true,
    value: WatchedDecompressionStream,
    writable: true,
  });
  return {
    reset: (): void => {
      damaged = false;
    },
    sawDamage: (): boolean => damaged,
  };
}
