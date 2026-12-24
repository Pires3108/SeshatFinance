import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { HmacExportDownloadSigner } from './export-download-signer.js';

const file = {
  exportId: '00000000-0000-4000-8000-000000000001',
  fileId: '00000000-0000-4000-8000-000000000002',
  ownerId: '00000000-0000-4000-8000-000000000003',
};
const other = '00000000-0000-4000-8000-000000000009';
const expiresAt = new Date('2026-12-22T12:01:00.000Z');

describe('export download signer (ADR-062)', () => {
  const key = { id: 'k1', secret: randomBytes(32) };
  const signer = new HmacExportDownloadSigner([key]);
  const signature = signer.sign(file, expiresAt);

  it('accepts only the exact file, holder and expiry it signed', () => {
    expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(signer.verify(file, expiresAt, signature)).toBe(true);
    for (const change of [
      { exportId: other },
      { fileId: other },
      { ownerId: other },
    ])
      expect(signer.verify({ ...file, ...change }, expiresAt, signature)).toBe(
        false,
      );
    const later = new Date(expiresAt.getTime() + 1);
    expect(signer.verify(file, later, signature)).toBe(false);
    for (const forged of ['', 'x', randomBytes(32).toString('base64url')])
      expect(signer.verify(file, expiresAt, forged)).toBe(false);
  });

  it('follows the rotation of the keys and never signs without one', () => {
    const next = { id: 'k2', secret: randomBytes(32) };
    expect(
      new HmacExportDownloadSigner([next, key]).verify(
        file,
        expiresAt,
        signature,
      ),
    ).toBe(true);
    expect(
      new HmacExportDownloadSigner([next]).verify(file, expiresAt, signature),
    ).toBe(false);
    const empty = new HmacExportDownloadSigner([]);
    expect(empty.verify(file, expiresAt, signature)).toBe(false);
    expect(() => empty.sign(file, expiresAt)).toThrow();
  });
});
