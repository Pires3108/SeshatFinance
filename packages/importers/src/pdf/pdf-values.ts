/** Dates and money as printed on statements, read without guessing. */

export type PrintedMoney = Readonly<{
  /** Unsigned dot-decimal text; never a JavaScript number. */
  digits: string;
  sign: 'plus' | 'minus' | null;
  /** ISO code, `unknown` for a bare `$`, null without any mark. */
  currency: string | null;
}>;

/** The mark is there but does not say which currency it is. */
export const UNKNOWN_CURRENCY = 'unknown';

const currencyMarks: Readonly<Record<string, string>> = {
  $: UNKNOWN_CURRENCY,
  '£': 'GBP',
  '€': 'EUR',
  BRL: 'BRL',
  EUR: 'EUR',
  GBP: 'GBP',
  R$: 'BRL',
  U$: 'USD',
  US$: 'USD',
  USD: 'USD',
};
const mark = String.raw`R\$|US\$|U\$|\$|€|£|BRL|USD|EUR|GBP`;
/** Two decimals are required, so the separators never need a guess. */
const number = String.raw`\d{1,3}(?:\.\d{3})+,\d{2}|\d{1,15},\d{2}|\d{1,3}(?:,\d{3})+\.\d{2}|\d{1,15}\.\d{2}`;
const moneyPattern = new RegExp(
  `^(\\()?\\s?([+-])?\\s?(${mark})?\\s?([+-])?\\s?(${number})\\s?([+-])?\\s?(${mark})?\\s?([CD])?\\s?(\\))?$`,
  'u',
);
const trailingMoneyPattern = new RegExp(
  `^(.*?\\S)\\s([+-]?(?:(?:${mark})\\s?)?[+-]?(?:${number})[-+]?(?:\\s[CD])?)$`,
  'u',
);
const markOnlyPattern = new RegExp(
  `^(?:[+-]\\s?)?(?:${mark})(?:\\s?[+-])?$|^[+-]$`,
  'u',
);
const anyMarkPattern = new RegExp(
  `(?:^|[\\s(:])(${mark})(?=$|[\\s):\\d+-])`,
  'gu',
);

/** Same characters for every dash and space the fonts may use. */
export function plainText(text: string): string {
  return text
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** The whole text as money; null when it is anything else. */
export function readMoney(text: string): PrintedMoney | null {
  const match = moneyPattern.exec(plainText(text));
  if (match === null) return null;
  const [, open, first, before, second, digits = '', last, after, letter] =
    match;
  if ((open === undefined) !== (match[9] === undefined)) return null;
  const signs = new Set(
    [
      first,
      second,
      last,
      letter === 'D' ? '-' : letter === 'C' ? '+' : undefined,
      open === undefined ? undefined : '-',
    ].filter((sign) => sign !== undefined),
  );
  if (signs.size > 1) return null;
  if (before !== undefined && after !== undefined) return null;
  const printed = before ?? after;
  const decimal = digits.slice(-2);
  const whole = digits.slice(0, -3).replace(/[.,]/gu, '');
  return {
    currency: printed === undefined ? null : (currencyMarks[printed] ?? null),
    digits: `${whole}.${decimal}`,
    sign: signs.has('-') ? 'minus' : signs.has('+') ? 'plus' : null,
  };
}

/** `+`, `R$` or `- R$` alone: part of the money printed beside it. */
export function isMoneyPrefix(text: string): boolean {
  return markOnlyPattern.test(plainText(text));
}

/**
 * Splits `texto 10,00` into its text and its money; null when not both. A
 * dash apart from the value may only separate the text, so it stays there.
 */
export function splitTrailingMoney(
  text: string,
): Readonly<{ text: string; money: string }> | null {
  const match = trailingMoneyPattern.exec(text);
  return match === null
    ? null
    : { money: match[2] ?? '', text: match[1] ?? '' };
}

/** Every currency named in a text, as ISO codes or `unknown`. */
export function currenciesIn(text: string): string[] {
  return [...plainText(text).matchAll(anyMarkPattern)].flatMap((match) => {
    const code = currencyMarks[match[1] ?? ''];
    return code === undefined ? [] : [code];
  });
}

export type PrintedDate = Readonly<{
  day: string;
  month: string;
  /** Null when the statement prints only day and month. */
  year: string | null;
}>;

const months: Readonly<Record<string, string>> = {
  abr: '04',
  ago: '08',
  apr: '04',
  aug: '08',
  dec: '12',
  dez: '12',
  feb: '02',
  fev: '02',
  jan: '01',
  jul: '07',
  jun: '06',
  mai: '05',
  mar: '03',
  may: '05',
  nov: '11',
  oct: '10',
  out: '10',
  sep: '09',
  set: '09',
};
const monthNames =
  'janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez|feb|apr|may|aug|sep|oct|dec';
const datePatterns: readonly RegExp[] = [
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})(?!\d)/u,
  /^(?<day>\d{2})[/.-](?<month>\d{2})[/.-](?<year>\d{4}|\d{2})(?![\d/.-])/u,
  /^(?<day>\d{2})\/(?<month>\d{2})(?![\d/.,-])/u,
  new RegExp(
    `^(?<day>\\d{1,2})(?:\\s?[/-]\\s?|\\sde\\s|\\s)(?<name>${monthNames})\\.?(?:(?:\\s?[/-]\\s?|\\sde\\s|\\s)(?<year>\\d{4}))?(?![\\p{L}\\d])`,
    'iu',
  ),
];
const dateInText = new RegExp(
  String.raw`(?<![\d/.-])(?:\d{4}-\d{2}-\d{2}|\d{2}[/.-]\d{2}[/.-](?:\d{4}|\d{2})|\d{2}/\d{2}|\d{1,2}(?:\s?[/-]\s?|\sde\s|\s)(?:${monthNames})\.?(?:(?:\s?[/-]\s?|\sde\s|\s)\d{4})?)(?![\p{L}\d/])`,
  'giu',
);
const notValuesInText =
  /\d{1,2}:\d{2}(?::\d{2})?|p[áa]g(?:ina|\.)?\s*\d+(?:\s*(?:de|\/)\s*\d+)?/giu;
