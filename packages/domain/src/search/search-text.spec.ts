import { describe, expect, it } from 'vitest';

import {
  SEARCH_FOLD_FROM,
  SEARCH_FOLD_TO,
  foldSearchText,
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
