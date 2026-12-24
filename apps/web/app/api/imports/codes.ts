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
  'IMPORT_READER_BUSY',
] as const;

export const importTemplateCodes = [
  'IMPORT_TEMPLATE_NAME_TAKEN',
  'IMPORT_TEMPLATE_VERSION_CONFLICT',
] as const;

/** Review calls (US-074): a stale version or a batch no longer in preview. */
export const importReviewCodes = [
  'IMPORT_BATCH_VERSION_CONFLICT',
  'IMPORT_BATCH_NOT_STAGED',
] as const;

/** A duplicate decision (US-075): the review codes, or a row with no suspicion. */
export const importDuplicateDecisionCodes = [
  ...importReviewCodes,
  'IMPORT_ROW_NOT_DUPLICATE',
] as const;

/** Confirmation refusals the review screen explains (US-074, US-075). */
export const importConfirmCodes = [
  ...importReviewCodes,
  'IMPORT_BATCH_HAS_INVALID_ROWS',
  'IMPORT_BATCH_NOTHING_TO_CONFIRM',
  'IMPORT_ACCOUNT_UNAVAILABLE',
  'IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES',
  'IMPORT_BATCH_DUPLICATES_CHANGED',
] as const;

/** Reversal refusals the reversal screen explains (US-080). */
export const importReversalCodes = [
  'IMPORT_BATCH_VERSION_CONFLICT',
  'IMPORT_BATCH_NOT_REVERSIBLE',
  'IMPORT_BATCH_HAS_DEPENDENCIES',
  'IMPORT_BATCH_COUNT_MISMATCH',
] as const;
