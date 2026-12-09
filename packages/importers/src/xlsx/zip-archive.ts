import { crc32, inflateRawSync } from 'node:zlib';

/**
 * A strict ZIP reader for XLSX packages, built on `node:zlib` only. It reads
 * the central directory, accepts only stored and deflate entries, and caps
 * every inflation with `maxOutputLength`, so the declared sizes are never
 * trusted alone. ZIP64, encryption and unsafe names are refused, and the
 * CRC-32 and local name of every entry read must match the directory.
 */
export const ZIP_MAX_ENTRIES = 200;
export const ZIP_MAX_TOTAL_INFLATED_BYTES = 16 * 1024 * 1024;
export const ZIP_MAX_COMPRESSION_RATIO = 100;
/** Small entries (XML stubs) may compress far better; the ratio applies above this. */
const RATIO_CHECK_MIN_BYTES = 64 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_LENGTH = 22;
const MAX_COMMENT_LENGTH = 0xffff;

export type ZipFailure = Readonly<{
  ok: false;
  reason: 'unreadable_content' | 'unsafe_content';
}>;

export type ZipEntry = Readonly<{
  name: string;
  method: 0 | 8;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}>;

export type ZipDirectory = Readonly<{
  ok: true;
  entries: ReadonlyMap<string, ZipEntry>;
  /** Bytes the central directory starts at; entry data must end before. */
  centralDirectoryOffset: number;
}>;

const unreadable: ZipFailure = { ok: false, reason: 'unreadable_content' };
const unsafe: ZipFailure = { ok: false, reason: 'unsafe_content' };

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A name that could escape a folder or is not a plain relative path. */
export function isUnsafeZipName(name: string): boolean {
  if (name.length === 0 || name.startsWith('/') || name.includes('\\')) {
    return true;
  }
  if (/^[A-Za-z]:/u.test(name) || name.includes('\0')) return true;
  return name.split('/').some((segment) => segment === '..');
}

function findEndOfCentralDirectory(data: DataView): number {
  const last = data.byteLength - EOCD_MIN_LENGTH;
  const first = Math.max(0, last - MAX_COMMENT_LENGTH);
  for (let offset = last; offset >= first; offset -= 1) {
    if (data.getUint32(offset, true) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

/** Reads and checks the central directory without inflating anything. */
export function readZipDirectory(bytes: Uint8Array): ZipDirectory | ZipFailure {
  if (bytes.byteLength < EOCD_MIN_LENGTH) return unreadable;
  const data = view(bytes);
  const eocd = findEndOfCentralDirectory(data);
  if (eocd < 0) return unreadable;
  if (
    eocd >= 20 &&
    data.getUint32(eocd - 20, true) === ZIP64_LOCATOR_SIGNATURE
  ) {
    return unsafe;
  }
  const disk = data.getUint16(eocd + 4, true);
  const directoryDisk = data.getUint16(eocd + 6, true);
  const diskEntries = data.getUint16(eocd + 8, true);
  const count = data.getUint16(eocd + 10, true);
  const size = data.getUint32(eocd + 12, true);
  const offset = data.getUint32(eocd + 16, true);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    return unsafe;
  }
  if (disk !== 0 || directoryDisk !== 0 || diskEntries !== count) {
    return unreadable;
  }
  if (count > ZIP_MAX_ENTRIES) return unsafe;
  if (offset + size > eocd) return unreadable;

  const entries = new Map<string, ZipEntry>();
  let total = 0;
  let cursor = offset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > offset + size) return unreadable;
    if (data.getUint32(cursor, true) !== CENTRAL_SIGNATURE) return unreadable;
    const flags = data.getUint16(cursor + 8, true);
    const method = data.getUint16(cursor + 10, true);
    const checksum = data.getUint32(cursor + 16, true);
    const compressedSize = data.getUint32(cursor + 20, true);
    const uncompressedSize = data.getUint32(cursor + 24, true);
    const nameLength = data.getUint16(cursor + 28, true);
    const extraLength = data.getUint16(cursor + 30, true);
    const commentLength = data.getUint16(cursor + 32, true);
    const localHeaderOffset = data.getUint32(cursor + 42, true);
    const nameEnd = cursor + 46 + nameLength;
    if (nameEnd + extraLength + commentLength > offset + size) {
      return unreadable;
    }
    // Bit 0: encrypted; bit 6: strong encryption.
    if ((flags & 0x41) !== 0) return unsafe;
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      return unsafe;
    }
    if (method !== 0 && method !== 8) return unreadable;
    const name = new TextDecoder('utf-8').decode(
      bytes.subarray(cursor + 46, nameEnd),
    );
    if (isUnsafeZipName(name) || entries.has(name)) return unsafe;
    total += uncompressedSize;
    if (total > ZIP_MAX_TOTAL_INFLATED_BYTES) return unsafe;
    if (
      uncompressedSize > RATIO_CHECK_MIN_BYTES &&
      uncompressedSize > Math.max(compressedSize, 1) * ZIP_MAX_COMPRESSION_RATIO
    ) {
      return unsafe;
    }
    if (method === 0 && compressedSize !== uncompressedSize) return unreadable;
    entries.set(name, {
      compressedSize,
      crc32: checksum,
      localHeaderOffset,
      method,
      name,
      uncompressedSize,
    });
    cursor = nameEnd + extraLength + commentLength;
  }
  return { centralDirectoryOffset: offset, entries, ok: true };
}

/**
 * Inflates one entry. The output is capped at its declared size, at
 * `maxBytes` and at the caller's remaining budget; a larger stream is unsafe
 * (a lying header). A CRC-32 or local name that differs is unreadable.
 */
export function readZipEntry(
  bytes: Uint8Array,
  directory: ZipDirectory,
  entry: ZipEntry,
  budget: { remaining: number },
  maxBytes: number = ZIP_MAX_TOTAL_INFLATED_BYTES,
): Readonly<{ ok: true; data: Uint8Array }> | ZipFailure {
  if (entry.uncompressedSize > Math.min(budget.remaining, maxBytes)) {
    return unsafe;
  }
  const data = view(bytes);
  const local = entry.localHeaderOffset;
  if (local + 30 > directory.centralDirectoryOffset) return unreadable;
  if (data.getUint32(local, true) !== LOCAL_SIGNATURE) return unreadable;
  const nameLength = data.getUint16(local + 26, true);
  const nameStart = local + 30;
  if (nameStart + nameLength > directory.centralDirectoryOffset) {
    return unreadable;
  }
  const localName = new TextDecoder('utf-8').decode(
    bytes.subarray(nameStart, nameStart + nameLength),
  );
  if (localName !== entry.name) return unreadable;
  const start = nameStart + nameLength + data.getUint16(local + 28, true);
  const end = start + entry.compressedSize;
  if (end > directory.centralDirectoryOffset) return unreadable;
  const raw = bytes.subarray(start, end);
  let output: Uint8Array;
  if (entry.method === 0) {
    output = raw;
  } else {
    try {
      output = inflateRawSync(raw, {
        maxOutputLength: Math.max(entry.uncompressedSize, 1),
      });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return code === 'ERR_BUFFER_TOO_LARGE' ? unsafe : unreadable;
    }
  }
  if (output.byteLength !== entry.uncompressedSize) return unreadable;
  if (crc32(output) !== entry.crc32) return unreadable;
  budget.remaining -= output.byteLength;
  return { data: output, ok: true };
}
