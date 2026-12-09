import 'server-only';

import type { NextResponse } from 'next/server';

import {
  errorResponse,
  relayApiResponse,
  sessionCookie,
  UUID_V4,
} from './forward-to-api';

/** The API accepts files up to 5 MiB (ADR-051). */
export const IMPORT_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** Room for the multipart framing and the small text fields. */
export const MULTIPART_MARGIN_BYTES = 64 * 1024;
export const MULTIPART_MAX_BYTES =
  IMPORT_FILE_MAX_BYTES + MULTIPART_MARGIN_BYTES;
/** Matches the API's multipart `fieldSize` limit. */
const MAX_FIELD_LENGTH = 2048;
const FILE_TOO_LARGE = 'IMPORT_FILE_TOO_LARGE';
const MULTIPART = /^multipart\/form-data;\s*boundary=/iu;
const DIGITS = /^\d{1,12}$/u;

type ReadResult =
  | Readonly<{ status: 'ok'; bytes: Uint8Array<ArrayBuffer> }>
  | Readonly<{ status: 'too_large' }>;

/**
 * Reads the body while counting bytes, and stops as soon as it passes the
 * cap: a missing or false Content-Length never lets more than that through.
 */
async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<ReadResult> {
  if (body === null) return { status: 'ok', bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return { status: 'too_large' };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: 'ok', bytes };
}

/**
 * Rebuilds the form with only the allowed fields: exactly one `file` and at
 * most one short text value per other field. Null when anything else came;
 * `too_large` when the file itself passes the API limit.
 */
function allowedForm(
  form: FormData,
  fields: readonly string[],
): FormData | 'too_large' | null {
  const out = new FormData();
  const seen = new Set<string>();
  let file: File | undefined;
  for (const [name, value] of form.entries()) {
    if (seen.has(name)) return null;
    seen.add(name);
    if (name === 'file') {
      if (typeof value === 'string') return null;
      file = value;
    } else if (
      !fields.includes(name) ||
      typeof value !== 'string' ||
      value.length > MAX_FIELD_LENGTH
    ) {
      return null;
    } else {
      out.append(name, value);
    }
  }
  if (file === undefined) return null;
  if (file.size > IMPORT_FILE_MAX_BYTES) return 'too_large';
  out.append('file', file, file.name);
  return out;
}

/**
 * Forwards a browser multipart upload (an import file) to the API with only
 * the session cookie and, when the route opts in, the Idempotency-Key. The
 * body is capped on Content-Length and on the bytes actually read; the file
 * is held in memory for the request only, never written or logged.
 */
export async function forwardMultipartToApi(
  request: Request,
  path: string,
  options: Readonly<{
    fields: readonly string[];
    idempotent?: boolean;
    publicCodes?: readonly string[];
  }>,
): Promise<NextResponse> {
  const session = sessionCookie(request);
  if (session === undefined) return errorResponse('unauthorized');
  const idempotencyKey = request.headers.get('idempotency-key');
  if (
    options.idempotent === true &&
    (idempotencyKey === null || !UUID_V4.test(idempotencyKey))
  )
    return errorResponse('invalid_input');
  const contentType = request.headers.get('content-type') ?? '';
  if (!MULTIPART.test(contentType))
    return errorResponse('unsupported_media_type');
  const declared = request.headers.get('content-length');
  if (
    declared !== null &&
    (!DIGITS.test(declared) || Number(declared) > MULTIPART_MAX_BYTES)
  )
    return errorResponse('payload_too_large', FILE_TOO_LARGE);
  let form: FormData | 'too_large' | null;
  try {
    const read = await readCapped(request.body, MULTIPART_MAX_BYTES);
    if (read.status === 'too_large')
      return errorResponse('payload_too_large', FILE_TOO_LARGE);
    form = allowedForm(
      await new Response(read.bytes, {
        headers: { 'Content-Type': contentType },
      }).formData(),
      options.fields,
    );
  } catch {
    return errorResponse('invalid_input');
  }
  if (form === 'too_large')
    return errorResponse('payload_too_large', FILE_TOO_LARGE);
  if (form === null) return errorResponse('invalid_input');
  try {
    const response = await fetch(
      new URL(path, process.env.SESHAT_API_URL ?? 'http://localhost:3001'),
      {
        body: form,
        cache: 'no-store',
        headers: {
          Cookie: session,
          ...(options.idempotent === true && idempotencyKey !== null
            ? { 'Idempotency-Key': idempotencyKey }
            : {}),
        },
        method: 'POST',
      },
    );
    return await relayApiResponse(response, options.publicCodes);
  } catch {
    return errorResponse('unavailable');
  }
}
