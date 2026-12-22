import { describe, expect, it } from 'vitest';

import { maskFileName } from './import-export-readers.js';

describe('exported import file name', () => {
  it.each([
    ['extrato.csv', 'extrato.csv'],
    ['extrato 2026.csv', 'extrato 2026.csv'],
    ['extrato-2026-10-05.csv', 'extrato-2026-10-05.csv'],
    ['extrato 05.10.2026.csv', 'extrato 05.10.2026.csv'],
    ['conta 0012345.ofx', 'conta ***.ofx'],
    ['conta 12345-6.ofx', 'conta ***.ofx'],
    ['fatura 1234 5678 9012 3456.csv', 'fatura ***.csv'],
    ['1234 - 5678 - 9012 - 3456.csv', '***.csv'],
    ['1234__5678.csv', '***.csv'],
    ['1234+5678.csv', '***.csv'],
    ['extrato 2026 a 2027.csv', 'extrato 2026 a 2027.csv'],
    // A number next to a date cannot be told apart, so both are hidden.
    ['extrato_12345-6_2026-10-05.csv', 'extrato_***.csv'],
    ['conta-9999-99-99.csv', 'conta-***.csv'],
  ])('writes %j as %j', (name, masked) => {
    expect(maskFileName(name)).toBe(masked);
  });
});
