import { describe, expect, it } from 'vitest';

import { assertSupportedNodeVersion } from './node-version.js';

describe('assertSupportedNodeVersion', () => {
  it('accepts the Node.js of the project', () => {
    expect(() => {
      assertSupportedNodeVersion();
    }).not.toThrow();
  });

  it.each(['22.15.1', '23.11.1'])(
    'refuses %s, which cannot measure a thread, and says why',
    (version) => {
      expect(() => {
        assertSupportedNodeVersion({}, version);
      }).toThrow(`(22.16 or a newer 22.x); this is ${version}`);
    },
  );
});
