import { describe, expect, it } from 'vitest';

import { CivilDate } from '../calendar/civil-date.js';
import { Currency } from '../money/currency.js';
import { Money } from '../money/money.js';
import {
  InvalidRecurrenceRuleError,
  isValidTimeZone,
  RecurrenceRule,
  RecurrenceRuleLifecycleError,
  type RecurrenceRuleVersionSnapshot,
  type RecurrenceTerms,
} from './recurrence-rule.js';

const brl = Currency.create('BRL', 2);
const created = new Date('2026-11-30T12:00:00.000Z');
const later = new Date('2026-12-01T12:00:00.000Z');
const d = (value: string): CivilDate => CivilDate.parse(value);

const terms: RecurrenceTerms = {
  accountId: ' account-id ',
  amount: Money.fromDecimal('99.90', brl),
  categoryId: 'category-id',
  costCenterId: null,
  counterpartyId: null,
  counterpartyName: '  Operadora  ',
  customUnit: null,
  description: '  Internet  ',
  endOn: null,
  frequency: 'monthly',
  intervalCount: 1,
  kind: 'expense',
  mandatory: false,
  missingDayPolicy: 'last-valid-day',
  occurrenceCount: null,
  subcategoryId: 'subcategory-id',
};

function create(
  overrides: Partial<RecurrenceTerms> = {},
  timeZone = 'America/Sao_Paulo',
): RecurrenceRule {
  return RecurrenceRule.create({
    createdAt: created,
    id: 'rule-id',
    ownerId: 'owner-id',
    startOn: d('2027-01-15'),
    terms: { ...terms, ...overrides },
    timeZone,
  });
}

