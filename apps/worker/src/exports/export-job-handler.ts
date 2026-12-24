import {
  exportGenerationJob,
  type Clock,
  type GenerateExportUseCase,
} from '@seshat/application';

import type { JobHandler } from '../jobs/job-handler-registry.js';

/** Runs the generation of one export; every rule is in the use case. */
export function exportJobHandler(
  generate: Pick<GenerateExportUseCase, 'execute'>,
  clock: Clock,
): JobHandler<typeof exportGenerationJob.fields> {
  return async ({ attempt, expiresAt, ownerId, payload, signal }) => {
    // Only a job of a holder exists; without one there is nothing to export.
    if (ownerId === null) return;
    const timeoutAt = clock.now().getTime() + exportGenerationJob.timeoutMs;
    await generate.execute({
      exportId: payload.exportId,
      lastAttempt: attempt >= exportGenerationJob.maxAttempts,
      ownerId,
      runUntil: new Date(
        Math.min(timeoutAt, expiresAt?.getTime() ?? Number.POSITIVE_INFINITY),
      ),
      signal,
    });
  };
}
