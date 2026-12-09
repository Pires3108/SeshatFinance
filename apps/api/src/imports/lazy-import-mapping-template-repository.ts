import type {
  ImportMappingTemplateRepository,
  MappingTemplateWrite,
} from '@seshat/application';
import type { ImportMappingTemplate } from '@seshat/domain';
import { PrismaImportMappingTemplateRepository } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyImportMappingTemplateRepository implements ImportMappingTemplateRepository {
  private repository: PrismaImportMappingTemplateRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public insert(
    template: ImportMappingTemplate,
  ): Promise<'saved' | 'duplicate_name'> {
    return this.getRepository().insert(template);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<ImportMappingTemplate | null> {
    return this.getRepository().findByIdForOwner(id, ownerId);
  }

  public listForOwner(
    ownerId: string,
  ): Promise<readonly ImportMappingTemplate[]> {
    return this.getRepository().listForOwner(ownerId);
  }

  public save(
    template: ImportMappingTemplate,
    expectedVersion: number,
  ): Promise<MappingTemplateWrite> {
    return this.getRepository().save(template, expectedVersion);
  }

  public deleteForOwner(id: string, ownerId: string): Promise<boolean> {
    return this.getRepository().deleteForOwner(id, ownerId);
  }

  private getRepository(): PrismaImportMappingTemplateRepository {
    this.repository ??= new PrismaImportMappingTemplateRepository(
      this.prisma.get(),
    );
    return this.repository;
  }
}
