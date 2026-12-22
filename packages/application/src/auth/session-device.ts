/** Closed lists: nothing else about the device is ever kept (ADR-065). */
export const sessionBrowsers = [
  'chrome',
  'edge',
  'firefox',
  'opera',
  'safari',
  'samsung_internet',
] as const;
export type SessionBrowser = (typeof sessionBrowsers)[number];

export const sessionOperatingSystems = [
  'android',
  'chrome_os',
  'ios',
  'linux',
  'macos',
  'windows',
] as const;
export type SessionOperatingSystem = (typeof sessionOperatingSystems)[number];

export type SessionDevice = Readonly<{
  browser: SessionBrowser | null;
  operatingSystem: SessionOperatingSystem | null;
}>;

export const unidentifiedSessionDevice: SessionDevice = {
  browser: null,
  operatingSystem: null,
};

// Order matters: Chromium browsers also announce Chrome and Safari.
const browserPatterns: readonly (readonly [SessionBrowser, RegExp])[] = [
  ['edge', /\b(?:Edg|EdgA|EdgiOS|Edge)\//u],
  ['opera', /\b(?:OPR|OPiOS|Opera)\//u],
  ['samsung_internet', /\bSamsungBrowser\//u],
  ['firefox', /\b(?:Firefox|FxiOS)\//u],
  ['chrome', /(?:Chrome|CriOS)\//u],
  ['safari', /\bVersion\/[\d.]+ .*\bSafari\//u],
];

// Order matters: Android announces Linux, and iOS announces "like Mac OS X".
const operatingSystemPatterns: readonly (readonly [
  SessionOperatingSystem,
  RegExp,
])[] = [
  ['ios', /\b(?:iPhone|iPad|iPod)\b/u],
  ['android', /\bAndroid\b/u],
  ['chrome_os', /\bCrOS\b/u],
  ['windows', /\bWindows NT\b/u],
  ['macos', /\bMacintosh\b/u],
  ['linux', /\bLinux\b/u],
];

const MAX_USER_AGENT_LENGTH = 512;

/** Reduces a User-Agent to two families; the header itself is discarded. */
export function identifySessionDevice(
  userAgent: string | undefined,
): SessionDevice {
  if (userAgent === undefined) return unidentifiedSessionDevice;
  const value = userAgent.slice(0, MAX_USER_AGENT_LENGTH);
  return {
    browser: firstMatch(browserPatterns, value),
    operatingSystem: firstMatch(operatingSystemPatterns, value),
  };
}

function firstMatch<Family>(
  patterns: readonly (readonly [Family, RegExp])[],
  value: string,
): Family | null {
  return patterns.find(([, pattern]) => pattern.test(value))?.[0] ?? null;
}
