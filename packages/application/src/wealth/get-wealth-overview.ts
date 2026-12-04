import {
  calculateWealthOverview,
  type Money,
  type WealthOverview,
} from '@seshat/domain';

import type { ListCardObligationsUseCase } from '../cards/list-card-obligations.js';
import type { ListInvestmentPositionsUseCase } from '../investments/consolidate-net-worth.js';
import type { ListLoansUseCase } from '../loans/manage-loan.js';
import type { ListOwnedManualExchangeQuotesUseCase } from '../money/manage-manual-exchange-quote.js';
import type { Clock } from '../ports/clock.js';
import type { GetOwnedAvailabilitySummaryUseCase } from '../reserves/manage-account-reserve.js';

export class GetWealthOverviewUseCase {
  public constructor(
    private readonly availability: Pick<
      GetOwnedAvailabilitySummaryUseCase,
      'execute'
    >,
    private readonly cards: Pick<ListCardObligationsUseCase, 'execute'>,
    private readonly investments: Pick<
      ListInvestmentPositionsUseCase,
      'execute'
    >,
    private readonly loans: Pick<ListLoansUseCase, 'execute'>,
    private readonly quotes: Pick<
      ListOwnedManualExchangeQuotesUseCase,
      'execute'
    >,
    private readonly clock: Clock,
    private readonly withReadSnapshot: <T>(
      work: () => Promise<T>,
    ) => Promise<T>,
  ) {}

  public async execute(actorId: string): Promise<WealthOverview> {
    const asOf = this.clock.now();
    const [availability, cards, investments, loans, quotes] =
      await this.withReadSnapshot(() =>
        Promise.all([
          this.availability.execute(actorId),
          this.cards.execute(actorId, asOf),
          this.investments.execute(actorId, { all: true }),
          this.loans.execute(actorId, { all: true }),
          this.quotes.execute(actorId),
        ]),
      );
    const debts = [...cards];
    const receivables: Money[] = [];
    for (const { loan, state } of loans) {
      const { pending } = state;
      const units = pending.toMinorUnits();
      if (units === 0n) continue;
      const payable = loan.toSnapshot().direction === 'payable';
      const absoluteAmount = units > 0n ? pending : pending.negate();
      const destination = payable === units > 0n ? debts : receivables;
      destination.push(absoluteAmount);
    }

    return calculateWealthOverview({
      accounts: availability.accounts.map(({ availability }) => availability),
      asOf,
      debts,
      investments: investments.map(({ position }) => ({
        amount: position.effectiveValue,
        valuationMissing: position.valueSource === 'flows-only',
      })),
      quotes: quotes.map((quote) => {
        const {
          id,
          effectiveAt,
          rate,
          source,
          sourceCurrencyCode,
          targetCurrencyCode,
        } = quote.toSnapshot();
        return {
          id,
          effectiveAt,
          rate,
          source,
          sourceCurrencyCode,
          targetCurrencyCode,
        };
      }),
      receivables,
    });
  }
}
