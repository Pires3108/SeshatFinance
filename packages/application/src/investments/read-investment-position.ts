import {
  calculateInvestmentPosition,
  type Investment,
  type InvestmentCurrentValue,
  type InvestmentPosition,
} from '@seshat/domain';

import {
  InvestmentNotFoundError,
  type InvestmentRepository,
} from './manage-investment.js';
import type { InvestmentEventRepository } from './record-investment-event.js';
import type {
  InvestmentCalendar,
  InvestmentCurrentValueRepository,
} from './report-investment-current-value.js';

export type InvestmentPositionView = Readonly<{
  investment: Investment;
  position: InvestmentPosition;
  /** The declared value, or null while only the flows are known. */
  currentValue: InvestmentCurrentValue | null;
}>;

/**
 * Position, cost, effective value and return of one owned investment
 * (US-056, RF-054). A pure read: nothing is stored or rewritten.
 */
export class ReadInvestmentPositionUseCase {
  public constructor(
    private readonly investments: Pick<
      InvestmentRepository,
      'findByIdForOwner'
    >,
    private readonly events: Pick<
      InvestmentEventRepository,
      'listForInvestment'
    >,
    private readonly values: Pick<
      InvestmentCurrentValueRepository,
      'findForInvestment'
    >,
    private readonly calendar: InvestmentCalendar,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; investmentId: string }>,
  ): Promise<InvestmentPositionView> {
    const investmentId = query.investmentId.trim().toLowerCase();
    const investment = await this.investments.findByIdForOwner(
      investmentId,
      query.actorId,
    );
    if (investment === null) throw new InvestmentNotFoundError();
    const [events, currentValue, today] = await Promise.all([
      this.events.listForInvestment(investment.id, query.actorId),
      this.values.findForInvestment(investment.id, query.actorId),
      this.calendar.today(query.actorId),
    ]);
    return {
      currentValue,
      investment,
      position: calculateInvestmentPosition({
        currentValue,
        events,
        investment,
        today,
      }),
    };
  }
}
