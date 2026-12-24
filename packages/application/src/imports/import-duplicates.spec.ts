import {
  Currency,
  decideImportDuplicate,
  type DuplicateTransactionRecord,
  type ImportBatch,
  type RawStatementRow,
} from '@seshat/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryImportBatches } from './import-batch-test-store.js';
import {
  ImportRowNotDuplicateError,
  reviseImportDuplicates,
  withImportDuplicates,
} from './import-duplicates.js';
import type { StagedRowRecord } from './import-ports.js';
import {
  CreateImportBatchUseCase,
  ImportBatchConflictError,
  GetOwnedImportBatchUseCase,
  StatementParserRegistry,
} from './manage-import-batch.js';
import {
  ConfirmImportBatchUseCase,
  DecideImportDuplicateUseCase,
  EditImportStagedRowUseCase,
  ImportConfirmationRefusedError,
  SetImportStagedRowExclusionUseCase,
} from './review-import-batch.js';

const ownerId = 'owner-a';
const otherOwner = 'owner-b';
const accountId = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const brl = Currency.create('BRL', 2);
const entryId = '00000000-0000-4000-8000-00000000e001';

const fileRows: readonly RawStatementRow[] = [
  {
    amount: '-82.35',
    date: '2026-11-30',
    description: 'MERCADO  Sintético',
    externalId: 'FIT-1',
    rowNumber: 1,
  },
  {
    amount: '-12.00',
    date: '2026-11-30',
    description: 'Padaria',
    rowNumber: 2,
  },
  {
    amount: '-12.00',
    date: '2026-11-30',
    description: 'padaria',
    rowNumber: 3,
  },
  { amount: '1000', date: '2026-12-01', description: 'Salário', rowNumber: 4 },
];

function entry(
  values: Partial<DuplicateTransactionRecord> = {},
): DuplicateTransactionRecord {
  return {
    amount: '82.35',
    counterpartyName: null,
    currencyCode: 'BRL',
    description: 'Mercado sintetico',
    externalId: null,
    id: entryId,
    kind: 'expense',
    occurredOn: '2026-11-30',
    updatedAt: '2026-11-30T12:00:00.000Z',
    version: 1,
    ...values,
  };
}

