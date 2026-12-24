/** Profile zone of the synthetic holders; the API's civil day follows it. */
export const OWNER_TIME_ZONE = 'America/Sao_Paulo';

/** Today (YYYY-MM-DD) for the holder, whatever the zone of the Node process. */
export function ownerToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    day: '2-digit',
    month: '2-digit',
    timeZone: OWNER_TIME_ZONE,
    year: 'numeric',
  }).format(now);
}
