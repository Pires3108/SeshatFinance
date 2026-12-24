import { Worker } from 'node:worker_threads';

/**
 * The memory limit of a PDF read (ADR-056) needs `getHeapStatistics`. The
 * method is what is checked, not the version: 22.16 has it and 23 does not.
 * Without this check the API would start and only fail on the first PDF.
 */
export function assertSupportedNodeVersion(
  worker: object = Worker.prototype,
  version: string = process.versions.node,
): void {
  if (
    'getHeapStatistics' in worker &&
    typeof worker.getHeapStatistics === 'function'
  ) {
    return;
  }
  throw new Error(
    `The API needs a Node.js with Worker.getHeapStatistics (22.16 or a newer 22.x); this is ${version}. Use the version in .nvmrc.`,
  );
}