describe('RecurrenceRule (US-059, RF-036, ADR-045)', () => {
  it('creates version 1 from the start date with normalized terms', () => {
    const rule = create();
    const snapshot = rule.toSnapshot();
    expect(snapshot).toMatchObject({
      endedOn: null,
      lifecycle: 'active',
      ownerId: 'owner-id',
      startOn: '2027-01-15',
      timeZone: 'America/Sao_Paulo',
      version: 1,
    });
    expect(snapshot.versions).toHaveLength(1);
    expect(snapshot.versions[0]).toMatchObject({
      accountId: 'account-id',
      amount: { amount: '99.90' },
      counterpartyName: 'Operadora',
      description: 'Internet',
      effectiveFrom: '2027-01-15',
      number: 1,
      status: 'active',
    });
    expect(rule.currentVersion).toBe(1);
    expect(RecurrenceRule.restore(snapshot).toSnapshot()).toEqual(snapshot);
  });

  it.each<[string, Partial<RecurrenceTerms>]>([
    ['end before start', { endOn: d('2027-01-14') }],
    ['end date and count', { endOn: d('2027-12-31'), occurrenceCount: 3 }],
    ['count below one', { occurrenceCount: 0 }],
    ['fractional count', { occurrenceCount: 1.5 }],
    [
      'interval below one',
      { customUnit: 'day', frequency: 'custom', intervalCount: 0 },
    ],
    ['interval on a fixed frequency', { intervalCount: 2 }],
    ['custom without unit', { frequency: 'custom', intervalCount: 3 }],
    ['unit on a fixed frequency', { customUnit: 'month' }],
    ['zero amount', { amount: Money.fromDecimal('0', brl) }],
    ['negative amount', { amount: Money.fromDecimal('-1', brl) }],
    ['blank description', { description: '  ' }],
    ['subcategory without category', { categoryId: null }],
    [
      'registered and free-text counterparty',
      { counterpartyId: 'counterparty-id' },
    ],
    ['unknown frequency', { frequency: 'hourly' as never }],
  ])('rejects an impossible combination: %s', (_, overrides) => {
    expect(() => create(overrides)).toThrow(InvalidRecurrenceRuleError);
  });

  it('accepts an end date on the start date and a single occurrence', () => {
    expect(() => create({ endOn: d('2027-01-15') })).not.toThrow();
    expect(() => create({ occurrenceCount: 1 })).not.toThrow();
  });

  it('requires an IANA time zone, never an offset', () => {
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('+03:00')).toBe(false);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(() => create({}, '-03:00')).toThrow(InvalidRecurrenceRuleError);
  });

  it('appends version v+1 on revise, pause and resume', () => {
    const rule = create();
    rule.revise(
      d('2027-03-01'),
      { ...rule.latestTerms(), amount: Money.fromDecimal('120.00', brl) },
      later,
    );
    rule.pause(d('2027-05-01'), later);
    rule.resume(d('2027-07-01'), later);
    expect(rule.version).toBe(4);
    expect(rule.currentVersion).toBe(4);
    expect(
      rule.versions.map((item) => [
        item.number,
        item.effectiveFrom,
        item.status,
        item.amount.amount,
      ]),
    ).toEqual([
      [1, '2027-01-15', 'active', '99.90'],
      [2, '2027-03-01', 'active', '120.00'],
      [3, '2027-05-01', 'paused', '120.00'],
      [4, '2027-07-01', 'active', '120.00'],
    ]);
    expect(rule.versionOn(d('2027-02-28'))?.number).toBe(1);
    expect(rule.versionOn(d('2027-06-30'))?.status).toBe('paused');
    expect(rule.versionOn(d('2027-01-14'))).toBeNull();
  });

  it('keeps the pause status when revising a paused rule', () => {
    const rule = create();
    rule.pause(d('2027-02-01'), later);
    rule.revise(d('2027-03-01'), rule.latestTerms(), later);
    expect(rule.latest.status).toBe('paused');
  });

  it('rejects a version before the start or before the newest version', () => {
    const rule = create();
    expect(() => {
      rule.pause(d('2027-01-14'), later);
    }).toThrow(InvalidRecurrenceRuleError);
    rule.pause(d('2027-03-01'), later);
    expect(() => {
      rule.resume(d('2027-02-28'), later);
    }).toThrow(InvalidRecurrenceRuleError);
  });

  it('rejects pausing twice and resuming an active rule', () => {
    const rule = create();
    expect(() => {
      rule.resume(d('2027-02-01'), later);
    }).toThrow(RecurrenceRuleLifecycleError);
    rule.pause(d('2027-02-01'), later);
    expect(() => {
      rule.pause(d('2027-03-01'), later);
    }).toThrow(RecurrenceRuleLifecycleError);
  });

  it('ends, trashes and restores, refusing changes outside active', () => {
    const rule = create();
    rule.end(d('2027-06-30'), later);
    expect(rule.lifecycle).toBe('ended');
    expect(rule.endedOn?.toString()).toBe('2027-06-30');
    expect(() => {
      rule.revise(d('2027-07-01'), rule.latestTerms(), later);
    }).toThrow(RecurrenceRuleLifecycleError);
    expect(() => {
      rule.end(d('2027-07-01'), later);
    }).toThrow(RecurrenceRuleLifecycleError);
    rule.trash(later);
    expect(() => {
      rule.trash(later);
    }).toThrow(RecurrenceRuleLifecycleError);
    rule.restoreFromTrash(later);
    expect(rule.lifecycle).toBe('ended');
    const active = create();
    active.trash(later);
    active.restoreFromTrash(later);
    expect(active.lifecycle).toBe('active');
    expect(() => {
      active.restoreFromTrash(later);
    }).toThrow(RecurrenceRuleLifecycleError);
  });

  it('refuses a change that precedes the last one', () => {
    const rule = create();
    expect(() => {
      rule.pause(d('2027-02-01'), new Date('2026-11-29T00:00:00.000Z'));
    }).toThrow(InvalidRecurrenceRuleError);
  });

  it('belongs to its owner only', () => {
    const rule = create();
    expect(rule.isOwnedBy('owner-id')).toBe(true);
    expect(rule.isOwnedBy('other-owner')).toBe(false);
  });

  it('refuses inconsistent snapshots', () => {
    const snapshot = create().toSnapshot();
    expect(() =>
      RecurrenceRule.restore({ ...snapshot, endedOn: '2027-02-01' }),
    ).toThrow(InvalidRecurrenceRuleError);
    expect(() => RecurrenceRule.restore({ ...snapshot, versions: [] })).toThrow(
      InvalidRecurrenceRuleError,
    );
    expect(() =>
      RecurrenceRule.restore({
        ...snapshot,
        versions: [{ ...first(snapshot), number: 2 }],
      }),
    ).toThrow(InvalidRecurrenceRuleError);
  });

  it('never exposes its internal state', () => {
    const rule = create();
    const snapshot = rule.toSnapshot();
    first(snapshot).createdAt.setTime(0);
    expect(rule.versions[0]?.createdAt.getTime()).toBe(created.getTime());
  });
});

describe('RecurrenceRule subscription marker (US-069, RF-071)', () => {
  it('defaults to unmarked and keeps the marker per version from its date on', () => {
    expect(create().latest.subscription).toBe(false);
    const rule = create({ subscription: true });
    expect(rule.latest.subscription).toBe(true);
    rule.revise(
      d('2027-03-01'),
      { ...rule.latestTerms(), subscription: false },
      later,
    );
    expect(rule.versionOn(d('2027-02-15'))?.subscription).toBe(true);
    expect(rule.versionOn(d('2027-03-15'))?.subscription).toBe(false);
    expect(
      RecurrenceRule.restore(rule.toSnapshot()).versions.map(
        (version) => version.subscription,
      ),
    ).toEqual([true, false]);
  });

  it('refuses a marker that is not a boolean', () => {
    expect(() => create({ subscription: 'yes' as unknown as boolean })).toThrow(
      InvalidRecurrenceRuleError,
    );
  });
});

function first(
  snapshot: ReturnType<RecurrenceRule['toSnapshot']>,
): RecurrenceRuleVersionSnapshot {
  const version = snapshot.versions[0];
  if (version === undefined) throw new Error('Missing version.');
  return version;
}
