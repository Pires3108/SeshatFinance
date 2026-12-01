import { describe, expect, it } from 'vitest';

import { CivilDate } from './civil-date.js';
import {
  civilDateAt,
  InvalidTimeZoneError,
  startOfCivilDay,
} from './zoned-time.js';

const d = (value: string): CivilDate => CivilDate.parse(value);
const iso = (value: Date): string => value.toISOString();

describe('zoned civil days (ADR-034, ADR-045)', () => {
  it('reads the civil date of an instant in the zone', () => {
    const instant = new Date('2026-12-01T02:30:00.000Z');
    expect(civilDateAt(instant, 'America/Sao_Paulo').toString()).toBe(
      '2026-11-30',
    );
    expect(civilDateAt(instant, 'UTC').toString()).toBe('2026-12-01');
  });

  it('starts a São Paulo day at local midnight (UTC-3, no DST since 2019)', () => {
    expect(iso(startOfCivilDay(d('2026-12-01'), 'America/Sao_Paulo'))).toBe(
      '2026-12-01T03:00:00.000Z',
    );
  });

  it('starts the São Paulo spring-forward day at 01:00, when midnight did not exist (2018)', () => {
    // 2018-11-04 00:00 jumped to 01:00 (UTC-3 → UTC-2).
    expect(iso(startOfCivilDay(d('2018-11-04'), 'America/Sao_Paulo'))).toBe(
      '2018-11-04T03:00:00.000Z',
    );
    expect(iso(startOfCivilDay(d('2018-11-05'), 'America/Sao_Paulo'))).toBe(
      '2018-11-05T02:00:00.000Z',
    );
  });

  it('starts the São Paulo fall-back day once, after the repeated hour (2019)', () => {
    // 2019-02-17 00:00 (UTC-2) went back to 2019-02-16 23:00 (UTC-3).
    expect(iso(startOfCivilDay(d('2019-02-16'), 'America/Sao_Paulo'))).toBe(
      '2019-02-16T02:00:00.000Z',
    );
    expect(iso(startOfCivilDay(d('2019-02-17'), 'America/Sao_Paulo'))).toBe(
      '2019-02-17T03:00:00.000Z',
    );
  });

  it('follows New York offsets around both DST changes', () => {
    expect(iso(startOfCivilDay(d('2027-03-14'), 'America/New_York'))).toBe(
      '2027-03-14T05:00:00.000Z',
    );
    expect(iso(startOfCivilDay(d('2027-03-15'), 'America/New_York'))).toBe(
      '2027-03-15T04:00:00.000Z',
    );
    expect(iso(startOfCivilDay(d('2027-11-07'), 'America/New_York'))).toBe(
      '2027-11-07T04:00:00.000Z',
    );
    expect(iso(startOfCivilDay(d('2027-11-08'), 'America/New_York'))).toBe(
      '2027-11-08T05:00:00.000Z',
    );
  });

  it('refuses offsets and unknown zones', () => {
    expect(() => startOfCivilDay(d('2027-01-01'), '-03:00')).toThrow(
      InvalidTimeZoneError,
    );
    expect(() => civilDateAt(new Date(), 'Mars/Olympus')).toThrow(
      InvalidTimeZoneError,
    );
  });
});
