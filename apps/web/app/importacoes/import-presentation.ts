/**
 * Display helpers for staged rows. Amounts stay decimal strings end to end:
 * they are never parsed to JavaScript numbers.
 */

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/u;
const CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

export const IMPORT_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const acceptedExtensions = [
  '.ofx',
  '.csv',
  '.json',
  '.xlsx',
  '.pdf',
] as const;

/** "1234.5" in BRL scale 2 → "1.234,50 BRL"; "—" when absent or malformed. */
export function formatImportAmount(
  amount: string | null,
  currencyCode: string,
  scale: number,
): string {
  if (amount === null) return '—';
  const match = DECIMAL.exec(amount);
  if (match === null) return '—';
  const [, sign = '', whole = '0', fraction = ''] = match;
  if (fraction.length > scale) return '—';
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, '.');
  const decimals = fraction.padEnd(scale, '0');
  return `${sign}${grouped}${decimals === '' ? '' : `,${decimals}`} ${currencyCode}`;
}

/** "2026-10-05" → "05/10/2026"; "—" when absent. */
export function formatCivilDate(value: string | null): string {
  if (value === null) return '—';
  const match = CIVIL_DATE.exec(value);
  if (match === null) return '—';
  const [, year = '', month = '', day = ''] = match;
  return `${day}/${month}/${year}`;
}

export function kindLabel(kind: 'income' | 'expense' | null): string {
  if (kind === 'income') return 'Receita';
  if (kind === 'expense') return 'Despesa';
  return '—';
}

/** Why a chosen file is refused before sending it; null when acceptable. */
export function fileProblem(
  file: Readonly<{ name: string; size: number }>,
): string | null {
  const name = file.name.toLowerCase();
  if (!acceptedExtensions.some((extension) => name.endsWith(extension)))
    return 'Escolha um arquivo .ofx, .csv, .json, .xlsx ou .pdf.';
  if (file.size === 0) return 'O arquivo está vazio.';
  if (file.size > IMPORT_FILE_MAX_BYTES)
    return 'O arquivo excede o limite de 5 MB. Divida-o em arquivos menores.';
  return null;
}
