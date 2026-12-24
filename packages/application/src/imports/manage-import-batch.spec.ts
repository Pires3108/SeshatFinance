import { Currency, type RawStatementRow } from '@seshat/domain';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { IdempotencyConflictError } from '../ports/idempotency.js';
import { InMemoryImportBatches } from './import-batch-test-store.js';
import { StatementReaderBusyError } from './import-ports.js';
import type {
  ImportAccountDirectory,
  ImportFileInspection,
  StatementParseResult,
} from './import-ports.js';
import {
  CreateImportBatchUseCase,
  DiscardOwnedImportBatchUseCase,
  GetOwnedImportBatchUseCase,
  ImportAccountUnavailableError,
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  ImportFileRejectedError,
  ImportFileTooLargeError,
  ImportFormatUnavailableError,
  ImportRowLimitExceededError,
  ListOwnedImportBatchesUseCase,
  OwnedImportAccountDirectory,
  PurgeAbandonedImportStagingUseCase,
  StatementParserRegistry,
} from './manage-import-batch.js';

const ownerId = 'owner-a';
const otherId = 'owner-b';
const accountId = '7c2c7a54-73fe-49a3-b0ea-19034bf22baf';
const key = '0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a10';
const brl = Currency.create('BRL', 2);
const bytes = new TextEncoder().encode('data,descricao,valor\n');

const rows = (count: number): RawStatementRow[] =>
  Array.from({ length: count }, (_, index) => ({
    amount: index === 1 ? 'abc' : '-10.5',
    date: '2026-11-30',
    description: `Synthetic row ${String(index + 1)}`,
    rowNumber: index + 1,
  }));