describe('assisted duplicate detection (US-075, RF-078, RN-039, INV-031)', () => {
  let repository: InMemoryImportBatches;
  let now: Date;
  let sequence: number;
  let keys: number;

  const clock = { now: (): Date => now };
  const identifiers = {
    generate: (): string => {
      sequence += 1;
      return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;
    },
  };
  const accounts = {
    isCardAccount: () => Promise.resolve(false),
    activeAccountCurrency: (actor: string): Promise<Currency | null> =>
      Promise.resolve(actor === ownerId ? brl : null),
  };
  const calendar = {
    timeZoneOf: (): Promise<string> => Promise.resolve('America/Sao_Paulo'),
  };
  const key = (): string => {
    keys += 1;
    return `5a7c1e2d-3b4f-4a6e-8d9c-${String(keys).padStart(12, '0')}`;
  };

  async function stage(): Promise<ImportBatch> {
    return new CreateImportBatchUseCase(
      repository,
      accounts,
      { inspect: () => ({ format: 'csv', ok: true }) },
      new StatementParserRegistry([
        { format: 'csv', parse: () => ({ ok: true, rows: fileRows }) },
      ]),
      { sha256Hex: () => 'b'.repeat(64) },
      clock,
      identifiers,
    ).execute({
      accountId,
      actorId: ownerId,
      bytes: new Uint8Array([1]),
      fileName: 'extrato.csv',
      idempotencyKey: key(),
    });
  }

  function rows(batch: ImportBatch): readonly StagedRowRecord[] {
    return repository.rows.get(batch.id) ?? [];
  }

  function row(batch: ImportBatch, rowNumber: number): StagedRowRecord {
    const found = rows(batch).find((item) => item.rowNumber === rowNumber);
    if (found === undefined) throw new Error('Row missing.');
    return found;
  }

  const version = (batch: ImportBatch): number =>
    repository.batches.get(batch.id)?.version ?? 0;

  const decide = (
    batch: ImportBatch,
    rowNumber: number,
    decision: 'keep_existing' | 'import_new' | 'keep_both',
  ): ReturnType<DecideImportDuplicateUseCase['execute']> =>
    new DecideImportDuplicateUseCase(repository, clock).execute({
      actorId: ownerId,
      batchId: batch.id,
      decision,
      rowId: row(batch, rowNumber).id,
      version: version(batch),
    });

  const exclude = (
    batch: ImportBatch,
    rowNumber: number,
    excluded = true,
  ): ReturnType<SetImportStagedRowExclusionUseCase['execute']> =>
    new SetImportStagedRowExclusionUseCase(repository, clock).execute({
      actorId: ownerId,
      batchId: batch.id,
      excluded,
      rowId: row(batch, rowNumber).id,
      version: version(batch),
    });

  const confirm = (
    batch: ImportBatch,
    idempotencyKey: string = key(),
  ): ReturnType<ConfirmImportBatchUseCase['execute']> =>
    new ConfirmImportBatchUseCase(
      repository,
      accounts,
      calendar,
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey,
      version: version(batch),
    });

  beforeEach(() => {
    repository = new InMemoryImportBatches();
    now = new Date('2026-12-08T11:00:00.000Z');
    sequence = 0;
    keys = 0;
    repository.entries.set(`${ownerId}:${accountId}`, [entry()]);
    repository.entries.set(`${otherOwner}:${accountId}`, [
      entry({ externalId: 'FIT-4', id: 'foreign', occurredOn: '2026-12-01' }),
    ]);
  });

  it('flags suspicions at staging against the account entries and the file itself', async () => {
    const batch = await stage();
    expect(row(batch, 1).duplicate).toMatchObject({
      decision: null,
      evidence: {
        candidate: { id: entryId, kind: 'transaction', version: 1 },
        ruleVersion: 1,
        status: 'suspected',
      },
    });
    expect(row(batch, 2).duplicate).toBeNull();
    expect(row(batch, 3).duplicate?.evidence.candidate).toMatchObject({
      kind: 'staged_row',
      rowNumber: 2,
    });
    expect(row(batch, 4).duplicate).toBeNull();
    const details = await new GetOwnedImportBatchUseCase(repository).execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(details.summary.duplicates).toEqual({
      exact: 0,
      keptExisting: 0,
      suspected: 2,
      undecided: 2,
    });
  });

  it('refuses the confirmation while an included suspicion is undecided', async () => {
    const batch = await stage();
    await expect(confirm(batch)).rejects.toMatchObject({
      reason: 'undecided_duplicates',
      rowNumbers: [1, 3],
    });
    expect(repository.confirmed).toHaveLength(0);
  });

  it('records a revisable decision with its author and moves the version', async () => {
    const batch = await stage();
    const before = version(batch);
    const review = await decide(batch, 1, 'keep_existing');
    expect(review.row.duplicate).toMatchObject({
      decidedAt: now,
      decidedBy: ownerId,
      decision: 'keep_existing',
    });
    expect(review.batch.version).toBe(before + 1);
    expect(review.summary.duplicates).toMatchObject({
      keptExisting: 1,
      undecided: 1,
    });
    expect(review.summary.effects[0]?.expense).toBe('24.00');
    const same = await decide(batch, 1, 'keep_existing');
    expect(same.batch.version).toBe(before + 1);
    const revised = await decide(batch, 1, 'keep_both');
    expect(revised.row.duplicate?.decision).toBe('keep_both');
    expect(revised.batch.version).toBe(before + 2);
    await expect(decide(batch, 4, 'keep_both')).rejects.toBeInstanceOf(
      ImportRowNotDuplicateError,
    );
  });

  it('skips keep_existing rows, keeps their staging row and records keep_both rows', async () => {
    const batch = await stage();
    await decide(batch, 1, 'keep_existing');
    await decide(batch, 3, 'keep_both');
    const result = await confirm(batch);
    expect(result).toMatchObject({ importedCount: 3, skippedCount: 1 });
    const [write] = repository.confirmed;
    expect(
      write?.transactions.map(
        ({ transaction }) => transaction.toSnapshot().description,
      ),
    ).toEqual(['Padaria', 'padaria', 'Salário']);
    expect(row(batch, 1).duplicate?.decision).toBe('keep_existing');
  });

  it('treats import_new like keep_both: the new row is recorded, the entry untouched', async () => {
    const batch = await stage();
    await decide(batch, 1, 'import_new');
    await decide(batch, 3, 'keep_existing');
    const result = await confirm(batch);
    expect(result).toMatchObject({ importedCount: 3, skippedCount: 1 });
    expect(repository.entries.get(`${ownerId}:${accountId}`)).toEqual([
      entry(),
    ]);
  });

  it('refuses when every included row keeps the existing entry', async () => {
    const batch = await stage();
    for (const rowNumber of [2, 3, 4]) await exclude(batch, rowNumber);
    await decide(batch, 1, 'keep_existing');
    await expect(confirm(batch)).rejects.toMatchObject({
      reason: 'nothing_to_confirm',
    });
  });

  it('refuses and asks for review when a compared entry changed after the decision', async () => {
    const batch = await stage();
    await decide(batch, 1, 'keep_both');
    await decide(batch, 3, 'keep_both');
    const reviewed = version(batch);
    repository.entries.set(`${ownerId}:${accountId}`, [
      entry({ updatedAt: '2026-12-08T10:30:00.000Z', version: 2 }),
    ]);
    const refusal = await confirm(batch).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ImportConfirmationRefusedError);
    expect(refusal).toMatchObject({
      reason: 'duplicates_changed',
      rowNumbers: [1],
    });
    expect(repository.confirmed).toHaveLength(0);
    expect(repository.batches.get(batch.id)?.status).toBe('preview');
    expect(version(batch)).toBe(reviewed + 1);
    expect(row(batch, 1).duplicate).toMatchObject({
      decision: null,
      evidence: { candidate: { version: 2 } },
    });
    expect(row(batch, 3).duplicate?.decision).toBe('keep_both');
  });

  it('refuses when a new candidate appeared for an unflagged row', async () => {
    const batch = await stage();
    await decide(batch, 1, 'keep_both');
    await decide(batch, 3, 'keep_both');
    repository.entries.set(`${ownerId}:${accountId}`, [
      entry(),
      entry({
        amount: '1000.00',
        description: 'Salario',
        id: '00000000-0000-4000-8000-00000000e002',
        kind: 'income',
        occurredOn: '2026-12-01',
      }),
    ]);
    await expect(confirm(batch)).rejects.toMatchObject({
      reason: 'duplicates_changed',
      rowNumbers: [4],
    });
    expect(row(batch, 4).duplicate?.decision).toBeNull();
  });

  it('revalidates suspicions after an edit and resets a decision whose evidence changed', async () => {
    const batch = await stage();
    await decide(batch, 3, 'keep_both');
    const edit = new EditImportStagedRowUseCase(repository, clock);
    const review = await edit.execute({
      actorId: ownerId,
      amount: '13.00',
      batchId: batch.id,
      counterpartyName: null,
      description: 'Padaria',
      kind: 'expense',
      occurredOn: '2026-11-30',
      rowId: row(batch, 2).id,
      version: version(batch),
    });
    expect(review.row.duplicate).toBeNull();
    expect(row(batch, 3).duplicate).toBeNull();

    const again = await edit.execute({
      actorId: ownerId,
      amount: '12.00',
      batchId: batch.id,
      counterpartyName: null,
      description: 'PADARIA',
      kind: 'expense',
      occurredOn: '2026-11-30',
      rowId: row(batch, 2).id,
      version: version(batch),
    });
    expect(again.row.duplicate).toBeNull();
    expect(row(batch, 3).duplicate).toMatchObject({
      decision: null,
      evidence: { candidate: { description: 'PADARIA', rowNumber: 2 } },
    });
  });

  it('never matches entries of another owner', async () => {
    const batch = await stage();
    expect(row(batch, 4).duplicate).toBeNull();
  });

  it('never lets keep_existing drop both copies when the earlier copy is excluded (M1)', async () => {
    const batch = await stage();
    expect(row(batch, 3).duplicate?.evidence.candidate).toMatchObject({
      rowNumber: 2,
    });
    await decide(batch, 3, 'keep_existing');
    const excluded = await exclude(batch, 2);
    // Row 2 is no longer recordable, so row 3 is no longer its duplicate.
    expect(row(batch, 3).duplicate).toBeNull();
    expect(excluded.summary.duplicates).toMatchObject({ keptExisting: 0 });
    await decide(batch, 1, 'keep_both');
    expect(await confirm(batch)).toMatchObject({
      importedCount: 3,
      skippedCount: 0,
    });
    const [write] = repository.confirmed;
    expect(
      write?.transactions.map(
        ({ transaction }) => transaction.toSnapshot().description,
      ),
    ).toEqual(['MERCADO  Sintético', 'padaria', 'Salário']);
  });

  it('includes a row again and asks for the later copy to be decided again', async () => {
    const batch = await stage();
    await exclude(batch, 2);
    expect(row(batch, 3).duplicate).toBeNull();
    await exclude(batch, 2, false);
    expect(row(batch, 3).duplicate).toMatchObject({
      decision: null,
      evidence: { candidate: { rowNumber: 2 } },
    });
  });

  it('releases the later copy when the earlier copy is kept as existing', () => {
    const base = {
      amount: '12.00',
      description: 'Padaria',
      editedAt: null,
      errors: [],
      excluded: false,
      externalId: null,
      kind: 'expense' as const,
      occurredOn: '2026-11-30',
    };
    let records: StagedRowRecord[] = [
      { ...base, counterpartyName: null, id: 'row-2', rowNumber: 2 },
      { ...base, counterpartyName: 'Other', id: 'row-3', rowNumber: 3 },
    ];
    const bakery = entry({
      amount: '12.00',
      counterpartyName: 'Bakery',
      description: 'padaria',
    });
    records = withImportDuplicates(
      records,
      reviseImportDuplicates(records, [bakery], brl),
    );
    // Row 3 names another counterparty than the entry: it only matches row 2.
    expect(records[0]?.duplicate?.evidence.candidate.kind).toBe('transaction');
    expect(records[1]?.duplicate?.evidence.candidate).toMatchObject({
      kind: 'staged_row',
      rowNumber: 2,
    });
    const decide = (
      record: StagedRowRecord | undefined,
      decision: 'keep_existing' | 'keep_both',
    ): StagedRowRecord => {
      if (record?.duplicate == null) throw new Error('Duplicate missing.');
      return {
        ...record,
        duplicate: decideImportDuplicate(record.duplicate, {
          decidedAt: now,
          decidedBy: ownerId,
          decision,
        }),
      };
    };
    records = [
      decide(records[0], 'keep_existing'),
      decide(records[1], 'keep_both'),
    ];
    const revisions = reviseImportDuplicates(records, [bakery], brl);
    expect(revisions).toEqual([
      { duplicate: null, rowId: 'row-3', rowNumber: 3 },
    ]);
  });

  it('safety net: a keep_existing whose file-row candidate is not recorded goes back to undecided', () => {
    const stored = [
      { rowNumber: 2, excluded: true },
      { rowNumber: 3, excluded: false },
    ];
    const base = {
      amount: '12.00',
      counterpartyName: null,
      description: 'Padaria',
      editedAt: null,
      errors: [],
      externalId: null,
      kind: 'expense' as const,
      occurredOn: '2026-11-30',
    };
    const keep = {
      decidedAt: now,
      decidedBy: ownerId,
      decision: 'keep_existing' as const,
      evidence: {
        candidate: {
          amount: '12.00',
          counterpartyName: null,
          currencyCode: 'BRL',
          description: 'Padaria',
          entryKind: 'expense' as const,
          kind: 'staged_row' as const,
          occurredOn: '2026-11-30',
          rowNumber: 2,
        },
        matchedFields: [],
        ruleVersion: 1,
        status: 'suspected' as const,
      },
      reason: null,
    };
    const records: StagedRowRecord[] = stored.map((item) => ({
      ...base,
      duplicate: item.rowNumber === 3 ? keep : null,
      excluded: item.excluded,
      id: `row-${String(item.rowNumber)}`,
      rowNumber: item.rowNumber,
    }));
    const revisions = reviseImportDuplicates(records, [], brl);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.rowNumber).toBe(3);
    expect(revisions[0]?.duplicate).toBeNull();
  });

  it('still refuses with duplicates_changed when marking the rows for review fails (minor 2)', async () => {
    const batch = await stage();
    await decide(batch, 1, 'keep_both');
    await decide(batch, 3, 'keep_both');
    repository.entries.set(`${ownerId}:${accountId}`, [entry({ version: 3 })]);
    repository.saveDuplicateRevisions = (): Promise<boolean> =>
      Promise.reject(new ImportBatchConflictError());
    await expect(confirm(batch)).rejects.toMatchObject({
      reason: 'duplicates_changed',
    });
  });

  it('reuses the idempotency key after a duplicates_changed refusal and replays the skipped count (minor 3)', async () => {
    const batch = await stage();
    await decide(batch, 1, 'keep_existing');
    await decide(batch, 3, 'keep_both');
    repository.entries.set(`${ownerId}:${accountId}`, [
      entry({ updatedAt: '2026-12-08T10:30:00.000Z', version: 2 }),
    ]);
    const sameKey = key();
    await expect(confirm(batch, sameKey)).rejects.toMatchObject({
      reason: 'duplicates_changed',
    });
    await decide(batch, 1, 'keep_existing');
    const first = await confirm(batch, sameKey);
    expect(first).toMatchObject({ importedCount: 3, skippedCount: 1 });
    const replay = await new ConfirmImportBatchUseCase(
      repository,
      accounts,
      calendar,
      clock,
      identifiers,
    ).execute({
      actorId: ownerId,
      batchId: batch.id,
      idempotencyKey: sameKey,
      version: first.batch.version - 1,
    });
    expect(replay).toMatchObject({ importedCount: 3, skippedCount: 1 });
    expect(repository.confirmed).toHaveLength(1);
  });
});
