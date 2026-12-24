import type {
  ExportCriteria,
  ExportPage,
  ExportRecord,
  ExportRecordState,
  ExportSetName,
  ExportSnapshotReader,
  ExportSource,
} from '@seshat/application';

import { accountExportReaders } from '../accounts/account-export-readers.js';
import { adjustmentExportReaders } from '../adjustments/adjustment-export-readers.js';
import { budgetExportReaders } from '../budgets/budget-export-readers.js';
import { cardExportReaders } from '../cards/card-export-readers.js';
import { classificationExportReaders } from '../classifications/classification-export-readers.js';
import { counterpartyExportReaders } from '../counterparties/counterparty-export-readers.js';
import { forecastExportReaders } from '../forecasts/forecast-export-readers.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { goalExportReaders } from '../goals/goal-export-readers.js';
import { importExportReaders } from '../imports/import-export-readers.js';
import { investmentExportReaders } from '../investments/investment-export-readers.js';
import { loanExportReaders } from '../loans/loan-export-readers.js';
import { exchangeQuoteExportReaders } from '../money/exchange-quote-export-readers.js';
import { notificationExportReaders } from '../notifications/notification-export-readers.js';
import type { PrismaReadClient } from '../prisma/prisma-read-client.js';
import { refundExportReaders } from '../refunds/refund-export-readers.js';
import { reserveExportReaders } from '../reserves/reserve-export-readers.js';
import { transactionExportReaders } from '../transactions/transaction-export-readers.js';
import { transferExportReaders } from '../transfers/transfer-export-readers.js';
import { userExportReaders } from '../users/user-export-readers.js';
import type { ExportCandidate, ExportSetReader } from './export-query.js';

/** Every set of the contract, read by the module that owns its tables. */
export const exportSetReaders: Readonly<
  Record<ExportSetName, ExportSetReader>
> = {
  ...accountExportReaders,
  ...adjustmentExportReaders,
  ...budgetExportReaders,
  ...cardExportReaders,
  ...classificationExportReaders,
  ...counterpartyExportReaders,
  ...exchangeQuoteExportReaders,
  ...forecastExportReaders,
  ...goalExportReaders,
  ...importExportReaders,
  ...investmentExportReaders,
  ...loanExportReaders,
  ...notificationExportReaders,
  ...refundExportReaders,
  ...reserveExportReaders,
  ...transactionExportReaders,
  ...transferExportReaders,
  ...userExportReaders,
};

export type ExportSnapshotLimits = Readonly<{
  /** Wait for a connection. */
  maxWaitMs: number;
  /** Whole life of the snapshot, including writing the document. */
  timeoutMs: number;
}>;

const DEFAULT_LIMITS: ExportSnapshotLimits = {
  maxWaitMs: 15_000,
  timeoutMs: 600_000,
};

/**
 * One REPEATABLE READ, READ ONLY transaction per export (ADR-060), so every
 * page sees the same committed data and nothing can be written.
 */
export class PrismaExportSnapshotReader implements ExportSnapshotReader {
  public constructor(
    private readonly client: PrismaClient,
    private readonly limits: ExportSnapshotLimits = DEFAULT_LIMITS,
  ) {}

  public withSnapshot<Result>(
    ownerId: string,
    work: (source: ExportSource) => Promise<Result>,
  ): Promise<Result> {
    return this.client.$transaction(
      async (client) => {
        await client.$executeRaw`SET TRANSACTION READ ONLY`;
        return work(new PrismaExportSource(client, ownerId));
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        maxWait: this.limits.maxWaitMs,
        timeout: this.limits.timeoutMs,
      },
    );
  }
}

/** Reads with the given client; on its own it is not a snapshot. */
export class PrismaExportSource implements ExportSource {
  public constructor(
    private readonly client: PrismaReadClient,
    private readonly ownerId: string,
  ) {}

  public async readPage(
    set: ExportSetName,
    criteria: ExportCriteria,
    after: string | null,
    limit: number,
  ): Promise<ExportPage> {
    const rows = await exportSetReaders[set](this.client, {
      after,
      criteria,
      keys: null,
      limit,
      ownerId: this.ownerId,
      states: criteria.states,
    });
    return {
      next: rows.length < limit ? null : (rows.at(-1)?.key ?? null),
      records: rows.filter((row) => row.matches !== false).map(recordOf),
    };
  }

  public async readByKeys(
    set: ExportSetName,
    keys: readonly string[],
    states: readonly ExportRecordState[],
  ): Promise<readonly ExportRecord[]> {
    if (keys.length === 0) return [];
    const rows = await exportSetReaders[set](this.client, {
      after: null,
      criteria: null,
      keys,
      limit: keys.length,
      ownerId: this.ownerId,
      states,
    });
    return rows.map(recordOf);
  }
}

function recordOf({ key, ownerId, values }: ExportCandidate): ExportRecord {
  return { key, ownerId, values };
}
