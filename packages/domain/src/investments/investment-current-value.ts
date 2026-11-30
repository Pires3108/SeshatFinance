import { CivilDate } from '../calendar/civil-date.js';
import { Money, type MoneySnapshot } from '../money/money.js';
import type { Investment } from './investment.js';

export type InvestmentCurrentValueSnapshot = Readonly<{
  investmentId: string;
  ownerId: string;
  amount: MoneySnapshot;
  /** Civil date the declared value refers to. */
  referenceDate: string;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}>;

export class InvalidInvestmentCurrentValueError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidInvestmentCurrentValueError';
  }
}

/**
 * The current value the holder declares for an investment, with the civil
 * date it refers to (US-056, ADR-044, RN-034, RN-074). It is versioned and
 * audited like the account reserve: one row per investment whose version
 * grows on every change. Seshat Finance never fetches a market price.
 */
export class InvestmentCurrentValue {
  private constructor(private state: InvestmentCurrentValueSnapshot) {}

  public static report(
    input: Readonly<{
      investment: Investment;
      amount: Money;
      referenceDate: CivilDate;
      today: CivilDate;
      at: Date;
    }>,
  ): InvestmentCurrentValue {
    const at = validDate(input.at);
    assertReport(
      input.investment,
      input.amount,
      input.referenceDate,
      input.today,
    );
    return new InvestmentCurrentValue({
      amount: input.amount.toSnapshot(),
      createdAt: at,
      investmentId: input.investment.id,
      ownerId: input.investment.ownerId,
      referenceDate: input.referenceDate.toString(),
      updatedAt: at,
      version: 1,
    });
  }

  public static restore(
    snapshot: InvestmentCurrentValueSnapshot,
  ): InvestmentCurrentValue {
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 1) {
      throw new InvalidInvestmentCurrentValueError(
        'Current value version must be a positive integer.',
      );
    }
    const amount = Money.restore(snapshot.amount);
    if (amount.compare(Money.fromMinorUnits(0n, amount.currency)) < 0) {
      throw new InvalidInvestmentCurrentValueError(
        'A current value cannot be negative.',
      );
    }
    return new InvestmentCurrentValue({
      ...snapshot,
      amount: amount.toSnapshot(),
      createdAt: validDate(snapshot.createdAt),
      referenceDate: CivilDate.parse(snapshot.referenceDate).toString(),
      updatedAt: validDate(snapshot.updatedAt),
    });
  }

  public get investmentId(): string {
    return this.state.investmentId;
  }

  public get ownerId(): string {
    return this.state.ownerId;
  }

  public get amount(): Money {
    return Money.restore(this.state.amount);
  }

  public get referenceDate(): CivilDate {
    return CivilDate.parse(this.state.referenceDate);
  }

  public get version(): number {
    return this.state.version;
  }

  /** Declares a new value; repeating the current value and date is refused. */
  public change(
    input: Readonly<{
      investment: Investment;
      amount: Money;
      referenceDate: CivilDate;
      today: CivilDate;
      at: Date;
    }>,
  ): void {
    assertReport(
      input.investment,
      input.amount,
      input.referenceDate,
      input.today,
    );
    if (
      input.amount.equals(this.amount) &&
      input.referenceDate.equals(this.referenceDate)
    ) {
      throw new InvalidInvestmentCurrentValueError(
        'The investment already has this current value.',
      );
    }
    const updatedAt = validDate(input.at);
    if (updatedAt.getTime() < this.state.updatedAt.getTime()) {
      throw new InvalidInvestmentCurrentValueError(
        'A current value change cannot precede the last one.',
      );
    }
    this.state = {
      ...this.state,
      amount: input.amount.toSnapshot(),
      referenceDate: input.referenceDate.toString(),
      updatedAt,
      version: this.state.version + 1,
    };
  }

  public toSnapshot(): InvestmentCurrentValueSnapshot {
    return { ...this.state, amount: { ...this.state.amount } };
  }
}

function assertReport(
  investment: Investment,
  amount: Money,
  referenceDate: CivilDate,
  today: CivilDate,
): void {
  if (investment.lifecycle !== 'active') {
    throw new InvalidInvestmentCurrentValueError(
      'Only an active investment accepts a current value.',
    );
  }
  if (!amount.currency.equals(investment.currency)) {
    throw new InvalidInvestmentCurrentValueError(
      'The current value must use the investment currency.',
    );
  }
  if (amount.compare(Money.fromMinorUnits(0n, amount.currency)) < 0) {
    throw new InvalidInvestmentCurrentValueError(
      'A current value cannot be negative.',
    );
  }
  if (referenceDate.compare(investment.startDate) < 0) {
    throw new InvalidInvestmentCurrentValueError(
      'The reference date cannot precede the investment start date.',
    );
  }
  if (referenceDate.compare(today) > 0) {
    throw new InvalidInvestmentCurrentValueError(
      'The reference date cannot be in the future.',
    );
  }
}

function validDate(value: Date): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidInvestmentCurrentValueError(
      'Current value instants must be valid dates.',
    );
  }
  return new Date(value.getTime());
}
