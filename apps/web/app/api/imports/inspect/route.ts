import type { NextResponse } from 'next/server';

import { forwardMultipartToApi } from '../../../../lib/forward-multipart-to-api';
import { importUploadCodes } from '../codes';

/** Reads the file's sheets, labels and sample rows; nothing is stored. */
export function POST(request: Request): Promise<NextResponse> {
  return forwardMultipartToApi(request, '/api/v1/imports/inspect', {
    fields: ['format'],
    publicCodes: importUploadCodes,
  });
}
