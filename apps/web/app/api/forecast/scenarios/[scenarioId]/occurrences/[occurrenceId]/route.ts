import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../../../lib/forward-to-api';
const SCENARIO_OCCURRENCE_ID = /^sim\.[a-z0-9._~-]{1,156}$/iu;

type Context = Readonly<{
  params: Promise<{ scenarioId: string; occurrenceId: string }>;
}>;

export async function PATCH(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { scenarioId, occurrenceId } = await context.params;
  if (!isUuid(scenarioId) || !SCENARIO_OCCURRENCE_ID.test(occurrenceId))
    return errorResponse('not_found');

  return forwardToApi(
    request,
    `/api/v1/forecast/scenarios/${scenarioId}/occurrences/${encodeURIComponent(occurrenceId)}`,
    'PATCH',
  );
}
