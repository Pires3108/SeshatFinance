import { createHash } from 'node:crypto';

import type { ContentDigest } from '@seshat/application';

export class Sha256ContentDigest implements ContentDigest {
  public sha256Hex(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
  }
}
