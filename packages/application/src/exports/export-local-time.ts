import type { ExportRow } from './build-export.js';
import type { ExportField } from './export-contract.js';

/** Zone of an instant: the one in the record or, without it, the export's. */
export function exportZoneOf(
  field: ExportField,
  values: ExportRow['values'],
  exportZone: string,
): string {
  const zone = field.zoneField === null ? null : values[field.zoneField];
  return typeof zone === 'string' ? zone : exportZone;
}

/** `YYYY-MM-DD` as `DD/MM/YYYY`. */
export function brazilianDate(date: string): string {
  const [year = '', month = '', day = ''] = date.split('-');
  return `${day}/${month}/${year}`;
}

export type LocalTime = Readonly<{
  /** `YYYY-MM-DD` in the zone. */
  date: string;
  /** `HH:MM:SS` in the zone. */
  time: string;
}>;

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Civil date and time of an instant in an IANA zone, down to the second. */
export function localTimeAt(instant: string, zone: string): LocalTime {
  let formatter = formatters.get(zone);
  if (formatter === undefined) {
    if (formatters.size >= 64) formatters.clear();
    formatter = new Intl.DateTimeFormat('en-US', {
      calendar: 'iso8601',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
      minute: '2-digit',
      month: '2-digit',
      numberingSystem: 'latn',
      second: '2-digit',
      timeZone: zone,
      year: 'numeric',
    });
    formatters.set(zone, formatter);
  }
  const parts = formatter.formatToParts(new Date(instant));
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((entry) => entry.type === type)?.value ?? '';
  return {
    date: `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`,
    time: `${part('hour')}:${part('minute')}:${part('second')}`,
  };
}
