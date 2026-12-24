/** Beyond any real page; a hostile page size must still fit the staging. */
const MAX_POSITION = 100_000;

/** Points as the staging keeps them. */
export function positionOf(points: number): number {
  return Math.min(Math.max(0, Math.round(points)), MAX_POSITION) || 0;
}
