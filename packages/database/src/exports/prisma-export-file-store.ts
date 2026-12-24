import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

import {
  ExportFileTooLargeError,
  type ExportFileReference,
  type ExportFileStore,
} from '@seshat/application';

import type { PrismaClient } from '../generated/prisma/client.js';
import type { ExportKeyRing } from './export-configuration.js';
import { ExportFileCipher, type EncryptedPart } from './export-file-cipher.js';

const PART_BYTES = 256 * 1024;
/** Stored, after compression; see the measured sizes in ADR-062. */
const MAX_STORED_BYTES = 100 * 1024 * 1024;
const DELETE_BATCH = 400;

/**
 * Temporary export files as encrypted parts in PostgreSQL (ADR-062). Each
 * part is written by its own short statement, on another connection than the
 * snapshot being read, and a slow database cancels it after 15 seconds.
 */
export class PrismaExportFileStore implements ExportFileStore {
  private readonly cipher: ExportFileCipher;

  public constructor(
    private readonly client: PrismaClient,
    keys: ExportKeyRing,
    private readonly maxStoredBytes: number = MAX_STORED_BYTES,
  ) {
    this.cipher = new ExportFileCipher(keys);
  }

  public async save(
    file: ExportFileReference,
    content: AsyncIterable<Uint8Array>,
  ): Promise<number> {
    let sizeBytes = 0;
    const sink: { failure?: Error } = {};
    const counted = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of content) {
        sizeBytes += chunk.byteLength;
        yield chunk;
      }
    };
    const written = pipeline(
      Readable.from(counted(), { objectMode: false }),
      createGzip(),
      async (compressed: AsyncIterable<Buffer>): Promise<void> => {
        let pending = Buffer.alloc(0);
        let position = 0;
        let stored = 0;
        const write = async (part: Buffer, final: boolean): Promise<void> => {
          stored += part.length;
          try {
            if (stored > this.maxStoredBytes)
              throw new ExportFileTooLargeError();
            await this.insert(
              file.fileId,
              this.cipher.encrypt(file, position, final, part),
            );
          } catch (error) {
            if (error instanceof Error) sink.failure = error;
            throw error;
          }
          position += 1;
        };
        for await (const chunk of compressed) {
          pending = Buffer.concat([pending, chunk]);
          while (pending.length > PART_BYTES) {
            await write(pending.subarray(0, PART_BYTES), false);
            pending = pending.subarray(PART_BYTES);
          }
        }
        await write(pending, true);
      },
    );
    try {
      await written;
    } catch (error) {
      // Leaving the loop above aborts the pipeline, which hides the cause.
      if (sink.failure !== undefined) throw sink.failure;
      throw error;
    }
    return sizeBytes;
  }

  public async open(
    file: ExportFileReference,
  ): Promise<AsyncIterable<Uint8Array> | null> {
    // Read before answering, so a missing file or key is not a broken stream.
    const first = await this.read(file, 0);
    return first === null ? null : this.content(file, first);
  }

  public async existing(
    fileIds: readonly string[],
  ): Promise<ReadonlySet<string>> {
    const rows = await this.client.exportFileChunk.findMany({
      select: { fileId: true },
      where: { fileId: { in: [...fileIds] }, position: 0 },
    });
    return new Set(rows.map(({ fileId }) => fileId));
  }

  public async delete(fileId: string): Promise<void> {
    await this.client.exportFileChunk.deleteMany({ where: { fileId } });
  }

  public async deleteUnreferenced(): Promise<number> {
    let total = 0;
    let deleted: number;
    do {
      deleted = await this.client.$executeRaw`
        DELETE FROM export_file_chunks
        WHERE (file_id, position) IN (
          SELECT part.file_id, part.position
          FROM export_file_chunks part
          WHERE NOT EXISTS (
            SELECT 1 FROM export_requests request
            WHERE request.file_id = part.file_id
          )
          LIMIT ${DELETE_BATCH}
        )
      `;
      total += deleted;
    } while (deleted === DELETE_BATCH);
    return total;
  }

  private async insert(fileId: string, part: EncryptedPart): Promise<void> {
    await this.client.$transaction([
      this.client.$executeRaw`SET LOCAL statement_timeout = 15000`,
      this.client.exportFileChunk.create({ data: { ...part, fileId } }),
    ]);
  }

  private async read(
    file: ExportFileReference,
    position: number,
  ): Promise<Readonly<{ plain: Uint8Array; final: boolean }> | null> {
    const part = await this.client.exportFileChunk.findUnique({
      where: { fileId_position: { fileId: file.fileId, position } },
    });
    if (part === null) return null;
    const plain = this.cipher.decrypt(file, part);
    return plain === null ? null : { final: part.final, plain };
  }

  /** One part in memory at a time, read as the consumer asks for more. */
  private async *content(
    file: ExportFileReference,
    first: Readonly<{ plain: Uint8Array; final: boolean }>,
  ): AsyncGenerator<Uint8Array> {
    const read = this.read.bind(this);
    const parts = async function* (): AsyncGenerator<Uint8Array> {
      let part: typeof first | null = first;
      for (let position = 1; ; position += 1) {
        // Deleted, changed or without a key: the download must not look whole.
        if (part === null) throw new Error('The export file is incomplete.');
        yield part.plain;
        if (part.final) return;
        part = await read(file, position);
      }
    };
    const plain = createGunzip();
    // Failures destroy `plain`, which hands them to the loop below.
    pipeline(Readable.from(parts(), { objectMode: false }), plain).catch(
      () => undefined,
    );
    for await (const chunk of plain) yield chunk as Buffer;
  }
}
