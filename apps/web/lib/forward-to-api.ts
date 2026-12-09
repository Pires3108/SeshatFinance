import 'server-only';

import { NextResponse } from 'next/server';

const noStore = { 'Cache-Control': 'no-store' };
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_BODY_BYTES = 16_384;
export const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
/** `3`, `"3"` or `W/"3"`: the resource version the browser last read. */
const IF_MATCH = /^(?:W\/)?"?\d{1,9}"?$/u;

export type ForwardError =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'invalid_input'
  | 'conflict'
  | 'unprocessable'
  | 'precondition_required'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'rate_limited'
  | 'unavailable';

const errorStatus: Readonly<Record<ForwardError, number>> = {
  conflict: 409,
  forbidden: 403,
  invalid_input: 400,
  not_found: 404,
  payload_too_large: 413,
  precondition_required: 428,
  rate_limited: 429,
  unauthorized: 401,
  unprocessable: 422,
  unavailable: 503,
  unsupported_media_type: 415,
};

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export function errorResponse(
  error: ForwardError,
  code?: string,
): NextResponse {
  return NextResponse.json(code === undefined ? { error } : { error, code }, {
    status: errorStatus[error],
    headers: noStore,
  });
}

/**
 * The upstream envelope code, only when the route allow-listed it: the BFF
 * never echoes anything else from an upstream error body.
 */
async function allowedCode(
  response: Response,
  publicCodes: readonly string[] | undefined,
): Promise<string | undefined> {
  if (publicCodes === undefined || publicCodes.length === 0) return undefined;
  try {
    const data: unknown = await response.json();
    if (typeof data !== 'object' || data === null) return undefined;
    const error = (data as Record<string, unknown>).error;
    if (typeof error !== 'object' || error === null) return undefined;
    const code = (error as Record<string, unknown>).code;
    return typeof code === 'string' && publicCodes.includes(code)
      ? code
      : undefined;
  } catch {
    return undefined;
  }
}

export function sessionCookie(request: Request): string | undefined {
  return /(?:^|;\s*)(__Host-seshat_session=[A-Za-z0-9_-]{43})(?:;|$)/u.exec(
    request.headers.get('cookie') ?? '',
  )?.[1];
}

function upstreamError(status: number): ForwardError {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 400) return 'invalid_input';
  if (status === 422) return 'unprocessable';
  if (status === 409) return 'conflict';
  if (status === 413) return 'payload_too_large';
  if (status === 415) return 'unsupported_media_type';
  if (status === 428) return 'precondition_required';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

/**
 * Forwards a browser request to the API with only the session cookie (plus
 * Idempotency-Key and If-Match when the route opts in).
 * Upstream error bodies are never echoed; JSON success bodies pass through.
 * A route may opt in to `publicCodes`: an allow-list of upstream error codes
 * returned as `{ error, code }` so the page can tell them apart.
 */
export async function forwardToApi(
  request: Request,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  options: Readonly<{
    idempotent?: boolean;
    ifMatch?: boolean;
    publicCodes?: readonly string[];
  }> = {},
): Promise<NextResponse> {
  const session = sessionCookie(request);
  if (session === undefined) return errorResponse('unauthorized');
  const idempotencyKey = request.headers.get('idempotency-key');
  if (
    options.idempotent === true &&
    (idempotencyKey === null || !UUID_V4.test(idempotencyKey))
  )
    return errorResponse('invalid_input');
  const ifMatch =
    options.ifMatch === true ? request.headers.get('if-match') : null;
  if (ifMatch !== null && !IF_MATCH.test(ifMatch.trim()))
    return errorResponse('invalid_input');
  let body: string | undefined;
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    body = await request.text();
    if (body.length > MAX_BODY_BYTES) return errorResponse('invalid_input');
    try {
      JSON.parse(body);
    } catch {
      return errorResponse('invalid_input');
    }
  }
  try {
    const response = await fetch(
      new URL(path, process.env.SESHAT_API_URL ?? 'http://localhost:3001'),
      {
        cache: 'no-store',
        headers: {
          Cookie: session,
          ...(options.idempotent === true && idempotencyKey !== null
            ? { 'Idempotency-Key': idempotencyKey }
            : {}),
          ...(ifMatch === null ? {} : { 'If-Match': ifMatch.trim() }),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        method,
        ...(body === undefined ? {} : { body }),
      },
    );
    return await relayApiResponse(response, options.publicCodes);
  } catch {
    return errorResponse('unavailable');
  }
}

/**
 * The browser's view of an API response: allow-listed error codes only, JSON
 * success bodies as they are, never cached.
 */
export async function relayApiResponse(
  response: Response,
  publicCodes?: readonly string[],
): Promise<NextResponse> {
  if (!response.ok)
    return errorResponse(
      upstreamError(response.status),
      await allowedCode(response, publicCodes),
    );
  if (response.status === 204)
    return new NextResponse(null, { status: 204, headers: noStore });
  const data: unknown = await response.json();
  return NextResponse.json(data, {
    headers: noStore,
    status: response.status,
  });
}
