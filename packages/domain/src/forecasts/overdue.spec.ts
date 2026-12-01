import { describe, expect, it } from 'vitest';

import {
  classifyDue,
  isArchiveDue,
  OPTIONAL_ARCHIVE_PERSIST_MS,
  OPTIONAL_EXPIRY_MS,
} from './overdue.js';

const due = new Date('2026-12-02T03:00:00.000Z');
const at = (ms: number): Date => new Date(due.getTime() + ms);

describe('due status (ADR-045 exact boundaries)', () => {
  it('is undated without a due instant, whatever the time', () => {
    for (const mandatory of [true, false]) {
      expect(
        classifyDue({ dueInstant: null, mandatory, now: at(10 ** 12) }),
      ).toBe('undated');
      expect(
        isArchiveDue({ dueInstant: null, mandatory, now: at(10 ** 12) }),
      ).toBe(false);
    }
  });

  it('is upcoming until the due instant, overdue from it', () => {
    for (const mandatory of [true, false]) {
      expect(classifyDue({ dueInstant: due, mandatory, now: at(-1) })).toBe(
        'upcoming',
      );
      expect(classifyDue({ dueInstant: due, mandatory, now: at(0) })).toBe(
        'overdue',
      );
    }
  });

  it('expires an optional event exactly 48 elapsed hours after the due instant', () => {
    expect(
      classifyDue({
        dueInstant: due,
        mandatory: false,
        now: at(OPTIONAL_EXPIRY_MS - 1),
      }),
    ).toBe('overdue');
    expect(
      classifyDue({
        dueInstant: due,
        mandatory: false,
        now: at(OPTIONAL_EXPIRY_MS),
      }),
    ).toBe('expired');
  });

  it('keeps a mandatory event overdue forever (INV-024)', () => {
    expect(
      classifyDue({
        dueInstant: due,
        mandatory: true,
        now: at(OPTIONAL_ARCHIVE_PERSIST_MS * 100),
      }),
    ).toBe('overdue');
    expect(
      isArchiveDue({
        dueInstant: due,
        mandatory: true,
        now: at(OPTIONAL_ARCHIVE_PERSIST_MS * 100),
      }),
    ).toBe(false);
  });

  it('asks to persist the archive of an optional event at exactly 14 days', () => {
    expect(
      isArchiveDue({
        dueInstant: due,
        mandatory: false,
        now: at(OPTIONAL_ARCHIVE_PERSIST_MS - 1),
      }),
    ).toBe(false);
    expect(
      isArchiveDue({
        dueInstant: due,
        mandatory: false,
        now: at(OPTIONAL_ARCHIVE_PERSIST_MS),
      }),
    ).toBe(true);
  });
});
