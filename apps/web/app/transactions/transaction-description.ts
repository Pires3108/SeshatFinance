/** Fixed description the API stores on the entry of a balance adjustment. */
export const STORED_ADJUSTMENT_DESCRIPTION =
  'Balance reconciliation adjustment';
export const ADJUSTMENT_LABEL = 'Ajuste de saldo';

/** The description as shown to the holder; the stored text never changes. */
export function displayDescription(description: string | null): string | null {
  return description === STORED_ADJUSTMENT_DESCRIPTION
    ? ADJUSTMENT_LABEL
    : description;
}
