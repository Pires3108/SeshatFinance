import { describe, expect, it } from 'vitest';

import { isForeignOrigin } from './session-proxy';

function request(headers: Record<string, string>): Request {
  return new Request('http://web:3000/api/auth/sessions', {
    method: 'DELETE',
    headers,
  });
}

describe('session origin check', () => {
  it.each<[string, Record<string, string>]>([
    ['no Origin', {}],
    [
      'the Host',
      { Host: 'app.example.test', Origin: 'https://app.example.test' },
    ],
    [
      'the Host with a port',
      { Host: 'localhost:3000', Origin: 'http://localhost:3000' },
    ],
    [
      'the forwarded host behind a proxy',
      {
        Host: 'web:3000',
        Origin: 'https://app.example.test',
        'X-Forwarded-Host': 'App.example.test, inner.example.test',
      },
    ],
    [
      'Sec-Fetch-Site when the proxy hides the public host',
      {
        Host: 'web:3000',
        Origin: 'https://app.example.test',
        'Sec-Fetch-Site': 'same-origin',
      },
    ],
  ])('accepts %s', (_label, headers) => {
    expect(isForeignOrigin(request(headers))).toBe(false);
  });

  it.each<[string, Record<string, string>]>([
    ['another host', { Origin: 'https://attacker.example.test' }],
    ['another port', { Origin: 'https://app.example.test:8443' }],
    ['a host suffix', { Origin: 'https://app.example.test.attacker.test' }],
    ['an opaque origin', { Origin: 'null' }],
    ['a malformed origin', { Origin: 'app.example.test' }],
    ['a scheme without host', { Origin: 'file:///' }],
    [
      'a sibling subdomain',
      {
        Origin: 'https://other.example.test',
        'Sec-Fetch-Site': 'same-site',
      },
    ],
    [
      'the same host over another scheme',
      { Origin: 'http://app.example.test', 'Sec-Fetch-Site': 'cross-site' },
    ],
  ])('refuses %s', (_label, headers) => {
    expect(
      isForeignOrigin(request({ Host: 'app.example.test', ...headers })),
    ).toBe(true);
  });
});
