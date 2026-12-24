import {
  Currency,
  ImportBatch,
  stageImportRow,
  type RawStatementRow,
} from '@seshat/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import { IdempotencyConflictError } from '../ports/idempotency.js';
import { InMemoryImportBatches } from './import-batch-test-store.js';
import type {
  ImportAccountDirectory,
  StagedRowRecord,
} from './import-ports.js';
import {
  GetOwnedImportBatchUseCase,
  ImportBatchConflictError,
  ImportBatchNotFoundError,
} from './manage-import-batch.js';
import {
  ConfirmImportBatchUseCase,
  EditImportStagedRowUseCase,
  ImportBatchNotStagedError,
  ImportConfirmationRefusedError,
  ImportStagedRowNotFoundError,
  SetImportStagedRowExclusionUseCase,
  type ImportRowConfirmationCheck,
} from './review-import-batch.js';

const ownerId = 'owner-a';
const otherId = 'owner-b';
const accountId = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const batchId = 'batch-1';
const key = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const otherKey = '1f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const brl = Currency.create('BRL', 2);
const stagedAt = new Date('2026-12-08T10:00:00.000Z');

const raw: readonly RawStatementRow[] = [
  {
    amount: '-10.50',
    date: '2026-11-30',
    description: 'Mercado',
    externalId: 'fit-1',
    rowNumber: 1,
  },
  { amount: '2500', date: '2026-02-30', description: 'Salário', rowNumber: 2 },
  { amount: '100', date: '2026-12-01', description: 'Reembolso', rowNumber: 3 },
];

