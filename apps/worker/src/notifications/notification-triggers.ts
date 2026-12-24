import {
  CardInvoiceConditionSource,
  ClearNotificationMarkUseCase,
  EvaluateAllNotificationTriggersUseCase,
  EvaluateNotificationTriggersUseCase,
  GetOwnedAccountBalanceUseCase,
  GoalCalendar,
  GoalDeadlineConditionSource,
  GoalProgressReader,
  InvoiceDueStateResolver,
  JobFactory,
  ListOwnedManualExchangeQuotesUseCase,
  NegativeBalanceConditionSource,
  ObligationConditionSource,
  OwnedGoalAccountDirectory,
  RecordNotificationTriggerUseCase,
  type AllNotificationTriggersResult,
  type Clock,
  type IdentifierGenerator,
} from '@seshat/application';
import {
  PrismaAccountRepository,
  PrismaCardInvoiceRepository,
  PrismaCreditCardRepository,
  PrismaForecastEventRepository,
  PrismaForecastOccurrenceResolutionRepository,
  PrismaGoalContributionRepository,
  PrismaGoalRepository,
  PrismaManualExchangeQuoteRepository,
  PrismaNotificationRepository,
  PrismaRecurrenceRuleRepository,
  PrismaTransactionRepository,
  PrismaUserProfileRepository,
  type createPrismaClient,
} from '@seshat/database';

/** Wires the evaluation of every trigger (ADR-068) to one database client. */
export function createNotificationTriggers(
  client: ReturnType<typeof createPrismaClient>,
  clock: Clock,
  identifiers: IdentifierGenerator,
): EvaluateAllNotificationTriggersUseCase {
  const marks = new PrismaNotificationRepository(client);
  const profiles = new PrismaUserProfileRepository(client);
  const accounts = new PrismaAccountRepository(client);
  const goals = new PrismaGoalRepository(client);
  const balances = new GetOwnedAccountBalanceUseCase(
    accounts,
    new PrismaTransactionRepository(client),
  );
  const calendar = new GoalCalendar(profiles, clock);
  return new EvaluateAllNotificationTriggersUseCase(
    profiles,
    new EvaluateNotificationTriggersUseCase(
      marks,
      [
        new NegativeBalanceConditionSource(accounts, balances, calendar),
        new CardInvoiceConditionSource(
          new PrismaCreditCardRepository(client),
          new PrismaCardInvoiceRepository(client),
          new InvoiceDueStateResolver(profiles, clock),
        ),
        new ObligationConditionSource(
          new PrismaRecurrenceRuleRepository(client),
          new PrismaForecastOccurrenceResolutionRepository(client),
          new PrismaForecastEventRepository(client),
          clock,
        ),
        new GoalDeadlineConditionSource(
          goals,
          new GoalProgressReader(
            goals,
            new OwnedGoalAccountDirectory(
              {
                execute: (accountId, actorId) =>
                  accounts.findByIdForOwner(accountId, actorId),
              },
              balances,
            ),
            new ListOwnedManualExchangeQuotesUseCase(
              new PrismaManualExchangeQuoteRepository(client),
            ),
            calendar,
            new PrismaGoalContributionRepository(client),
          ),
          calendar,
        ),
      ],
      new RecordNotificationTriggerUseCase(
        marks,
        new JobFactory(clock, identifiers),
        clock,
        identifiers,
      ),
      new ClearNotificationMarkUseCase(marks, clock),
      identifiers,
    ),
  );
}

/** Counters by type only: no ids, owners, dates or values. */
export type NotificationTriggerEvent = Readonly<{
  action: 'notification_triggers';
}> &
  AllNotificationTriggersResult;

/** Silent when the run changed nothing and nothing failed. */
export async function checkNotificationTriggers(
  triggers: Pick<EvaluateAllNotificationTriggersUseCase, 'execute'>,
  report: (event: NotificationTriggerEvent) => void,
  shouldStop?: () => boolean,
): Promise<void> {
  const result = await triggers.execute(shouldStop);
  if (
    result.recorded + result.ended > 0 ||
    Object.keys(result.failures).length > 0
  )
    report({ action: 'notification_triggers', ...result });
}
