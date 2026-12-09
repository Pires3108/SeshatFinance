import type { NextResponse } from 'next/server';

import { forwardToApi } from '../../../lib/forward-to-api';
import { importTemplateCodes } from '../imports/codes';

export function GET(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/import-mapping-templates', 'GET');
}

export function POST(request: Request): Promise<NextResponse> {
  return forwardToApi(request, '/api/v1/import-mapping-templates', 'POST', {
    publicCodes: importTemplateCodes,
  });
}
