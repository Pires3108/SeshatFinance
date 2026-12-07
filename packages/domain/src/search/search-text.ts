/**
 * Case- and diacritic-insensitive folding shared by the search term and the
 * stored text (RF-070, ADR-048). The same character table is applied in
 * memory and by PostgreSQL `translate()`, so both sides fold every
 * character identically and independently of the database locale.
 *
 * Covered: Latin (Basic, Latin-1, Extended-A/B and Additional), Greek and
 * Cyrillic letters fold to lower case without marks; combining marks
 * (U+0300 to U+036F) are removed. Every other character is kept as is.
 */
const FOLDED_RANGES: readonly (readonly [number, number])[] = [
  [0x0041, 0x005a],
  [0x00c0, 0x024f],
  [0x0370, 0x03ff],
  [0x0400, 0x04ff],
  [0x1e00, 0x1eff],
];
const COMBINING_MARKS: readonly [number, number] = [0x0300, 0x036f];

function buildFoldTable(): Readonly<{
  from: string;
  to: string;
  map: ReadonlyMap<string, string>;
}> {
  const sources: string[] = [];
  const targets: string[] = [];
  const map = new Map<string, string>();
  for (const [first, last] of FOLDED_RANGES) {
    for (let code = first; code <= last; code += 1) {
      const character = String.fromCodePoint(code);
      const folded = character
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .toLowerCase();
      if (Array.from(folded).length !== 1 || folded === character) continue;
      sources.push(character);
      targets.push(folded);
      map.set(character, folded);
    }
  }
  // Characters past the end of `to` are removed by translate().
  for (let code = COMBINING_MARKS[0]; code <= COMBINING_MARKS[1]; code += 1) {
    const mark = String.fromCodePoint(code);
    sources.push(mark);
    map.set(mark, '');
  }
  return { from: sources.join(''), map, to: targets.join('') };
}

const FOLD_TABLE = buildFoldTable();

/** `from` argument of PostgreSQL translate() for {@link foldSearchText}. */
export const SEARCH_FOLD_FROM: string = FOLD_TABLE.from;
/** `to` argument of PostgreSQL translate() for {@link foldSearchText}. */
export const SEARCH_FOLD_TO: string = FOLD_TABLE.to;

/**
 * Folds NFC text with the shared table. Equivalent to
 * `translate(normalize(text, NFC), SEARCH_FOLD_FROM, SEARCH_FOLD_TO)`.
 */
export function foldSearchText(text: string): string {
  let folded = '';
  for (const character of text.normalize('NFC')) {
    folded += FOLD_TABLE.map.get(character) ?? character;
  }
  return folded;
}
