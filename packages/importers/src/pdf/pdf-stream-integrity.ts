import { inflateSync } from 'node:zlib';

import { PDF_MAX_INFLATED_BYTES } from './pdf-limits.js';

/**
 * The library reads a damaged compressed stream up to the damage and goes
 * on as if it were whole, so movements would vanish, or change, in silence.
 * Two checks cover it: `findDamage` inflates the streams found in the
 * file; `watchDecompression` checks what the library itself decompresses,
 * for the encrypted or encoded ones only it can reach.
 */
export type StreamDamage = Readonly<{
  /** Whether damage reaches the text of the page with this object number. */
  affects: (page: number | null) => boolean;
}>;

export class InflatedSizeError extends Error {}

/**
 * Whole, checksum included; bytes after the end are tolerated. No bytes at
 * all, or only the line break before `endstream`, is an empty stream.
 */
function inflate(bytes: Uint8Array, maxBytes: number): Buffer | null {
  if (bytes.length <= 2 && bytes.every((byte) => byte === 10 || byte === 13)) {
    return Buffer.alloc(0);
  }
  try {
    return inflateSync(bytes, { maxOutputLength: Math.max(1, maxBytes) });
  } catch (error) {
    const code = (error as Readonly<{ code?: unknown }>).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') throw new InflatedSizeError();
    return null;
  }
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

const harmlessStream =
  /\/Subtype\s*\/Image\b|\/Type\s*\/(?:Metadata|EmbeddedFile)\b|\/(?:FunctionType|ShadingType)\b/u;
/**
 * Its content never becomes text or a position of text. A form does, even
 * when its own resources describe a shading or a function.
 */
const isHarmless = (dictionary: string): boolean =>
  harmlessStream.test(dictionary) && !/\/Subtype\s*\/Form\b/u.test(dictionary);
const flateFirst = /\/Filter\s*(?:\[\s*)?\/(?:FlateDecode|Fl)\b/u;
const reference = String.raw`\d+\s+\d+\s+R\b`;
/**
 * References that lead from a page to no text of its own: other pages,
 * annotations (never read) and colors. A resource may have any name, so
 * short ones such as `/A` or `/B 7 0 R` are followed: they may be fonts.
 */
const unrelated = new RegExp(
  [
    String.raw`/(?:Kids|Annots|Thumb|Metadata|PieceInfo|ICCBased)\s*(?:\[[^\]]*\]|${reference})`,
    String.raw`/B\s*\[[^\]]*\]`,
    String.raw`/Indexed\s*(?:/\w+|${reference}|\[[^\]]*\])\s*\d+\s+${reference}`,
  ].join('|'),
  'gu',
);

/** The objects an object leads to on the way to the text of a page. */
function referencesIn(body: string): number[] {
  return [
    ...body.replace(unrelated, ' ').matchAll(/(\d{1,9})\s+\d+\s+R\b/gu),
  ].map((match) => Number.parseInt(match[1] ?? '', 10));
}

/**
 * Finds the damaged streams and tells which pages use them, following the
 * references of the file. What no page uses, and what only gives color,
 * condemns nothing. Encrypted bytes cannot be judged here; the watch below
 * does it.
 */
export function findDamage(bytes: Uint8Array): StreamDamage {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.includes('/Encrypt')) return { affects: () => false };
  const damaged = new Set<number>();
  const references = new Map<number, number[]>();
  const readObject = (number: number, body: string): void => {
    // An updated file repeats a number; the older one counts as well.
    references.set(number, [
      ...(references.get(number) ?? []),
      ...referencesIn(body),
    ]);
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
    const body = view.subarray(start, limit).toString('latin1');
    const opening = /\bstream\r?\n/u.exec(body);
    const dictionary = opening === null ? body : body.slice(0, opening.index);
    readObject(number, dictionary);
    let next = limit;
    if (opening !== null) {
      const from = start + opening.index + opening[0].length;
      const close = view.indexOf('endstream', from);
      const to = close === -1 ? view.length : close;
      next = to;
      if (flateFirst.test(dictionary) && !isHarmless(dictionary)) {
        const data = inflate(view.subarray(from, to), left);
        // The objects or the index of the file: anything may be missing.
        const structural = /\/Type\s*\/(ObjStm|XRef)\b/u.exec(dictionary)?.[1];
        if (data !== null) {
          left -= data.length;
          if (structural === 'ObjStm') {
            for (const object of objectsIn(dictionary, data)) {
              readObject(object.number, object.body);
            }
          }
        } else if (structural === undefined) damaged.add(number);
        else everyPage = true;
      }
    }
    at = view.indexOf(' obj', next);
  }
  const affects = (page: number | null): boolean => {
    if (everyPage) return true;
    if (damaged.size === 0) return false;
    // A page this scan did not find: its references are unknown.
    if (page === null || !references.has(page)) return true;
    const seen = new Set([page]);
    for (const number of seen) {
      if (damaged.has(number)) return true;
      for (const next of references.get(number) ?? []) seen.add(next);
    }
    return false;
  };
  return { affects };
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
