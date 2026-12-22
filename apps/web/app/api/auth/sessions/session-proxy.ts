import 'server-only';

import type { NextResponse } from 'next/server';

import {
  errorResponse,
  relayApiResponse,
  sessionCookie,
} from '../../../../lib/forward-to-api';

const MAX_USER_AGENT_LENGTH = 512;

export function sessionsApiUrl(path = ''): URL {
  return new URL(
    `/api/v1/auth/sessions${path}`,
    process.env.SESHAT_API_URL ?? 'http://localhost:3001',
  );
}

export function isSafeSessionCookie(
  cookie: string | null,
  operation: 'login' | 'logout',
): cookie is string {
  if (cookie === null || /[\r\n,]/u.test(cookie)) return false;
  const parts = cookie.split(';').map((part) => part.trim());
  const expectedValue = operation === 'login' ? '[A-Za-z0-9_-]{43}' : '';
  if (
    !new RegExp(`^__Host-seshat_session=${expectedValue}$`, 'u').test(
      parts[0] ?? '',
    )
  )
    return false;
  const attributes = parts.slice(1).map((part) => part.toLowerCase());
  const expectedAge = operation === 'login' ? 'max-age=43200' : 'max-age=0';
  return (
    attributes.length === 5 &&
    new Set(attributes).size === 5 &&
    ['httponly', 'secure', 'samesite=lax', 'path=/', expectedAge].every(
      (attribute) => attributes.includes(attribute),
    )
  );
}

/** Drops a default port: a proxy may add it, but browsers leave it out. */
function withoutDefaultPort(host: string): string {
  return host.toLowerCase().replace(/:(?:80|443)$/u, '');
}

/**
 * CSRF check (ADR-065). True when the browser says the request comes from
 * another origin. A request without Origin is accepted unless Sec-Fetch-Site
 * refuses it: browsers always send Origin on POST and DELETE.
 *
 * Page scripts cannot set Sec-Fetch-Site, Host or, across origins without
 * CORS, X-Forwarded-Host. Sec-Fetch-Site comes first because it stays right
 * behind a proxy that rewrites Host. The host comparison ignores the scheme:
 * the app may not know that the proxy ended TLS.
 */
export function isForeignOrigin(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site === 'same-site' || site === 'cross-site') return true;
  const origin = request.headers.get('origin');
  if (origin === null || site === 'same-origin') return false;
  let originHost: string;
  try {
    originHost = withoutDefaultPort(new URL(origin).host);
  } catch {
    return true;
  }
  const ownHosts = [
    request.headers.get('host') ?? new URL(request.url).host,
    request.headers.get('x-forwarded-host')?.split(',')[0]?.trim(),
  ];
  return (
    originHost === '' ||
    !ownHosts.some(
      (host) => host !== undefined && withoutDefaultPort(host) === originHost,
    )
  );
}

/**
 * The browser's User-Agent for the login call, bounded and in printable ASCII.
 * The API reduces it to a device family and discards it; never log it.
 */
export function userAgentHeader(
  request: Request,
): Readonly<Record<string, string>> {
  const value = request.headers
    .get('user-agent')
    ?.slice(0, MAX_USER_AGENT_LENGTH);
  return value !== undefined && /^[\x20-\x7e]+$/u.test(value)
    ? { 'User-Agent': value }
    : {};
}

/**
 * Forwards a closure that may end the current session. The expired cookie is
 * relayed only when it is exactly the one expected; no other cookie passes.
 */
export async function forwardClosure(
  request: Request,
  path: string,
  expiredCookie: 'always' | 'when-current',
): Promise<NextResponse> {
  if (isForeignOrigin(request)) return errorResponse('forbidden');
  const session = sessionCookie(request);
  if (session === undefined) return errorResponse('unauthorized');
  try {
    const upstream = await fetch(sessionsApiUrl(path), {
      cache: 'no-store',
      headers: { Cookie: session },
      method: 'DELETE',
    });
    if (upstream.ok && upstream.status !== 204)
      return errorResponse('unavailable');
    const response = await relayApiResponse(upstream);
    if (response.status !== 204) return response;
    const cookie = upstream.headers.get('set-cookie');
    if (cookie === null && expiredCookie === 'when-current') return response;
    if (!isSafeSessionCookie(cookie, 'logout'))
      return errorResponse('unavailable');
    response.headers.set('Set-Cookie', cookie);
    return response;
  } catch {
    return errorResponse('unavailable');
  }
}
