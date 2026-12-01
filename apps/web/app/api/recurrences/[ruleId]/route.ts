import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../lib/forward-to-api';

type Context = Readonly<{ params: Promise<{ ruleId: string }> }>;

export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { ruleId } = await context.params;
  if (!isUuid(ruleId)) return errorResponse('not_found');
  return forwardToApi(request, `/api/v1/recurrences/${ruleId}`, 'GET');
}

export async function PATCH(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { ruleId } = await context.params;
  if (!isUuid(ruleId)) return errorResponse('not_found');
  return forwardToApi(request, `/api/v1/recurrences/${ruleId}`, 'PATCH', {
    ifMatch: true,
  });
}
