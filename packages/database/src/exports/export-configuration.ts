import { Buffer } from 'node:buffer';

/**
 * Keys of the temporary files; the first one encrypts new files. Without
 * keys nothing can be saved or read, but files can still be deleted.
 */
export type ExportKeyRing = readonly ExportKey[];
export type ExportKey = Readonly<{ id: string; secret: Uint8Array }>;

/**
 * `invalid` means the feature was turned on without usable keys: it stays
 * closed, because a file is never stored in clear text (ADR-062).
 */
export type ExportConfiguration =
  | Readonly<{ status: 'disabled' }>
  | Readonly<{ status: 'invalid' }>
  | Readonly<{ status: 'enabled'; keys: ExportKeyRing }>;

const KEY_BYTES = 32;
const KEY = /^([a-z0-9-]{1,32}):([A-Za-z0-9_-]{43})$/u;

/**
 * Exports are off unless EXPORTS_ENABLED is exactly `true`, because RN-076 to
 * RN-079 are not confirmed. EXPORT_FILE_KEYS holds `id:key` pairs separated
 * by commas; each key is 32 random bytes in base64url.
 */
export function readExportConfiguration(
  environment: Readonly<Record<string, string | undefined>>,
): ExportConfiguration {
  if (environment.EXPORTS_ENABLED !== 'true') return { status: 'disabled' };
  const keys: ExportKey[] = [];
  for (const entry of (environment.EXPORT_FILE_KEYS ?? '').split(',')) {
    const [, id, encoded] = KEY.exec(entry.trim()) ?? [];
    if (id === undefined || encoded === undefined) return { status: 'invalid' };
    const secret = Buffer.from(encoded, 'base64url');
    if (secret.length !== KEY_BYTES || keys.some((key) => key.id === id))
      return { status: 'invalid' };
    keys.push({ id, secret });
  }
  return { keys, status: 'enabled' };
}
