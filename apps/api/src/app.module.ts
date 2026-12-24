import { createHash } from 'node:crypto';

import {
  DeleteOwnedExportUseCase,
  GetOwnedExportUseCase,
  IssueExportDownloadLinkUseCase,
  JobFactory,
  ListOwnedExportsUseCase,
  OpenOwnedExportFileUseCase,
  RequestExportUseCase,
  CountUnreadNotificationsUseCase,
  GetNotificationPreferencesUseCase,
  ListNotificationsUseCase,
  MarkNotificationReadUseCase,
  OpenNotificationTargetUseCase,
  UpdateNotificationPreferencesUseCase,
  type NotificationCenterRepository,
  type NotificationPreferencesRepository,
  type NotificationTargetSources,
  EliminateOwnedTrashItemUseCase,
  TrashEliminator,
  type TrashEliminationRepository,
  ListOwnedFinancialAuditTrailUseCase,
  VerifyOwnedFinancialAuditChainUseCase,
  type FinancialAuditTrailRepository,
  ChangeOwnedTransactionLifecycleUseCase,
  AuthenticateUserUseCase,
  ChangeOwnedTransferLifecycleUseCase,
  ChangeOwnedAccountLifecycleUseCase,
  CreateBalanceAdjustmentUseCase,
  ListOwnedBalanceAdjustmentsUseCase,
  CreateCreditCardUseCase,
  CreateManualExchangeQuoteUseCase,
  CorrectOwnedManualExchangeQuoteUseCase,
  GetOwnedManualExchangeQuoteUseCase,
  ListOwnedManualExchangeQuotesUseCase,
  ChangeGoalLifecycleUseCase,
  CreateGoalUseCase,
  GetAccountGoalImpactUseCase,
  GetGoalUseCase,
  GoalCalendar,
  GoalProgressReader,
  ListGoalsUseCase,
  SearchOwnedRecordsUseCase,
  OwnedGoalAccountDirectory,
  UnlinkGoalAccountUseCase,
  UpdateGoalUseCase,
  type GoalRepository,
  GetAccountAvailabilityUseCase,
  GetOwnedAvailabilitySummaryUseCase,
  OwnedReserveAccountDirectory,
  SetAccountReserveUseCase,
  type AccountReserveRepository,
  DistributeContributionUseCase,
  GetContributionUseCase,
  ListContributionSourcesUseCase,
  type GoalContributionRepository,
  BudgetConsumptionReader,
  ChangeBudgetLifecycleUseCase,
  ChangeBudgetUseCase,
  CreateBudgetUseCase,
  ListBudgetsUseCase,
  ConfirmImportBatchUseCase,
  DecideImportDuplicateUseCase,
  CreateImportBatchUseCase,
  CreateImportMappingTemplateUseCase,
  EditImportStagedRowUseCase,
  SetImportStagedRowExclusionUseCase,
  DeleteOwnedImportMappingTemplateUseCase,
  InspectImportFileUseCase,
  ListOwnedImportMappingTemplatesUseCase,
  UpdateOwnedImportMappingTemplateUseCase,
  type ImportMappingTemplateRepository,
  DiscardOwnedImportBatchUseCase,
  GetOwnedImportBatchUseCase,
  ListOwnedImportBatchesUseCase,
  OwnedImportAccountDirectory,
  StatementParserRegistry,
  type ImportBatchRepository,
  GetImportReversalImpactUseCase,
  ReverseImportBatchUseCase,
  type ImportReversalRepository,
  OwnedBudgetDimensionDirectory,
  TemporalBudgetEntrySource,
  type BudgetRepository,
  CreateFamilyGroupUseCase,
  GetOwnedCreditCardUseCase,
  GetOwnedTransferUseCase,
  ListOwnedTransfersUseCase,
  ListOwnedCreditCardsUseCase,
  UpdateCreditCardUseCase,
  GetCreditCardCycleUseCase,
  CardCycleResolver,
  RegisterCardPurchaseUseCase,
  ListCardPurchasesUseCase,
  SummarizeCardPurchasesUseCase,
  PreviewCardInstallmentPlanUseCase,
  RegisterCardInstallmentPlanUseCase,
  GetCardInstallmentPlanUseCase,
  GetCardInstallmentPlanChainUseCase,
  PrepayCardInstallmentPlanUseCase,
  RenegotiateCardInstallmentPlanUseCase,
  ReverseCardInstallmentPlanChangeUseCase,
  type CardInstallmentPlanRepository,
  CreateLoanUseCase,
  ListLoansUseCase,
  SummarizeLoansUseCase,
  GetLoanUseCase,
  RecordLoanEventUseCase,
  RenegotiateLoanUseCase,
  LoanCalendar,
  type LoanRepository,
  ListCardInvoicesUseCase,
  GetCardInvoiceUseCase,
  CloseCardInvoiceUseCase,
  InvoiceDueStateResolver,
  DeclareInvoiceSettlementUseCase,
  type InvoiceSettlementRepository,
  type CardInvoiceRepository,
  type CardPurchaseRepository,
  GetHolidaySettingsUseCase,
  UpdateHolidayLocationUseCase,
  DeclareHolidayUseCase,
  RemoveDeclaredHolidayUseCase,
  type HolidaySettingsRepository,
  ListOwnFamilyGroupsUseCase,
  CreateCategoryUseCase,
  CreateCounterpartyUseCase,
  ListOwnedCounterpartiesUseCase,
  GetOwnedCounterpartyUseCase,
  UpdateOwnedCounterpartyUseCase,
  ChangeOwnedCounterpartyStatusUseCase,
  MergeOwnedCounterpartiesUseCase,
  PreviewOwnedCounterpartyImpactUseCase,
  EliminateOwnedCounterpartyUseCase,
  RestoreOwnedCounterpartyUseCase,
  DeleteOwnedCategoryUseCase,
  GetOwnedCategoryUseCase,
  CreateCostCenterUseCase,
  DeleteOwnedCostCenterUseCase,
  GetOwnedCostCenterUseCase,
  CreateTagUseCase,
  DeleteOwnedTagUseCase,
  GetOwnedTagUseCase,
  CreateAccountUseCase,
  CreateTransactionUseCase,
  CreateTransferUseCase,
  GetOwnedLinkedRefundsUseCase,
  RecordLinkedRefundUseCase,
  GetOwnedAccountUseCase,
  GetOwnedAccountBalanceUseCase,
  GetOwnedBalanceSummaryUseCase,
  GetOwnedTransactionUseCase,
  GetOwnedTransactionClassificationUseCase,
  ListOwnedTransactionTagsUseCase,
  ListOwnedTransactionsBetweenUseCase,
  ListTransactionJournalUseCase,
  ListTemporalTransactionsUseCase,
  ListOwnedCategoriesUseCase,
  ListOwnedCostCentersUseCase,
  ListOwnedTagsUseCase,
  ListOwnedAccountsUseCase,
  ListOwnedAccountTransactionsUseCase,
  ListInvestmentTypesUseCase,
  ChangeInvestmentLifecycleUseCase,
  ChangeInvestmentEventLifecycleUseCase,
  ListInvestmentEventsUseCase,
  RecordInvestmentEventUseCase,
  type InvestmentEventRepository,
  InvestmentCalendar,
  ReadInvestmentPositionUseCase,
  ReportInvestmentCurrentValueUseCase,
  GetNetWorthUseCase,
  GetWealthOverviewUseCase,
  GetWealthSeriesUseCase,
  ListInvestmentPositionsUseCase,
  ListCardObligationsUseCase,
  type InvestmentCurrentValueRepository,
  CreateInvestmentUseCase,
  GetInvestmentUseCase,
  ListInvestmentsUseCase,
  UpdateInvestmentUseCase,
  type InvestmentRepository,
  ListDefaultAccountTypesUseCase,
  RegisterUserUseCase,
  OpaqueSessionService,
  ConfirmRegistrationUseCase,
  ResendRegistrationConfirmationUseCase,
  ResolveAuthenticatedActorUseCase,
  RequestPasswordRecoveryUseCase,
  CompletePasswordRecoveryUseCase,
  RenameOwnedCategoryUseCase,
  SetOwnedCategoryArchivedUseCase,
  RenameOwnedCostCenterUseCase,
  SetOwnedCostCenterArchivedUseCase,
  RenameOwnedTagUseCase,
  SetOwnedTagArchivedUseCase,
  SetOwnedTransactionTagsUseCase,
  SetOwnedTransactionClassificationUseCase,
  GetOwnUserProfileUseCase,
  UpdateOwnUserProfileUseCase,
  UpdateOwnedAccountDetailsUseCase,
  UpdateOwnedTransactionUseCase,
  type UserProfileRepository,
  type OpaqueSessionRepository,
  type AccountRepository,
  type OwnedBalanceSummaryAccountRepository,
  type AccountTransactionBalanceRepository,
  type BalanceAdjustmentRepository,
  type BalanceAdjustmentHistoryRepository,
  type CreditCardRepository,
  type ManualExchangeQuoteRepository,
  type FamilyGroupRepository,
  type CategoryRepository,
  type CounterpartyRepository,
  type CostCenterRepository,
  type TagRepository,
  type TransactionRepository,
  type TransactionFinancialLinkRepository,
  type TemporalTransactionRepository,
  type TransactionTimelineRepository,
  type TransactionJournalRepository,
  type CardPurchaseQueryRepository,
  type TransactionTagRepository,
  type TransactionClassificationRepository,
  type TransferRepository,
  type TransferLifecycleRepository,
  type TransferReadRepository,
  type LinkedRefundRepository,
  ChangeForecastEventLifecycleUseCase,
  ManageForecastScenarioUseCase,
  ChangeRecurrenceRuleLifecycleUseCase,
  ConfirmForecastOccurrenceUseCase,
  DiscardForecastOccurrenceUseCase,
  ForecastOccurrenceLocator,
  GetForecastOccurrenceUseCase,
  ListOverdueForecastOccurrencesUseCase,
  ReopenForecastOccurrenceUseCase,
  RescheduledOccurrenceSource,
  RescheduleForecastOccurrenceUseCase,
  UndoForecastOccurrenceRealizationUseCase,
  CreateForecastEventUseCase,
  CreateRecurrenceRuleUseCase,
  EventForecastSource,
  ForecastCalendar,
  GetForecastEventUseCase,
  ListForecastEventsUseCase,
  RescheduleForecastEventUseCase,
  UpdateForecastEventUseCase,
  type ForecastEventRepository,
  GetRecurrenceRuleUseCase,
  ListForecastOccurrencesUseCase,
  ListRecurrenceRulesUseCase,
  PauseRecurrenceRuleUseCase,
  PreviewRecurrenceOccurrencesUseCase,
  RecurrenceForecastSource,
  ResumeRecurrenceRuleUseCase,
  ReviseRecurrenceRuleUseCase,
  type RecurrenceReferenceSources,
  type RecurrenceRuleRepository,
} from '@seshat/application';
import { Module } from '@nestjs/common';
import { createClient } from '@supabase/supabase-js';
import {
  PrismaConfirmedIdentityProfileRepository,
  PrismaForecastScenarioRepository,
  PrismaLoginAttemptRepository,
  PrismaOriginAttemptRepository,
  PrismaRecoveryRequestAttemptRepository,
} from '@seshat/database';
import {
  CsvStatementParser,
  JsonStatementParser,
  PdfStatementParser,
  XlsxStatementParser,
  OfxStatementParser,
  Sha256ContentDigest,
  SignatureImportFileInspector,
} from '@seshat/importers';

