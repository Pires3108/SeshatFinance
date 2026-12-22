import { describe, expect, it } from 'vitest';

import { maskDocument } from './counterparty-export-readers.js';

describe('exported counterparty document (RN-056)', () => {
  it.each([
    [null, null],
    ['', '***'],
    ['1234567', '***'],
    ['12.34-56', '***'],
    ['123.456.789-09', '***09'],
    ['12.345.678/0001-9X', '***9X'],
  ])('masks %j as %j', (document, masked) => {
    expect(maskDocument(document)).toBe(masked);
  });
});
