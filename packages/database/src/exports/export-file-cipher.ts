import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  randomBytes,
} from 'node:crypto';

import type { ExportFileReference } from '@seshat/application';

import type { ExportKeyRing } from './export-configuration.js';

const ALGORITHM = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export type EncryptedPart = Readonly<{
  position: number;
  final: boolean;
  keyId: string;
  content: Uint8Array<ArrayBuffer>;
}>;

/**
 * AES-256-GCM with a random nonce for each part. The export, holder, file,
 * position and end mark are authenticated, so a part cannot be moved to
 * another file, reordered, or dropped from the end without being noticed.
 */
export class ExportFileCipher {
  public constructor(private readonly keys: ExportKeyRing) {}

  public encrypt(
    file: ExportFileReference,
    position: number,
    final: boolean,
    plain: Uint8Array,
  ): EncryptedPart {
    const [key] = this.keys;
    if (key === undefined) throw new Error('An export file key is required.');
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(
      ALGORITHM,
      createSecretKey(key.secret),
      nonce,
      { authTagLength: TAG_BYTES },
    );
    cipher.setAAD(context(file, position, final));
    const sealed = Buffer.concat([
      nonce,
      cipher.update(plain),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      content: new Uint8Array(sealed),
      final,
      keyId: key.id,
      position,
    };
  }

  /** Null when the key is gone or the part was changed. */
  public decrypt(
    file: ExportFileReference,
    part: Omit<EncryptedPart, 'content'> & Readonly<{ content: Uint8Array }>,
  ): Uint8Array | null {
    const key = this.keys.find(({ id }) => id === part.keyId);
    const sealed = Buffer.from(part.content);
    if (key === undefined || sealed.length <= NONCE_BYTES + TAG_BYTES)
      return null;
    const decipher = createDecipheriv(
      ALGORITHM,
      createSecretKey(key.secret),
      sealed.subarray(0, NONCE_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(context(file, part.position, part.final));
    decipher.setAuthTag(sealed.subarray(-TAG_BYTES));
    try {
      return Buffer.concat([
        decipher.update(sealed.subarray(NONCE_BYTES, -TAG_BYTES)),
        decipher.final(),
      ]);
    } catch {
      return null;
    }
  }
}

function context(
  { exportId, fileId, ownerId }: ExportFileReference,
  position: number,
  final: boolean,
): Buffer {
  return Buffer.from(
    [exportId, ownerId, fileId, String(position), String(final)].join(':'),
    'utf8',
  );
}
