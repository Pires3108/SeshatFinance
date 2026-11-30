import {
  CivilDate,
  FinancialAuditEvent,
  InvestmentCurrentValue,
  Money,
  type FinancialAuditAction,
  type InvestmentCurrentValueSnapshot,
} from '@seshat/domain';

import { readCivilDate } from '../ports/civil-date.js';
import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { UserProfileRepository } from '../users/update-own-user-profile.js';
import {
  InvestmentNotFoundError,
  type InvestmentRepository,
} from './manage-investment.js';

export const REPORT_INVESTMENT_CURRENT_VALUE_OPERATION =
  'investment-current-value.report';

const DEFAULT_TIME_ZONE = 'America/Sao_Paulo';

export type InvestmentCurrentValueWrite = Readonly<{
  value: InvestmentCurrentValue;
  auditEvent: FinancialAuditEvent;
}>;

export interface InvestmentCurrentValueRepository {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  findForInvestment(
    investmentId: string,
    ownerId: string,
  ): Promise<InvestmentCurrentValue | null>;
  listForOwner(ownerId: string): Promise<readonly InvestmentCurrentValue[]>;
  /**
   * Claims the key, locks the investment (it must still be active), checks
   * the expected version (0 when nothing was reported yet) and saves what
   * `build` returns, with its audit and the stored response, atomically.
   */
  saveAtomically(
    request: IdempotencyRequest,
    investmentId: string,
    expectedVersion: number,
    build: (
      current: InvestmentCurrentValue | null,
    ) => InvestmentCurrentValueWrite,
    serialize: (value: InvestmentCurrentValue) => string,
  ): Promise<string>;
}

/** Today in the holder's time zone (RII-012), with an injected clock. */
export class InvestmentCalendar {
  public constructor(
    private readonly profiles: Pick<UserProfileRepository, 'findById'>,
    private readonly clock: Clock,
  ) {}

  public async today(ownerId: string): Promise<CivilDate> {
    const profile = await this.profiles.findById(ownerId);
    return CivilDate.parse(
      readCivilDate(this.clock, profile?.timeZone ?? DEFAULT_TIME_ZONE),
    );
  }
}

export class InvestmentCurrentValueVersionConflictError extends Error {
  public constructor() {
    super('The current value was changed by another request.');
    this.name = 'InvestmentCurrentValueVersionConflictError';
  }
}

/** Archived or trashed investments do not accept a new current value. */
export class InvestmentUnavailableForValueError extends Error {
  public constructor() {
    super('Only an active investment accepts a current value.');
    this.name = 'InvestmentUnavailableForValueError';
  }
}

export type ReportInvestmentCurrentValueCommand = Readonly<{
  actorId: string;
  investmentId: string;
  amount: string;
  referenceDate: string;
  expectedVersion: number;
  idempotencyKey: string;
}>;

/**
 * Declares the current value of an investment (US-056, RN-034, RN-074). It
 * never moves an account; it only replaces the base of the effective value.
 */
export class ReportInvestmentCurrentValueUseCase {
  public constructor(
    private readonly investments: Pick<
      InvestmentRepository,
      'findByIdForOwner'
    >,
    private readonly values: InvestmentCurrentValueRepository,
    private readonly calendar: InvestmentCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: ReportInvestmentCurrentValueCommand,
  ): Promise<InvestmentCurrentValue> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const at = this.clock.now();
    const investmentId = command.investmentId.trim().toLowerCase();
    const request: IdempotencyRequest = {
      key,
      operation: REPORT_INVESTMENT_CURRENT_VALUE_OPERATION,
      ownerId: command.actorId,
      payload: {
        amount: command.amount.trim(),
        expectedVersion: command.expectedVersion,
        investmentId,
        referenceDate: command.referenceDate.trim(),
      },
      requestedAt: at,
    };
    const investment = await this.investments.findByIdForOwner(
      investmentId,
      command.actorId,
    );
    if (investment === null) throw new InvestmentNotFoundError();
    const replayed = await this.values.findIdempotentResponse(request);
    if (replayed !== null) return parseCurrentValueResponse(replayed);
    if (investment.lifecycle !== 'active') {
      throw new InvestmentUnavailableForValueError();
    }
    const amount = Money.fromDecimal(
      command.amount.trim(),
      investment.currency,
    );
    const referenceDate = CivilDate.parse(command.referenceDate.trim());
    const today = await this.calendar.today(command.actorId);
    const auditId = this.identifiers.generate();
    const stored = await this.values.saveAtomically(
      request,
      investment.id,
      command.expectedVersion,
      (current) => {
        if ((current?.version ?? 0) !== command.expectedVersion) {
          throw new InvestmentCurrentValueVersionConflictError();
        }
        const input = { amount, at, investment, referenceDate, today };
        const action: FinancialAuditAction =
          current === null ? 'created' : 'updated';
        const value = current ?? InvestmentCurrentValue.report(input);
        if (current !== null) current.change(input);
        return {
          auditEvent: FinancialAuditEvent.create({
            action,
            actorId: command.actorId,
            id: auditId,
            occurredAt: at,
            ownerId: command.actorId,
            resourceId: investment.id,
            resourceType: 'investment-current-value',
          }),
          value,
        };
      },
      serializeCurrentValueResponse,
    );
    return parseCurrentValueResponse(stored);
  }
}

export function serializeCurrentValueResponse(
  value: InvestmentCurrentValue,
): string {
  const snapshot = value.toSnapshot();
  return JSON.stringify({
    ...snapshot,
    createdAt: snapshot.createdAt.toISOString(),
    updatedAt: snapshot.updatedAt.toISOString(),
  });
}

export function parseCurrentValueResponse(
  response: string,
): InvestmentCurrentValue {
  const raw = JSON.parse(response) as Omit<
    InvestmentCurrentValueSnapshot,
    'createdAt' | 'updatedAt'
  > & { createdAt: string; updatedAt: string };
  return InvestmentCurrentValue.restore({
    ...raw,
    createdAt: new Date(raw.createdAt),
    updatedAt: new Date(raw.updatedAt),
  });
}
