import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  readExportConfiguration,
  type ExportKey,
} from './export-configuration.js';
import { ExportFileCipher } from './export-file-cipher.js';

const file = {
  exportId: '00000000-0000-4000-8000-000000000001',
  fileId: '00000000-0000-4000-8000-000000000002',
  ownerId: '00000000-0000-4000-8000-000000000003',
};
const key = (id: string): ExportKey => ({ id, secret: randomBytes(32) });
const encoded = (): string => randomBytes(32).toString('base64url');

describe('export file cipher (ADR-062)', () => {
  const current = key('k2');
  const cipher = new ExportFileCipher([current]);
  const part = cipher.encrypt(file, 0, false, Buffer.from('synthetic'));

  it('reads back what it wrote, also after a rotation', () => {
    expect(Buffer.from(part.content).includes('synthetic')).toBe(false);
    const rotated = new ExportFileCipher([key('k3'), current]);
    expect(rotated.decrypt(file, part)).toEqual(Buffer.from('synthetic'));
  });

  it('refuses a part that was moved, cut, changed or lost its key', () => {
    const changed = Uint8Array.from(part.content);
    changed[20] = (changed[20] ?? 0) ^ 1;
    const other = '00000000-0000-4000-8000-000000000009';
    expect(cipher.decrypt({ ...file, ownerId: other }, part)).toBeNull();
    expect(cipher.decrypt({ ...file, exportId: other }, part)).toBeNull();
    expect(cipher.decrypt({ ...file, fileId: other }, part)).toBeNull();
    expect(cipher.decrypt(file, { ...part, position: 1 })).toBeNull();
    expect(cipher.decrypt(file, { ...part, final: true })).toBeNull();
    expect(cipher.decrypt(file, { ...part, content: changed })).toBeNull();
    expect(new ExportFileCipher([key('k3')]).decrypt(file, part)).toBeNull();
  });

  it('never stores clear text without a key', () => {
    expect(() =>
      new ExportFileCipher([]).encrypt(file, 0, true, Buffer.from('x')),
    ).toThrow();
  });
});

describe('export configuration (ADR-062)', () => {
  it('is off unless it is turned on explicitly', () => {
    const keys = { EXPORT_FILE_KEYS: `k1:${encoded()}` };
    expect(readExportConfiguration(keys).status).toBe('disabled');
    for (const value of ['', 'false', '1', 'TRUE', 'yes'])
      expect(
        readExportConfiguration({ ...keys, EXPORTS_ENABLED: value }).status,
      ).toBe('disabled');
  });

  it('refuses missing, short and repeated keys', () => {
    for (const EXPORT_FILE_KEYS of [
      undefined,
      '',
      'k1',
      `k1:${randomBytes(16).toString('base64url')}`,
      `k1:${encoded()},`,
      `k1:${encoded()},k1:${encoded()}`,
    ])
      expect(
        readExportConfiguration({ EXPORT_FILE_KEYS, EXPORTS_ENABLED: 'true' }),
      ).toEqual({ status: 'invalid' });
  });

  it('keeps the order of the keys: the first one encrypts', () => {
    const configuration = readExportConfiguration({
      EXPORT_FILE_KEYS: `k2:${encoded()}, k1:${encoded()}`,
      EXPORTS_ENABLED: 'true',
    });
    expect(
      configuration.status === 'enabled' &&
        configuration.keys.map(({ id }) => id),
    ).toEqual(['k2', 'k1']);
  });
});
