import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import {
  EXPORT_CONTRACT,
  EXPORT_FILTERS,
  EXPORT_INCLUSION_FIELD,
  EXPORT_SETS,
} from './export-contract.js';

const adr = new URL(
  '../../../../docs/decisions/0060-contrato-de-exportacao-portatil.md',
  import.meta.url,
);

describe('export contract v1 (US-082, ADR-060)', () => {
  it('declares every set once, in the order of the file', () => {
    expect(new Set(EXPORT_SETS).size).toBe(EXPORT_SETS.length);
    expect(Object.keys(EXPORT_CONTRACT).sort()).toEqual(
      [...EXPORT_SETS].sort(),
    );
  });

  it.each(EXPORT_SETS)('keeps %s consistent', (set) => {
    const { fields, filters, order, pageSize } = EXPORT_CONTRACT[set];
    const names = fields.map((field) => field.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain(EXPORT_INCLUSION_FIELD);
    expect(names).not.toContain('owner_id');
    expect(names).toEqual(expect.arrayContaining([...order]));
    expect(order.length).toBeGreaterThan(0);
    expect(EXPORT_FILTERS).toEqual(expect.arrayContaining([...filters]));
    expect(pageSize).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field.name).toMatch(/^[a-z][a-z0-9_]*$/u);
      if (field.references !== null) {
        expect(EXPORT_CONTRACT[field.references].fields[0]?.name).toBe('id');
        expect(['uuid', 'uuid_list']).toContain(field.kind);
      } else if (field.kind === 'uuid') {
        // Every other UUID is an identity, never an undeclared relation.
        expect(['id', 'quote_id']).toContain(field.name);
      }
      if (field.zoneField !== null) expect(names).toContain(field.zoneField);
    }
  });

  it('matches the matrix published in ADR-060', async () => {
    const lines = (await readFile(adr, 'utf8')).split(/\r?\n/u);
    const documented = lines.flatMap((line) => {
      const match = /^- \*\*`([a-z_]+)`\*\* .*?: (`.*`)\.$/u.exec(line);
      return match === null
        ? []
        : [
            [
              match[1],
              [...(match[2] ?? '').matchAll(/`([^`]+)`/gu)].map((m) => m[1]),
            ],
          ];
    });
    expect(documented).toEqual(
      EXPORT_SETS.map((set) => [
        set,
        EXPORT_CONTRACT[set].fields.map(
          ({ kind, name, nullable }) => `${name}:${kind}${nullable ? '?' : ''}`,
        ),
      ]),
    );
  });
});
