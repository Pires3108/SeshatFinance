/**
 * The opaque occurrence id from the projection: lowercase hex, digits, `-`
 * and `.`, at most 128 characters. Anything else never reaches the API.
 */
const OCCURRENCE_ID = /^[0-9a-z.-]{1,128}$/u;

export function isOccurrenceId(value: string): boolean {
  return OCCURRENCE_ID.test(value);
}

/** Upstream codes the realization screens tell apart (ADR-045). */
export const realizationPublicCodes = [
  'FORECAST_OCCURRENCE_NOT_FOUND',
  'FORECAST_OCCURRENCE_NOT_REALIZED',
  'FORECAST_OCCURRENCE_ALREADY_RESOLVED',
  'FORECAST_REALIZATION_FUTURE_DATE',
  'FORECAST_REALIZATION_REFERENCE_UNAVAILABLE',
  'UNPROCESSABLE_REQUEST',
] as const;
