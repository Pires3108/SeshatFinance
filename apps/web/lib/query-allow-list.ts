/**
 * Allow-list of a browser query before it is forwarded to the API. Each key
 * names the pattern of its values and how many times it may repeat (once by
 * default). Anything else (an unknown key, an extra repetition, a malformed
 * value) refuses the whole query, so nothing unexpected reaches the API.
 */
export type QueryRule = Readonly<{
  pattern: RegExp;
  maxRepeat?: number;
  required?: boolean;
}>;

export const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/u;
export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const FLAG = /^(?:true|false)$/u;

export function enumPattern(values: readonly string[]): RegExp {
  return new RegExp(`^(?:${values.join('|')})$`, 'u');
}

/** The canonical forwarded query (without `?`), or null when refused. */
export function allowQuery(
  params: URLSearchParams,
  rules: Readonly<Record<string, QueryRule>>,
): string | null {
  const query = new URLSearchParams();
  const counts = new Map<string, number>();
  for (const [key, value] of params) {
    if (!Object.hasOwn(rules, key)) return null;
    const rule = rules[key];
    if (!rule?.pattern.test(value)) return null;
    const count = (counts.get(key) ?? 0) + 1;
    if (count > (rule.maxRepeat ?? 1)) return null;
    counts.set(key, count);
    query.append(key, value);
  }
  for (const [key, rule] of Object.entries(rules))
    if (rule.required === true && !counts.has(key)) return null;
  return query.toString();
}
