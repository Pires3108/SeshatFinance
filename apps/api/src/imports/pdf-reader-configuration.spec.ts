import { describe, expect, it } from 'vitest';

import { pdfConcurrentReads } from './pdf-reader-configuration.js';

describe('pdfConcurrentReads', () => {
  it('keeps the default of the reader when nothing is set', () => {
    expect(pdfConcurrentReads('')).toBeUndefined();
  });

  it('reads the configured number', () => {
    expect(pdfConcurrentReads('3')).toBe(3);
  });

  it.each(['0', '17', '-1', '2.5', 'two'])('refuses %s', (value) => {
    expect(() => pdfConcurrentReads(value)).toThrow(
      'IMPORT_PDF_MAX_CONCURRENT_READS',
    );
  });
});