import { AccountController } from './accounts/account.controller.js';
import { AccountBalanceController } from './accounts/account-balance.controller.js';
import { AccountTypeController } from './accounts/account-type.controller.js';
import { LazyAccountRepository } from './accounts/lazy-account-repository.js';
import { BalanceAdjustmentController } from './adjustments/balance-adjustment.controller.js';
import { LazyBalanceAdjustmentRepository } from './adjustments/lazy-balance-adjustment-repository.js';
import { CreditCardController } from './cards/credit-card.controller.js';
import { CardPurchaseController } from './cards/card-purchase.controller.js';
import { CardInstallmentPlanController } from './cards/card-installment-plan.controller.js';
import { CardInstallmentPlanChangeController } from './cards/card-installment-plan-change.controller.js';
import { LazyCardInstallmentPlanRepository } from './cards/lazy-card-installment-plan-repository.js';
import { LoanController } from './loans/loan.controller.js';
import { GoalController } from './goals/goal.controller.js';
import { LazyGoalRepository } from './goals/lazy-goal-repository.js';
import { BudgetController } from './budgets/budget.controller.js';
import { LazyBudgetRepository } from './budgets/lazy-budget-repository.js';
import { ImportController } from './imports/import.controller.js';
import { ImportMappingTemplateController } from './imports/import-mapping-template.controller.js';
import { ImportReversalController } from './imports/import-reversal.controller.js';
import { LazyImportReversalRepository } from './imports/lazy-import-reversal-repository.js';
import { LazyImportBatchRepository } from './imports/lazy-import-batch-repository.js';
import { LazyImportMappingTemplateRepository } from './imports/lazy-import-mapping-template-repository.js';
import { pdfConcurrentReads } from './imports/pdf-reader-configuration.js';
import { GoalContributionController } from './goals/goal-contribution.controller.js';
import { LazyGoalContributionRepository } from './goals/lazy-goal-contribution-repository.js';
import { AccountReserveController } from './reserves/account-reserve.controller.js';
import { LazyAccountReserveRepository } from './reserves/lazy-account-reserve-repository.js';
import { LazyLoanRepository } from './loans/lazy-loan-repository.js';
import { LazyCardPurchaseRepository } from './cards/lazy-card-purchase-repository.js';
import { CardInvoiceController } from './cards/card-invoice.controller.js';
import { LazyCardInvoiceRepository } from './cards/lazy-card-invoice-repository.js';
import { InvoiceSettlementController } from './cards/invoice-settlement.controller.js';
import { LazyInvoiceSettlementRepository } from './cards/lazy-invoice-settlement-repository.js';
import { CounterpartyController } from './counterparties/counterparty.controller.js';
import { LazyCounterpartyRepository } from './counterparties/lazy-counterparty-repository.js';
import { LazyCreditCardRepository } from './cards/lazy-credit-card-repository.js';
import { FamilyGroupController } from './family/family-group.controller.js';
import { LazyFamilyGroupRepository } from './family/lazy-family-group-repository.js';
import { AuthConfiguration } from './auth/auth-configuration.js';
import { HibpPasswordSafetyChecker } from './auth/hibp-password-safety.checker.js';
import { CryptoOpaqueSessionTokens } from './auth/crypto-opaque-session-tokens.js';
import { LazyOpaqueSessionRepository } from './auth/lazy-opaque-session-repository.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthenticatedActorContext } from './auth/authenticated-actor-context.js';
import { BearerAuthGuard } from './auth/bearer-auth.guard.js';
import { PasswordRecoveryController } from './auth/password-recovery.controller.js';
import { SupabaseIdentityRegistrationGateway } from './auth/supabase-identity-registration.gateway.js';
import { SupabaseIdentityAuthenticationGateway } from './auth/supabase-identity-authentication.gateway.js';
import { SessionController } from './auth/session.controller.js';
import { SupabaseRegistrationConfirmationGateway } from './auth/supabase-registration-confirmation.gateway.js';
import { SupabaseRegistrationConfirmationResendGateway } from './auth/supabase-registration-confirmation-resend.gateway.js';
import { RegistrationIntentPruner } from './auth/registration-intent-pruner.js';
import { RecoveryRequestAttemptPruner } from './auth/recovery-request-attempt-pruner.js';
import { SupabaseIdentityTokenVerifier } from './auth/supabase-identity-token-verifier.js';
import { SupabasePasswordRecoveryGateway } from './auth/supabase-password-recovery.gateway.js';
import { SupabasePasswordRecoveryCompletionGateway } from './auth/supabase-password-recovery-completion.gateway.js';
import { CategoryController } from './classifications/category.controller.js';
import { CostCenterController } from './classifications/cost-center.controller.js';
import { LazyCategoryRepository } from './classifications/lazy-category-repository.js';
import { LazyCostCenterRepository } from './classifications/lazy-cost-center-repository.js';
import { LazyTagRepository } from './classifications/lazy-tag-repository.js';
import { TagController } from './classifications/tag.controller.js';
import { HealthController } from './health/health.controller.js';
import { DatabaseReadiness } from './health/database-readiness.js';
import { InvestmentTypeController } from './investments/investment-type.controller.js';
import { InvestmentController } from './investments/investment.controller.js';
import { InvestmentEventController } from './investments/investment-event.controller.js';
import { InvestmentPositionController } from './investments/investment-position.controller.js';
import { NetWorthController } from './investments/net-worth.controller.js';
import { WealthOverviewController } from './wealth/wealth-overview.controller.js';
import { LazyWealthSeriesReader } from './wealth/lazy-wealth-series-reader.js';
import { WealthSeriesController } from './wealth/wealth-series.controller.js';
import { LazyInvestmentCurrentValueRepository } from './investments/lazy-investment-current-value-repository.js';
import { LazyInvestmentEventRepository } from './investments/lazy-investment-event-repository.js';
import { LazyInvestmentRepository } from './investments/lazy-investment-repository.js';
import { ForecastEventController } from './forecasts/forecast-event.controller.js';
import { ForecastScenarioController } from './forecasts/forecast-scenario.controller.js';
import { ForecastOccurrenceController } from './forecasts/forecast-occurrence.controller.js';
import { LazyForecastEventRepository } from './forecasts/lazy-forecast-event-repository.js';
import { ForecastOccurrenceDecisionController } from './forecasts/forecast-occurrence-decision.controller.js';
import { ForecastRealizationController } from './forecasts/forecast-realization.controller.js';
import { LazyForecastOccurrenceResolutionRepository } from './forecasts/lazy-forecast-occurrence-resolution-repository.js';
import { RecurrenceRuleController } from './forecasts/recurrence-rule.controller.js';
import { LazyRecurrenceRuleRepository } from './forecasts/lazy-recurrence-rule-repository.js';
import { ExportController } from './exports/export.controller.js';
import { ExportsEnabledGuard } from './exports/exports-enabled.guard.js';
import {
  LazyExportAccessReader,
  LazyExportDownloadSigner,
  LazyExportFileReader,
  LazyExportRequestRepository,
  RequestExportAuditEvents,
} from './exports/lazy-export-adapters.js';
import { LazyManualExchangeQuoteRepository } from './money/lazy-manual-exchange-quote-repository.js';
import { ManualExchangeQuoteController } from './money/manual-exchange-quote.controller.js';
import {
  LazyNotificationPreferencesRepository,
  LazyNotificationRepository,
} from './notifications/lazy-notification-repository.js';
import { NotificationController } from './notifications/notification.controller.js';
import { NotificationPreferencesController } from './notifications/notification-preferences.controller.js';
import { CorrelationContext } from './platform/correlation-context.js';
import { PrivacySafeLogger } from './platform/privacy-safe-logger.js';
import { LazyPrismaClient } from './platform/lazy-prisma-client.js';
import { SystemClock } from './platform/system-clock.js';
import {
  LazySearchRateLimiter,
  OwnedRecordSearchReaders,
} from './search/lazy-owned-record-search.js';
import { SearchController } from './search/search.controller.js';
import { SystemIdentifierGenerator } from './platform/system-identifier-generator.js';
import { LazyTransactionRepository } from './transactions/lazy-transaction-repository.js';
import { LazyLinkedRefundRepository } from './refunds/lazy-linked-refund-repository.js';
import { LinkedRefundController } from './refunds/linked-refund.controller.js';
import { LazyTransactionClassificationRepository } from './transactions/lazy-transaction-classification-repository.js';
import { LazyTransactionTagRepository } from './transactions/lazy-transaction-tag-repository.js';
import { LazyTransactionJournalReader } from './transactions/lazy-transaction-journal-reader.js';
import { TransactionController } from './transactions/transaction.controller.js';
import { TemporalTransactionController } from './transactions/temporal-transaction.controller.js';
import { TransactionJournalController } from './transactions/transaction-journal.controller.js';
import { TransactionTagController } from './transactions/transaction-tag.controller.js';
import { TransactionClassificationController } from './transactions/transaction-classification.controller.js';
import { FinancialAuditController } from './audit/financial-audit.controller.js';
import { FinancialAuditCorrelationBinding } from './audit/financial-audit-correlation.js';
import { LazyFinancialAuditTrailRepository } from './audit/lazy-financial-audit-trail-repository.js';
import { LazyTransferRepository } from './transfers/lazy-transfer-repository.js';
import { LazyTrashEliminationRepository } from './trash/lazy-trash-elimination-repository.js';
import { TrashEliminationController } from './trash/trash-elimination.controller.js';
import { TransferController } from './transfers/transfer.controller.js';
import { LazyUserProfileRepository } from './users/lazy-user-profile-repository.js';
import { UserProfileController } from './users/user-profile.controller.js';
import { HolidaySettingsController } from './users/holiday-settings.controller.js';
import { LazyHolidaySettingsRepository } from './users/lazy-holiday-settings-repository.js';

/** One reader for the process: it bounds how many PDFs are read at once. */
const configuredReads = pdfConcurrentReads();
const pdfStatementParser = new PdfStatementParser(
  configuredReads === undefined ? {} : { maxConcurrentReads: configuredReads },
);

/** ADR-051 / US-073: every statement format the importer reads. */
function statementParsers(): StatementParserRegistry {
  return new StatementParserRegistry([
    new OfxStatementParser(),
    new CsvStatementParser(),
    new JsonStatementParser(),
    new XlsxStatementParser(),
    pdfStatementParser,
  ]);
}

