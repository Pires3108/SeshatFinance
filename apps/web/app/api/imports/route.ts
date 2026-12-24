import type { NextResponse } from 'next/server';

import { forwardMultipartToApi } from '../../../lib/forward-multipart-to-api';
import { importUploadCodes } from './codes';

/** Sends the file with an account and a mapping (or template) for preview. */
export function POST(request: Request): Promise<NextResponse> {
  return forwardMultipartToApi(request, '/api/v1/imports', {
    fields: ['accountId', 'bankTemplate', 'format', 'mapping', 'templateId'],
    idempotent: true,
    publicCodes: importUploadCodes,
  });
}
