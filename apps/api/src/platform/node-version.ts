/** `Worker.getHeapStatistics`, the memory limit of a PDF read (ADR-056). */
const MINIMUM = [22, 16] as const;

/**
 * Without this check an older Node starts and only fails when the first PDF
 * arrives, with the memory limit missing.
 */
export function assertSupportedNodeVersion(
  version: string = process.versions.node,
): void {
  const [major = 0, minor = 0] = version
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  if (major > MINIMUM[0] || (major === MINIMUM[0] && minor >= MINIMUM[1])) {
    return;
  }
  throw new Error(
    `The API needs Node.js ${MINIMUM.join('.')} or newer; this is ${version}. Use the version in .nvmrc.`,
  );
}
