import type { NextResponse } from 'next/server';

import { forwardMultipartToApi } from '../../../lib/forward-multipart-to-api';
import { errorResponse, forwardToApi } from '../../../lib/forward-to-api';
import { allowQuery } from '../../../lib/query-allow-list';
import { importUploadCodes } from './codes';

const pageRules = {
  limit: { pattern: /^(?:[1-9]\d?|1\d\d|200)$/u },
  offset: { pattern: /^\d{1,7}$/u },
};

/** One page of the holder's import batches, newest first; no row content. */
export async function GET(request: Request): Promise<NextResponse> {
  const query = allowQuery(new URL(request.url).searchParams, pageRules);
  if (query === null) return errorResponse('invalid_input');
  return forwardToApi(
    request,
    `/api/v1/imports${query === '' ? '' : `?${query}`}`,
    'GET',
  );
}

/** Sends the file with an account and a mapping (or template) for preview. */
export function POST(request: Request): Promise<NextResponse> {
  return forwardMultipartToApi(request, '/api/v1/imports', {
    fields: ['accountId', 'format', 'mapping', 'templateId'],
    idempotent: true,
    publicCodes: importUploadCodes,
  });
}
