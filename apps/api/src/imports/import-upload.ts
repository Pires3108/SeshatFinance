import '@fastify/multipart';

import { IMPORT_MAX_FILE_BYTES, IMPORT_MAX_FILES } from '@seshat/domain';
import { HttpStatus } from '@nestjs/common';
import type { FastifyMultipartBaseOptions } from '@fastify/multipart';
import type { FastifyRequest } from 'fastify';

import { PublicErrorException } from '../platform/public-error.exception.js';

/** ADR-051: explicit multipart limits; the file stays in memory only. */
export const importMultipartOptions: FastifyMultipartBaseOptions = {
  limits: {
    fieldNameSize: 32,
    fields: 4,
    fieldSize: 2048,
    fileSize: IMPORT_MAX_FILE_BYTES,
    files: IMPORT_MAX_FILES,
    headerPairs: 50,
    parts: 5,
  },
  throwFileSizeLimit: true,
};

export type ImportUpload = Readonly<{
  bytes: Uint8Array;
  fileName: string;
  fields: Readonly<Record<string, string>>;
}>;

export const importFileTooLarge = (): PublicErrorException =>
  new PublicErrorException(
    HttpStatus.PAYLOAD_TOO_LARGE,
    'IMPORT_FILE_TOO_LARGE',
    'O arquivo excede o limite de 5 MB.',
  );

const singleFileRequired = (): PublicErrorException =>
  new PublicErrorException(
    HttpStatus.BAD_REQUEST,
    'IMPORT_FILE_REQUIRED',
    'Envie um único arquivo no campo "file".',
  );

/**
 * Reads the multipart body into memory. Fields and file bytes are never
 * logged, written to disk or stored (RN-044).
 */
export async function readImportUpload(
  request: FastifyRequest,
): Promise<ImportUpload> {
  if (!request.isMultipart()) {
    throw new PublicErrorException(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'IMPORT_MULTIPART_REQUIRED',
      'Envie o arquivo como multipart/form-data.',
    );
  }
  const fields: Record<string, string> = {};
  let file: { bytes: Uint8Array; fileName: string } | undefined;
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file' || file !== undefined) {
          part.file.resume();
          throw singleFileRequired();
        }
        file = { bytes: await part.toBuffer(), fileName: part.filename };
      } else if (typeof part.value === 'string') {
        fields[part.fieldname] = part.value;
      }
    }
  } catch (error) {
    throw mapMultipartError(error);
  }
  if (file === undefined) throw singleFileRequired();
  return { ...file, fields };
}

function mapMultipartError(error: unknown): unknown {
  if (error instanceof PublicErrorException) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'FST_REQ_FILE_TOO_LARGE') return importFileTooLarge();
  if (code === 'FST_FILES_LIMIT') return singleFileRequired();
  if (typeof code === 'string' && code.startsWith('FST_')) {
    return new PublicErrorException(
      HttpStatus.BAD_REQUEST,
      'IMPORT_INVALID_UPLOAD',
      'O envio do arquivo é inválido.',
    );
  }
  return error;
}
