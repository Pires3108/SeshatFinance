type Placed = Readonly<{ y: number }>;

/**
 * `aligned`: every anchor has its value on its own line. `ordered`: values
 * are drawn off their lines but are as many as the anchors, so they pair in
 * reading order; the caller must prove it with the printed balances or
 * totals. `none`: neither, so no anchor gets a value.
 */
export type Pairing<Value> = Readonly<{
  how: 'aligned' | 'ordered' | 'none';
  /** By anchor. */
  values: readonly (Value | null)[];
  /** Values no anchor took. */
  unused: readonly Value[];
}>;

/** Both lists come from top to bottom. */
export function pairByPosition<Value extends Placed>(
  anchors: readonly Placed[],
  values: readonly Value[],
  height: number,
): Pairing<Value> {
  const reach = height * 0.4;
  const own = anchors.map((anchor) => {
    // Both lists are sorted, so the search starts near the anchor.
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((values[middle]?.y ?? 0) < anchor.y - reach) low = middle + 1;
      else high = middle;
    }
    const value = values[low];
    const next = values[low + 1];
    const near = (candidate: Value | undefined): boolean =>
      candidate !== undefined && candidate.y <= anchor.y + reach;
    return value !== undefined && near(value) && !near(next) ? value : null;
  });
  const taken = new Set(own);
  if (own.every((value) => value !== null) && taken.size === anchors.length) {
    return {
      how: 'aligned',
      unused: values.filter((value) => !taken.has(value)),
      values: own,
    };
  }
  if (anchors.length === values.length) {
    return { how: 'ordered', unused: [], values: [...values] };
  }
  return { how: 'none', unused: values, values: anchors.map(() => null) };
}

export type PlacedText = Placed & Readonly<{ text: string }>;

export type TextGroups = Readonly<{
  /** By anchor, its lines from top to bottom. */
  texts: readonly (readonly PlacedText[])[];
  /** The groups were clearly apart and beside their anchors. */
  sure: boolean;
}>;

/** How far a description may start or end from the line of its row. */
const REACH_LINES = 2.5;

/**
 * Splits wrapped descriptions among their rows. There are as many groups as
 * rows, so the widest gaps separate them; when those are not clearly wider
 * than the spacing inside a group, each line goes to the nearest row and
 * the result is not sure. A description never decides a value.
 */
export function groupTexts(
  anchors: readonly Placed[],
  lines: readonly PlacedText[],
  height: number,
): TextGroups {
  if (anchors.length === 0) return { sure: lines.length === 0, texts: [] };
  const gaps = lines
    .slice(1)
    .map((line, index) => ({
      index: index + 1,
      size: line.y - (lines[index]?.y ?? 0),
    }))
    .sort((one, other) => other.size - one.size || one.index - other.index);
  const cuts = gaps.slice(0, anchors.length - 1);
  const narrowestCut = cuts.at(-1)?.size ?? Number.POSITIVE_INFINITY;
  const widestInside = gaps[anchors.length - 1]?.size ?? 0;
  if (lines.length >= anchors.length && narrowestCut > widestInside * 1.15) {
    const starts = [0, ...cuts.map(({ index }) => index)].sort(
      (one, other) => one - other,
    );
    const texts = starts.map((start, index) =>
      lines.slice(start, starts[index + 1]),
    );
    const beside = anchors.every(({ y }, index) => {
      const group = texts[index] ?? [];
      return (
        y >= (group[0]?.y ?? 0) - height * REACH_LINES &&
        y <= (group.at(-1)?.y ?? 0) + height * REACH_LINES
      );
    });
    if (beside) return { sure: true, texts };
  }
  const texts: PlacedText[][] = anchors.map(() => []);
  let nearest = 0;
  for (const line of lines) {
    const distance = (index: number): number =>
      Math.abs((anchors[index]?.y ?? Number.POSITIVE_INFINITY) - line.y);
    while (distance(nearest + 1) < distance(nearest)) nearest += 1;
    texts[nearest]?.push(line);
  }
  return { sure: false, texts };
}
