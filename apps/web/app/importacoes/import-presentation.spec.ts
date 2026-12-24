import { describe, expect, it } from 'vitest';

import {
  fileProblem,
  formatCivilDate,
  formatImportAmount,
  kindLabel,
} from './import-presentation';

describe('import amount display', () => {
  it('formats decimal strings in pt-BR without float rounding', () => {
    expect(formatImportAmount('1234.5', 'BRL', 2)).toBe('1.234,50 BRL');
    expect(formatImportAmount('0.1', 'BRL', 2)).toBe('0,10 BRL');
    expect(formatImportAmount('9007199254740993.07', 'BRL', 2)).toBe(
      '9.007.199.254.740.993,07 BRL',
    );
    expect(formatImportAmount('15', 'JPY', 0)).toBe('15 JPY');
    expect(formatImportAmount('12.345', 'KWD', 3)).toBe('12,345 KWD');
  });

  it('shows a dash for an absent, malformed or over-scaled amount', () => {
    expect(formatImportAmount(null, 'BRL', 2)).toBe('—');
    expect(formatImportAmount('1e3', 'BRL', 2)).toBe('—');
    expect(formatImportAmount('1,5', 'BRL', 2)).toBe('—');
    expect(formatImportAmount('1.234', 'BRL', 2)).toBe('—');
  });
});

describe('row display', () => {
  it('formats civil dates and kinds', () => {
    expect(formatCivilDate('2026-10-05')).toBe('05/10/2026');
    expect(formatCivilDate(null)).toBe('—');
    expect(kindLabel('income')).toBe('Receita');
    expect(kindLabel('expense')).toBe('Despesa');
    expect(kindLabel(null)).toBe('—');
  });
});

describe('file check before sending', () => {
  it('accepts the five formats up to 5 MiB', () => {
    expect(fileProblem({ name: 'Extrato.CSV', size: 10 })).toBeNull();
    expect(fileProblem({ name: 'a.xlsx', size: 5 * 1024 * 1024 })).toBeNull();
    expect(fileProblem({ name: 'Extrato.PDF', size: 10 })).toBeNull();
  });

  it('refuses other extensions, empty and oversized files', () => {
    expect(fileProblem({ name: 'a.docx', size: 10 })).toBe(
      'Escolha um arquivo .ofx, .csv, .json, .xlsx ou .pdf.',
    );
    expect(fileProblem({ name: 'a.csv', size: 0 })).toBe(
      'O arquivo está vazio.',
    );
    expect(fileProblem({ name: 'a.ofx', size: 5 * 1024 * 1024 + 1 })).toBe(
      'O arquivo excede o limite de 5 MB. Divida-o em arquivos menores.',
    );
  });
});
