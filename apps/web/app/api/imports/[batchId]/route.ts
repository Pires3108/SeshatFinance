import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../lib/forward-to-api';
import { allowQuery } from '../../../../lib/query-allow-list';

const pageRules = {
  limit: { pattern: /^(?:[1-9]\d?|1\d\d|200)$/u },
  offset: { pattern: /^\d{1,7}$/u },
};

type Context = Readonly<{ params: Promise<{ batchId: string }> }>;

/** The batch and one page of its staged rows. */
export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { batchId } = await context.params;
  if (!isUuid(batchId)) return errorResponse('invalid_input');
  const query = allowQuery(new URL(request.url).searchParams, pageRules);
  if (query === null) return errorResponse('invalid_input');
  return forwardToApi(
    request,
    `/api/v1/imports/${batchId}${query === '' ? '' : `?${query}`}`,
    'GET',
  );
}
