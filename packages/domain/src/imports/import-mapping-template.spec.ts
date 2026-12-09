import { describe, expect, it } from 'vitest';

import { parseImportMapping } from './import-mapping.js';
import {
  ImportMappingTemplate,
  InvalidImportMappingTemplateError,
} from './import-mapping-template.js';

const mapping = parseImportMapping({
  columns: { amount: 2, date: 0, description: 1 },
  dateFormat: 'auto',
  decimalConvention: 'auto',
  headerRow: 1,
  version: 1,
});
const at = new Date('2026-12-09T10:00:00.000Z');

function template(name = '  Synthetic bank  '): ImportMappingTemplate {
  return ImportMappingTemplate.create({
    at,
    format: 'csv',
    id: 'template-1',
    mapping,
    name,
    ownerId: 'owner-1',
  });
}

describe('ImportMappingTemplate (US-073, RF-076)', () => {
  it('trims the name and starts at version 1', () => {
    expect(template().toSnapshot()).toMatchObject({
      name: 'Synthetic bank',
      version: 1,
    });
  });

  it('bumps the version on update', () => {
    const item = template();
    item.update(
      { format: 'xlsx', mapping: { ...mapping, sheet: 'Plan1' }, name: 'B' },
      new Date('2026-12-09T11:00:00.000Z'),
    );
    expect(item.toSnapshot()).toMatchObject({
      format: 'xlsx',
      mapping: { sheet: 'Plan1' },
      name: 'B',
      version: 2,
    });
  });

  it.each([[''], ['x'.repeat(81)], ['tab\there']])(
    'rejects the name %j',
    (name) => {
      expect(() => template(name)).toThrow(InvalidImportMappingTemplateError);
    },
  );

  it('refuses a sheet in a CSV template', () => {
    expect(() =>
      ImportMappingTemplate.create({
        at,
        format: 'csv',
        id: 'template-2',
        mapping: { ...mapping, sheet: 'Plan1' },
        name: 'Synthetic CSV',
        ownerId: 'owner-1',
      }),
    ).toThrow(InvalidImportMappingTemplateError);
    expect(() => {
      template().update(
        { format: 'csv', mapping: { ...mapping, sheet: 'Plan1' }, name: 'B' },
        at,
      );
    }).toThrow(InvalidImportMappingTemplateError);
  });

  it('accepts only tabular formats', () => {
    expect(() =>
      ImportMappingTemplate.restore({
        ...template().toSnapshot(),
        format: 'ofx' as never,
      }),
    ).toThrow(InvalidImportMappingTemplateError);
  });
});
