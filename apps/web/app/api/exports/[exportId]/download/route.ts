import { NextResponse } from 'next/server';

import {
  errorResponse,
  isUuid,
  relayApiResponse,
  sessionCookie,
} from '../../../../../lib/forward-to-api';

type Context = Readonly<{ params: Promise<{ exportId: string }> }>;

const SIGNED_QUERY = /^\?expires=\d{13}&signature=[A-Za-z0-9_-]{43}$/u;
const DISPOSITION =
  /^attachment; filename="seshat-exportacao-\d{4}-\d{2}-\d{2}\.(?:json|zip)"$/u;
const contentTypes = new Set([
  'application/json; charset=utf-8',
  'application/zip',
]);

/**
 * Downloads an export (US-085, ADR-062). The signed link is asked for and
 * followed here, in one request: it never reaches the browser, its address
 * bar, its history or its storage, and it is never logged.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { exportId } = await context.params;
  if (!isUuid(exportId)) return errorResponse('invalid_input');
  const session = sessionCookie(request);
  if (session === undefined) return errorResponse('unauthorized');
  const init = {
    cache: 'no-store',
    headers: { Cookie: session },
    // Leaving the page also stops the read of the file.
    signal: request.signal,
  } as const;
  const base = process.env.SESHAT_API_URL ?? 'http://localhost:3001';
  const path = `/api/v1/exports/${exportId.toLowerCase()}`;
  try {
    const link = await fetch(new URL(`${path}/download-link`, base), {
      ...init,
      method: 'POST',
    });
    if (!link.ok) return await relayApiResponse(link);
    const target = signedTarget(await link.json(), `${path}/file`, base);
    if (target === null) return errorResponse('unavailable');
    const file = await fetch(target, { ...init, method: 'GET' });
    if (!file.ok) return await relayApiResponse(file);
    const disposition = file.headers.get('content-disposition') ?? '';
    const contentType = file.headers.get('content-type') ?? '';
    if (
      file.body === null ||
      !DISPOSITION.test(disposition) ||
      !contentTypes.has(contentType)
    ) {
      await file.body?.cancel();
      return errorResponse('unavailable');
    }
    const length = file.headers.get('content-length');
    return new NextResponse(file.body, {
      headers: {
        'Cache-Control': 'private, no-store, no-transform',
        'Content-Disposition': disposition,
        ...(length === null ? {} : { 'Content-Length': length }),
        'Content-Type': contentType,
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch {
    return errorResponse('unavailable');
  }
}

/** Only the file of this export, on the API itself, is ever followed. */
function signedTarget(link: unknown, path: string, base: string): URL | null {
  if (typeof link !== 'object' || link === null) return null;
  const { url } = link as Record<string, unknown>;
  if (typeof url !== 'string' || !url.startsWith(`${path}?`)) return null;
  return SIGNED_QUERY.test(url.slice(path.length)) ? new URL(url, base) : null;
}
