import { finished } from 'node:stream/promises';
import { crc32, createDeflateRaw, type DeflateRaw } from 'node:zlib';

import { XlsxLimitError } from './export-errors.js';

/** One file of a ZIP archive, produced as it is written. */
export type ZipPart = Readonly<{
  name: string;
  chunks(): AsyncIterable<string>;
}>;

/** Sizes and offsets take 32 bits without ZIP64, and 0xffffffff marks it. */
const MAX_ZIP_SIZE = 0xfffffffe;
const VERSION = 20;
/** Bit 3: sizes come after the data; bit 11: the names are UTF-8. */
const FLAGS = 0x0808;
const DEFLATE = 8;

type WrittenPart = Readonly<{
  name: Buffer;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
}>;

/**
 * Writes a ZIP one part at a time with `node:zlib`. Only the chunk being
 * compressed stays in memory: the CRC and the sizes follow each part, as the
 * format allows for streams. The source is read only when the consumer asks for
 * more, and it is closed before this generator ends.
 */
export async function* writeZip(
  parts: Iterable<ZipPart>,
  modifiedAt: Date,
  maxSize: number = MAX_ZIP_SIZE,
): AsyncGenerator<Uint8Array> {
  const written: WrittenPart[] = [];
  const stamp = dosStamp(modifiedAt);
  let offset = 0;
  const checked = (size: number): number => {
    if (size > maxSize) throw new XlsxLimitError('file_size');
    return size;
  };
  for (const part of parts) {
    const name = Buffer.from(part.name, 'utf8');
    const start = offset;
    const local = localHeader(name, stamp);
    offset = checked(offset + local.length);
    yield local;

    let crc = 0;
    let size = 0;
    let compressed = 0;
    const deflated = createDeflateRaw();
    const ready: Buffer[] = [];
    deflated.on('data', (chunk: Buffer) => ready.push(chunk));
    const take = (): readonly Buffer[] => {
      const chunks = ready.splice(0);
      const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      compressed += length;
      offset = checked(offset + length);
      return chunks;
    };
    try {
      for await (const chunk of part.chunks()) {
        const bytes = Buffer.from(chunk, 'utf8');
        crc = crc32(bytes, crc);
        size = checked(size + bytes.length);
        await write(deflated, bytes);
        yield* take();
      }
      deflated.end();
      await finished(deflated);
      yield* take();
    } finally {
      deflated.destroy();
    }
    const descriptor = dataDescriptor(crc, compressed, size);
    offset = checked(offset + descriptor.length);
    yield descriptor;
    written.push({
      compressed,
      crc,
      name,
      offset: start,
      size,
    });
  }
  const directory = Buffer.concat(
    written.map((part) => centralHeader(part, stamp)),
  );
  checked(offset + directory.length);
  yield directory;
  yield endOfDirectory(written.length, directory.length, offset);
}

/** Resolves when the bytes were compressed. */
function write(deflated: DeflateRaw, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    deflated.write(bytes, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** MS-DOS time and date words, in UTC, so the file is reproducible. */
function dosStamp(at: Date): Readonly<{ date: number; time: number }> {
  return {
    date:
      (Math.max(at.getUTCFullYear() - 1980, 0) << 9) |
      ((at.getUTCMonth() + 1) << 5) |
      at.getUTCDate(),
    time:
      (at.getUTCHours() << 11) |
      (at.getUTCMinutes() << 5) |
      (at.getUTCSeconds() >> 1),
  };
}

function localHeader(name: Buffer, stamp: ReturnType<typeof dosStamp>): Buffer {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(FLAGS, 6);
  header.writeUInt16LE(DEFLATE, 8);
  header.writeUInt16LE(stamp.time, 10);
  header.writeUInt16LE(stamp.date, 12);
  header.writeUInt16LE(name.length, 26);
  return Buffer.concat([header, name]);
}

function dataDescriptor(crc: number, compressed: number, size: number): Buffer {
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(crc, 4);
  descriptor.writeUInt32LE(compressed, 8);
  descriptor.writeUInt32LE(size, 12);
  return descriptor;
}

function centralHeader(
  part: WrittenPart,
  stamp: ReturnType<typeof dosStamp>,
): Buffer {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(VERSION, 6);
  header.writeUInt16LE(FLAGS, 8);
  header.writeUInt16LE(DEFLATE, 10);
  header.writeUInt16LE(stamp.time, 12);
  header.writeUInt16LE(stamp.date, 14);
  header.writeUInt32LE(part.crc, 16);
  header.writeUInt32LE(part.compressed, 20);
  header.writeUInt32LE(part.size, 24);
  header.writeUInt16LE(part.name.length, 28);
  header.writeUInt32LE(part.offset, 42);
  return Buffer.concat([header, part.name]);
}

function endOfDirectory(count: number, size: number, offset: number): Buffer {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return end;
}
