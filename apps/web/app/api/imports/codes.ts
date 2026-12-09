/**
 * Public API error codes the import screens tell apart (US-073). Anything
 * else from an upstream error body is never passed to the browser.
 */
export const importUploadCodes = [
  'IMPORT_FILE_TOO_LARGE',
  'IMPORT_UNSUPPORTED_FILE',
  'IMPORT_TOO_MANY_ROWS',
  'IMPORT_FORMAT_UNAVAILABLE',
  'IMPORT_TEMPLATE_FORMAT_MISMATCH',
] as const;

export const importTemplateCodes = [
  'IMPORT_TEMPLATE_NAME_TAKEN',
  'IMPORT_TEMPLATE_VERSION_CONFLICT',
] as const;
