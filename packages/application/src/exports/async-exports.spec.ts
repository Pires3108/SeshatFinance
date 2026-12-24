import { crc32, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';

import { beforeEach, describe, expect, it } from 'vitest';

import { JobFactory } from '../jobs/job-factory.js';
import {
  JobAbortedError,
  JobFailedError,
  type JobAbortCause,
} from '../jobs/job-failure.js';
import type { NewJob } from '../jobs/job-queue.js';
import type { IdempotencyRequest } from '../ports/idempotency.js';
import type { ExportRecord, ExportSnapshotReader } from './export-ports.js';
import {
  EXPORT_DEADLINE_MS,
  EXPORT_LIFETIME_MS,
  EXPORT_LINK_LIFETIME_MS,
  EXPORT_SNAPSHOT_LIMIT_MS,
  exportGenerationJob,
  ExportNotFoundError,
  ExportScopeUnavailableError,
  type ClosedExports,
  type ExportAuditEvent,
  type ExportDownloadSigner,
  type ExportFailureCode,
  type ExportFileReference,
  type ExportFileStore,
  type ExportGenerationRepository,
  type ExportMaintenanceRepository,
  type ExportRequestRepository,
  type ExportView,
  type StoredExport,
} from './export-request.js';
import { GenerateExportUseCase } from './generate-export.js';
import {
  DeleteOwnedExportUseCase,
  ExportAuditEvents,
  GetOwnedExportUseCase,
  IssueExportDownloadLinkUseCase,
  ListOwnedExportsUseCase,
  OpenOwnedExportFileUseCase,
  PurgeExportsUseCase,
  RequestExportUseCase,
  type ExportDownload,
  type ExportDownloadLink,
} from './manage-exports.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const start = new Date('2026-12-22T12:00:00.000Z');
const uuid = (value: number): string =>
  `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const selection = { sets: ['tags'], timeZone: 'America/Sao_Paulo' };

class MemoryExports
  implements
    ExportRequestRepository,
    ExportGenerationRepository,
    ExportMaintenanceRepository
{
  public readonly rows = new Map<string, StoredExport>();
  public readonly jobs: NewJob[] = [];
  public readonly progress: number[] = [];
  public readonly events: ExportAuditEvent[] = [];
  public auditFails = false;
  /** Runs right after the publication was stored, before its answer. */
  public afterPublish: () => void = () => undefined;
  public dropFile: (fileId: string) => void = () => undefined;
  private readonly responses = new Map<string, string>();

  public findIdempotentResponse({
    key,
  }: IdempotencyRequest): Promise<string | null> {
    return Promise.resolve(this.responses.get(key) ?? null);
  }

  public createAtomically(
    ...[request, created, job, event, , response]: Parameters<
      ExportRequestRepository['createAtomically']
    >
  ): Promise<string> {
    this.rows.set(created.id, created);
    this.jobs.push(job);
    this.events.push(event);
    this.responses.set(request.key, response);
    return Promise.resolve(response);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<StoredExport | null> {
    const row = this.rows.get(id);
    return Promise.resolve(row?.ownerId === ownerId ? row : null);
  }

  public listForOwner(ownerId: string): Promise<readonly StoredExport[]> {
    return Promise.resolve(
      [...this.rows.values()].filter((row) => row.ownerId === ownerId),
    );
  }

  public recordAccess(event: ExportAuditEvent): Promise<void> {
    if (this.auditFails) return Promise.reject(new Error('synthetic'));
    this.events.push(event);
    return Promise.resolve();
  }

  public deleteForOwner(event: ExportAuditEvent): Promise<boolean> {
    const row = this.rows.get(event.exportId);
    if (row?.ownerId !== event.ownerId) return Promise.resolve(false);
    this.rows.delete(row.id);
    if (row.fileId !== null) this.dropFile(row.fileId);
    this.events.push(event);
    return Promise.resolve(true);
  }

  public begin(
    { exportId, fileId, ownerId }: ExportFileReference,
    startedAt: Date,
  ): ReturnType<ExportGenerationRepository['begin']> {
    const row = this.rows.get(exportId);
    if (
      row?.ownerId !== ownerId ||
      !['queued', 'running'].includes(row.status) ||
      row.deadlineAt <= startedAt
    )
      return Promise.resolve(null);
    const next = { ...row, fileId, status: 'running' as const };
    this.rows.set(exportId, next);
    return Promise.resolve({ export: next, previousFileId: row.fileId });
  }

  public reportProgress(
    file: ExportFileReference,
    progress: Readonly<{ recordsTotal: number; recordsWritten: number }>,
  ): Promise<boolean> {
    this.progress.push(progress.recordsWritten);
    return Promise.resolve(this.update(file, progress));
  }

  public publish(
    file: ExportFileReference,
    result: Parameters<ExportGenerationRepository['publish']>[1],
  ): Promise<boolean> {
    const { completedAt, expiresAt, records, sizeBytes } = result;
    const published = this.update(file, {
      completedAt,
      expiresAt,
      recordsTotal: records,
      recordsWritten: records,
      sizeBytes,
      status: 'done',
    });
    this.afterPublish();
    return Promise.resolve(published);
  }

  public release(
    file: ExportFileReference,
    failureCode: ExportFailureCode | null,
  ): Promise<boolean> {
    return Promise.resolve(
      this.update(file, {
        failureCode,
        fileId: null,
        status: failureCode === null ? 'queued' : 'failed',
      }),
    );
  }

  public closeOverdue(now: Date): Promise<ClosedExports> {
    let expired = 0;
    for (const row of this.rows.values()) {
      if (row.status !== 'done' || (row.expiresAt ?? now) > now) continue;
      this.rows.set(row.id, { ...row, fileId: null, status: 'expired' });
      expired += 1;
    }
    return Promise.resolve({ abandoned: 0, expired, longestDelayMs: 0 });
  }

  public deleteFinished(before: Date): Promise<number> {
    const old = [...this.rows.values()].filter(
      (row) => row.status === 'expired' && row.requestedAt < before,
    );
    old.forEach(({ id }) => this.rows.delete(id));
    return Promise.resolve(old.length);
  }

  private update(
    file: ExportFileReference,
    change: Partial<StoredExport>,
  ): boolean {
    const row = this.rows.get(file.exportId);
    if (row?.status !== 'running' || row.fileId !== file.fileId) return false;
    this.rows.set(row.id, { ...row, ...change });
    return true;
  }
}

class MemoryFiles implements ExportFileStore {
  public readonly files = new Map<string, Buffer>();
  /** Fails after this many chunks, leaving a partial file behind. */
  public failAfter = Number.POSITIVE_INFINITY;

  public constructor(private readonly exports: MemoryExports) {}

  public async save(
    { fileId }: ExportFileReference,
    content: AsyncIterable<Uint8Array>,
  ): Promise<number> {
    const parts: Uint8Array[] = [];
    for await (const chunk of content) {
      parts.push(chunk);
      this.files.set(fileId, gzipSync(Buffer.concat(parts)));
      if (parts.length >= this.failAfter) throw new Error('synthetic failure');
    }
    return Buffer.concat(parts).length;
  }

  public open({
    fileId,
  }: ExportFileReference): Promise<AsyncIterable<Uint8Array> | null> {
    const file = this.files.get(fileId);
    if (file === undefined) return Promise.resolve(null);
    // eslint-disable-next-line @typescript-eslint/require-await -- in memory
    const content = async function* (): AsyncGenerator<Uint8Array> {
      yield gunzipSync(file);
    };
    return Promise.resolve(content());
  }

  public existing(fileIds: readonly string[]): Promise<ReadonlySet<string>> {
    return Promise.resolve(
      new Set(fileIds.filter((fileId) => this.files.has(fileId))),
    );
  }

  public delete(fileId: string): Promise<void> {
    this.files.delete(fileId);
    return Promise.resolve();
  }

  public deleteUnreferenced(): Promise<number> {
    const kept = new Set(
      [...this.exports.rows.values()].map(({ fileId }) => fileId),
    );
    const orphans = [...this.files.keys()].filter((id) => !kept.has(id));
    orphans.forEach((id) => this.files.delete(id));
    return Promise.resolve(orphans.length);
  }
}

/** Reads a ZIP by its central directory, as other programs do. */
function unzip(archive: Buffer): ReadonlyMap<string, string> {
  const end = archive.length - 22;
  expect(archive.readUInt32LE(end)).toBe(0x06054b50);
  const entries = new Map<string, string>();
  let at = archive.readUInt32LE(end + 16);
  for (let left = archive.readUInt16LE(end + 10); left > 0; left -= 1) {
    expect(archive.readUInt32LE(at)).toBe(0x02014b50);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const start = local + 30 + archive.readUInt16LE(local + 26);
    const data = inflateRawSync(
      archive.subarray(start, start + archive.readUInt32LE(at + 20)),
    );
    expect(data.length).toBe(archive.readUInt32LE(at + 24));
    expect(crc32(data)).toBe(archive.readUInt32LE(at + 16));
    entries.set(
      archive.subarray(at + 46, at + 46 + nameLength).toString('utf8'),
      data.toString('utf8'),
    );
    at += 46 + nameLength;
  }
  return entries;
}

/** Not a real signature: the adapter has its own tests. */
const signer: ExportDownloadSigner = {
  sign: ({ exportId, fileId, ownerId }, expiresAt) =>
    [exportId, fileId, ownerId, String(expiresAt.getTime())].join('|'),
  verify: (file, expiresAt, signature) =>
    signer.sign(file, expiresAt) === signature,
};

function tags(count: number): readonly ExportRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    key: uuid(index),
    ownerId: owner,
    values: {
      archived_at: null,
      created_at: start.toISOString(),
      id: uuid(index),
      name: 'Synthetic',
      updated_at: start.toISOString(),
    },
  }));
}

function snapshotOf(records: readonly ExportRecord[]): ExportSnapshotReader {
  return {
    withSnapshot: (_ownerId, work) =>
      work({
        readByKeys: (_set, keys) =>
          Promise.resolve(records.filter(({ key }) => keys.includes(key))),
        readPage: () => Promise.resolve({ next: null, records }),
      }),
  };
}

describe('asynchronous exports (US-085, ADR-062)', () => {
  let now: number;
  let next: number;
  let allowed: boolean;
  let exports: MemoryExports;
  let files: MemoryFiles;
  let records: readonly ExportRecord[];
  const clock = { now: (): Date => new Date(now) };
  const identifiers = { generate: (): string => uuid(1000 + next++) };
  const audit = new ExportAuditEvents(identifiers, {
    currentCorrelationId: () => uuid(99),
  });
  const access = {
    isAvailable: (): Promise<boolean> => Promise.resolve(allowed),
  };

  beforeEach(() => {
    now = start.getTime();
    next = 0;
    allowed = true;
    records = tags(3);
    exports = new MemoryExports();
    files = new MemoryFiles(exports);
    exports.dropFile = (fileId): void => {
      files.files.delete(fileId);
    };
  });

  const request = (
    idempotencyKey = '33333333-3333-4333-8333-333333333333',
    format: 'csv' | 'json' = 'json',
  ): Promise<ExportView> =>
    new RequestExportUseCase(
      exports,
      access,
      new JobFactory(clock, identifiers),
      clock,
      identifiers,
      audit,
    ).execute({ format, idempotencyKey, ownerId: owner, selection });

  const generate = (
    exportId: string,
    input: Partial<
      Readonly<{
        attempt: number;
        expiresAt: Date;
        maxRecords: number;
        ownerId: string;
        runUntil: Date;
        signal: AbortSignal;
      }>
    > = {},
  ): Promise<void> =>
    new GenerateExportUseCase(
      exports,
      access,
      snapshotOf(records),
      files,
      clock,
      identifiers,
      input.maxRecords,
    ).execute({
      exportId,
      attempt: input.attempt ?? 1,
      expiresAt:
        input.expiresAt ?? new Date(start.getTime() + EXPORT_DEADLINE_MS),
      ownerId: input.ownerId ?? owner,
      runUntil: input.runUntil ?? new Date(now + exportGenerationJob.timeoutMs),
      signal: input.signal ?? new AbortController().signal,
    });

  const get = (exportId: string, ownerId = owner): Promise<ExportView> =>
    new GetOwnedExportUseCase(exports, files, clock).execute({
      exportId,
      ownerId,
    });

  const remove = (exportId: string, ownerId = owner): Promise<void> =>
    new DeleteOwnedExportUseCase(exports, clock, audit).execute({
      exportId,
      ownerId,
    });

  const issue = (
    exportId: string,
    ownerId = owner,
  ): Promise<ExportDownloadLink> =>
    new IssueExportDownloadLinkUseCase(
      exports,
      access,
      files,
      signer,
      clock,
      audit,
    ).execute({ exportId, ownerId });

  const openWith = (
    exportId: string,
    link: ExportDownloadLink,
    ownerId = owner,
  ): Promise<ExportDownload> =>
    new OpenOwnedExportFileUseCase(
      exports,
      access,
      files,
      signer,
      clock,
      audit,
    ).execute({ exportId, link, ownerId });

  const download = async (
    exportId: string,
    ownerId = owner,
  ): Promise<Readonly<{ fileName: string; body: Buffer }>> => {
    const file = await openWith(
      exportId,
      await issue(exportId, ownerId),
      ownerId,
    );
    const parts: Uint8Array[] = [];
    for await (const chunk of file.content) parts.push(chunk);
    const body = Buffer.concat(parts);
    expect(body.length).toBe(file.sizeBytes);
    return { body, fileName: file.fileName };
  };

  const last = exportGenerationJob.maxAttempts;

  it('queues the frozen scope and puts only the export id in the job', async () => {
    const view = await request();
    expect(view).toMatchObject({
      failureCode: null,
      recordsTotal: null,
      recordsWritten: 0,
      status: 'queued',
    });
    expect(view.selection).toEqual({
      from: null,
      sets: ['tags'],
      states: ['active', 'archived'],
      timeZone: 'America/Sao_Paulo',
      toExclusive: null,
    });
    expect(exports.jobs).toHaveLength(1);
    expect(exports.jobs[0]).toMatchObject({
      kind: 'export.generate',
      ownerId: owner,
      payload: { exportId: view.id },
    });
    expect(await request()).toEqual(view);
    expect(exports.jobs).toHaveLength(1);
  });

  it('audits the request, the link and the download, and nothing refused', async () => {
    const { id } = await request();
    await request();
    await expect(issue(id)).rejects.toThrow(ExportNotFoundError);
    await generate(id);
    const link = await issue(id);
    await expect(openWith(id, link, other)).rejects.toThrow();
    now += 1_000;
    await openWith(id, link);
    expect(exports.events.map(({ action }) => action)).toEqual([
      'export_requested',
      'export_link_issued',
      'export_downloaded',
    ]);
    // Exactly these fields: no filter, count, link or value.
    expect({ ...exports.events[2], id: null }).toEqual({
      action: 'export_downloaded',
      correlationId: uuid(99),
      exportId: id,
      id: null,
      occurredAt: new Date(now),
      ownerId: owner,
      result: 'succeeded',
    });
  });

  it('hands over no link and no file without its audit event', async () => {
    const { id } = await request();
    await generate(id);
    const link = await issue(id);
    exports.auditFails = true;
    await expect(issue(id)).rejects.toThrow('synthetic');
    await expect(openWith(id, link)).rejects.toThrow('synthetic');
  });

  it('refuses a scope that is not available, storing nothing', async () => {
    allowed = false;
    await expect(request()).rejects.toThrow(ExportScopeUnavailableError);
    expect(exports.rows.size).toBe(0);
  });

  it.each(['json', 'csv'] as const)('publishes a %s file', async (format) => {
    const { id } = await request(undefined, format);
    await generate(id);
    const view = await get(id);
    expect(view).toMatchObject({
      expiresAt: new Date(now + EXPORT_LIFETIME_MS).toISOString(),
      recordsTotal: 3,
      recordsWritten: 3,
      status: 'done',
    });
    const { body, fileName } = await download(id);
    if (format === 'json') {
      expect(fileName).toBe('seshat-exportacao-2026-12-22.json');
      expect(
        (JSON.parse(body.toString('utf8')) as { data: { tags: unknown[] } })
          .data.tags,
      ).toHaveLength(3);
    } else {
      expect(fileName).toBe('seshat-exportacao-2026-12-22.zip');
      expect(body.subarray(0, 4).toString('latin1')).toBe('PK\u0003\u0004');
      const entries = unzip(body);
      expect([...entries.keys()]).toEqual(['manifest.json', 'tags.csv']);
      // A header and three records.
      expect(entries.get('tags.csv')?.trimEnd().split('\r\n')).toHaveLength(4);
    }
  });

  it('names the file by the date in the zone of the export', async () => {
    // Still December 22 in Sao Paulo, already December 23 in UTC.
    now = new Date('2026-12-23T01:00:00.000Z').getTime();
    const { id } = await request();
    await generate(id, { expiresAt: new Date(now + EXPORT_DEADLINE_MS) });
    expect((await download(id)).fileName).toBe(
      'seshat-exportacao-2026-12-22.json',
    );
  });

  it('replaces the partial file of a failed attempt', async () => {
    const { id } = await request();
    files.failAfter = 2;
    await expect(generate(id)).rejects.toMatchObject({
      code: 'generation_failed',
      retryable: true,
    });
    expect((await get(id)).status).toBe('queued');
    expect(files.files.size).toBe(0);
    await expect(download(id)).rejects.toThrow(ExportNotFoundError);

    files.failAfter = Number.POSITIVE_INFINITY;
    await generate(id);
    expect((await get(id)).status).toBe('done');
    expect(files.files.size).toBe(1);
  });

  it('does nothing when the job of a finished export is delivered again', async () => {
    const { id } = await request();
    await generate(id);
    const before = exports.rows.get(id);
    await generate(id);
    expect(exports.rows.get(id)).toBe(before);
    expect(files.files.size).toBe(1);
  });

  it('keeps the published file when the answer of the publication is lost', async () => {
    const { id } = await request();
    exports.afterPublish = (): void => {
      throw new Error('connection lost');
    };
    await expect(generate(id)).rejects.toThrow(JobFailedError);
    expect((await get(id)).status).toBe('done');
    await expect(download(id)).resolves.toBeDefined();
  });

  it('never publishes the file of an attempt that was replaced', async () => {
    const { id } = await request();
    const newest = {
      exportId: id,
      fileId: uuid(77),
      ownerId: owner,
    };
    const save = files.save.bind(files);
    files.save = async (file, content): Promise<number> => {
      const size = await save(file, content);
      await exports.begin(newest, clock.now());
      return size;
    };
    await generate(id);
    expect(exports.rows.get(id)).toMatchObject({
      fileId: newest.fileId,
      status: 'running',
    });
    expect(files.files.size).toBe(0);
  });

  it('deletes an export once, with its file, and only for its holder', async () => {
    const { id } = await request();
    await generate(id);
    const link = await issue(id);
    for (const [exportId, ownerId] of [
      [id, other],
      [uuid(1), owner],
    ] as const)
      await expect(remove(exportId, ownerId)).rejects.toThrow(
        ExportNotFoundError,
      );
    expect((await get(id)).status).toBe('done');

    await remove(id);
    expect(files.files.size).toBe(0);
    await expect(get(id)).rejects.toThrow(ExportNotFoundError);
    await expect(openWith(id, link)).rejects.toThrow(ExportNotFoundError);
    await expect(remove(id)).rejects.toThrow(ExportNotFoundError);
    expect(
      exports.events.filter(({ action }) => action === 'export_deleted'),
    ).toMatchObject([
      { exportId: id, ownerId: owner, occurredAt: new Date(now) },
    ]);
  });

  it('does nothing when the export was deleted before the generation', async () => {
    const { id } = await request();
    await remove(id);
    await generate(id);
    expect(files.files.size).toBe(0);
    expect(exports.rows.size).toBe(0);
  });

  it.each([
    ['while writing', 1_000],
    ['before the publication', 0],
  ])('ends the job and leaves no file when deleted %s', async (_case, wait) => {
    const { id } = await request();
    const save = files.save.bind(files);
    files.save = async (file, content): Promise<number> => {
      await remove(id);
      now += wait;
      return save(file, content);
    };
    // Ends normally, even on the last attempt: there is nothing to retry.
    await generate(id, { attempt: last });
    expect(files.files.size).toBe(0);
    expect(exports.rows.size).toBe(0);
  });

  it.each([
    ['a limit', { maxRecords: 2 }, 'too_many_records'],
    ['a scope of nobody', { revoked: true }, 'access_revoked'],
  ] as const)('fails at once for %s', async (_case, input, failureCode) => {
    const { id } = await request();
    allowed = !('revoked' in input);
    await expect(
      generate(id, 'maxRecords' in input ? input : {}),
    ).rejects.toMatchObject({ code: failureCode, retryable: false });
    allowed = true;
    expect(await get(id)).toMatchObject({ failureCode, status: 'failed' });
  });

  const interrupted = (cause: JobAbortCause): AbortSignal =>
    AbortSignal.abort(new JobAbortedError(cause));

  it('fails for good when no attempt follows', async () => {
    const { id } = await request();
    files.failAfter = 1;
    await expect(generate(id, { attempt: last })).rejects.toThrow(
      JobFailedError,
    );
    expect(await get(id)).toMatchObject({
      failureCode: 'generation_failed',
      status: 'failed',
    });
  });

  it('fails for good when the next attempt would pass the deadline', async () => {
    const { id } = await request();
    files.failAfter = 1;
    // The worker waits 30 s before the second attempt, and buries this job.
    const expiresAt = new Date(now + exportGenerationJob.backoffBaseMs);
    await expect(generate(id, { attempt: 1, expiresAt })).rejects.toThrow(
      JobFailedError,
    );
    expect((await get(id)).status).toBe('failed');
  });

  it.each([
    ['timeout', last - 1, 'queued', null],
    ['timeout', last, 'failed', 'timed_out'],
    ['lease_lost', last - 1, 'queued', null],
    ['lease_lost', last, 'failed', 'generation_failed'],
    ['deadline', 1, 'failed', 'timed_out'],
    ['shutdown', last, 'queued', null],
  ] as const)(
    'after a %s on attempt %i the export is %s',
    async (cause, attempt, status, failureCode) => {
      const { id } = await request();
      await expect(
        generate(id, { attempt, signal: interrupted(cause) }),
      ).rejects.toThrow(JobFailedError);
      expect(await get(id)).toMatchObject({ failureCode, status });
    },
  );

  it('does not start a long read without time to finish it', async () => {
    const { id } = await request();
    await expect(
      generate(id, { runUntil: new Date(now + EXPORT_SNAPSHOT_LIMIT_MS - 1) }),
    ).rejects.toMatchObject({ code: 'timed_out', retryable: false });
    expect(exports.progress).toEqual([]);
    // Final at once: the holder can ask again without waiting.
    expect(await get(id)).toMatchObject({
      failureCode: 'timed_out',
      status: 'failed',
    });
  });

  it('shows an export its worker never finished as failed', async () => {
    const { id } = await request();
    now += EXPORT_DEADLINE_MS;
    expect(await get(id)).toMatchObject({
      failureCode: 'timed_out',
      status: 'failed',
    });
    await generate(id);
    expect(files.files.size).toBe(0);
  });

  it('expires at 24 hours without waiting for the cleanup', async () => {
    const { id } = await request();
    await generate(id);
    now += EXPORT_LIFETIME_MS - 1;
    await expect(download(id)).resolves.toBeDefined();
    now += 1;
    expect((await get(id)).status).toBe('expired');
    await expect(download(id)).rejects.toThrow(ExportNotFoundError);
    expect(files.files.size).toBe(1);

    const purge = new PurgeExportsUseCase(exports, files, clock);
    await expect(purge.execute()).resolves.toMatchObject({
      expired: 1,
      partsDeleted: 1,
    });
    await expect(purge.execute()).resolves.toEqual({
      abandoned: 0,
      expired: 0,
      historyDeleted: 0,
      longestDelayMs: 0,
      partsDeleted: 0,
    });
    expect((await get(id)).status).toBe('expired');
  });

  it('stops a slow download when the file expires', async () => {
    const { id } = await request();
    await generate(id);
    const file = await openWith(id, await issue(id));
    now += EXPORT_LIFETIME_MS;
    await expect(
      (async (): Promise<void> => {
        for await (const chunk of file.content) expect(chunk).toBeUndefined();
      })(),
    ).rejects.toThrow(ExportNotFoundError);
  });

  it('issues links that end in a minute and never outlive the file', async () => {
    const { id } = await request();
    await expect(issue(id)).rejects.toThrow(ExportNotFoundError);
    await generate(id);
    const link = await issue(id);
    expect(link.expiresAt).toEqual(new Date(now + EXPORT_LINK_LIFETIME_MS));
    now += EXPORT_LINK_LIFETIME_MS - 1;
    await expect(openWith(id, link)).resolves.toBeDefined();
    now += 1;
    await expect(openWith(id, link)).rejects.toThrow(ExportNotFoundError);
    // A later expiry does not match the signature.
    await expect(
      openWith(id, { ...link, expiresAt: new Date(now + 1) }),
    ).rejects.toThrow(ExportNotFoundError);

    now = start.getTime() + EXPORT_LIFETIME_MS - 1_000;
    const last = await issue(id);
    expect(last.expiresAt).toEqual(new Date(now + 1_000));
  });

  it('stops a link already issued when the access is revoked', async () => {
    const { id } = await request();
    await generate(id);
    const link = await issue(id);
    await expect(openWith(id, link, other)).rejects.toThrow(
      ExportNotFoundError,
    );
    allowed = false;
    await expect(openWith(id, link)).rejects.toThrow(ExportNotFoundError);
  });

  it('gives the same answer for foreign, unfinished, revoked and lost files', async () => {
    const { id } = await request();
    await expect(download(id)).rejects.toThrow(ExportNotFoundError);
    await generate(id);
    await expect(download(id, other)).rejects.toThrow(ExportNotFoundError);
    await expect(get(id, other)).rejects.toThrow(ExportNotFoundError);
    allowed = false;
    await expect(download(id)).rejects.toThrow(ExportNotFoundError);
    allowed = true;
    files.files.clear();
    await expect(download(id)).rejects.toThrow(ExportNotFoundError);
    const [listed] = await new ListOwnedExportsUseCase(
      exports,
      files,
      clock,
    ).execute({ ownerId: owner });
    expect(listed).toMatchObject({
      failureCode: 'file_unavailable',
      status: 'failed',
    });
  });
});
