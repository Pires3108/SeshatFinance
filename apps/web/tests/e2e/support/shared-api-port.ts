import type { ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

/**
 * The web dev server proxies to one API port (3101). Journeys that start
 * their own API there must not overlap across Playwright workers, or one
 * journey reaches another's database and session. An atomic directory acts
 * as a cross-process lock; a lock older than 15 minutes is treated as stale.
 */
const lockPath = join(tmpdir(), 'seshat-web-e2e-api-3101.lock');
const STALE_MS = 15 * 60_000;
const WAIT_MS = 9 * 60_000;
/** Well below Playwright's 30 s hook limit, so teardown always finishes. */
const GRACEFUL_STOP_MS = 5_000;

export async function acquireSharedApiPort(): Promise<() => Promise<void>> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      await mkdir(lockPath);
      // Last resort: a worker that exits without its teardown (for example
      // after a hook timeout) must not keep every other journey waiting.
      const releaseOnExit = (): void => {
        rmSync(lockPath, { force: true, recursive: true });
      };
      process.once('exit', releaseOnExit);
      return async (): Promise<void> => {
        process.off('exit', releaseOnExit);
        await rm(lockPath, { force: true, recursive: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const age = await stat(lockPath)
      .then((info) => Date.now() - info.mtimeMs)
      .catch(() => 0);
    if (age > STALE_MS) await rm(lockPath, { force: true, recursive: true });
    if (Date.now() > deadline) {
      throw new Error('The shared e2e API port stayed busy.');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Stops the API and waits for the process to exit, freeing the port. The
 * graceful shutdown can wait on a keep-alive socket for longer than the hook
 * limit, so a process that is still alive after the grace period is killed.
 */
async function stopApi(api: ChildProcess | undefined): Promise<void> {
  if (api?.exitCode !== null || api.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => {
      console.warn(
        `[e2e] API still running ${String(GRACEFUL_STOP_MS)} ms after SIGTERM; killing it.`,
      );
      api.kill('SIGKILL');
    }, GRACEFUL_STOP_MS);
    api.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    api.kill();
  });
}

/**
 * Journey teardown. The port is handed over as soon as the API is gone, even
 * when stopping it fails, and never waits for the database container.
 */
export async function stopSharedApi(
  api: ChildProcess | undefined,
  container: StartedPostgreSqlContainer | undefined,
  releaseApiPort: (() => Promise<void>) | undefined,
): Promise<void> {
  try {
    await stopApi(api);
  } finally {
    await releaseApiPort?.();
  }
  await container?.stop();
}
