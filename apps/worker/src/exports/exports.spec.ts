import { randomBytes } from 'node:crypto';

import {
  exportGenerationJob,
  type ExportPurgeReport,
  type GenerateExportCommand,
} from '@seshat/application';
import type { createPrismaClient } from '@seshat/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExportCleanup, type ExportCleanupEvent } from './export-cleanup.js';
import { exportJobHandler } from './export-job-handler.js';
import { startExports } from './start-exports.js';

const now = new Date('2026-12-22T12:00:00.000Z');
const clock = { now: (): Date => now };
const nothing: ExportPurgeReport = {
  abandoned: 0,
  expired: 0,
  historyDeleted: 0,
  longestDelayMs: 0,
  partsDeleted: 0,
};

beforeEach((): void => {
  vi.useFakeTimers();
});
afterEach((): void => {
  vi.useRealTimers();
});

describe('export job handler', () => {
  it('passes the attempt, its deadline and the time left', async () => {
    const commands: GenerateExportCommand[] = [];
    const handle = exportJobHandler(
      {
        execute: (command): Promise<void> => {
          commands.push(command);
          return Promise.resolve();
        },
      },
      clock,
    );
    const execution = {
      jobId: 'job',
      ownerId: 'owner',
      payload: { exportId: 'export' },
      signal: new AbortController().signal,
    };
    const soon = new Date(now.getTime() + 60_000);
    await handle({ ...execution, attempt: 1, expiresAt: null });
    await handle({ ...execution, attempt: 3, expiresAt: soon });
    expect(commands).toMatchObject([
      {
        attempt: 1,
        expiresAt: null,
        runUntil: new Date(now.getTime() + exportGenerationJob.timeoutMs),
      },
      { attempt: 3, expiresAt: soon, runUntil: soon },
    ]);
  });
});

describe('export cleanup', () => {
  it('runs at the start and on its timer, never twice at once', async () => {
    const events: ExportCleanupEvent[] = [];
    let release: (() => void) | undefined;
    const execute = vi
      .fn<() => Promise<ExportPurgeReport>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = (): void => {
              resolve({ ...nothing, expired: 2, partsDeleted: 9 });
            };
          }),
      )
      .mockRejectedValueOnce(new Error('private query detail'))
      .mockResolvedValue(nothing);
    const cleanup = new ExportCleanup(
      { execute },
      (event): void => {
        events.push(event);
      },
      1_000,
    );
    cleanup.start();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(execute).toHaveBeenCalledTimes(1);
    release?.();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(events).toEqual([
      { action: 'export_cleanup', ...nothing, expired: 2, partsDeleted: 9 },
      { action: 'export_cleanup_failed' },
    ]);
    cleanup.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(execute).toHaveBeenCalledTimes(3);
  });
});

describe('export worker', () => {
  /** Counts what reaches the database: queue claims and cleanup. */
  async function run(
    environment: Readonly<Record<string, string>>,
  ): Promise<Readonly<{ claims: number; cleanups: number; log: object[] }>> {
    const log: object[] = [];
    let claims = 0;
    let cleanups = 0;
    const raw = (parts: TemplateStringsArray): Promise<never[]> => {
      const text = parts.join('');
      if (text.includes('background_jobs')) claims += 1;
      else cleanups += 1;
      return Promise.resolve([]);
    };
    const prisma = {
      $executeRaw: (): Promise<number> => Promise.resolve(0),
      $queryRaw: raw,
      exportRequest: {
        deleteMany: (): Promise<unknown> => Promise.resolve({ count: 0 }),
      },
    } as unknown as ReturnType<typeof createPrismaClient>;
    const exports = startExports({
      clock,
      environment,
      identifiers: { generate: (): string => 'id' },
      log: (entry): void => {
        log.push(entry);
      },
      onUnresponsive: (): void => undefined,
      prisma,
      queueClient: prisma,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const stopped = exports.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(stopped).resolves.toBe(true);
    return { claims, cleanups, log };
  }

  it('claims no export while the feature is off, and still cleans up', async () => {
    const off = await run({});
    expect(off).toEqual({ claims: 0, cleanups: 1, log: [] });
    await expect(run({ EXPORTS_ENABLED: 'true' })).resolves.toEqual({
      claims: 0,
      cleanups: 1,
      log: [{ action: 'export_configuration_invalid' }],
    });
  });

  it('claims exports when it is on with a key', async () => {
    const on = await run({
      EXPORT_FILE_KEYS: `k1:${randomBytes(32).toString('base64url')}`,
      EXPORTS_ENABLED: 'true',
    });
    expect(on.claims).toBeGreaterThan(0);
  });
});
