import {
  CivilDate,
  Currency,
  Investment,
  InvestmentType,
  type InvestmentCurrentValue,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import type { IdempotencyRequest } from '../ports/idempotency.js';
import { InvestmentNotFoundError } from './manage-investment.js';
import { ReadInvestmentPositionUseCase } from './read-investment-position.js';
import {
  InvestmentCalendar,
  InvestmentCurrentValueVersionConflictError,
  InvestmentUnavailableForValueError,
  ReportInvestmentCurrentValueUseCase,
  type InvestmentCurrentValueRepository,
  type InvestmentCurrentValueWrite,
  type ReportInvestmentCurrentValueCommand,
} from './report-investment-current-value.js';

const ownerId = 'owner-id';
const brl = Currency.create('BRL', 2);
// 02:00 UTC on 1 Dec is still 30 Nov in São Paulo.
const now = new Date('2026-12-01T02:00:00.000Z');
const clock = { now: (): Date => now };
const identifiers = { generate: (): string => 'audit-id' };
const calendar = new InvestmentCalendar(
  { findById: () => Promise.resolve(null) },
  clock,
);

function investment(lifecycle: 'active' | 'archived' = 'active'): Investment {
  const created = Investment.create({
    code: 'PETR4',
    contractedRate: null,
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    currency: brl,
    id: 'investment-id',
    institution: 'Corretora',
    liquidity: { days: 2, kind: 'd-plus' },
    maturityDate: null,
    name: 'Petrobras PN',
    ownerId,
    startDate: CivilDate.parse('2026-01-01'),
    type: InvestmentType.create('stock'),
  });
  if (lifecycle === 'archived') created.archive(now);
  return created;
}

class MemoryValues implements InvestmentCurrentValueRepository {
  public current: InvestmentCurrentValue | null = null;
  public readonly writes: InvestmentCurrentValueWrite[] = [];
  public readonly responses = new Map<string, string>();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return Promise.resolve(this.responses.get(request.key) ?? null);
  }

  public findForInvestment(): Promise<InvestmentCurrentValue | null> {
    return Promise.resolve(this.current);
  }

  public listForOwner(): Promise<readonly InvestmentCurrentValue[]> {
    return Promise.resolve(this.current === null ? [] : [this.current]);
  }

  public saveAtomically(
    request: IdempotencyRequest,
    _investmentId: string,
    _expectedVersion: number,
    build: (
      current: InvestmentCurrentValue | null,
    ) => InvestmentCurrentValueWrite,
    serialize: (value: InvestmentCurrentValue) => string,
  ): Promise<string> {
    const write = build(this.current);
    this.writes.push(write);
    this.current = write.value;
    const response = serialize(write.value);
    this.responses.set(request.key, response);
    return Promise.resolve(response);
  }
}

function useCase(
  values: MemoryValues,
  found: Investment | null = investment(),
): ReportInvestmentCurrentValueUseCase {
  return new ReportInvestmentCurrentValueUseCase(
    { findByIdForOwner: () => Promise.resolve(found) },
    values,
    calendar,
    clock,
    identifiers,
  );
}

const command = (
  overrides: Partial<ReportInvestmentCurrentValueCommand> = {},
): ReportInvestmentCurrentValueCommand => ({
  actorId: ownerId,
  amount: '1100.00',
  expectedVersion: 0,
  idempotencyKey: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  investmentId: 'investment-id',
  referenceDate: '2026-11-30',
  ...overrides,
});

describe('ReportInvestmentCurrentValueUseCase (US-056, RN-074)', () => {
  it('declares, versions and audits the current value', async () => {
    const values = new MemoryValues();
    const first = await useCase(values).execute(command());
    expect(first.version).toBe(1);
    expect(values.writes[0]?.auditEvent.toSnapshot()).toMatchObject({
      action: 'created',
      resourceType: 'investment-current-value',
    });
    const second = await useCase(values).execute(
      command({
        amount: '1150.00',
        expectedVersion: 1,
        idempotencyKey: '1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
      }),
    );
    expect(second.version).toBe(2);
    expect(values.writes[1]?.auditEvent.toSnapshot().action).toBe('updated');
  });

  it('replays the same key without a new version', async () => {
    const values = new MemoryValues();
    await useCase(values).execute(command());
    const replayed = await useCase(values).execute(command());
    expect(replayed.version).toBe(1);
    expect(values.writes).toHaveLength(1);
  });

  it('uses today in the holder time zone and checks the version', async () => {
    const values = new MemoryValues();
    await expect(
      useCase(values).execute(command({ referenceDate: '2026-12-01' })),
    ).rejects.toThrow(/future/u);
    await expect(
      useCase(values).execute(command({ expectedVersion: 3 })),
    ).rejects.toThrow(InvestmentCurrentValueVersionConflictError);
  });

  it('refuses a missing or inactive investment', async () => {
    await expect(
      useCase(new MemoryValues(), null).execute(command()),
    ).rejects.toThrow(InvestmentNotFoundError);
    await expect(
      useCase(new MemoryValues(), investment('archived')).execute(command()),
    ).rejects.toThrow(InvestmentUnavailableForValueError);
  });
});

describe('ReadInvestmentPositionUseCase (US-056)', () => {
  it('derives the position from the declared value', async () => {
    const values = new MemoryValues();
    await useCase(values).execute(command());
    const view = await new ReadInvestmentPositionUseCase(
      { findByIdForOwner: () => Promise.resolve(investment()) },
      { listForInvestment: () => Promise.resolve([]) },
      values,
      calendar,
    ).execute({ actorId: ownerId, investmentId: 'investment-id' });
    expect(view.currentValue?.version).toBe(1);
    expect(view.position.valueSource).toBe('reported');
    expect(view.position.effectiveValue.toDecimal()).toBe('1100.00');
    expect(view.position.daysInvested).toBe(333);
  });
});