describe('import preview review and confirmation (US-074)', () => {
  let repository: InMemoryImportBatches;
  let now: Date;
  let sequence: number;
  let account: Currency | null;

  const clock = { now: (): Date => now };
  const identifiers = {
    generate: (): string => {
      sequence += 1;
      return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
    },
  };
  const accounts: ImportAccountDirectory = {
    isCardAccount: () => Promise.resolve(false),
    activeAccountCurrency: (actor, id) =>
      Promise.resolve(actor === ownerId && id === accountId ? account : null),
  };
  const calendar = {
    timeZoneOf: (): Promise<string> => Promise.resolve('America/Sao_Paulo'),
  };
  const edit = (): EditImportStagedRowUseCase =>
    new EditImportStagedRowUseCase(repository, clock);
  const exclusion = (): SetImportStagedRowExclusionUseCase =>
    new SetImportStagedRowExclusionUseCase(repository, clock);
  const confirm = (
    checks?: readonly ImportRowConfirmationCheck[],
  ): ConfirmImportBatchUseCase =>
    new ConfirmImportBatchUseCase(
      repository,
      accounts,
      calendar,
      clock,
      identifiers,
      checks,
    );
  const version = (): number => repository.batches.get(batchId)?.version ?? 0;
  const rowId = (rowNumber: number): string => `row-${String(rowNumber)}`;
  const fixDate = {
    amount: '2500.00',
    counterpartyName: null,
    description: 'Salário',
    kind: 'income',
    occurredOn: '2026-02-28',
  };

  beforeEach(() => {
    repository = new InMemoryImportBatches();
    now = new Date('2026-12-08T11:00:00.000Z');
    sequence = 0;
    account = brl;
    const batch = ImportBatch.receive({
      accountId,
      contentSha256: 'a'.repeat(64),
      currency: brl,
      fileName: 'extrato.csv',
      format: 'csv',
      id: batchId,
      ownerId,
      receivedAt: stagedAt,
    });
    batch.startValidation(stagedAt);
    batch.presentPreview({ invalid: 1, rows: 3, valid: 2 }, stagedAt);
    repository.batches.set(batchId, batch);
    repository.rows.set(
      batchId,
      raw.map((row): StagedRowRecord => ({
        ...stageImportRow(row, brl),
        editedAt: null,
        excluded: false,
        id: rowId(row.rowNumber),
      })),
    );
  });

  it('summarizes valid, invalid and excluded rows with the predicted effect', async () => {
    const details = await new GetOwnedImportBatchUseCase(repository).execute({
      actorId: ownerId,
      batchId,
    });
    expect(details.summary).toEqual({
      effects: [
        {
          accountId,
          currency: { code: 'BRL', minorUnitScale: 2 },
          expense: '10.50',
          income: '100.00',
          net: '89.50',
        },
      ],
      duplicates: { exact: 0, keptExisting: 0, suspected: 0, undecided: 0 },
      excluded: 0,
      invalid: 1,
      rows: 3,
      valid: 2,
    });
  });

  it('edits a row, revalidates it and moves the staging version', async () => {
    const before = version();
    const review = await edit().execute({
      ...fixDate,
      actorId: ownerId,
      batchId,
      rowId: rowId(2),
      version: before,
    });
    expect(review.row).toMatchObject({
      amount: '2500.00',
      editedAt: now,
      errors: [],
      kind: 'income',
      occurredOn: '2026-02-28',
    });
    expect(review.batch.version).toBe(before + 1);
    expect(review.batch.toSnapshot().totals).toEqual({
      invalid: 0,
      rows: 3,
      valid: 3,
    });
    expect(review.summary).toMatchObject({
      effects: [{ expense: '10.50', income: '2600.00', net: '2589.50' }],
      invalid: 0,
      valid: 3,
    });

    const broken = await edit().execute({
      ...fixDate,
      actorId: ownerId,
      amount: '-1',
      batchId,
      rowId: rowId(1),
      version: before + 1,
    });
    expect(broken.row.errors).toEqual([
      { action: 'fix_format', code: 'invalid_amount', field: 'amount' },
    ]);
    expect(broken.batch.toSnapshot().totals).toEqual({
      invalid: 1,
      rows: 3,
      valid: 2,
    });
  });

  it('refuses a stale version, other owners, unknown rows and closed batches', async () => {
    const target = { ...fixDate, actorId: ownerId, batchId, rowId: rowId(2) };
    await expect(
      edit().execute({ ...target, version: version() + 1 }),
    ).rejects.toBeInstanceOf(ImportBatchConflictError);
    await expect(
      edit().execute({ ...target, actorId: otherId, version: version() }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    await expect(
      edit().execute({ ...target, rowId: 'row-9', version: version() }),
    ).rejects.toBeInstanceOf(ImportStagedRowNotFoundError);
    const batch = repository.batches.get(batchId);
    batch?.discard(now);
    await expect(
      edit().execute({ ...target, version: version() }),
    ).rejects.toBeInstanceOf(ImportBatchNotStagedError);
  });

  it('reports a conflict when another request saves first', async () => {
    const stale = version();
    const original = repository.saveReviewedRow.bind(repository);
    repository.saveReviewedRow = async (batch, expected, row) => {
      const current = repository.batches.get(batchId);
      current?.reviseStaging(current.toSnapshot().totals, now);
      return original(batch, expected, row);
    };
    await expect(
      edit().execute({
        ...fixDate,
        actorId: ownerId,
        batchId,
        rowId: rowId(2),
        version: stale,
      }),
    ).rejects.toBeInstanceOf(ImportBatchConflictError);
  });

  it('excludes and includes rows, writing nothing when unchanged', async () => {
    const before = version();
    const excluded = await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: true,
      rowId: rowId(2),
      version: before,
    });
    expect(excluded.row.excluded).toBe(true);
    expect(excluded.summary).toMatchObject({
      excluded: 1,
      invalid: 0,
      valid: 2,
    });
    const again = await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: true,
      rowId: rowId(2),
      version: before + 1,
    });
    expect(again.batch.version).toBe(before + 1);
    const included = await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: false,
      rowId: rowId(2),
      version: before + 1,
    });
    expect(included.summary).toMatchObject({ excluded: 0, invalid: 1 });
    expect(version()).toBe(before + 2);
  });

  it('refuses to confirm while an included row is invalid', async () => {
    await expect(
      confirm().execute({
        actorId: ownerId,
        batchId,
        idempotencyKey: key,
        version: version(),
      }),
    ).rejects.toMatchObject({ reason: 'invalid_rows', rowNumbers: [2] });
    expect(repository.confirmCalls).toBe(0);
    expect(repository.batches.get(batchId)?.status).toBe('preview');
  });

  it('confirms the included valid rows once and replays a retry', async () => {
    await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: true,
      rowId: rowId(2),
      version: version(),
    });
    const reviewed = version();
    const command = {
      actorId: ownerId,
      batchId,
      idempotencyKey: key,
      version: reviewed,
    };
    const result = await confirm().execute(command);
    expect(result.importedCount).toBe(2);
    expect(result.batch.toSnapshot()).toMatchObject({
      confirmedAt: now,
      status: 'confirmed',
      version: reviewed + 1,
    });
    const [write] = repository.confirmed;
    expect(write?.expectedVersion).toBe(reviewed);
    expect(
      write?.transactions.map(({ externalId, transaction }) => ({
        externalId,
        ...transaction.toSnapshot(),
      })),
    ).toMatchObject([
      {
        accountId,
        amount: { amount: '10.50' },
        description: 'Mercado',
        externalId: 'fit-1',
        kind: 'expense',
        occurredAt: new Date('2026-11-30T03:00:00.000Z'),
        ownerId,
      },
      {
        amount: { amount: '100.00' },
        externalId: null,
        kind: 'income',
        occurredAt: new Date('2026-12-01T03:00:00.000Z'),
      },
    ]);
    expect(
      write?.auditEvents.map(({ action, resourceType }) => [
        action,
        resourceType,
      ]),
    ).toEqual([
      ['created', 'transaction'],
      ['created', 'transaction'],
      ['updated', 'import-batch'],
    ]);

    now = new Date('2026-12-08T12:00:00.000Z');
    const replay = await confirm().execute(command);
    expect(replay.importedCount).toBe(2);
    expect(replay.batch.toSnapshot().confirmedAt).toEqual(
      result.batch.toSnapshot().confirmedAt,
    );
    expect(repository.confirmed).toHaveLength(1);

    await expect(
      confirm().execute({ ...command, idempotencyKey: otherKey }),
    ).rejects.toBeInstanceOf(ImportBatchNotStagedError);
    await expect(
      confirm().execute({ ...command, version: reviewed + 1 }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(repository.confirmed).toHaveLength(1);
  });

  it('replays a same-key retry that reads the batch just after it was confirmed', async () => {
    await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: true,
      rowId: rowId(2),
      version: version(),
    });
    const command = {
      actorId: ownerId,
      batchId,
      idempotencyKey: key,
      version: version(),
    };
    const original = await confirm().execute(command);
    // The retry's first lookup ran before the original request committed.
    const lookup = repository.findIdempotentResponse.bind(repository);
    let calls = 0;
    repository.findIdempotentResponse = (request) => {
      calls += 1;
      return calls === 1 ? Promise.resolve(null) : lookup(request);
    };
    const retried = await confirm().execute(command);
    expect(calls).toBe(2);
    expect(retried.importedCount).toBe(original.importedCount);
    expect(retried.batch.toSnapshot()).toEqual(original.batch.toSnapshot());
    expect(repository.confirmed).toHaveLength(1);
  });

  it('refuses a stale version, other owners and an unavailable account', async () => {
    await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: true,
      rowId: rowId(2),
      version: version(),
    });
    const command = {
      actorId: ownerId,
      batchId,
      idempotencyKey: key,
      version: version(),
    };
    await expect(
      confirm().execute({ ...command, version: command.version - 1 }),
    ).rejects.toBeInstanceOf(ImportBatchConflictError);
    await expect(
      confirm().execute({ ...command, actorId: otherId }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    account = Currency.create('USD', 2);
    await expect(confirm().execute(command)).rejects.toMatchObject({
      reason: 'account_unavailable',
    });
    account = null;
    await expect(confirm().execute(command)).rejects.toBeInstanceOf(
      ImportConfirmationRefusedError,
    );
    expect(repository.confirmCalls).toBe(0);
  });

  it('refuses a batch with nothing to confirm', async () => {
    for (const rowNumber of [1, 2, 3]) {
      await exclusion().execute({
        actorId: ownerId,
        batchId,
        excluded: true,
        rowId: rowId(rowNumber),
        version: version(),
      });
    }
    await expect(
      confirm().execute({
        actorId: ownerId,
        batchId,
        idempotencyKey: key,
        version: version(),
      }),
    ).rejects.toMatchObject({ reason: 'nothing_to_confirm' });
  });

  it('keeps the batch in preview when the write fails', async () => {
    await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: true,
      rowId: rowId(2),
      version: version(),
    });
    repository.failConfirmation = true;
    await expect(
      confirm().execute({
        actorId: ownerId,
        batchId,
        idempotencyKey: key,
        version: version(),
      }),
    ).rejects.toThrow('Synthetic confirmation failure.');
    expect(repository.batches.get(batchId)?.status).toBe('preview');
    expect(repository.confirmed).toHaveLength(0);
  });

  it('accepts extra checks such as undecided duplicates (US-075)', async () => {
    await exclusion().execute({
      actorId: ownerId,
      batchId,
      excluded: true,
      rowId: rowId(2),
      version: version(),
    });
    const undecided: ImportRowConfirmationCheck = (row) =>
      row.rowNumber === 3 ? 'undecided_duplicate' : null;
    await expect(
      confirm([undecided]).execute({
        actorId: ownerId,
        batchId,
        idempotencyKey: key,
        version: version(),
      }),
    ).rejects.toMatchObject({
      reason: 'undecided_duplicates',
      rowNumbers: [3],
    });
  });
});
