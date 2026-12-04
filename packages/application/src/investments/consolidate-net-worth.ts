import {
  calculateInvestmentPosition,
  consolidateNetWorth,
  type Investment,
  type InvestmentPosition,
  type ManualExchangeQuote,
  type NetWorth,
  type PresentationQuote,
} from '@seshat/domain';

import type { OwnedBalanceSummary } from '../accounts/get-owned-balance-summary.js';
import type { Clock } from '../ports/clock.js';
import type { InvestmentRepository } from './manage-investment.js';
import type { InvestmentEventRepository } from './record-investment-event.js';
import type {
  InvestmentCalendar,
  InvestmentCurrentValueRepository,
} from './report-investment-current-value.js';

export type NetWorthInvestment = Readonly<{
  investment: Investment;
  position: InvestmentPosition;
}>;

export type NetWorthView = Readonly<{
  /** Instant whose quotes were used. */
  at: Date;
  netWorth: NetWorth;
  investments: readonly NetWorthInvestment[];
}>;

/**
 * Consolidated net worth in BRL (US-057, RF-055, RN-075, ADR-044). Accounts
 * count with their book balance, investments with their effective value;
 * trashed investments drop out. Conversions are presentation only.
 */
export class ListInvestmentPositionsUseCase {
  public constructor(
    private readonly investments: Pick<InvestmentRepository, 'listForOwner'>,
    private readonly events: Pick<
      InvestmentEventRepository,
      'listForInvestment'
    >,
    private readonly values: Pick<
      InvestmentCurrentValueRepository,
      'listForOwner'
    >,
    private readonly calendar: InvestmentCalendar,
  ) {}

  public async execute(
    actorId: string,
    options?: Readonly<{ all?: boolean }>,
  ): Promise<readonly NetWorthInvestment[]> {
    const [investments, values, today] = await Promise.all([
      this.investments.listForOwner(actorId, options),
      this.values.listForOwner(actorId),
      this.calendar.today(actorId),
    ]);
    const valueOf = new Map(values.map((value) => [value.investmentId, value]));
    return Promise.all(
      investments
        .filter((investment) => investment.lifecycle !== 'trashed')
        .map(async (investment) => ({
          investment,
          position: calculateInvestmentPosition({
            currentValue: valueOf.get(investment.id) ?? null,
            events: await this.events.listForInvestment(investment.id, actorId),
            investment,
            today,
          }),
        })),
    );
  }
}

export class GetNetWorthUseCase {
  public constructor(
    private readonly balances: Readonly<{
      execute(actorId: string): Promise<OwnedBalanceSummary>;
    }>,
    private readonly investments: Pick<InvestmentRepository, 'listForOwner'>,
    private readonly events: Pick<
      InvestmentEventRepository,
      'listForInvestment'
    >,
    private readonly values: Pick<
      InvestmentCurrentValueRepository,
      'listForOwner'
    >,
    private readonly quotes: Readonly<{
      execute(actorId: string): Promise<readonly ManualExchangeQuote[]>;
    }>,
    private readonly calendar: InvestmentCalendar,
    private readonly clock: Clock,
  ) {}

  public async execute(actorId: string): Promise<NetWorthView> {
    const at = this.clock.now();
    const [summary, counted, quotes] = await Promise.all([
      this.balances.execute(actorId),
      new ListInvestmentPositionsUseCase(
        this.investments,
        this.events,
        this.values,
        this.calendar,
      ).execute(actorId),
      this.quotes.execute(actorId),
    ]);
    return {
      at,
      investments: counted,
      netWorth: consolidateNetWorth({
        accounts: summary.accountBalances.map((line) => ({
          balance: line.balance,
          id: line.accountId,
        })),
        at,
        investments: counted.map(({ investment, position }) => ({
          effectiveValue: position.effectiveValue,
          id: investment.id,
        })),
        quotes: quotes.map(toQuote),
      }),
    };
  }
}

function toQuote(quote: ManualExchangeQuote): PresentationQuote {
  const snapshot = quote.toSnapshot();
  return {
    effectiveAt: snapshot.effectiveAt,
    id: snapshot.id,
    rate: snapshot.rate,
    source: snapshot.source,
    sourceCurrencyCode: snapshot.sourceCurrencyCode,
    targetCurrencyCode: snapshot.targetCurrencyCode,
  };
}