const standaloneNumber = String.raw`(?:^|[\s(])(?:[+-]\s?)?(?:(?:${mark})\s?)?[+-]?\d[\d.,]*[+-]?`;
const numberInText = new RegExp(
  String.raw`${standaloneNumber}(?=$|[\s)])`,
  'u',
);
const numberAtEnd = new RegExp(`${standaloneNumber}$`, 'u');

/** The text without the dates printed anywhere in it. */
export function withoutDates(text: string): string {
  return text.replace(dateInText, ' ');
}

/** A date and, apart from it, a number: the line may be a movement. */
export function hasDateAndNumber(text: string): boolean {
  const plain = plainText(text);
  const rest = withoutDates(plain);
  return (
    rest !== plain && numberInText.test(rest.replace(notValuesInText, ' '))
  );
}

/** The text ends in a number that may be a value printed without cents. */
export function endsInNumber(text: string): boolean {
  return numberAtEnd.test(plainText(text));
}

const timePattern = /^\s*(?:[àa]s\s+)?\d{2}:\d{2}(?::\d{2})?(?!\d)/iu;

/** A date at the start of the text, its time of day dropped, and the rest. */
export function readLeadingDate(
  text: string,
): Readonly<{ date: PrintedDate; rest: string; length: number }> | null {
  for (const pattern of datePatterns) {
    const match = pattern.exec(text);
    const groups = match?.groups;
    if (match === null || groups === undefined) continue;
    const month =
      groups.month ??
      months[(groups.name ?? '').slice(0, 3).toLowerCase()] ??
      '';
    const year = groups.year ?? null;
    const after = text.slice(match[0].length);
    const time = timePattern.exec(after)?.[0].length ?? 0;
    if (time === 0 && after !== '' && !/^[\s,;:|-]/u.test(after)) return null;
    return {
      date: {
        day: (groups.day ?? '').padStart(2, '0'),
        month,
        year: year?.length === 2 ? `20${year}` : year,
      },
      length: match[0].length + time,
      rest: after.slice(time).trim(),
    };
  }
  return null;
}

/** A period printed as two dates; both years must be printed. */
export type PrintedPeriod = Readonly<{ from: string; to: string }>;

export function isoDate(date: PrintedDate, year: string): string {
  return `${year}-${date.month}-${date.day}`;
}

/** Every period printed in a text. */
export function readPeriods(text: string): PrintedPeriod[] {
  const periods: PrintedPeriod[] = [];
  const plain = plainText(text);
  for (const start of plain.matchAll(/(?<![\d/.-])\d{1,4}/gu)) {
    const first = readLeadingDate(plain.slice(start.index));
    if (first?.date.year == null) continue;
    const link = /^(?:a|à|até|ate|-|to)\s+/iu.exec(first.rest);
    if (link === null) continue;
    const second = readLeadingDate(first.rest.slice(link[0].length));
    if (second?.date.year == null) continue;
    const from = isoDate(first.date, first.date.year);
    const to = isoDate(second.date, second.date.year);
    if (from <= to) periods.push({ from, to });
  }
  return periods;
}

/**
 * The full date. Without a printed year, all the periods of the statement
 * together must leave exactly one possible year; a card invoice may also
 * print last year's or the next period. Otherwise null (never guessed).
 */
export function resolveDate(
  date: PrintedDate,
  periods: readonly PrintedPeriod[],
): Readonly<{ iso: string; derived: boolean }> | null {
  if (date.year !== null) {
    return { derived: false, iso: isoDate(date, date.year) };
  }
  const fitting = new Set<string>();
  for (const { from, to } of periods) {
    const firstYear = Number.parseInt(from.slice(0, 4), 10);
    const lastYear = Number.parseInt(to.slice(0, 4), 10);
    // Longer than a year apart, it always leaves more than one.
    if (lastYear - firstYear > 1) return null;
    for (const year of [firstYear, lastYear]) {
      const iso = isoDate(date, String(year));
      if (iso >= from && iso <= to) fitting.add(iso);
    }
  }
  const [only] = fitting;
  return fitting.size === 1 && only !== undefined
    ? { derived: true, iso: only }
    : null;
}
