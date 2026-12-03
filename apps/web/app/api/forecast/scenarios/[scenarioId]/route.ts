import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';

type Context = Readonly<{ params: Promise<{ scenarioId: string }> }>;

export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { scenarioId } = await context.params;
  if (!isUuid(scenarioId)) return errorResponse('not_found');
  return forwardToApi(
    request,
    `/api/v1/forecast/scenarios/${scenarioId}`,
    'GET',
  );
}

export async function DELETE(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { scenarioId } = await context.params;
  if (!isUuid(scenarioId)) return errorResponse('not_found');

  const entries = [...new URL(request.url).searchParams];
  const [key, version] = entries[0] ?? [];
  if (
    entries.length !== 1 ||
    key !== 'version' ||
    version === undefined ||
    !/^[1-9]\d{0,9}$/u.test(version) ||
    Number(version) > 2_147_483_647
  )
    return errorResponse('invalid_input');

  return forwardToApi(
    request,
    `/api/v1/forecast/scenarios/${scenarioId}?version=${version}`,
    'DELETE',
  );
}
