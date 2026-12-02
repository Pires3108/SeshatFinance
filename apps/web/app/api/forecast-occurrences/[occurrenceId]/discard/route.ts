import type { NextResponse } from 'next/server';

import { errorResponse, forwardToApi } from '../../../../../lib/forward-to-api';
import { decisionPublicCodes, isOccurrenceId } from '../../occurrence-id';

type Context = Readonly<{ params: Promise<{ occurrenceId: string }> }>;

function path(occurrenceId: string): string {
  return `/api/v1/forecast-occurrences/${encodeURIComponent(occurrenceId)}/discard`;
}

/**
 * Discards a recurrence occurrence: the holder no longer expects it. No
 * entry is written and no balance changes. The API takes no body, so the
 * browser body is never forwarded (an empty JSON object goes instead).
 * Requires a UUID v4 Idempotency-Key.
 */
export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { occurrenceId } = await context.params;
  if (!isOccurrenceId(occurrenceId)) return errorResponse('not_found');
  const bodiless = new Request(request.url, {
    body: '{}',
    headers: request.headers,
    method: 'POST',
  });
  return forwardToApi(bodiless, path(occurrenceId), 'POST', {
    idempotent: true,
    publicCodes: decisionPublicCodes,
  });
}

/** Undoes the discard; If-Match carries the decision version. */
export async function DELETE(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { occurrenceId } = await context.params;
  if (!isOccurrenceId(occurrenceId)) return errorResponse('not_found');
  return forwardToApi(request, path(occurrenceId), 'DELETE', {
    ifMatch: true,
    publicCodes: decisionPublicCodes,
  });
}
