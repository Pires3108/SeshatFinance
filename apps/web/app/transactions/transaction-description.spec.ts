import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  displayDescription,
  STORED_ADJUSTMENT_DESCRIPTION,
} from './transaction-description';

describe('entry description', () => {
  it('shows the entry of a balance adjustment in pt-BR', () => {
    expect(displayDescription(STORED_ADJUSTMENT_DESCRIPTION)).toBe(
      'Ajuste de saldo',
    );
  });

  it('keeps what the holder wrote', () => {
    expect(displayDescription('Mercado')).toBe('Mercado');
    expect(displayDescription('')).toBe('');
    expect(displayDescription(null)).toBeNull();
  });

  it('matches the text the domain stores', () => {
    const source = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../packages/domain/src/adjustments/balance-adjustment.ts',
          import.meta.url,
        ),
      ),
      'utf8',
    );
    expect(source).toContain(`description: '${STORED_ADJUSTMENT_DESCRIPTION}'`);
  });
});