describe('import batch use cases (US-071)', () => {
  let now: Date;
  let repository: InMemoryImportBatches;
  let inspection: ImportFileInspection;
  let parsed: StatementParseResult;
  let parseCalls: number;
  let sequence: number;

  const create = (
    accounts: ImportAccountDirectory = new OwnedImportAccountDirectory({
      execute: (id: string, actor: string) =>
        Promise.resolve(
          id === accountId && actor === ownerId
            ? ({
                initialBalance: { currency: brl },
                lifecycle: 'active',
              } as never)
            : null,
        ),
    }),
    registry = new StatementParserRegistry([
      {
        format: 'csv',
        parse: () => {
          parseCalls += 1;
          return parsed;
        },
      },
    ]),
  ): CreateImportBatchUseCase =>
    new CreateImportBatchUseCase(
      repository,
      accounts,
      { inspect: () => inspection },
      registry,
      { sha256Hex: () => 'b'.repeat(64) },
      { now: () => now },
      {
        generate: (): string => {
          sequence += 1;
          return `id-${String(sequence)}`;
        },
      },
    );
  const command = {
    accountId,
    actorId: ownerId,
    bytes,
    fileName: 'C:\\pasta\\extrato.csv',
    idempotencyKey: key,
  };

  beforeEach(() => {
    now = new Date('2026-12-08T10:00:00.000Z');
    repository = new InMemoryImportBatches();
    inspection = { format: 'csv', ok: true };
    parsed = { ok: true, rows: rows(3) };
    parseCalls = 0;
    sequence = 0;
  });

  it('stages validated rows in preview without the original file', async () => {
    const batch = await create().execute(command);
    expect(batch.toSnapshot()).toMatchObject({
      accountId,
      contentSha256: 'b'.repeat(64),
      fileName: 'extrato.csv',
      format: 'csv',
      ownerId,
      status: 'preview',
      totals: { invalid: 1, rows: 3, valid: 2 },
    });
    const staged = repository.rows.get(batch.id) ?? [];
    expect(staged).toHaveLength(3);
    expect(staged[0]).toMatchObject({
      amount: '10.50',
      kind: 'expense',
      occurredOn: '2026-11-30',
    });
    expect(staged[1]?.errors).toEqual([
      { action: 'fix_format', code: 'invalid_amount', field: 'amount' },
    ]);
  });

  it('replays the same key without parsing or staging twice', async () => {
    const first = await create().execute(command);
    const second = await create().execute(command);
    expect(second.id).toBe(first.id);
    expect(repository.stageCalls).toBe(1);
    expect(parseCalls).toBe(1);
    expect(repository.batches.size).toBe(1);
  });

  it('rejects a reused key with another file', async () => {
    await create().execute(command);
    const other = new CreateImportBatchUseCase(
      repository,
      {
        isCardAccount: () => Promise.resolve(false),
        activeAccountCurrency: () => Promise.resolve(brl),
      },
      { inspect: () => inspection },
      new StatementParserRegistry([{ format: 'csv', parse: () => parsed }]),
      { sha256Hex: () => 'c'.repeat(64) },
      { now: () => now },
      { generate: () => 'other-id' },
    );
    await expect(other.execute(command)).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
  });

  it('records a failed batch for unreadable content', async () => {
    parsed = { ok: false, reason: 'unrecognized_layout' };
    const batch = await create().execute(command);
    expect(batch.toSnapshot()).toMatchObject({
      failureCode: 'unrecognized_layout',
      status: 'failed',
    });
    expect(repository.rows.get(batch.id)).toEqual([]);
  });

  it('stages a PDF read outside the request thread, with its pages (US-077)', async () => {
    inspection = { format: 'pdf', ok: true };
    const document = {
      notices: [{ page: 2, reason: 'no_rows' }],
      pageCount: 2,
    } as const;
    const registry = new StatementParserRegistry([
      {
        format: 'pdf',
        parse: () => Promise.resolve({ document, ok: true, rows: rows(1) }),
      },
    ]);
    const batch = await create(undefined, registry).execute(command);
    expect(batch.toSnapshot()).toMatchObject({ document, status: 'preview' });
    // The replay answers with the same pages.
    const replayed = await create(undefined, registry).execute(command);
    expect(replayed.toSnapshot()).toEqual(batch.toSnapshot());
  });

  it.each([
    'password_protected',
    'no_extractable_text',
    'resource_limit_exceeded',
  ] as const)('records a PDF refused as %s without rows', async (reason) => {
    inspection = { format: 'pdf', ok: true };
    const batch = await create(
      undefined,
      new StatementParserRegistry([
        { format: 'pdf', parse: () => Promise.resolve({ ok: false, reason }) },
      ]),
    ).execute(command);
    expect(batch.toSnapshot()).toMatchObject({
      document: null,
      failureCode: reason,
      status: 'failed',
      totals: { rows: 0 },
    });
  });

  it('records nothing when the reader is busy, so the upload can be repeated', async () => {
    inspection = { format: 'pdf', ok: true };
    const busy = new StatementParserRegistry([
      {
        format: 'pdf',
        parse: () => Promise.reject(new StatementReaderBusyError()),
      },
    ]);
    await expect(
      create(undefined, busy).execute(command),
    ).rejects.toBeInstanceOf(StatementReaderBusyError);
    const free = new StatementParserRegistry([
      { format: 'pdf', parse: () => ({ ok: true, rows: rows(1) }) },
    ]);
    expect((await create(undefined, free).execute(command)).status).toBe(
      'preview',
    );
  });

  it('gives each holder one PDF reading or waiting, and frees it after (ADR-056)', async () => {
    inspection = { format: 'pdf', ok: true };
    const started: (() => void)[] = [];
    const useCase = create(
      {
        isCardAccount: () => Promise.resolve(false),
        activeAccountCurrency: () => Promise.resolve(brl),
      },
      new StatementParserRegistry([
        {
          format: 'pdf',
          parse: () =>
            new Promise<StatementParseResult>((resolve, reject) => {
              const last = started.length === 2;
              started.push(() => {
                if (last) reject(new Error('synthetic'));
                else resolve({ ok: true, rows: rows(1) });
              });
            }),
        },
      ]),
    );
    const send = (actorId: string, suffix: string): Promise<unknown> =>
      useCase.execute({
        ...command,
        actorId,
        idempotencyKey: key.slice(0, -1) + suffix,
      });
    const first = send(ownerId, '1');
    await vi.waitFor(() => {
      expect(started).toHaveLength(1);
    });
    await expect(send(ownerId, '2')).rejects.toBeInstanceOf(
      StatementReaderBusyError,
    );
    // Someone else is not held back by it.
    const theirs = send(otherId, '3');
    await vi.waitFor(() => {
      expect(started).toHaveLength(2);
    });
    started.forEach((finish) => {
      finish();
    });
    await Promise.all([first, theirs]);
    // Free again after a success, and after a failure.
    const failing = send(ownerId, '2');
    await vi.waitFor(() => {
      expect(started).toHaveLength(3);
    });
    started[2]?.();
    await expect(failing).rejects.toThrow('synthetic');
    const last = send(ownerId, '2');
    await vi.waitFor(() => {
      expect(started).toHaveLength(4);
    });
    started[3]?.();
    await last;
  });

  const invoice = {
    balanceCheck: { result: 'unavailable', rows: [] },
    confidence: 'medium',
    evidence: ['column_titles', 'value_format'],
    status: 'applied',
    template: 'nubank-card',
    version: 1,
  } as const;
  const accountOf = (typeKey: string): OwnedImportAccountDirectory =>
    new OwnedImportAccountDirectory({
      execute: () =>
        Promise.resolve({
          initialBalance: { currency: brl },
          lifecycle: 'active',
          type: { key: typeKey },
        } as never),
    });

  it('stages a card invoice only in a card account (US-079, INV-014)', async () => {
    parsed = { bankTemplate: invoice, ok: true, rows: rows(1) };
    const refused = await create(accountOf('checking-account')).execute(
      command,
    );
    expect(refused.toSnapshot()).toMatchObject({
      bankTemplate: invoice,
      failureCode: 'card_account_required',
      status: 'failed',
      totals: { rows: 0 },
    });
    expect(repository.rows.get(refused.id)).toEqual([]);

    repository = new InMemoryImportBatches();
    const useCase = create(accountOf('credit-card'));
    const staged = await useCase.execute(command);
    expect(staged.toSnapshot()).toMatchObject({
      bankTemplate: invoice,
      status: 'preview',
    });
    // The replay answers with the same template.
    expect((await useCase.execute(command)).toSnapshot()).toEqual(
      staged.toSnapshot(),
    );
  });

  it.each([
    ['ofx', 'refused', 'failed'],
    ['ofx', 'layout_changed', 'failed'],
    ['csv', 'refused', 'preview'],
    ['csv', 'layout_changed', 'preview'],
  ] as const)(
    'leaves an %s invoice %s by its template %s in a checking account (RN-083)',
    async (format, status, expected) => {
      inspection = { format, ok: true };
      const registry = new StatementParserRegistry([
        {
          format,
          parse: () => ({
            bankTemplate: { ...invoice, status },
            ok: true,
            rows: rows(1),
          }),
        },
      ]);
      const batch = await create(
        accountOf('checking-account'),
        registry,
      ).execute(command);
      expect(batch.toSnapshot()).toMatchObject({
        failureCode: expected === 'failed' ? 'card_account_required' : null,
        status: expected,
      });
      const card = await create(accountOf('credit-card'), registry).execute({
        ...command,
        idempotencyKey: key.slice(0, -1) + '9',
      });
      expect(card.status).toBe('preview');
    },
  );

  it('passes on the refusal of the template, as another request (US-079)', async () => {
    const choices: unknown[] = [];
    const registry = new StatementParserRegistry([
      {
        format: 'csv',
        parse: ({ bankTemplate }) => {
          choices.push(bankTemplate);
          return { ok: true, rows: rows(1) };
        },
      },
    ]);
    const useCase = create(undefined, registry);
    await useCase.execute(command);
    await expect(
      useCase.execute({ ...command, bankTemplate: 'none' }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    await useCase.execute({
      ...command,
      bankTemplate: 'none',
      idempotencyKey: key.slice(0, -1) + '9',
    });
    expect(choices).toEqual([undefined, 'none']);
  });

  it('fails a batch with no data rows', async () => {
    parsed = { ok: true, rows: [] };
    expect((await create().execute(command)).toSnapshot()).toMatchObject({
      failureCode: 'no_rows',
      status: 'failed',
    });
  });

  it('rejects files over the limits without recording a batch', async () => {
    await expect(
      create().execute({
        ...command,
        bytes: new Uint8Array(5 * 1024 * 1024 + 1),
      }),
    ).rejects.toBeInstanceOf(ImportFileTooLargeError);
    parsed = { ok: false, reason: 'too_many_rows' };
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportRowLimitExceededError,
    );
    parsed = { ok: true, rows: rows(10_001) };
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportRowLimitExceededError,
    );
    expect(repository.batches.size).toBe(0);
  });

  it('rejects a file whose real type does not match', async () => {
    inspection = { ok: false, reason: 'signature_mismatch' };
    await expect(create().execute(command)).rejects.toMatchObject({
      reason: 'signature_mismatch',
    });
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportFileRejectedError,
    );
    expect(repository.batches.size).toBe(0);
  });

  it('rejects a format without a parser yet', async () => {
    inspection = { format: 'ofx', ok: true };
    await expect(create().execute(command)).rejects.toBeInstanceOf(
      ImportFormatUnavailableError,
    );
  });

  it('requires an active account owned by the holder', async () => {
    await expect(
      create().execute({ ...command, actorId: otherId }),
    ).rejects.toBeInstanceOf(ImportAccountUnavailableError);
    const archived = new OwnedImportAccountDirectory({
      execute: () =>
        Promise.resolve({
          initialBalance: { currency: brl },
          lifecycle: 'archived',
        } as never),
    });
    await expect(create(archived).execute(command)).rejects.toBeInstanceOf(
      ImportAccountUnavailableError,
    );
    expect(repository.batches.size).toBe(0);
  });

  it('reads owned batches with paginated rows and hides other owners', async () => {
    const batch = await create().execute(command);
    const details = await new GetOwnedImportBatchUseCase(repository).execute({
      actorId: ownerId,
      batchId: batch.id,
      limit: 2,
      offset: 1,
    });
    expect(details.rows.totalCount).toBe(3);
    expect(details.rows.rows.map((row) => row.rowNumber)).toEqual([2, 3]);
    await expect(
      new GetOwnedImportBatchUseCase(repository).execute({
        actorId: otherId,
        batchId: batch.id,
      }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    const list = await new ListOwnedImportBatchesUseCase(repository).execute({
      actorId: otherId,
      limit: 1000,
    });
    expect(list).toMatchObject({ limit: 200, totalCount: 0 });
  });

  it('discards an owned batch and deletes its staged rows', async () => {
    const batch = await create().execute(command);
    const discard = new DiscardOwnedImportBatchUseCase(repository, {
      now: () => now,
    });
    await expect(
      discard.execute({ actorId: otherId, batchId: batch.id }),
    ).rejects.toBeInstanceOf(ImportBatchNotFoundError);
    const discarded = await discard.execute({
      actorId: ownerId,
      batchId: batch.id,
    });
    expect(discarded.status).toBe('discarded');
    expect(repository.rows.has(batch.id)).toBe(false);
  });

  it('reports a concurrent change on discard', async () => {
    const batch = await create().execute(command);
    vi.spyOn(repository, 'saveDiscarded').mockResolvedValue(false);
    const discard = new DiscardOwnedImportBatchUseCase(repository, {
      now: () => now,
    });
    await expect(
      discard.execute({ actorId: ownerId, batchId: batch.id }),
    ).rejects.toBeInstanceOf(ImportBatchConflictError);
  });

  it('purges unconfirmed staging older than seven days', async () => {
    const batch = await create().execute(command);
    const purge = new PurgeAbandonedImportStagingUseCase(repository, {
      now: () => now,
    });
    now = new Date('2026-12-14T10:00:00.000Z');
    expect(await purge.execute()).toEqual({ pages: 1, purged: 0, skipped: 0 });
    now = new Date('2026-12-15T10:00:01.000Z');
    expect(await purge.execute()).toEqual({ pages: 1, purged: 1, skipped: 0 });
    expect(repository.rows.has(batch.id)).toBe(false);
    expect(repository.batches.get(batch.id)?.status).toBe('discarded');
  });

  async function staleBatches(count: number): Promise<void> {
    for (let index = 0; index < count; index += 1) {
      await create().execute({
        ...command,
        idempotencyKey: `0f1d8b5e-8a3c-4d1e-9c4b-2b0b6b3f9a${String(index).padStart(2, '0')}`,
      });
    }
    now = new Date('2026-12-20T00:00:00.000Z');
  }

  it('keeps purging while pages are full', async () => {
    await staleBatches(5);
    const purge = new PurgeAbandonedImportStagingUseCase(
      repository,
      { now: () => now },
      { pageSize: 2 },
    );
    expect(await purge.execute()).toEqual({ pages: 3, purged: 5, skipped: 0 });
    expect(repository.rows.size).toBe(0);
  });

  it('stops at the per-run page cap and resumes on the next run', async () => {
    await staleBatches(5);
    const purge = new PurgeAbandonedImportStagingUseCase(
      repository,
      { now: () => now },
      { maxPages: 2, pageSize: 2 },
    );
    expect(await purge.execute()).toEqual({ pages: 2, purged: 4, skipped: 0 });
    expect(await purge.execute()).toEqual({ pages: 1, purged: 1, skipped: 0 });
  });

  it('stops when a full page makes no progress', async () => {
    await staleBatches(2);
    const purge = new PurgeAbandonedImportStagingUseCase(
      {
        findStale: (cutoff, limit) => repository.findStale(cutoff, limit),
        saveDiscarded: () => Promise.resolve(false),
      },
      { now: () => now },
      { pageSize: 2 },
    );
    expect(await purge.execute()).toEqual({ pages: 1, purged: 0, skipped: 2 });
  });
});
