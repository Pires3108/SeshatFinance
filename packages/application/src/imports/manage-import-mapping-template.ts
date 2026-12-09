import {
  ImportMappingTemplate,
  type ImportMapping,
  type ImportMappingTemplateFormat,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import type { ImportMappingTemplateRepository } from './import-ports.js';

export class ImportMappingTemplateNotFoundError extends Error {
  public constructor() {
    super('Owned import mapping template was not found.');
    this.name = 'ImportMappingTemplateNotFoundError';
  }
}

export class ImportMappingTemplateConflictError extends Error {
  public constructor() {
    super('The import mapping template was changed by another request.');
    this.name = 'ImportMappingTemplateConflictError';
  }
}

export class ImportMappingTemplateNameTakenError extends Error {
  public constructor() {
    super('Another import mapping template already has this name.');
    this.name = 'ImportMappingTemplateNameTakenError';
  }
}

export type ImportMappingTemplateFields = Readonly<{
  name: string;
  format: ImportMappingTemplateFormat;
  mapping: ImportMapping;
}>;

export class CreateImportMappingTemplateUseCase {
  public constructor(
    private readonly templates: Pick<ImportMappingTemplateRepository, 'insert'>,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: ImportMappingTemplateFields & Readonly<{ actorId: string }>,
  ): Promise<ImportMappingTemplate> {
    const template = ImportMappingTemplate.create({
      at: this.clock.now(),
      format: command.format,
      id: this.identifiers.generate(),
      mapping: command.mapping,
      name: command.name,
      ownerId: command.actorId,
    });
    if ((await this.templates.insert(template)) === 'duplicate_name') {
      throw new ImportMappingTemplateNameTakenError();
    }
    return template;
  }
}

export class ListOwnedImportMappingTemplatesUseCase {
  public constructor(
    private readonly templates: Pick<
      ImportMappingTemplateRepository,
      'listForOwner'
    >,
  ) {}

  public execute(
    query: Readonly<{ actorId: string }>,
  ): Promise<readonly ImportMappingTemplate[]> {
    return this.templates.listForOwner(query.actorId);
  }
}

export class GetOwnedImportMappingTemplateUseCase {
  public constructor(
    private readonly templates: Pick<
      ImportMappingTemplateRepository,
      'findByIdForOwner'
    >,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; templateId: string }>,
  ): Promise<ImportMappingTemplate> {
    const template = await this.templates.findByIdForOwner(
      query.templateId,
      query.actorId,
    );
    if (template === null) throw new ImportMappingTemplateNotFoundError();
    return template;
  }
}

/** Optimistic update: the caller sends the version it read. */
export class UpdateOwnedImportMappingTemplateUseCase {
  public constructor(
    private readonly templates: Pick<
      ImportMappingTemplateRepository,
      'findByIdForOwner' | 'save'
    >,
    private readonly clock: Clock,
  ) {}

  public async execute(
    command: ImportMappingTemplateFields &
      Readonly<{ actorId: string; templateId: string; version: number }>,
  ): Promise<ImportMappingTemplate> {
    const template = await this.templates.findByIdForOwner(
      command.templateId,
      command.actorId,
    );
    if (template === null) throw new ImportMappingTemplateNotFoundError();
    if (template.version !== command.version) {
      throw new ImportMappingTemplateConflictError();
    }
    template.update(command, this.clock.now());
    const result = await this.templates.save(template, command.version);
    if (result === 'conflict') throw new ImportMappingTemplateConflictError();
    if (result === 'duplicate_name') {
      throw new ImportMappingTemplateNameTakenError();
    }
    return template;
  }
}

export class DeleteOwnedImportMappingTemplateUseCase {
  public constructor(
    private readonly templates: Pick<
      ImportMappingTemplateRepository,
      'deleteForOwner'
    >,
  ) {}

  public async execute(
    command: Readonly<{ actorId: string; templateId: string }>,
  ): Promise<void> {
    if (
      !(await this.templates.deleteForOwner(
        command.templateId,
        command.actorId,
      ))
    ) {
      throw new ImportMappingTemplateNotFoundError();
    }
  }
}
