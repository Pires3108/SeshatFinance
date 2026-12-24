import { describe, expect, it } from 'vitest';

import { assertSupportedNodeVersion } from './node-version.js';

describe('assertSupportedNodeVersion', () => {
  it.each(['22.16.0', '22.17.1', '23.0.0'])('accepts %s', (version) => {
    expect(() => {
      assertSupportedNodeVersion(version);
    }).not.toThrow();
  });

  it.each(['22.15.1', '20.19.0'])('refuses %s, saying why', (version) => {
    expect(() => {
      assertSupportedNodeVersion(version);
    }).toThrow(`needs Node.js 22.16 or newer; this is ${version}`);
  });
});
