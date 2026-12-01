import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import {
  decodeOccurrenceId,
  encodeEventOccurrenceId,
  encodeRecurrenceOccurrenceId,
  InvalidOccurrenceIdError,
} from './occurrence-id.js';

const ruleId = '1d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';

describe('occurrence id (ADR-045)', () => {
  it('encodes rule, version and civil date into a URL-safe id', () => {
    const id = encodeRecurrenceOccurrenceId(
      ruleId,
      3,
      CivilDate.parse('2027-02-28'),
    );
    expect(id).toBe(`r.${ruleId}.3.2027-02-28`);
    expect(encodeURIComponent(id)).toBe(id);
  });

  it('round-trips a recurrence id', () => {
    const id = encodeRecurrenceOccurrenceId(
      ruleId,
      12,
      CivilDate.parse('2028-02-29'),
    );
    const parts = decodeOccurrenceId(id);
    expect(parts).toMatchObject({
      ruleId,
      ruleVersion: 12,
      source: 'recurrence',
    });
    expect(
      parts.source === 'recurrence' ? parts.scheduledOn.toString() : null,
    ).toBe('2028-02-29');
  });

  it('round-trips a future event id', () => {
    expect(decodeOccurrenceId(encodeEventOccurrenceId(ruleId))).toEqual({
      eventId: ruleId,
      source: 'event',
    });
  });

  it('is deterministic for the same rule, version and date', () => {
    const date = CivilDate.parse('2027-01-31');
    expect(encodeRecurrenceOccurrenceId(ruleId, 1, date)).toBe(
      encodeRecurrenceOccurrenceId(ruleId, 1, CivilDate.parse('2027-01-31')),
    );
    expect(encodeRecurrenceOccurrenceId(ruleId, 1, date)).not.toBe(
      encodeRecurrenceOccurrenceId(ruleId, 2, date),
    );
  });

  it.each([
    '',
    'x',
    'r',
    `r.${ruleId}.1`,
    `r.${ruleId}.0.2027-01-31`,
    `r.${ruleId}.01.2027-01-31`,
    `r.${ruleId}.1.2027-02-30`,
    `r.${ruleId}.1.2027-2-3`,
    `r.${ruleId}.1.2027-01-31.extra`,
    `r.rule/../x.1.2027-01-31`,
    `r.rule id.1.2027-01-31`,
    'e.',
    'e.a.b',
    `x.${ruleId}`,
    `r.${'a'.repeat(65)}.1.2027-01-31`,
    'e.'.padEnd(200, 'a'),
  ])('rejects the malformed id %j', (value) => {
    expect(() => decodeOccurrenceId(value)).toThrow(InvalidOccurrenceIdError);
  });

  it('is canonical: decoding and re-encoding returns the same string', () => {
    for (const id of [
      `r.${ruleId}.1.2027-01-31`,
      `r.${ruleId}.123456789.2028-02-29`,
      `e.${ruleId}`,
    ]) {
      const parts = decodeOccurrenceId(id);
      expect(
        parts.source === 'recurrence'
          ? encodeRecurrenceOccurrenceId(
              parts.ruleId,
              parts.ruleVersion,
              parts.scheduledOn,
            )
          : encodeEventOccurrenceId(parts.eventId),
      ).toBe(id);
    }
  });

  it('rejects uppercase and non-UUID source ids', () => {
    const upper = ruleId.toUpperCase();
    const date = CivilDate.parse('2027-01-31');
    expect(() => decodeOccurrenceId(`r.${upper}.1.2027-01-31`)).toThrow(
      InvalidOccurrenceIdError,
    );
    expect(() => decodeOccurrenceId(`e.${upper}`)).toThrow(
      InvalidOccurrenceIdError,
    );
    expect(() => decodeOccurrenceId('r.rule-a.1.2027-01-31')).toThrow(
      InvalidOccurrenceIdError,
    );
    expect(() => encodeRecurrenceOccurrenceId(upper, 1, date)).toThrow(
      InvalidOccurrenceIdError,
    );
    expect(() => encodeEventOccurrenceId(upper)).toThrow(
      InvalidOccurrenceIdError,
    );
  });

  it('refuses to encode an id that would not be URL-safe', () => {
    const date = CivilDate.parse('2027-01-31');
    expect(() => encodeRecurrenceOccurrenceId('a.b', 1, date)).toThrow(
      InvalidOccurrenceIdError,
    );
    expect(() => encodeRecurrenceOccurrenceId(ruleId, 0, date)).toThrow(
      InvalidOccurrenceIdError,
    );
    expect(() => encodeRecurrenceOccurrenceId(ruleId, 1.5, date)).toThrow(
      InvalidOccurrenceIdError,
    );
    expect(() => encodeEventOccurrenceId('a/b')).toThrow(
      InvalidOccurrenceIdError,
    );
  });
});
