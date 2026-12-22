/**
 * Financial facts of other modules that rest on an entry (RN-042). Tags,
 * category, cost center, counterparty and text are descriptive and are never
 * dependencies.
 */
export const transactionDependencyKinds = [
  'reconciliation',
  'transfer',
  'refund',
  'card-settlement',
  'goal-contribution',
  'investment-event',
  'forecast-realization',
] as const;
export type TransactionDependencyKind =
  (typeof transactionDependencyKinds)[number];

export type TransactionDependency = Readonly<{
  kind: TransactionDependencyKind;
  /** The dependent record: adjustment, transfer, refund link, goal... */
  resourceId: string;
  /** The entry it rests on; null when it rests on the account balance. */
  transactionId: string | null;
  /**
   * The entry the dependent record wrote for itself, which the owner handles
   * to resolve it: of a balance adjustment or a refund; null for the others.
   */
  dependentEntry: Readonly<{
    id: string;
    /** Civil date in the entry's own time zone. */
    occurredOn: string;
  }> | null;
}>;

/** Entries of one account, all of the same owner. */
export type TransactionDependencyScope = Readonly<{
  ownerId: string;
  accountId: string;
  transactionIds: readonly string[];
  /** When the entries started to count in the account balance. */
  recordedSince: Date;
}>;

/**
 * Public contract of a module whose records rest on entries: it answers
 * from its own tables, so the caller never reads them.
 */
export interface TransactionDependencySource {
  listBlocking(
    scope: TransactionDependencyScope,
  ): Promise<readonly TransactionDependency[]>;
}
