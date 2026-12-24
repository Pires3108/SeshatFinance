import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

import type {
  ExportDownloadSigner,
  ExportFileReference,
} from '@seshat/application';

import type { ExportKeyRing } from './export-configuration.js';

/**
 * HMAC-SHA256 of the export, holder, file and expiry, with a key derived from
 * the file keys: a signature never exposes the key that encrypts the files.
 */
export class HmacExportDownloadSigner implements ExportDownloadSigner {
  private readonly secrets: readonly Buffer[];

  public constructor(keys: ExportKeyRing) {
    this.secrets = keys.map(({ secret }) =>
      Buffer.from(hkdfSync('sha256', secret, '', 'seshat:export-link:v1', 32)),
    );
  }

  public sign(file: ExportFileReference, expiresAt: Date): string {
    const [secret] = this.secrets;
    if (secret === undefined)
      throw new Error('An export file key is required.');
    return digest(secret, file, expiresAt).toString('base64url');
  }

  public verify(
    file: ExportFileReference,
    expiresAt: Date,
    signature: string,
  ): boolean {
    const received = Buffer.from(signature, 'base64url');
    return this.secrets.some((secret) => {
      const expected = digest(secret, file, expiresAt);
      return (
        received.length === expected.length &&
        timingSafeEqual(received, expected)
      );
    });
  }
}

function digest(
  secret: Buffer,
  { exportId, fileId, ownerId }: ExportFileReference,
  expiresAt: Date,
): Buffer {
  return createHmac('sha256', secret)
    .update([exportId, ownerId, fileId, String(expiresAt.getTime())].join(':'))
    .digest();
}