@Module({
  controllers: [
    AccountBalanceController,
    AccountController,
    AccountTypeController,
    BalanceAdjustmentController,
    CreditCardController,
    CardPurchaseController,
    CardInstallmentPlanController,
    CardInstallmentPlanChangeController,
    LoanController,
    GoalController,
    AccountReserveController,
    GoalContributionController,
    BudgetController,
    ImportController,
    ImportReversalController,
    ImportMappingTemplateController,
    CardInvoiceController,
    InvoiceSettlementController,
    CounterpartyController,
    FamilyGroupController,
    AuthController,
    CategoryController,
    CostCenterController,
    HealthController,
    LinkedRefundController,
    InvestmentTypeController,
    InvestmentController,
    InvestmentEventController,
    InvestmentPositionController,
    NetWorthController,
    WealthOverviewController,
    WealthSeriesController,
    RecurrenceRuleController,
    ForecastOccurrenceController,
    ForecastScenarioController,
    ForecastEventController,
    ForecastRealizationController,
    ForecastOccurrenceDecisionController,
    ManualExchangeQuoteController,
    PasswordRecoveryController,
    SessionController,
    TagController,
    TemporalTransactionController,
    TransactionJournalController,
    TransactionController,
    TransactionClassificationController,
    TransactionTagController,
    TransferController,
    UserProfileController,
    HolidaySettingsController,
    FinancialAuditController,
    TrashEliminationController,
    SearchController,
    ExportController,
    NotificationController,
    NotificationPreferencesController,
  ],
  providers: [
    ExportsEnabledGuard,
    LazyExportRequestRepository,
    LazyExportAccessReader,
    LazyExportFileReader,
    LazyExportDownloadSigner,
    RequestExportAuditEvents,
    {
      inject: [LazyExportRequestRepository, RequestExportAuditEvents],
      provide: DeleteOwnedExportUseCase,
      useFactory: (
        exports: LazyExportRequestRepository,
        audit: RequestExportAuditEvents,
      ): DeleteOwnedExportUseCase =>
        new DeleteOwnedExportUseCase(exports, new SystemClock(), audit),
    },
    {
      inject: [
        LazyExportRequestRepository,
        LazyExportAccessReader,
        RequestExportAuditEvents,
      ],
      provide: RequestExportUseCase,
      useFactory: (
        exports: LazyExportRequestRepository,
        access: LazyExportAccessReader,
        audit: RequestExportAuditEvents,
      ): RequestExportUseCase =>
        new RequestExportUseCase(
          exports,
          access,
          new JobFactory(new SystemClock(), new SystemIdentifierGenerator()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
          audit,
        ),
    },
    {
      inject: [LazyExportRequestRepository, LazyExportFileReader],
      provide: GetOwnedExportUseCase,
      useFactory: (
        exports: LazyExportRequestRepository,
        files: LazyExportFileReader,
      ): GetOwnedExportUseCase =>
        new GetOwnedExportUseCase(exports, files, new SystemClock()),
    },
    {
      inject: [LazyExportRequestRepository, LazyExportFileReader],
      provide: ListOwnedExportsUseCase,
      useFactory: (
        exports: LazyExportRequestRepository,
        files: LazyExportFileReader,
      ): ListOwnedExportsUseCase =>
        new ListOwnedExportsUseCase(exports, files, new SystemClock()),
    },
    {
      inject: [
        LazyExportRequestRepository,
        LazyExportAccessReader,
        LazyExportFileReader,
        LazyExportDownloadSigner,
        RequestExportAuditEvents,
      ],
      provide: IssueExportDownloadLinkUseCase,
      useFactory: (
        exports: LazyExportRequestRepository,
        access: LazyExportAccessReader,
        files: LazyExportFileReader,
        signer: LazyExportDownloadSigner,
        audit: RequestExportAuditEvents,
      ): IssueExportDownloadLinkUseCase =>
        new IssueExportDownloadLinkUseCase(
          exports,
          access,
          files,
          signer,
          new SystemClock(),
          audit,
        ),
    },
    {
      inject: [
        LazyExportRequestRepository,
        LazyExportAccessReader,
        LazyExportFileReader,
        LazyExportDownloadSigner,
        RequestExportAuditEvents,
      ],
      provide: OpenOwnedExportFileUseCase,
      useFactory: (
        exports: LazyExportRequestRepository,
        access: LazyExportAccessReader,
        files: LazyExportFileReader,
        signer: LazyExportDownloadSigner,
        audit: RequestExportAuditEvents,
      ): OpenOwnedExportFileUseCase =>
        new OpenOwnedExportFileUseCase(
          exports,
          access,
          files,
          signer,
          new SystemClock(),
          audit,
        ),
    },
    LazyNotificationRepository,
    LazyNotificationPreferencesRepository,
    {
      inject: [LazyNotificationRepository],
      provide: ListNotificationsUseCase,
      useFactory: (
        notifications: NotificationCenterRepository,
      ): ListNotificationsUseCase =>
        new ListNotificationsUseCase(notifications),
    },
    {
      inject: [LazyNotificationRepository],
      provide: CountUnreadNotificationsUseCase,
      useFactory: (
        notifications: NotificationCenterRepository,
      ): CountUnreadNotificationsUseCase =>
        new CountUnreadNotificationsUseCase(notifications),
    },
    {
      inject: [LazyNotificationRepository],
      provide: MarkNotificationReadUseCase,
      useFactory: (
        notifications: NotificationCenterRepository,
      ): MarkNotificationReadUseCase =>
        new MarkNotificationReadUseCase(notifications, new SystemClock()),
    },
    {
      inject: [
        LazyNotificationRepository,
        LazyAccountRepository,
        LazyCreditCardRepository,
        LazyCardInvoiceRepository,
        LazyRecurrenceRuleRepository,
        LazyForecastEventRepository,
        LazyGoalRepository,
      ],
      provide: OpenNotificationTargetUseCase,
      useFactory: (
        notifications: NotificationCenterRepository,
        accounts: NotificationTargetSources['accounts'],
        cards: NotificationTargetSources['cards'],
        invoices: NotificationTargetSources['invoices'],
        recurrences: NotificationTargetSources['recurrences'],
        events: NotificationTargetSources['events'],
        goals: NotificationTargetSources['goals'],
      ): OpenNotificationTargetUseCase =>
        new OpenNotificationTargetUseCase(notifications, {
          accounts,
          cards,
          events,
          goals,
          invoices,
          recurrences,
        }),
    },
    {
      inject: [LazyNotificationPreferencesRepository],
      provide: GetNotificationPreferencesUseCase,
      useFactory: (
        preferences: NotificationPreferencesRepository,
      ): GetNotificationPreferencesUseCase =>
        new GetNotificationPreferencesUseCase(preferences),
    },
    {
      inject: [LazyNotificationPreferencesRepository],
      provide: UpdateNotificationPreferencesUseCase,
      useFactory: (
        preferences: NotificationPreferencesRepository,
      ): UpdateNotificationPreferencesUseCase =>
        new UpdateNotificationPreferencesUseCase(
          preferences,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    OwnedRecordSearchReaders,
    LazySearchRateLimiter,
    {
      inject: [OwnedRecordSearchReaders, LazySearchRateLimiter],
      provide: SearchOwnedRecordsUseCase,
      useFactory: (
        readers: OwnedRecordSearchReaders,
        limiter: LazySearchRateLimiter,
      ): SearchOwnedRecordsUseCase =>
        new SearchOwnedRecordsUseCase(readers.all, limiter, new SystemClock()),
    },
    LazyRecurrenceRuleRepository,
    {
      inject: [
        LazyRecurrenceRuleRepository,
        LazyAccountRepository,
        LazyCategoryRepository,
        LazyCostCenterRepository,
        LazyCounterpartyRepository,
        LazyUserProfileRepository,
      ],
      provide: CreateRecurrenceRuleUseCase,
      useFactory: (
        rules: RecurrenceRuleRepository,
        accounts: AccountRepository,
        categories: CategoryRepository,
        costCenters: CostCenterRepository,
        counterparties: CounterpartyRepository,
        profiles: UserProfileRepository,
      ): CreateRecurrenceRuleUseCase =>
        new CreateRecurrenceRuleUseCase(
          rules,
          recurrenceReferences(
            accounts,
            categories,
            costCenters,
            counterparties,
          ),
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyRecurrenceRuleRepository,
        LazyAccountRepository,
        LazyCategoryRepository,
        LazyCostCenterRepository,
        LazyCounterpartyRepository,
        LazyUserProfileRepository,
      ],
      provide: ReviseRecurrenceRuleUseCase,
      useFactory: (
        rules: RecurrenceRuleRepository,
        accounts: AccountRepository,
        categories: CategoryRepository,
        costCenters: CostCenterRepository,
        counterparties: CounterpartyRepository,
        profiles: UserProfileRepository,
      ): ReviseRecurrenceRuleUseCase =>
        new ReviseRecurrenceRuleUseCase(
          rules,
          recurrenceReferences(
            accounts,
            categories,
            costCenters,
            counterparties,
          ),
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyRecurrenceRuleRepository, LazyUserProfileRepository],
      provide: ListRecurrenceRulesUseCase,
      useFactory: (
        rules: RecurrenceRuleRepository,
        profiles: UserProfileRepository,
      ): ListRecurrenceRulesUseCase =>
        new ListRecurrenceRulesUseCase(
          rules,
          new ForecastCalendar(profiles, new SystemClock()),
        ),
    },
    {
      inject: [LazyRecurrenceRuleRepository, LazyUserProfileRepository],
      provide: GetRecurrenceRuleUseCase,
      useFactory: (
        rules: RecurrenceRuleRepository,
        profiles: UserProfileRepository,
      ): GetRecurrenceRuleUseCase =>
        new GetRecurrenceRuleUseCase(
          rules,
          new ForecastCalendar(profiles, new SystemClock()),
        ),
    },
    {
      inject: [LazyRecurrenceRuleRepository, LazyUserProfileRepository],
      provide: PauseRecurrenceRuleUseCase,
      useFactory: (
        rules: RecurrenceRuleRepository,
        profiles: UserProfileRepository,
      ): PauseRecurrenceRuleUseCase =>
        new PauseRecurrenceRuleUseCase(
          rules,
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyRecurrenceRuleRepository, LazyUserProfileRepository],
      provide: ResumeRecurrenceRuleUseCase,
      useFactory: (
        rules: RecurrenceRuleRepository,
        profiles: UserProfileRepository,
      ): ResumeRecurrenceRuleUseCase =>
        new ResumeRecurrenceRuleUseCase(
          rules,
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyRecurrenceRuleRepository, LazyUserProfileRepository],
      provide: ChangeRecurrenceRuleLifecycleUseCase,
      useFactory: (
        rules: RecurrenceRuleRepository,
        profiles: UserProfileRepository,
      ): ChangeRecurrenceRuleLifecycleUseCase =>
        new ChangeRecurrenceRuleLifecycleUseCase(
          rules,
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyRecurrenceRuleRepository,
        LazyForecastEventRepository,
        LazyUserProfileRepository,
        LazyForecastOccurrenceResolutionRepository,
      ],
      provide: ListForecastOccurrencesUseCase,
      useFactory: (
        rules: LazyRecurrenceRuleRepository,
        events: LazyForecastEventRepository,
        profiles: UserProfileRepository,
        resolutions: LazyForecastOccurrenceResolutionRepository,
      ): ListForecastOccurrencesUseCase =>
        new ListForecastOccurrencesUseCase(
          [
            new RecurrenceForecastSource(rules),
            new EventForecastSource(events),
          ],
          new ForecastCalendar(profiles, new SystemClock()),
          resolutions,
          new RescheduledOccurrenceSource(resolutions, rules),
        ),
    },
    {
      inject: [
        LazyRecurrenceRuleRepository,
        LazyForecastOccurrenceResolutionRepository,
        LazyForecastEventRepository,
      ],
      provide: ListOverdueForecastOccurrencesUseCase,
      useFactory: (
        rules: LazyRecurrenceRuleRepository,
        resolutions: LazyForecastOccurrenceResolutionRepository,
        events: LazyForecastEventRepository,
      ): ListOverdueForecastOccurrencesUseCase =>
        new ListOverdueForecastOccurrencesUseCase(
          rules,
          resolutions,
          events,
          new SystemClock(),
        ),
    },
    {
      inject: [LazyPrismaClient, ListForecastOccurrencesUseCase],
      provide: ManageForecastScenarioUseCase,
      useFactory: (
        prisma: LazyPrismaClient,
        base: ListForecastOccurrencesUseCase,
      ): ManageForecastScenarioUseCase =>
        new ManageForecastScenarioUseCase(
          new PrismaForecastScenarioRepository(() => prisma.get()),
          base,
          new SystemClock(),
          new SystemIdentifierGenerator(),
          (value) => createHash('sha256').update(value).digest('hex'),
        ),
    },
    LazyForecastEventRepository,
    {
      inject: [
        LazyForecastEventRepository,
        LazyAccountRepository,
        LazyCategoryRepository,
        LazyCostCenterRepository,
        LazyCounterpartyRepository,
        LazyUserProfileRepository,
      ],
      provide: CreateForecastEventUseCase,
      useFactory: (
        events: ForecastEventRepository,
        accounts: AccountRepository,
        categories: CategoryRepository,
        costCenters: CostCenterRepository,
        counterparties: CounterpartyRepository,
        profiles: UserProfileRepository,
      ): CreateForecastEventUseCase =>
        new CreateForecastEventUseCase(
          events,
          recurrenceReferences(
            accounts,
            categories,
            costCenters,
            counterparties,
          ),
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyForecastEventRepository,
        LazyAccountRepository,
        LazyCategoryRepository,
        LazyCostCenterRepository,
        LazyCounterpartyRepository,
      ],
      provide: UpdateForecastEventUseCase,
      useFactory: (
        events: ForecastEventRepository,
        accounts: AccountRepository,
        categories: CategoryRepository,
        costCenters: CostCenterRepository,
        counterparties: CounterpartyRepository,
      ): UpdateForecastEventUseCase =>
        new UpdateForecastEventUseCase(
          events,
          recurrenceReferences(
            accounts,
            categories,
            costCenters,
            counterparties,
          ),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyForecastEventRepository,
        LazyForecastOccurrenceResolutionRepository,
      ],
      provide: ListForecastEventsUseCase,
      useFactory: (
        events: ForecastEventRepository,
        resolutions: LazyForecastOccurrenceResolutionRepository,
      ): ListForecastEventsUseCase =>
        new ListForecastEventsUseCase(events, new SystemClock(), resolutions),
    },
    {
      inject: [
        LazyForecastEventRepository,
        LazyForecastOccurrenceResolutionRepository,
      ],
      provide: GetForecastEventUseCase,
      useFactory: (
        events: ForecastEventRepository,
        resolutions: LazyForecastOccurrenceResolutionRepository,
      ): GetForecastEventUseCase =>
        new GetForecastEventUseCase(events, new SystemClock(), resolutions),
    },
    LazyForecastOccurrenceResolutionRepository,
    {
      inject: [LazyRecurrenceRuleRepository, LazyForecastEventRepository],
      provide: ForecastOccurrenceLocator,
      useFactory: (
        rules: RecurrenceRuleRepository,
        events: ForecastEventRepository,
      ): ForecastOccurrenceLocator =>
        new ForecastOccurrenceLocator(rules, events),
    },
    {
      inject: [
        ForecastOccurrenceLocator,
        LazyForecastOccurrenceResolutionRepository,
      ],
      provide: GetForecastOccurrenceUseCase,
      useFactory: (
        locator: ForecastOccurrenceLocator,
        resolutions: LazyForecastOccurrenceResolutionRepository,
      ): GetForecastOccurrenceUseCase =>
        new GetForecastOccurrenceUseCase(locator, resolutions),
    },
    {
      inject: [
        ForecastOccurrenceLocator,
        LazyForecastOccurrenceResolutionRepository,
        LazyAccountRepository,
        LazyCategoryRepository,
        LazyCostCenterRepository,
        LazyCounterpartyRepository,
        LazyUserProfileRepository,
      ],
      provide: ConfirmForecastOccurrenceUseCase,
      useFactory: (
        locator: ForecastOccurrenceLocator,
        resolutions: LazyForecastOccurrenceResolutionRepository,
        accounts: AccountRepository,
        categories: CategoryRepository,
        costCenters: CostCenterRepository,
        counterparties: CounterpartyRepository,
        profiles: UserProfileRepository,
      ): ConfirmForecastOccurrenceUseCase =>
        new ConfirmForecastOccurrenceUseCase(
          locator,
          resolutions,
          recurrenceReferences(
            accounts,
            categories,
            costCenters,
            counterparties,
          ),
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyForecastOccurrenceResolutionRepository,
        ForecastOccurrenceLocator,
      ],
      provide: UndoForecastOccurrenceRealizationUseCase,
      useFactory: (
        resolutions: LazyForecastOccurrenceResolutionRepository,
        locator: ForecastOccurrenceLocator,
      ): UndoForecastOccurrenceRealizationUseCase =>
        new UndoForecastOccurrenceRealizationUseCase(
          resolutions,
          new SystemClock(),
          new SystemIdentifierGenerator(),
          locator,
        ),
    },
    {
      inject: [
        ForecastOccurrenceLocator,
        LazyForecastOccurrenceResolutionRepository,
      ],
      provide: DiscardForecastOccurrenceUseCase,
      useFactory: (
        locator: ForecastOccurrenceLocator,
        resolutions: LazyForecastOccurrenceResolutionRepository,
      ): DiscardForecastOccurrenceUseCase =>
        new DiscardForecastOccurrenceUseCase(
          locator,
          resolutions,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        ForecastOccurrenceLocator,
        LazyForecastOccurrenceResolutionRepository,
        LazyUserProfileRepository,
      ],
      provide: RescheduleForecastOccurrenceUseCase,
      useFactory: (
        locator: ForecastOccurrenceLocator,
        resolutions: LazyForecastOccurrenceResolutionRepository,
        profiles: UserProfileRepository,
      ): RescheduleForecastOccurrenceUseCase =>
        new RescheduleForecastOccurrenceUseCase(
          locator,
          resolutions,
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyForecastOccurrenceResolutionRepository,
        ForecastOccurrenceLocator,
      ],
      provide: ReopenForecastOccurrenceUseCase,
      useFactory: (
        resolutions: LazyForecastOccurrenceResolutionRepository,
        locator: ForecastOccurrenceLocator,
      ): ReopenForecastOccurrenceUseCase =>
        new ReopenForecastOccurrenceUseCase(
          resolutions,
          new SystemClock(),
          new SystemIdentifierGenerator(),
          locator,
        ),
    },
    {
      inject: [LazyForecastEventRepository, LazyUserProfileRepository],
      provide: RescheduleForecastEventUseCase,
      useFactory: (
        events: ForecastEventRepository,
        profiles: UserProfileRepository,
      ): RescheduleForecastEventUseCase =>
        new RescheduleForecastEventUseCase(
          events,
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyForecastEventRepository],
      provide: ChangeForecastEventLifecycleUseCase,
      useFactory: (
        events: ForecastEventRepository,
      ): ChangeForecastEventLifecycleUseCase =>
        new ChangeForecastEventLifecycleUseCase(
          events,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyUserProfileRepository],
      provide: PreviewRecurrenceOccurrencesUseCase,
      useFactory: (
        profiles: UserProfileRepository,
      ): PreviewRecurrenceOccurrencesUseCase =>
        new PreviewRecurrenceOccurrencesUseCase(
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
        ),
    },
    LazyAccountReserveRepository,
    LazyBudgetRepository,
    LazyImportBatchRepository,
    LazyImportMappingTemplateRepository,
    LazyImportReversalRepository,
    {
      inject: [LazyImportBatchRepository, LazyImportReversalRepository],
      provide: GetImportReversalImpactUseCase,
      useFactory: (
        batches: ImportBatchRepository,
        reversals: ImportReversalRepository,
      ): GetImportReversalImpactUseCase =>
        new GetImportReversalImpactUseCase(batches, reversals),
    },
    {
      inject: [LazyImportBatchRepository, LazyImportReversalRepository],
      provide: ReverseImportBatchUseCase,
      useFactory: (
        batches: ImportBatchRepository,
        reversals: ImportReversalRepository,
      ): ReverseImportBatchUseCase =>
        new ReverseImportBatchUseCase(
          batches,
          reversals,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyImportBatchRepository,
        GetOwnedAccountUseCase,
        LazyImportMappingTemplateRepository,
      ],
      provide: CreateImportBatchUseCase,
      useFactory: (
        batches: ImportBatchRepository,
        accounts: GetOwnedAccountUseCase,
        templates: ImportMappingTemplateRepository,
      ): CreateImportBatchUseCase =>
        new CreateImportBatchUseCase(
          batches,
          new OwnedImportAccountDirectory(accounts),
          new SignatureImportFileInspector(),
          statementParsers(),
          new Sha256ContentDigest(),
          new SystemClock(),
          new SystemIdentifierGenerator(),
          templates,
        ),
    },
    {
      provide: InspectImportFileUseCase,
      useFactory: (): InspectImportFileUseCase =>
        new InspectImportFileUseCase(
          new SignatureImportFileInspector(),
          statementParsers(),
        ),
    },
    {
      inject: [LazyImportMappingTemplateRepository],
      provide: CreateImportMappingTemplateUseCase,
      useFactory: (
        templates: ImportMappingTemplateRepository,
      ): CreateImportMappingTemplateUseCase =>
        new CreateImportMappingTemplateUseCase(
          templates,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyImportMappingTemplateRepository],
      provide: ListOwnedImportMappingTemplatesUseCase,
      useFactory: (
        templates: ImportMappingTemplateRepository,
      ): ListOwnedImportMappingTemplatesUseCase =>
        new ListOwnedImportMappingTemplatesUseCase(templates),
    },
    {
      inject: [LazyImportMappingTemplateRepository],
      provide: UpdateOwnedImportMappingTemplateUseCase,
      useFactory: (
        templates: ImportMappingTemplateRepository,
      ): UpdateOwnedImportMappingTemplateUseCase =>
        new UpdateOwnedImportMappingTemplateUseCase(
          templates,
          new SystemClock(),
        ),
    },
    {
      inject: [LazyImportMappingTemplateRepository],
      provide: DeleteOwnedImportMappingTemplateUseCase,
      useFactory: (
        templates: ImportMappingTemplateRepository,
      ): DeleteOwnedImportMappingTemplateUseCase =>
        new DeleteOwnedImportMappingTemplateUseCase(templates),
    },
    {
      inject: [LazyImportBatchRepository],
      provide: GetOwnedImportBatchUseCase,
      useFactory: (
        batches: ImportBatchRepository,
      ): GetOwnedImportBatchUseCase => new GetOwnedImportBatchUseCase(batches),
    },
    {
      inject: [LazyImportBatchRepository],
      provide: ListOwnedImportBatchesUseCase,
      useFactory: (
        batches: ImportBatchRepository,
      ): ListOwnedImportBatchesUseCase =>
        new ListOwnedImportBatchesUseCase(batches),
    },
    {
      inject: [LazyImportBatchRepository],
      provide: DiscardOwnedImportBatchUseCase,
      useFactory: (
        batches: ImportBatchRepository,
      ): DiscardOwnedImportBatchUseCase =>
        new DiscardOwnedImportBatchUseCase(batches, new SystemClock()),
    },
    {
      inject: [LazyImportBatchRepository],
      provide: EditImportStagedRowUseCase,
      useFactory: (
        batches: ImportBatchRepository,
      ): EditImportStagedRowUseCase =>
        new EditImportStagedRowUseCase(batches, new SystemClock()),
    },
    {
      inject: [LazyImportBatchRepository],
      provide: DecideImportDuplicateUseCase,
      useFactory: (
        batches: ImportBatchRepository,
      ): DecideImportDuplicateUseCase =>
        new DecideImportDuplicateUseCase(batches, new SystemClock()),
    },
    {
      inject: [LazyImportBatchRepository],
      provide: SetImportStagedRowExclusionUseCase,
      useFactory: (
        batches: ImportBatchRepository,
      ): SetImportStagedRowExclusionUseCase =>
        new SetImportStagedRowExclusionUseCase(batches, new SystemClock()),
    },
    {
      inject: [
        LazyImportBatchRepository,
        GetOwnedAccountUseCase,
        LazyUserProfileRepository,
      ],
      provide: ConfirmImportBatchUseCase,
      useFactory: (
        batches: ImportBatchRepository,
        accounts: GetOwnedAccountUseCase,
        profiles: UserProfileRepository,
      ): ConfirmImportBatchUseCase =>
        new ConfirmImportBatchUseCase(
          batches,
          new OwnedImportAccountDirectory(accounts),
          new ForecastCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    LazyInvestmentRepository,
    LazyInvestmentEventRepository,
    LazyInvestmentCurrentValueRepository,
    {
      inject: [
        LazyInvestmentRepository,
        LazyInvestmentEventRepository,
        LazyInvestmentCurrentValueRepository,
        LazyUserProfileRepository,
      ],
      provide: ListInvestmentPositionsUseCase,
      useFactory: (
        investments: InvestmentRepository,
        events: InvestmentEventRepository,
        values: InvestmentCurrentValueRepository,
        profiles: UserProfileRepository,
      ): ListInvestmentPositionsUseCase =>
        new ListInvestmentPositionsUseCase(
          investments,
          events,
          values,
          new InvestmentCalendar(profiles, new SystemClock()),
        ),
    },
    {
      inject: [
        ListOwnedCreditCardsUseCase,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
        LazyCardInvoiceRepository,
      ],
      provide: ListCardObligationsUseCase,
      useFactory: (
        cards: ListOwnedCreditCardsUseCase,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
        obligations: LazyCardInvoiceRepository,
      ): ListCardObligationsUseCase =>
        new ListCardObligationsUseCase(
          cards,
          new CardCycleResolver(profiles, holidays),
          obligations,
        ),
    },
    {
      inject: [
        GetOwnedAvailabilitySummaryUseCase,
        ListCardObligationsUseCase,
        ListInvestmentPositionsUseCase,
        ListLoansUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyPrismaClient,
      ],
      provide: GetWealthOverviewUseCase,
      useFactory: (
        availability: GetOwnedAvailabilitySummaryUseCase,
        cards: ListCardObligationsUseCase,
        investments: ListInvestmentPositionsUseCase,
        loans: ListLoansUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        prisma: LazyPrismaClient,
      ): GetWealthOverviewUseCase =>
        new GetWealthOverviewUseCase(
          availability,
          cards,
          investments,
          loans,
          quotes,
          new SystemClock(),
          (work) => prisma.withReadSnapshot(work),
        ),
    },
    {
      inject: [
        GetOwnedBalanceSummaryUseCase,
        LazyInvestmentRepository,
        LazyInvestmentEventRepository,
        LazyInvestmentCurrentValueRepository,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
      ],
      provide: GetNetWorthUseCase,
      useFactory: (
        balances: GetOwnedBalanceSummaryUseCase,
        investments: InvestmentRepository,
        events: InvestmentEventRepository,
        values: InvestmentCurrentValueRepository,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
      ): GetNetWorthUseCase =>
        new GetNetWorthUseCase(
          balances,
          investments,
          events,
          values,
          quotes,
          new InvestmentCalendar(profiles, new SystemClock()),
          new SystemClock(),
        ),
    },
    {
      inject: [
        LazyInvestmentRepository,
        LazyInvestmentCurrentValueRepository,
        LazyUserProfileRepository,
      ],
      provide: ReportInvestmentCurrentValueUseCase,
      useFactory: (
        investments: InvestmentRepository,
        values: InvestmentCurrentValueRepository,
        profiles: UserProfileRepository,
      ): ReportInvestmentCurrentValueUseCase =>
        new ReportInvestmentCurrentValueUseCase(
          investments,
          values,
          new InvestmentCalendar(profiles, new SystemClock()),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyInvestmentRepository,
        LazyInvestmentEventRepository,
        LazyInvestmentCurrentValueRepository,
        LazyUserProfileRepository,
      ],
      provide: ReadInvestmentPositionUseCase,
      useFactory: (
        investments: InvestmentRepository,
        events: InvestmentEventRepository,
        values: InvestmentCurrentValueRepository,
        profiles: UserProfileRepository,
      ): ReadInvestmentPositionUseCase =>
        new ReadInvestmentPositionUseCase(
          investments,
          events,
          values,
          new InvestmentCalendar(profiles, new SystemClock()),
        ),
    },
    {
      inject: [LazyInvestmentRepository],
      provide: CreateInvestmentUseCase,
      useFactory: (
        investments: InvestmentRepository,
      ): CreateInvestmentUseCase =>
        new CreateInvestmentUseCase(
          investments,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyInvestmentRepository],
      provide: ListInvestmentsUseCase,
      useFactory: (investments: InvestmentRepository): ListInvestmentsUseCase =>
        new ListInvestmentsUseCase(investments),
    },
    {
      inject: [LazyInvestmentRepository],
      provide: GetInvestmentUseCase,
      useFactory: (investments: InvestmentRepository): GetInvestmentUseCase =>
        new GetInvestmentUseCase(investments),
    },
    {
      inject: [LazyInvestmentRepository],
      provide: UpdateInvestmentUseCase,
      useFactory: (
        investments: InvestmentRepository,
      ): UpdateInvestmentUseCase =>
        new UpdateInvestmentUseCase(
          investments,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyInvestmentRepository],
      provide: ChangeInvestmentLifecycleUseCase,
      useFactory: (
        investments: InvestmentRepository,
      ): ChangeInvestmentLifecycleUseCase =>
        new ChangeInvestmentLifecycleUseCase(
          investments,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyInvestmentRepository,
        LazyAccountRepository,
        LazyInvestmentEventRepository,
      ],
      provide: RecordInvestmentEventUseCase,
      useFactory: (
        investments: InvestmentRepository,
        accounts: AccountRepository,
        events: InvestmentEventRepository,
      ): RecordInvestmentEventUseCase =>
        new RecordInvestmentEventUseCase(
          investments,
          accounts,
          events,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyInvestmentRepository, LazyInvestmentEventRepository],
      provide: ListInvestmentEventsUseCase,
      useFactory: (
        investments: InvestmentRepository,
        events: InvestmentEventRepository,
      ): ListInvestmentEventsUseCase =>
        new ListInvestmentEventsUseCase(investments, events),
    },
    {
      inject: [LazyInvestmentEventRepository],
      provide: ChangeInvestmentEventLifecycleUseCase,
      useFactory: (
        events: InvestmentEventRepository,
      ): ChangeInvestmentEventLifecycleUseCase =>
        new ChangeInvestmentEventLifecycleUseCase(
          events,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyBudgetRepository,
        ListTemporalTransactionsUseCase,
        LazyUserProfileRepository,
        ListOwnedCategoriesUseCase,
        ListOwnedCostCentersUseCase,
        GetOwnedAccountUseCase,
      ],
      provide: CreateBudgetUseCase,
      useFactory: (
        budgets: BudgetRepository,
        temporal: ListTemporalTransactionsUseCase,
        profiles: UserProfileRepository,
        categories: ListOwnedCategoriesUseCase,
        costCenters: ListOwnedCostCentersUseCase,
        accounts: GetOwnedAccountUseCase,
      ): CreateBudgetUseCase => {
        const kit = budgetKit(temporal, profiles);
        return new CreateBudgetUseCase(
          budgets,
          new OwnedBudgetDimensionDirectory(categories, costCenters, accounts),
          kit.reader,
          kit.calendar,
          new SystemIdentifierGenerator(),
        );
      },
    },
    {
      inject: [
        LazyBudgetRepository,
        ListTemporalTransactionsUseCase,
        LazyUserProfileRepository,
      ],
      provide: ListBudgetsUseCase,
      useFactory: (
        budgets: BudgetRepository,
        temporal: ListTemporalTransactionsUseCase,
        profiles: UserProfileRepository,
      ): ListBudgetsUseCase => {
        const kit = budgetKit(temporal, profiles);
        return new ListBudgetsUseCase(budgets, kit.reader);
      },
    },
    {
      inject: [
        LazyBudgetRepository,
        ListTemporalTransactionsUseCase,
        LazyUserProfileRepository,
      ],
      provide: ChangeBudgetUseCase,
      useFactory: (
        budgets: BudgetRepository,
        temporal: ListTemporalTransactionsUseCase,
        profiles: UserProfileRepository,
      ): ChangeBudgetUseCase => {
        const kit = budgetKit(temporal, profiles);
        return new ChangeBudgetUseCase(
          budgets,
          kit.reader,
          kit.calendar,
          new SystemIdentifierGenerator(),
        );
      },
    },
    {
      inject: [
        LazyBudgetRepository,
        ListTemporalTransactionsUseCase,
        LazyUserProfileRepository,
      ],
      provide: ChangeBudgetLifecycleUseCase,
      useFactory: (
        budgets: BudgetRepository,
        temporal: ListTemporalTransactionsUseCase,
        profiles: UserProfileRepository,
      ): ChangeBudgetLifecycleUseCase => {
        const kit = budgetKit(temporal, profiles);
        return new ChangeBudgetLifecycleUseCase(
          budgets,
          kit.reader,
          kit.calendar,
          new SystemIdentifierGenerator(),
        );
      },
    },
    LazyGoalContributionRepository,
    {
      inject: [LazyGoalContributionRepository],
      provide: DistributeContributionUseCase,
      useFactory: (
        contributions: GoalContributionRepository,
      ): DistributeContributionUseCase =>
        new DistributeContributionUseCase(
          contributions,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyGoalContributionRepository],
      provide: GetContributionUseCase,
      useFactory: (
        contributions: GoalContributionRepository,
      ): GetContributionUseCase => new GetContributionUseCase(contributions),
    },
    {
      inject: [LazyGoalContributionRepository],
      provide: ListContributionSourcesUseCase,
      useFactory: (
        contributions: GoalContributionRepository,
      ): ListContributionSourcesUseCase =>
        new ListContributionSourcesUseCase(contributions),
    },
    {
      inject: [
        LazyAccountReserveRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
      ],
      provide: SetAccountReserveUseCase,
      useFactory: (
        reserves: AccountReserveRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
      ): SetAccountReserveUseCase =>
        new SetAccountReserveUseCase(
          reserves,
          new OwnedReserveAccountDirectory(accounts, balances),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyAccountReserveRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
      ],
      provide: GetAccountAvailabilityUseCase,
      useFactory: (
        reserves: AccountReserveRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
      ): GetAccountAvailabilityUseCase =>
        new GetAccountAvailabilityUseCase(
          reserves,
          new OwnedReserveAccountDirectory(accounts, balances),
        ),
    },
    {
      inject: [LazyAccountReserveRepository, GetOwnedBalanceSummaryUseCase],
      provide: GetOwnedAvailabilitySummaryUseCase,
      useFactory: (
        reserves: AccountReserveRepository,
        summary: GetOwnedBalanceSummaryUseCase,
      ): GetOwnedAvailabilitySummaryUseCase =>
        new GetOwnedAvailabilitySummaryUseCase(reserves, summary),
    },
    {
      inject: [
        LazyGoalRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
        LazyGoalContributionRepository,
      ],
      provide: CreateGoalUseCase,
      useFactory: (
        goals: GoalRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
        contributions: GoalContributionRepository,
      ): CreateGoalUseCase => {
        const kit = goalKit(
          goals,
          accounts,
          balances,
          quotes,
          profiles,
          contributions,
        );
        return new CreateGoalUseCase(
          goals,
          kit.directory,
          kit.reader,
          kit.calendar,
          new SystemIdentifierGenerator(),
        );
      },
    },
    {
      inject: [
        LazyGoalRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
        LazyGoalContributionRepository,
      ],
      provide: ListGoalsUseCase,
      useFactory: (
        goals: GoalRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
        contributions: GoalContributionRepository,
      ): ListGoalsUseCase => {
        const kit = goalKit(
          goals,
          accounts,
          balances,
          quotes,
          profiles,
          contributions,
        );
        return new ListGoalsUseCase(goals, kit.reader);
      },
    },
    {
      inject: [
        LazyGoalRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
        LazyGoalContributionRepository,
      ],
      provide: GetGoalUseCase,
      useFactory: (
        goals: GoalRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
        contributions: GoalContributionRepository,
      ): GetGoalUseCase => {
        const kit = goalKit(
          goals,
          accounts,
          balances,
          quotes,
          profiles,
          contributions,
        );
        return new GetGoalUseCase(goals, kit.reader);
      },
    },
    {
      inject: [
        LazyGoalRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
        LazyGoalContributionRepository,
      ],
      provide: UpdateGoalUseCase,
      useFactory: (
        goals: GoalRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
        contributions: GoalContributionRepository,
      ): UpdateGoalUseCase => {
        const kit = goalKit(
          goals,
          accounts,
          balances,
          quotes,
          profiles,
          contributions,
        );
        return new UpdateGoalUseCase(
          goals,
          kit.directory,
          kit.reader,
          kit.calendar,
          new SystemIdentifierGenerator(),
        );
      },
    },
    {
      inject: [
        LazyGoalRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
        LazyGoalContributionRepository,
      ],
      provide: ChangeGoalLifecycleUseCase,
      useFactory: (
        goals: GoalRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
        contributions: GoalContributionRepository,
      ): ChangeGoalLifecycleUseCase => {
        const kit = goalKit(
          goals,
          accounts,
          balances,
          quotes,
          profiles,
          contributions,
        );
        return new ChangeGoalLifecycleUseCase(
          goals,
          kit.directory,
          kit.reader,
          kit.calendar,
          new SystemIdentifierGenerator(),
        );
      },
    },
    {
      inject: [
        LazyGoalRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
        LazyGoalContributionRepository,
      ],
      provide: UnlinkGoalAccountUseCase,
      useFactory: (
        goals: GoalRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
        contributions: GoalContributionRepository,
      ): UnlinkGoalAccountUseCase => {
        const kit = goalKit(
          goals,
          accounts,
          balances,
          quotes,
          profiles,
          contributions,
        );
        return new UnlinkGoalAccountUseCase(
          goals,
          kit.reader,
          kit.calendar,
          new SystemIdentifierGenerator(),
        );
      },
    },
    {
      inject: [
        LazyGoalRepository,
        GetOwnedAccountUseCase,
        GetOwnedAccountBalanceUseCase,
        ListOwnedManualExchangeQuotesUseCase,
        LazyUserProfileRepository,
        LazyGoalContributionRepository,
      ],
      provide: GetAccountGoalImpactUseCase,
      useFactory: (
        goals: GoalRepository,
        accounts: GetOwnedAccountUseCase,
        balances: GetOwnedAccountBalanceUseCase,
        quotes: ListOwnedManualExchangeQuotesUseCase,
        profiles: UserProfileRepository,
        contributions: GoalContributionRepository,
      ): GetAccountGoalImpactUseCase => {
        const kit = goalKit(
          goals,
          accounts,
          balances,
          quotes,
          profiles,
          contributions,
        );
        return new GetAccountGoalImpactUseCase(
          goals,
          kit.directory,
          kit.reader,
        );
      },
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInstallmentPlanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: PrepayCardInstallmentPlanUseCase,
      useFactory: (
        cards: CreditCardRepository,
        plans: LazyCardInstallmentPlanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): PrepayCardInstallmentPlanUseCase =>
        new PrepayCardInstallmentPlanUseCase(
          cards,
          plans,
          plans,
          new CardCycleResolver(profiles, holidays),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInstallmentPlanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: RenegotiateCardInstallmentPlanUseCase,
      useFactory: (
        cards: CreditCardRepository,
        plans: LazyCardInstallmentPlanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): RenegotiateCardInstallmentPlanUseCase =>
        new RenegotiateCardInstallmentPlanUseCase(
          cards,
          plans,
          plans,
          new CardCycleResolver(profiles, holidays),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInstallmentPlanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: ReverseCardInstallmentPlanChangeUseCase,
      useFactory: (
        cards: CreditCardRepository,
        plans: LazyCardInstallmentPlanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): ReverseCardInstallmentPlanChangeUseCase =>
        new ReverseCardInstallmentPlanChangeUseCase(
          cards,
          plans,
          plans,
          new CardCycleResolver(profiles, holidays),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInstallmentPlanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: GetCardInstallmentPlanChainUseCase,
      useFactory: (
        cards: CreditCardRepository,
        plans: LazyCardInstallmentPlanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): GetCardInstallmentPlanChainUseCase =>
        new GetCardInstallmentPlanChainUseCase(
          cards,
          plans,
          plans,
          new CardCycleResolver(profiles, holidays),
          new SystemClock(),
        ),
    },
    {
      inject: [
        LazyLoanRepository,
        LazyCounterpartyRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: CreateLoanUseCase,
      useFactory: (
        loans: LoanRepository,
        counterparties: CounterpartyRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): CreateLoanUseCase =>
        new CreateLoanUseCase(
          loans,
          counterparties,
          new LoanCalendar(profiles, holidays, new SystemClock()),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyLoanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: ListLoansUseCase,
      useFactory: (
        loans: LoanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): ListLoansUseCase =>
        new ListLoansUseCase(
          loans,
          new LoanCalendar(profiles, holidays, new SystemClock()),
        ),
    },
    {
      inject: [ListLoansUseCase],
      provide: SummarizeLoansUseCase,
      useFactory: (list: ListLoansUseCase): SummarizeLoansUseCase =>
        new SummarizeLoansUseCase(list),
    },
    {
      inject: [
        LazyLoanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: GetLoanUseCase,
      useFactory: (
        loans: LoanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): GetLoanUseCase =>
        new GetLoanUseCase(
          loans,
          new LoanCalendar(profiles, holidays, new SystemClock()),
        ),
    },
    {
      inject: [
        LazyLoanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: RecordLoanEventUseCase,
      useFactory: (
        loans: LoanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): RecordLoanEventUseCase =>
        new RecordLoanEventUseCase(
          loans,
          new LoanCalendar(profiles, holidays, new SystemClock()),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyLoanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: RenegotiateLoanUseCase,
      useFactory: (
        loans: LoanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): RenegotiateLoanUseCase =>
        new RenegotiateLoanUseCase(
          loans,
          new LoanCalendar(profiles, holidays, new SystemClock()),
          new SystemIdentifierGenerator(),
        ),
    },
    LazyTrashEliminationRepository,
    {
      inject: [
        LazyTransactionRepository,
        LazyTransferRepository,
        LazyTrashEliminationRepository,
      ],
      provide: TrashEliminator,
      useFactory: (
        transactions: TransactionRepository &
          TransactionFinancialLinkRepository,
        transfers: TransferLifecycleRepository,
        trash: TrashEliminationRepository,
      ): TrashEliminator =>
        new TrashEliminator(
          transactions,
          transactions,
          transfers,
          trash,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [TrashEliminator],
      provide: EliminateOwnedTrashItemUseCase,
      useFactory: (
        eliminator: TrashEliminator,
      ): EliminateOwnedTrashItemUseCase =>
        new EliminateOwnedTrashItemUseCase(eliminator),
    },
    FinancialAuditCorrelationBinding,
    LazyFinancialAuditTrailRepository,
    {
      inject: [LazyFinancialAuditTrailRepository],
      provide: ListOwnedFinancialAuditTrailUseCase,
      useFactory: (
        trail: FinancialAuditTrailRepository,
      ): ListOwnedFinancialAuditTrailUseCase =>
        new ListOwnedFinancialAuditTrailUseCase(trail),
    },
    {
      inject: [LazyFinancialAuditTrailRepository],
      provide: VerifyOwnedFinancialAuditChainUseCase,
      useFactory: (
        trail: FinancialAuditTrailRepository,
      ): VerifyOwnedFinancialAuditChainUseCase =>
        new VerifyOwnedFinancialAuditChainUseCase(trail),
    },
    RegistrationIntentPruner,
    RecoveryRequestAttemptPruner,
    {
      provide: ListDefaultAccountTypesUseCase,
      useFactory: (): ListDefaultAccountTypesUseCase =>
        new ListDefaultAccountTypesUseCase(),
    },
    {
      provide: ListInvestmentTypesUseCase,
      useFactory: (): ListInvestmentTypesUseCase =>
        new ListInvestmentTypesUseCase(),
    },
    AuthConfiguration,
    HibpPasswordSafetyChecker,
    AuthenticatedActorContext,
    BearerAuthGuard,
    CorrelationContext,
    DatabaseReadiness,
    PrivacySafeLogger,
    LazyPrismaClient,
    LazyOpaqueSessionRepository,
    LazyAccountRepository,
    LazyBalanceAdjustmentRepository,
    LazyCreditCardRepository,
    LazyCardPurchaseRepository,
    LazyCardInstallmentPlanRepository,
    LazyLoanRepository,
    LazyGoalRepository,
    LazyCardInvoiceRepository,
    LazyInvoiceSettlementRepository,
    LazyCounterpartyRepository,
    LazyManualExchangeQuoteRepository,
    LazyFamilyGroupRepository,
    LazyCategoryRepository,
    LazyCostCenterRepository,
    LazyTagRepository,
    LazyTransactionRepository,
    LazyLinkedRefundRepository,
    {
      inject: [LazyLinkedRefundRepository],
      provide: RecordLinkedRefundUseCase,
      useFactory: (
        refunds: LinkedRefundRepository,
      ): RecordLinkedRefundUseCase =>
        new RecordLinkedRefundUseCase(
          refunds,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyLinkedRefundRepository],
      provide: GetOwnedLinkedRefundsUseCase,
      useFactory: (
        refunds: LinkedRefundRepository,
      ): GetOwnedLinkedRefundsUseCase =>
        new GetOwnedLinkedRefundsUseCase(refunds),
    },
    LazyTransactionClassificationRepository,
    LazyTransactionTagRepository,
    LazyTransactionJournalReader,
    LazyWealthSeriesReader,
    LazyTransferRepository,
    LazyUserProfileRepository,
    LazyHolidaySettingsRepository,
    {
      inject: [LazyCounterpartyRepository],
      provide: CreateCounterpartyUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): CreateCounterpartyUseCase =>
        new CreateCounterpartyUseCase(
          repository,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: ListOwnedCounterpartiesUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): ListOwnedCounterpartiesUseCase =>
        new ListOwnedCounterpartiesUseCase(repository),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: GetOwnedCounterpartyUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): GetOwnedCounterpartyUseCase =>
        new GetOwnedCounterpartyUseCase(repository),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: UpdateOwnedCounterpartyUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): UpdateOwnedCounterpartyUseCase =>
        new UpdateOwnedCounterpartyUseCase(repository, new SystemClock()),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: ChangeOwnedCounterpartyStatusUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): ChangeOwnedCounterpartyStatusUseCase =>
        new ChangeOwnedCounterpartyStatusUseCase(repository, new SystemClock()),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: MergeOwnedCounterpartiesUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): MergeOwnedCounterpartiesUseCase =>
        new MergeOwnedCounterpartiesUseCase(repository, new SystemClock()),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: PreviewOwnedCounterpartyImpactUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): PreviewOwnedCounterpartyImpactUseCase =>
        new PreviewOwnedCounterpartyImpactUseCase(repository),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: EliminateOwnedCounterpartyUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): EliminateOwnedCounterpartyUseCase =>
        new EliminateOwnedCounterpartyUseCase(repository, new SystemClock()),
    },
    {
      inject: [LazyCounterpartyRepository],
      provide: RestoreOwnedCounterpartyUseCase,
      useFactory: (
        repository: CounterpartyRepository,
      ): RestoreOwnedCounterpartyUseCase =>
        new RestoreOwnedCounterpartyUseCase(repository, new SystemClock()),
    },
    {
      inject: [LazyManualExchangeQuoteRepository],
      provide: CreateManualExchangeQuoteUseCase,
      useFactory: (
        quotes: ManualExchangeQuoteRepository,
      ): CreateManualExchangeQuoteUseCase =>
        new CreateManualExchangeQuoteUseCase(
          quotes,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyOpaqueSessionRepository, CorrelationContext],
      provide: OpaqueSessionService,
      useFactory: (
        sessions: OpaqueSessionRepository,
        correlation: CorrelationContext,
      ): OpaqueSessionService =>
        new OpaqueSessionService(
          sessions,
          new CryptoOpaqueSessionTokens(),
          new SystemClock(),
          new SystemIdentifierGenerator(),
          {
            currentCorrelationId: (): string | null =>
              correlation.getCorrelationId() ?? null,
          },
        ),
    },
    {
      inject: [LazyManualExchangeQuoteRepository],
      provide: CorrectOwnedManualExchangeQuoteUseCase,
      useFactory: (
        quotes: ManualExchangeQuoteRepository,
      ): CorrectOwnedManualExchangeQuoteUseCase =>
        new CorrectOwnedManualExchangeQuoteUseCase(
          quotes,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyManualExchangeQuoteRepository],
      provide: GetOwnedManualExchangeQuoteUseCase,
      useFactory: (
        quotes: ManualExchangeQuoteRepository,
      ): GetOwnedManualExchangeQuoteUseCase =>
        new GetOwnedManualExchangeQuoteUseCase(quotes),
    },
    {
      inject: [LazyManualExchangeQuoteRepository],
      provide: ListOwnedManualExchangeQuotesUseCase,
      useFactory: (
        quotes: ManualExchangeQuoteRepository,
      ): ListOwnedManualExchangeQuotesUseCase =>
        new ListOwnedManualExchangeQuotesUseCase(quotes),
    },
    {
      inject: [LazyFamilyGroupRepository],
      provide: CreateFamilyGroupUseCase,
      useFactory: (groups: FamilyGroupRepository): CreateFamilyGroupUseCase =>
        new CreateFamilyGroupUseCase(
          groups,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyFamilyGroupRepository],
      provide: ListOwnFamilyGroupsUseCase,
      useFactory: (groups: FamilyGroupRepository): ListOwnFamilyGroupsUseCase =>
        new ListOwnFamilyGroupsUseCase(groups),
    },
    {
      inject: [LazyAccountRepository, LazyCreditCardRepository],
      provide: CreateCreditCardUseCase,
      useFactory: (
        accounts: AccountRepository,
        cards: CreditCardRepository,
      ): CreateCreditCardUseCase =>
        new CreateCreditCardUseCase(
          accounts,
          cards,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyCreditCardRepository],
      provide: GetOwnedCreditCardUseCase,
      useFactory: (cards: CreditCardRepository): GetOwnedCreditCardUseCase =>
        new GetOwnedCreditCardUseCase(cards),
    },
    {
      inject: [LazyCreditCardRepository],
      provide: ListOwnedCreditCardsUseCase,
      useFactory: (cards: CreditCardRepository): ListOwnedCreditCardsUseCase =>
        new ListOwnedCreditCardsUseCase(cards),
    },
    {
      inject: [LazyCreditCardRepository],
      provide: UpdateCreditCardUseCase,
      useFactory: (cards: CreditCardRepository): UpdateCreditCardUseCase =>
        new UpdateCreditCardUseCase(
          cards,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: GetCreditCardCycleUseCase,
      useFactory: (
        cards: CreditCardRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): GetCreditCardCycleUseCase =>
        new GetCreditCardCycleUseCase(
          cards,
          profiles,
          holidays,
          new SystemClock(),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardPurchaseRepository,
        LazyCategoryRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: RegisterCardPurchaseUseCase,
      useFactory: (
        cards: CreditCardRepository,
        purchases: CardPurchaseRepository,
        categories: CategoryRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): RegisterCardPurchaseUseCase =>
        new RegisterCardPurchaseUseCase(
          cards,
          purchases,
          categories,
          new CardCycleResolver(profiles, holidays),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyCreditCardRepository, LazyCardPurchaseRepository],
      provide: ListCardPurchasesUseCase,
      useFactory: (
        cards: CreditCardRepository,
        purchases: CardPurchaseQueryRepository,
      ): ListCardPurchasesUseCase =>
        new ListCardPurchasesUseCase(cards, purchases),
    },
    {
      inject: [LazyCreditCardRepository, LazyCardPurchaseRepository],
      provide: SummarizeCardPurchasesUseCase,
      useFactory: (
        cards: CreditCardRepository,
        purchases: CardPurchaseQueryRepository,
      ): SummarizeCardPurchasesUseCase =>
        new SummarizeCardPurchasesUseCase(cards, purchases),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInvoiceRepository,
        LazyUserProfileRepository,
      ],
      provide: ListCardInvoicesUseCase,
      useFactory: (
        cards: CreditCardRepository,
        invoices: CardInvoiceRepository,
        profiles: UserProfileRepository,
      ): ListCardInvoicesUseCase =>
        new ListCardInvoicesUseCase(
          cards,
          invoices,
          new InvoiceDueStateResolver(profiles, new SystemClock()),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInvoiceRepository,
        LazyCardPurchaseRepository,
        LazyInvoiceSettlementRepository,
        LazyUserProfileRepository,
        LazyCardInstallmentPlanRepository,
      ],
      provide: GetCardInvoiceUseCase,
      useFactory: (
        cards: CreditCardRepository,
        invoices: CardInvoiceRepository,
        purchases: CardPurchaseRepository,
        settlements: LazyInvoiceSettlementRepository,
        profiles: UserProfileRepository,
        installments: LazyCardInstallmentPlanRepository,
      ): GetCardInvoiceUseCase =>
        new GetCardInvoiceUseCase(
          cards,
          invoices,
          purchases,
          settlements,
          new InvoiceDueStateResolver(profiles, new SystemClock()),
          installments,
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInstallmentPlanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: PreviewCardInstallmentPlanUseCase,
      useFactory: (
        cards: CreditCardRepository,
        plans: CardInstallmentPlanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): PreviewCardInstallmentPlanUseCase =>
        new PreviewCardInstallmentPlanUseCase(
          cards,
          plans,
          new CardCycleResolver(profiles, holidays),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInstallmentPlanRepository,
        LazyUserProfileRepository,
        LazyHolidaySettingsRepository,
      ],
      provide: RegisterCardInstallmentPlanUseCase,
      useFactory: (
        cards: CreditCardRepository,
        plans: CardInstallmentPlanRepository,
        profiles: UserProfileRepository,
        holidays: HolidaySettingsRepository,
      ): RegisterCardInstallmentPlanUseCase =>
        new RegisterCardInstallmentPlanUseCase(
          cards,
          plans,
          new CardCycleResolver(profiles, holidays),
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyCreditCardRepository, LazyCardInstallmentPlanRepository],
      provide: GetCardInstallmentPlanUseCase,
      useFactory: (
        cards: CreditCardRepository,
        plans: CardInstallmentPlanRepository,
      ): GetCardInstallmentPlanUseCase =>
        new GetCardInstallmentPlanUseCase(cards, plans),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyAccountRepository,
        LazyInvoiceSettlementRepository,
      ],
      provide: DeclareInvoiceSettlementUseCase,
      useFactory: (
        cards: CreditCardRepository,
        accounts: AccountRepository,
        settlements: InvoiceSettlementRepository,
      ): DeclareInvoiceSettlementUseCase =>
        new DeclareInvoiceSettlementUseCase(
          cards,
          accounts,
          settlements,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [
        LazyCreditCardRepository,
        LazyCardInvoiceRepository,
        LazyUserProfileRepository,
      ],
      provide: CloseCardInvoiceUseCase,
      useFactory: (
        cards: CreditCardRepository,
        invoices: CardInvoiceRepository,
        profiles: UserProfileRepository,
      ): CloseCardInvoiceUseCase =>
        new CloseCardInvoiceUseCase(
          cards,
          invoices,
          new SystemClock(),
          new SystemIdentifierGenerator(),
          new InvoiceDueStateResolver(profiles, new SystemClock()),
        ),
    },
    {
      inject: [LazyHolidaySettingsRepository],
      provide: GetHolidaySettingsUseCase,
      useFactory: (
        settings: HolidaySettingsRepository,
      ): GetHolidaySettingsUseCase => new GetHolidaySettingsUseCase(settings),
    },
    {
      inject: [LazyHolidaySettingsRepository],
      provide: UpdateHolidayLocationUseCase,
      useFactory: (
        settings: HolidaySettingsRepository,
      ): UpdateHolidayLocationUseCase =>
        new UpdateHolidayLocationUseCase(settings, new SystemClock()),
    },
    {
      inject: [LazyHolidaySettingsRepository],
      provide: DeclareHolidayUseCase,
      useFactory: (
        settings: HolidaySettingsRepository,
      ): DeclareHolidayUseCase =>
        new DeclareHolidayUseCase(
          settings,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyHolidaySettingsRepository],
      provide: RemoveDeclaredHolidayUseCase,
      useFactory: (
        settings: HolidaySettingsRepository,
      ): RemoveDeclaredHolidayUseCase =>
        new RemoveDeclaredHolidayUseCase(settings),
    },
    {
      inject: [
        LazyAccountRepository,
        LazyTransactionRepository,
        LazyBalanceAdjustmentRepository,
      ],
      provide: CreateBalanceAdjustmentUseCase,
      useFactory: (
        accounts: AccountRepository,
        transactions: TransactionRepository,
        adjustments: BalanceAdjustmentRepository,
      ): CreateBalanceAdjustmentUseCase =>
        new CreateBalanceAdjustmentUseCase(
          accounts,
          transactions,
          adjustments,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyAccountRepository, LazyBalanceAdjustmentRepository],
      provide: ListOwnedBalanceAdjustmentsUseCase,
      useFactory: (
        accounts: AccountRepository,
        adjustments: BalanceAdjustmentHistoryRepository,
      ): ListOwnedBalanceAdjustmentsUseCase =>
        new ListOwnedBalanceAdjustmentsUseCase(accounts, adjustments),
    },
    {
      inject: [LazyAccountRepository, LazyTransferRepository],
      provide: CreateTransferUseCase,
      useFactory: (
        accounts: AccountRepository,
        transfers: TransferRepository,
      ): CreateTransferUseCase =>
        new CreateTransferUseCase(
          accounts,
          transfers,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTransferRepository],
      provide: ChangeOwnedTransferLifecycleUseCase,
      useFactory: (
        transfers: TransferLifecycleRepository,
      ): ChangeOwnedTransferLifecycleUseCase =>
        new ChangeOwnedTransferLifecycleUseCase(
          transfers,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTransferRepository],
      provide: GetOwnedTransferUseCase,
      useFactory: (
        transfers: TransferReadRepository,
      ): GetOwnedTransferUseCase => new GetOwnedTransferUseCase(transfers),
    },
    {
      inject: [LazyTransferRepository],
      provide: ListOwnedTransfersUseCase,
      useFactory: (
        transfers: TransferReadRepository,
      ): ListOwnedTransfersUseCase => new ListOwnedTransfersUseCase(transfers),
    },
    {
      inject: [LazyCostCenterRepository],
      provide: CreateCostCenterUseCase,
      useFactory: (
        costCenters: CostCenterRepository,
      ): CreateCostCenterUseCase =>
        new CreateCostCenterUseCase(
          costCenters,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyCostCenterRepository],
      provide: ListOwnedCostCentersUseCase,
      useFactory: (
        costCenters: CostCenterRepository,
      ): ListOwnedCostCentersUseCase =>
        new ListOwnedCostCentersUseCase(costCenters),
    },
    {
      inject: [LazyCostCenterRepository],
      provide: RenameOwnedCostCenterUseCase,
      useFactory: (
        costCenters: CostCenterRepository,
      ): RenameOwnedCostCenterUseCase =>
        new RenameOwnedCostCenterUseCase(costCenters, new SystemClock()),
    },
    {
      inject: [LazyCostCenterRepository],
      provide: GetOwnedCostCenterUseCase,
      useFactory: (
        costCenters: CostCenterRepository,
      ): GetOwnedCostCenterUseCase =>
        new GetOwnedCostCenterUseCase(costCenters),
    },
    {
      inject: [LazyCostCenterRepository],
      provide: SetOwnedCostCenterArchivedUseCase,
      useFactory: (
        costCenters: CostCenterRepository,
      ): SetOwnedCostCenterArchivedUseCase =>
        new SetOwnedCostCenterArchivedUseCase(costCenters, new SystemClock()),
    },
    {
      inject: [LazyCostCenterRepository],
      provide: DeleteOwnedCostCenterUseCase,
      useFactory: (
        costCenters: CostCenterRepository,
      ): DeleteOwnedCostCenterUseCase =>
        new DeleteOwnedCostCenterUseCase(costCenters),
    },
    {
      inject: [LazyTagRepository],
      provide: CreateTagUseCase,
      useFactory: (tags: TagRepository): CreateTagUseCase =>
        new CreateTagUseCase(
          tags,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTagRepository],
      provide: ListOwnedTagsUseCase,
      useFactory: (tags: TagRepository): ListOwnedTagsUseCase =>
        new ListOwnedTagsUseCase(tags),
    },
    {
      inject: [LazyTagRepository],
      provide: RenameOwnedTagUseCase,
      useFactory: (tags: TagRepository): RenameOwnedTagUseCase =>
        new RenameOwnedTagUseCase(tags, new SystemClock()),
    },
    {
      inject: [LazyTagRepository],
      provide: GetOwnedTagUseCase,
      useFactory: (tags: TagRepository): GetOwnedTagUseCase =>
        new GetOwnedTagUseCase(tags),
    },
    {
      inject: [LazyTagRepository],
      provide: SetOwnedTagArchivedUseCase,
      useFactory: (tags: TagRepository): SetOwnedTagArchivedUseCase =>
        new SetOwnedTagArchivedUseCase(tags, new SystemClock()),
    },
    {
      inject: [LazyTagRepository],
      provide: DeleteOwnedTagUseCase,
      useFactory: (tags: TagRepository): DeleteOwnedTagUseCase =>
        new DeleteOwnedTagUseCase(tags),
    },
    {
      inject: [LazyCategoryRepository],
      provide: CreateCategoryUseCase,
      useFactory: (categories: CategoryRepository): CreateCategoryUseCase =>
        new CreateCategoryUseCase(
          categories,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyCategoryRepository],
      provide: ListOwnedCategoriesUseCase,
      useFactory: (
        categories: CategoryRepository,
      ): ListOwnedCategoriesUseCase =>
        new ListOwnedCategoriesUseCase(categories),
    },
    {
      inject: [LazyCategoryRepository],
      provide: GetOwnedCategoryUseCase,
      useFactory: (categories: CategoryRepository): GetOwnedCategoryUseCase =>
        new GetOwnedCategoryUseCase(categories),
    },
    {
      inject: [LazyCategoryRepository],
      provide: RenameOwnedCategoryUseCase,
      useFactory: (
        categories: CategoryRepository,
      ): RenameOwnedCategoryUseCase =>
        new RenameOwnedCategoryUseCase(categories, new SystemClock()),
    },
    {
      inject: [LazyCategoryRepository],
      provide: SetOwnedCategoryArchivedUseCase,
      useFactory: (
        categories: CategoryRepository,
      ): SetOwnedCategoryArchivedUseCase =>
        new SetOwnedCategoryArchivedUseCase(categories, new SystemClock()),
    },
    {
      inject: [LazyCategoryRepository],
      provide: DeleteOwnedCategoryUseCase,
      useFactory: (
        categories: CategoryRepository,
      ): DeleteOwnedCategoryUseCase =>
        new DeleteOwnedCategoryUseCase(categories),
    },
    {
      inject: [
        LazyTransactionRepository,
        LazyTransactionClassificationRepository,
      ],
      provide: GetOwnedTransactionClassificationUseCase,
      useFactory: (
        transactions: TransactionRepository,
        classifications: TransactionClassificationRepository,
      ): GetOwnedTransactionClassificationUseCase =>
        new GetOwnedTransactionClassificationUseCase(
          transactions,
          classifications,
        ),
    },
    {
      inject: [
        LazyTransactionRepository,
        LazyCategoryRepository,
        LazyCostCenterRepository,
        LazyTransactionClassificationRepository,
      ],
      provide: SetOwnedTransactionClassificationUseCase,
      useFactory: (
        transactions: TransactionRepository &
          TransactionFinancialLinkRepository,
        categories: CategoryRepository,
        costCenters: CostCenterRepository,
        classifications: TransactionClassificationRepository,
      ): SetOwnedTransactionClassificationUseCase =>
        new SetOwnedTransactionClassificationUseCase(
          transactions,
          transactions,
          categories,
          costCenters,
          classifications,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTransactionRepository, LazyTransactionTagRepository],
      provide: ListOwnedTransactionTagsUseCase,
      useFactory: (
        transactions: TransactionRepository,
        assignments: TransactionTagRepository,
      ): ListOwnedTransactionTagsUseCase =>
        new ListOwnedTransactionTagsUseCase(transactions, assignments),
    },
    {
      inject: [LazyTransactionRepository],
      provide: ListOwnedTransactionsBetweenUseCase,
      useFactory: (
        transactions: TransactionTimelineRepository,
      ): ListOwnedTransactionsBetweenUseCase =>
        new ListOwnedTransactionsBetweenUseCase(transactions),
    },
    {
      inject: [LazyTransactionJournalReader],
      provide: ListTransactionJournalUseCase,
      useFactory: (
        journal: TransactionJournalRepository,
      ): ListTransactionJournalUseCase =>
        new ListTransactionJournalUseCase(journal),
    },
    {
      inject: [LazyWealthSeriesReader],
      provide: GetWealthSeriesUseCase,
      useFactory: (reader: LazyWealthSeriesReader): GetWealthSeriesUseCase =>
        new GetWealthSeriesUseCase(reader),
    },
    {
      inject: [LazyTransactionRepository, LazyUserProfileRepository],
      provide: ListTemporalTransactionsUseCase,
      useFactory: (
        transactions: TemporalTransactionRepository,
        profiles: UserProfileRepository,
      ): ListTemporalTransactionsUseCase =>
        new ListTemporalTransactionsUseCase(transactions, profiles),
    },
    {
      inject: [
        LazyTransactionRepository,
        LazyTagRepository,
        LazyTransactionTagRepository,
      ],
      provide: SetOwnedTransactionTagsUseCase,
      useFactory: (
        transactions: TransactionRepository &
          TransactionFinancialLinkRepository,
        tags: TagRepository,
        assignments: TransactionTagRepository,
      ): SetOwnedTransactionTagsUseCase =>
        new SetOwnedTransactionTagsUseCase(
          transactions,
          transactions,
          tags,
          assignments,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTransactionRepository, LazyAccountRepository],
      provide: CreateTransactionUseCase,
      useFactory: (
        transactions: TransactionRepository,
        accounts: AccountRepository,
      ): CreateTransactionUseCase =>
        new CreateTransactionUseCase(
          transactions,
          accounts,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTransactionRepository, LazyAccountRepository],
      provide: UpdateOwnedTransactionUseCase,
      useFactory: (
        transactions: TransactionRepository &
          TransactionFinancialLinkRepository,
        accounts: AccountRepository,
      ): UpdateOwnedTransactionUseCase =>
        new UpdateOwnedTransactionUseCase(
          transactions,
          transactions,
          accounts,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTransactionRepository],
      provide: ChangeOwnedTransactionLifecycleUseCase,
      useFactory: (
        transactions: TransactionRepository &
          TransactionFinancialLinkRepository,
      ): ChangeOwnedTransactionLifecycleUseCase =>
        new ChangeOwnedTransactionLifecycleUseCase(
          transactions,
          transactions,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyTransactionRepository],
      provide: GetOwnedTransactionUseCase,
      useFactory: (
        transactions: TransactionRepository,
      ): GetOwnedTransactionUseCase =>
        new GetOwnedTransactionUseCase(transactions),
    },
    {
      inject: [LazyTransactionRepository, LazyAccountRepository],
      provide: ListOwnedAccountTransactionsUseCase,
      useFactory: (
        transactions: TransactionRepository,
        accounts: AccountRepository,
      ): ListOwnedAccountTransactionsUseCase =>
        new ListOwnedAccountTransactionsUseCase(transactions, accounts),
    },
    {
      inject: [LazyAccountRepository],
      provide: CreateAccountUseCase,
      useFactory: (accounts: AccountRepository): CreateAccountUseCase =>
        new CreateAccountUseCase(
          accounts,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyAccountRepository],
      provide: GetOwnedAccountUseCase,
      useFactory: (accounts: AccountRepository): GetOwnedAccountUseCase =>
        new GetOwnedAccountUseCase(accounts),
    },
    {
      inject: [LazyAccountRepository, LazyTransactionRepository],
      provide: GetOwnedAccountBalanceUseCase,
      useFactory: (
        accounts: AccountRepository,
        transactions: AccountTransactionBalanceRepository,
      ): GetOwnedAccountBalanceUseCase =>
        new GetOwnedAccountBalanceUseCase(accounts, transactions),
    },
    {
      inject: [LazyAccountRepository, GetOwnedAccountBalanceUseCase],
      provide: GetOwnedBalanceSummaryUseCase,
      useFactory: (
        accounts: OwnedBalanceSummaryAccountRepository,
        balances: GetOwnedAccountBalanceUseCase,
      ): GetOwnedBalanceSummaryUseCase =>
        new GetOwnedBalanceSummaryUseCase(accounts, balances),
    },
    {
      inject: [LazyAccountRepository],
      provide: ListOwnedAccountsUseCase,
      useFactory: (accounts: AccountRepository): ListOwnedAccountsUseCase =>
        new ListOwnedAccountsUseCase(accounts),
    },
    {
      inject: [LazyAccountRepository],
      provide: UpdateOwnedAccountDetailsUseCase,
      useFactory: (
        accounts: AccountRepository,
      ): UpdateOwnedAccountDetailsUseCase =>
        new UpdateOwnedAccountDetailsUseCase(
          accounts,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyAccountRepository],
      provide: ChangeOwnedAccountLifecycleUseCase,
      useFactory: (
        accounts: AccountRepository,
      ): ChangeOwnedAccountLifecycleUseCase =>
        new ChangeOwnedAccountLifecycleUseCase(
          accounts,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [LazyUserProfileRepository],
      provide: GetOwnUserProfileUseCase,
      useFactory: (profiles: UserProfileRepository): GetOwnUserProfileUseCase =>
        new GetOwnUserProfileUseCase(profiles),
    },
    {
      inject: [LazyUserProfileRepository],
      provide: UpdateOwnUserProfileUseCase,
      useFactory: (
        profiles: UserProfileRepository,
      ): UpdateOwnUserProfileUseCase =>
        new UpdateOwnUserProfileUseCase(
          profiles,
          new SystemClock(),
          new SystemIdentifierGenerator(),
        ),
    },
    {
      inject: [AuthConfiguration, LazyPrismaClient],
      provide: ResolveAuthenticatedActorUseCase,
      useFactory: (
        configuration: AuthConfiguration,
        prisma: LazyPrismaClient,
      ): ResolveAuthenticatedActorUseCase =>
        new ResolveAuthenticatedActorUseCase(
          new SupabaseIdentityTokenVerifier(
            () => {
              const values = configuration.read();
              return createClient(
                values.supabaseUrl,
                values.supabasePublishableKey,
                {
                  auth: {
                    autoRefreshToken: false,
                    detectSessionInUrl: false,
                    persistSession: false,
                  },
                },
              );
            },
            new PrismaConfirmedIdentityProfileRepository(
              () => prisma.get(),
              () => configuration.readIntentHmacKey(),
            ),
            new SystemClock(),
          ),
        ),
    },
    {
      inject: [AuthConfiguration, LazyPrismaClient, HibpPasswordSafetyChecker],
      provide: RegisterUserUseCase,
      useFactory: (
        configuration: AuthConfiguration,
        prisma: LazyPrismaClient,
        passwords: HibpPasswordSafetyChecker,
      ): RegisterUserUseCase =>
        new RegisterUserUseCase(
          new SupabaseIdentityRegistrationGateway(() => {
            const values = configuration.read();
            return createClient(
              values.supabaseUrl,
              values.supabasePublishableKey,
              {
                auth: {
                  autoRefreshToken: false,
                  detectSessionInUrl: false,
                  persistSession: false,
                },
              },
            );
          }),
          new PrismaConfirmedIdentityProfileRepository(
            () => prisma.get(),
            () => configuration.readIntentHmacKey(),
          ),
          passwords,
        ),
    },
    {
      inject: [AuthConfiguration, LazyPrismaClient],
      provide: ConfirmRegistrationUseCase,
      useFactory: (
        configuration: AuthConfiguration,
        prisma: LazyPrismaClient,
      ): ConfirmRegistrationUseCase =>
        new ConfirmRegistrationUseCase(
          new SupabaseRegistrationConfirmationGateway(() => {
            const values = configuration.read();
            return createClient(
              values.supabaseUrl,
              values.supabasePublishableKey,
              {
                auth: {
                  autoRefreshToken: false,
                  detectSessionInUrl: false,
                  persistSession: false,
                },
              },
            );
          }),
          new PrismaConfirmedIdentityProfileRepository(
            () => prisma.get(),
            () => configuration.readIntentHmacKey(),
          ),
          new SystemClock(),
        ),
    },
    {
      inject: [
        AuthConfiguration,
        LazyPrismaClient,
        ResolveAuthenticatedActorUseCase,
      ],
      provide: AuthenticateUserUseCase,
      useFactory: (
        configuration: AuthConfiguration,
        prisma: LazyPrismaClient,
        resolveActor: ResolveAuthenticatedActorUseCase,
      ): AuthenticateUserUseCase =>
        new AuthenticateUserUseCase(
          new SupabaseIdentityAuthenticationGateway(
            () => {
              const values = configuration.read();
              return createClient(
                values.supabaseUrl,
                values.supabasePublishableKey,
                {
                  auth: {
                    autoRefreshToken: false,
                    detectSessionInUrl: false,
                    persistSession: false,
                  },
                },
              );
            },
            (token) => resolveActor.execute(token),
          ),
          new PrismaLoginAttemptRepository(
            () => prisma.get(),
            () => configuration.readIntentHmacKey(),
          ),
          new SystemClock(),
          new PrismaOriginAttemptRepository(
            () => prisma.get(),
            () => configuration.readIntentHmacKey(),
          ),
        ),
    },
    {
      inject: [AuthConfiguration],
      provide: ResendRegistrationConfirmationUseCase,
      useFactory: (
        configuration: AuthConfiguration,
      ): ResendRegistrationConfirmationUseCase =>
        new ResendRegistrationConfirmationUseCase(
          new SupabaseRegistrationConfirmationResendGateway(() => {
            const values = configuration.read();
            return createClient(
              values.supabaseUrl,
              values.supabasePublishableKey,
              {
                auth: {
                  autoRefreshToken: false,
                  detectSessionInUrl: false,
                  persistSession: false,
                },
              },
            );
          }),
        ),
    },
    {
      inject: [AuthConfiguration, LazyPrismaClient],
      provide: RequestPasswordRecoveryUseCase,
      useFactory: (
        configuration: AuthConfiguration,
        prisma: LazyPrismaClient,
      ): RequestPasswordRecoveryUseCase =>
        new RequestPasswordRecoveryUseCase(
          new SupabasePasswordRecoveryGateway(() => {
            const values = configuration.read();
            return createClient(
              values.supabaseUrl,
              values.supabasePublishableKey,
              {
                auth: {
                  autoRefreshToken: false,
                  detectSessionInUrl: false,
                  persistSession: false,
                },
              },
            );
          }),
          new PrismaRecoveryRequestAttemptRepository(
            () => prisma.get(),
            () => configuration.readIntentHmacKey(),
          ),
          new SystemClock(),
          new PrismaOriginAttemptRepository(
            () => prisma.get(),
            () => configuration.readIntentHmacKey(),
          ),
        ),
    },
    {
      inject: [
        AuthConfiguration,
        OpaqueSessionService,
        LazyPrismaClient,
        HibpPasswordSafetyChecker,
      ],
      provide: CompletePasswordRecoveryUseCase,
      useFactory: (
        configuration: AuthConfiguration,
        sessions: OpaqueSessionService,
        prisma: LazyPrismaClient,
        passwords: HibpPasswordSafetyChecker,
      ): CompletePasswordRecoveryUseCase =>
        new CompletePasswordRecoveryUseCase(
          new SupabasePasswordRecoveryCompletionGateway(() => {
            const values = configuration.read();
            return createClient(
              values.supabaseUrl,
              values.supabasePublishableKey,
              {
                auth: {
                  autoRefreshToken: false,
                  detectSessionInUrl: false,
                  persistSession: false,
                },
              },
            );
          }),
          sessions,
          new PrismaLoginAttemptRepository(
            () => prisma.get(),
            () => configuration.readIntentHmacKey(),
          ),
          passwords,
        ),
    },
  ],
})
export class AppModule {}

/** Goals read accounts, balances and quotes only through their public use cases. */
function goalKit(
  goals: GoalRepository,
  accounts: GetOwnedAccountUseCase,
  balances: GetOwnedAccountBalanceUseCase,
  quotes: ListOwnedManualExchangeQuotesUseCase,
  profiles: UserProfileRepository,
  contributions: GoalContributionRepository,
): Readonly<{
  calendar: GoalCalendar;
  directory: OwnedGoalAccountDirectory;
  reader: GoalProgressReader;
}> {
  const calendar = new GoalCalendar(profiles, new SystemClock());
  const directory = new OwnedGoalAccountDirectory(accounts, balances);
  return {
    calendar,
    directory,
    reader: new GoalProgressReader(
      goals,
      directory,
      quotes,
      calendar,
      contributions,
    ),
  };
}

function budgetKit(
  temporal: ListTemporalTransactionsUseCase,
  profiles: UserProfileRepository,
): Readonly<{ calendar: GoalCalendar; reader: BudgetConsumptionReader }> {
  const calendar = new GoalCalendar(profiles, new SystemClock());
  return {
    calendar,
    reader: new BudgetConsumptionReader(
      new TemporalBudgetEntrySource(temporal),
      calendar,
    ),
  };
}

function recurrenceReferences(
  accounts: AccountRepository,
  categories: CategoryRepository,
  costCenters: CostCenterRepository,
  counterparties: CounterpartyRepository,
): RecurrenceReferenceSources {
  return { accounts, categories, costCenters, counterparties };
}
