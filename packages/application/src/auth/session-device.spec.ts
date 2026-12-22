import { describe, expect, it } from 'vitest';

import {
  identifySessionDevice,
  unidentifiedSessionDevice,
} from './session-device.js';

const webKit = 'AppleWebKit/537.36 (KHTML, like Gecko)';

describe('identifySessionDevice', () => {
  it.each([
    [
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webKit} Chrome/143.0.0.0 Safari/537.36`,
      'chrome',
      'windows',
    ],
    [
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webKit} Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`,
      'edge',
      'windows',
    ],
    [
      `Mozilla/5.0 (X11; Linux x86_64) ${webKit} Chrome/143.0.0.0 Safari/537.36 OPR/125.0.0.0`,
      'opera',
      'linux',
    ],
    [
      `Mozilla/5.0 (Linux; Android 16; SM-S931B) ${webKit} SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36`,
      'samsung_internet',
      'android',
    ],
    [
      `Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${webKit} Chrome/143.0.0.0 Safari/537.36`,
      'chrome',
      'chrome_os',
    ],
    [
      'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
      'firefox',
      'linux',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
      'safari',
      'macos',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
      'safari',
      'ios',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.0.0 Mobile/15E148 Safari/604.1',
      'chrome',
      'ios',
    ],
  ])('reduces %s to its families', (userAgent, browser, operatingSystem) => {
    expect(identifySessionDevice(userAgent)).toEqual({
      browser,
      operatingSystem,
    });
  });

  it.each([undefined, '', 'node', 'curl/8.16.0', '<script>alert(1)</script>'])(
    'does not identify %s',
    (userAgent) => {
      expect(identifySessionDevice(userAgent)).toEqual(
        unidentifiedSessionDevice,
      );
    },
  );

  it('identifies each family on its own', () => {
    expect(identifySessionDevice('SyntheticBrowser (Windows NT 10.0)')).toEqual(
      { browser: null, operatingSystem: 'windows' },
    );
  });
});
