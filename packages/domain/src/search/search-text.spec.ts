import { describe, expect, it } from 'vitest';

import {
  SEARCH_FOLD_FROM,
  SEARCH_FOLD_TO,
  foldSearchText,
  normalizeSearchTermSpacing,
} from './search-text.js';

describe('foldSearchText', () => {
  it('folds case and diacritics', () => {
    expect(foldSearchText('Ação')).toBe('acao');
    expect(foldSearchText('ÇÉÃÕÜ ñ Ø İ')).toBe('ceaou n ø i');
    expect(foldSearchText('ΆΛΦΑ Жук')).toBe('αλφα жук');
  });

  it('normalizes decomposed input before folding', () => {
    expect(foldSearchText('Ãção')).toBe('acao');
  });

  it('keeps wildcard and other characters literally', () => {
    expect(foldSearchText('50% _a\\b')).toBe('50% _a\\b');
    expect(foldSearchText('€ 東京')).toBe('€ 東京');
  });

  it('exposes a translate() table that matches the in-memory folding', () => {
    const from = Array.from(SEARCH_FOLD_FROM);
    const to = Array.from(SEARCH_FOLD_TO);
    expect(new Set(from).size).toBe(from.length);
    const translated = from.map((character, index) => to[index] ?? '').join('');
    expect(translated).toBe(from.map((c) => foldSearchText(c)).join(''));
  });
});

describe('normalizeSearchTermSpacing', () => {
  it('trims and collapses white space runs to one space', () => {
    expect(normalizeSearchTermSpacing('  Café \t da\n\u00a0 manhã  ')).toBe(
      'Café da manhã',
    );
    expect(normalizeSearchTermSpacing('a  b')).toBe('a b');
  });

  it('keeps other characters and leaves single spaces alone', () => {
    expect(normalizeSearchTermSpacing('50% _a\\b c')).toBe('50% _a\\b c');
    expect(normalizeSearchTermSpacing(' \t ')).toBe('');
  });
});
