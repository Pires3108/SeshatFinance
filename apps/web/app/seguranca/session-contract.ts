/** Contract and wording of the active session list (US-091, ADR-065). */

export type ActiveSession = Readonly<{
  id: string;
  browser: string | null;
  operatingSystem: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}>;

export type ClosureOutcome =
  'closed' | 'signed_out' | 'expired' | 'missing' | 'failed';

const browserNames: ReadonlyMap<unknown, string> = new Map([
  ['chrome', 'Chrome'],
  ['edge', 'Edge'],
  ['firefox', 'Firefox'],
  ['opera', 'Opera'],
  ['safari', 'Safari'],
  ['samsung_internet', 'Samsung Internet'],
]);

const operatingSystemNames: ReadonlyMap<unknown, string> = new Map([
  ['android', 'Android'],
  ['chrome_os', 'ChromeOS'],
  ['ios', 'iOS'],
  ['linux', 'Linux'],
  ['macos', 'macOS'],
  ['windows', 'Windows'],
]);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function parseSession(value: unknown): ActiveSession | null {
  if (!isRecord(value)) return null;
  const { createdAt, current, device, id, lastSeenAt } = value;
  if (
    !isRecord(device) ||
    typeof id !== 'string' ||
    !UUID.test(id) ||
    typeof current !== 'boolean' ||
    !isInstant(createdAt) ||
    !isInstant(lastSeenAt)
  )
    return null;
  return {
    id,
    browser: browserNames.get(device.browser) ?? null,
    operatingSystem: operatingSystemNames.get(device.operatingSystem) ?? null,
    createdAt,
    lastSeenAt,
    current,
  };
}

/**
 * The list as shown, or null when the response is not the expected one. Only
 * the known fields are kept, and an unknown device family is unidentified.
 */
export function parseActiveSessions(
  value: unknown,
): readonly ActiveSession[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const sessions = value.items.map(parseSession);
  return sessions.every((session) => session !== null) ? sessions : null;
}

export function deviceLabel(
  session: Pick<ActiveSession, 'browser' | 'operatingSystem'>,
): string {
  const { browser, operatingSystem } = session;
  if (browser !== null && operatingSystem !== null)
    return `${browser} no ${operatingSystem}`;
  if (browser !== null) return `${browser} em sistema não identificado`;
  if (operatingSystem !== null)
    return `Navegador não identificado no ${operatingSystem}`;
  return 'Dispositivo não identificado';
}

/** Date and time in the time zone of the device in use. */
export function formatInstant(value: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
    ...(timeZone === undefined ? {} : { timeZone }),
  }).format(new Date(value));
}

/** What a closure response means; `endsCurrent` when it signs this device out. */
export function closureOutcome(
  status: number,
  endsCurrent: boolean,
): ClosureOutcome {
  if (status === 204) return endsCurrent ? 'signed_out' : 'closed';
  if (status === 401) return 'expired';
  if (status === 404) return 'missing';
  return 'failed';
}
