import {
  canonicalImportMappingJson,
  parseImportMapping,
  type ImportMapping,
} from './import-mapping.js';

export const IMPORT_MAPPING_TEMPLATE_NAME_MAX_LENGTH = 80;
export const importMappingTemplateFormats = ['csv', 'xlsx'] as const;
export type ImportMappingTemplateFormat =
  (typeof importMappingTemplateFormats)[number];

export type ImportMappingTemplateSnapshot = Readonly<{
  id: string;
  ownerId: string;
  name: string;
  format: ImportMappingTemplateFormat;
  mapping: ImportMapping;
  createdAt: Date;
  updatedAt: Date;
  version: number;
}>;

export class InvalidImportMappingTemplateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidImportMappingTemplateError';
  }
}

// eslint-disable-next-line no-control-regex -- rejects control characters on purpose
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/u;

function templateName(value: string): string {
  const name = value.trim();
  if (
    name.length === 0 ||
    Array.from(name).length > IMPORT_MAPPING_TEMPLATE_NAME_MAX_LENGTH ||
    controlCharacters.test(name)
  ) {
    throw new InvalidImportMappingTemplateError('Invalid template name.');
  }
  return name;
}

export function isImportMappingTemplateFormat(
  value: string,
): value is ImportMappingTemplateFormat {
  return importMappingTemplateFormats.some((format) => format === value);
}

function validated(
  snapshot: ImportMappingTemplateSnapshot,
): ImportMappingTemplateSnapshot {
  if (!isImportMappingTemplateFormat(snapshot.format)) {
    throw new InvalidImportMappingTemplateError('Invalid template format.');
  }
  if (snapshot.format === 'csv' && snapshot.mapping.sheet !== undefined) {
    throw new InvalidImportMappingTemplateError('A CSV mapping has no sheet.');
  }
  if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 1) {
    throw new InvalidImportMappingTemplateError('Invalid template version.');
  }
  return {
    ...snapshot,
    mapping: parseImportMapping(
      JSON.parse(canonicalImportMappingJson(snapshot.mapping)),
    ),
    name: templateName(snapshot.name),
  };
}

/** A saved column mapping of one holder (RF-076, US-073). */
export class ImportMappingTemplate {
  private constructor(private state: ImportMappingTemplateSnapshot) {}

  public static create(
    input: Readonly<{
      id: string;
      ownerId: string;
      name: string;
      format: ImportMappingTemplateFormat;
      mapping: ImportMapping;
      at: Date;
    }>,
  ): ImportMappingTemplate {
    return new ImportMappingTemplate(
      validated({
        createdAt: input.at,
        format: input.format,
        id: input.id,
        mapping: input.mapping,
        name: input.name,
        ownerId: input.ownerId,
        updatedAt: input.at,
        version: 1,
      }),
    );
  }

  public static restore(
    snapshot: ImportMappingTemplateSnapshot,
  ): ImportMappingTemplate {
    return new ImportMappingTemplate(validated(snapshot));
  }

  public get id(): string {
    return this.state.id;
  }

  public get ownerId(): string {
    return this.state.ownerId;
  }

  public get format(): ImportMappingTemplateFormat {
    return this.state.format;
  }

  public get mapping(): ImportMapping {
    return this.state.mapping;
  }

  public get version(): number {
    return this.state.version;
  }

  public update(
    changes: Readonly<{
      name: string;
      format: ImportMappingTemplateFormat;
      mapping: ImportMapping;
    }>,
    at: Date,
  ): void {
    this.state = validated({
      ...this.state,
      format: changes.format,
      mapping: changes.mapping,
      name: changes.name,
      updatedAt: at,
      version: this.state.version + 1,
    });
  }

  public toSnapshot(): ImportMappingTemplateSnapshot {
    return { ...this.state };
  }
}
