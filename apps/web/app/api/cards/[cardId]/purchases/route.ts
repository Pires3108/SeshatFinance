import type { NextResponse } from 'next/server';

import {
  errorResponse,
  forwardToApi,
  isUuid,
} from '../../../../../lib/forward-to-api';
import { purchaseQuery } from './purchase-query';

type Context = Readonly<{ params: Promise<{ cardId: string }> }>;

export async function GET(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { cardId } = await context.params;
  if (!isUuid(cardId)) return errorResponse('not_found');
  const query = purchaseQuery(request);
  if (query === null) return errorResponse('invalid_input');
  return forwardToApi(
    request,
    `/api/v1/credit-cards/${cardId}/purchases${query}`,
    'GET',
  );
}

export async function POST(
  request: Request,
  context: Context,
): Promise<NextResponse> {
  const { cardId } = await context.params;
  if (!isUuid(cardId)) return errorResponse('not_found');
  return forwardToApi(
    request,
    `/api/v1/credit-cards/${cardId}/purchases`,
    'POST',
    { idempotent: true },
  );
}
