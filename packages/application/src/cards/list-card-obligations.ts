import type { Money } from '@seshat/domain';

import type { ListOwnedCreditCardsUseCase } from './create-credit-card.js';
import type { CardCycleResolver } from './manage-credit-card.js';

export interface CardObligationReader {
  listOutstanding(
    cardId: string,
    ownerId: string,
    currentCycleClosesOn: string,
    asOf: Date,
  ): Promise<readonly Money[]>;
}

export class ListCardObligationsUseCase {
  public constructor(
    private readonly cards: Pick<ListOwnedCreditCardsUseCase, 'execute'>,
    private readonly cycles: Pick<CardCycleResolver, 'resolve'>,
    private readonly obligations: CardObligationReader,
  ) {}

  public async execute(actorId: string, asOf: Date): Promise<readonly Money[]> {
    const cards = await this.cards.execute(actorId, { all: true });
    const obligations = await Promise.all(
      cards.map(async (card) => {
        const { cycle } = await this.cycles.resolve(card, asOf);
        return this.obligations.listOutstanding(
          card.id,
          actorId,
          cycle.closesOn.toString(),
          asOf,
        );
      }),
    );
    return obligations.flat();
  }
}
