/**
 * Public API error codes the export screen tells apart (US-085). Anything
 * else from an upstream error body is never passed to the browser.
 */
export const exportRequestCodes = [
  'EXPORT_ALREADY_ACTIVE',
  'EXPORT_FILE_LIMIT',
  'EXPORT_QUEUE_FULL',
  'EXPORT_SCOPE_UNAVAILABLE',
] as const;
