import type {
  ImportMappingTemplateRepository,
  MappingTemplateWrite,
} from '@seshat/application';
import {
  canonicalImportMappingJson,
  ImportMappingTemplate,
  importMappingTemplateFormats,
  parseImportMapping,
  type ImportMappingTemplateFormat,
} from '@seshat/domain';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

type PersistedTemplate = Prisma.ImportMappingTemplateGetPayload<object>;

const LIST_LIMIT = 200;

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function columns(
  template: ImportMappingTemplate,
): Prisma.ImportMappingTemplateUncheckedCreateInput {
  const value = template.toSnapshot();
  return {
    columnMap: JSON.parse(
      canonicalImportMappingJson(value.mapping),
    ) as Prisma.InputJsonObject,
    createdAt: value.createdAt,
    format: value.format,
    id: value.id,
    name: value.name,
    ownerId: value.ownerId,
    updatedAt: value.updatedAt,
    version: value.version,
  };
}

function restore(row: PersistedTemplate): ImportMappingTemplate {
  return ImportMappingTemplate.restore({
    createdAt: row.createdAt,
    format: row.format as ImportMappingTemplateFormat,
    id: row.id,
    mapping: parseImportMapping(row.columnMap),
    name: row.name,
    ownerId: row.ownerId,
    updatedAt: row.updatedAt,
    version: row.version,
  });
}

/** Owner-scoped saved column mappings (US-073, RF-076). */
export class PrismaImportMappingTemplateRepository implements ImportMappingTemplateRepository {
  public constructor(private readonly client: PrismaClient) {}

  public async insert(
    template: ImportMappingTemplate,
  ): Promise<'saved' | 'duplicate_name'> {
    try {
      await this.client.importMappingTemplate.create({
        data: columns(template),
      });
      return 'saved';
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate_name';
      throw error;
    }
  }

  public async findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportMappingTemplate | null> {
    const row = await this.client.importMappingTemplate.findFirst({
      where: { format: { in: [...importMappingTemplateFormats] }, id, ownerId },
    });
    return row === null ? null : restore(row);
  }

  public async listForOwner(
    ownerId: string,
  ): Promise<readonly ImportMappingTemplate[]> {
    const rows = await this.client.importMappingTemplate.findMany({
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: LIST_LIMIT,
      where: { format: { in: [...importMappingTemplateFormats] }, ownerId },
    });
    return rows.map(restore);
  }

  public async save(
    template: ImportMappingTemplate,
    expectedVersion: number,
  ): Promise<MappingTemplateWrite> {
    const value = columns(template);
    try {
      const result = await this.client.importMappingTemplate.updateMany({
        data: {
          columnMap: value.columnMap,
          format: value.format,
          name: value.name,
          updatedAt: value.updatedAt,
          version: value.version,
        },
        where: {
          id: value.id,
          ownerId: value.ownerId,
          version: expectedVersion,
        },
      });
      return result.count === 1 ? 'saved' : 'conflict';
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate_name';
      throw error;
    }
  }

  public async deleteForOwner(id: string, ownerId: string): Promise<boolean> {
    const result = await this.client.importMappingTemplate.deleteMany({
      where: { id, ownerId },
    });
    return result.count === 1;
  }
}
