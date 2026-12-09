import {
  CreateImportMappingTemplateUseCase,
  DeleteOwnedImportMappingTemplateUseCase,
  ImportMappingTemplateConflictError,
  ImportMappingTemplateNameTakenError,
  ImportMappingTemplateNotFoundError,
  ListOwnedImportMappingTemplatesUseCase,
  UpdateOwnedImportMappingTemplateUseCase,
} from '@seshat/application';
import {
  IMPORT_MAPPING_TEMPLATE_NAME_MAX_LENGTH,
  importMappingTemplateFormats,
  InvalidImportMappingError,
  InvalidImportMappingTemplateError,
  type ImportMapping,
  type ImportMappingTemplate,
} from '@seshat/domain';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import { PublicErrorException } from '../platform/public-error.exception.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';
import {
  importMappingOpenApiSchema,
  importMappingSchema,
  mappingResponse,
} from './import-mapping-schema.js';

const idSchema = z.uuid();
const fieldsSchema = z.strictObject({
  format: z.enum(importMappingTemplateFormats),
  mapping: importMappingSchema,
  name: z.string().trim().min(1).max(IMPORT_MAPPING_TEMPLATE_NAME_MAX_LENGTH),
});
const updateSchema = fieldsSchema.extend({
  version: z.number().int().min(1),
});
type TemplateFields = z.infer<typeof fieldsSchema>;
type TemplateUpdate = z.infer<typeof updateSchema>;

export type ImportMappingTemplateResponse = Readonly<{
  id: string;
  name: string;
  format: 'csv' | 'xlsx';
  mapping: ImportMapping;
  createdAt: string;
  updatedAt: string;
  version: number;
}>;

const fieldProperties: Record<string, SchemaObject> = {
  format: { enum: [...importMappingTemplateFormats], type: 'string' },
  mapping: importMappingOpenApiSchema,
  name: {
    maxLength: IMPORT_MAPPING_TEMPLATE_NAME_MAX_LENGTH,
    minLength: 1,
    type: 'string',
  },
};
const templateProperties: Record<string, SchemaObject> = {
  ...fieldProperties,
  createdAt: { format: 'date-time', type: 'string' },
  id: { format: 'uuid', type: 'string' },
  updatedAt: { format: 'date-time', type: 'string' },
  version: { minimum: 1, type: 'integer' },
};
const templateSchema: SchemaObject = {
  properties: templateProperties,
  required: Object.keys(templateProperties),
  type: 'object',
};

function toResponse(
  template: ImportMappingTemplate,
): ImportMappingTemplateResponse {
  const value = template.toSnapshot();
  return {
    createdAt: value.createdAt.toISOString(),
    format: value.format,
    id: value.id,
    mapping: mappingResponse(value.mapping),
    name: value.name,
    updatedAt: value.updatedAt.toISOString(),
    version: value.version,
  };
}

function mapError(error: unknown): unknown {
  if (error instanceof ImportMappingTemplateNotFoundError) {
    return new NotFoundException('Import mapping template not found.');
  }
  if (error instanceof ImportMappingTemplateConflictError) {
    return new PublicErrorException(
      HttpStatus.CONFLICT,
      'IMPORT_TEMPLATE_VERSION_CONFLICT',
      'O modelo foi alterado em outra sessão. Recarregue e tente de novo.',
    );
  }
  if (error instanceof ImportMappingTemplateNameTakenError) {
    return new PublicErrorException(
      HttpStatus.CONFLICT,
      'IMPORT_TEMPLATE_NAME_TAKEN',
      'Já existe um modelo de mapeamento com este nome.',
    );
  }
  if (
    error instanceof InvalidImportMappingError ||
    error instanceof InvalidImportMappingTemplateError
  ) {
    return new BadRequestException('Invalid import mapping template.');
  }
  return error;
}

/** Saved column mappings of the holder (US-073, RF-076). Owner-scoped. */
@Controller('import-mapping-templates')
@ApiTags('imports')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid bearer token' })
@UseGuards(BearerAuthGuard)
export class ImportMappingTemplateController {
  public constructor(
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
    @Inject(CreateImportMappingTemplateUseCase)
    private readonly createTemplate: CreateImportMappingTemplateUseCase,
    @Inject(ListOwnedImportMappingTemplatesUseCase)
    private readonly listTemplates: ListOwnedImportMappingTemplatesUseCase,
    @Inject(UpdateOwnedImportMappingTemplateUseCase)
    private readonly updateTemplate: UpdateOwnedImportMappingTemplateUseCase,
    @Inject(DeleteOwnedImportMappingTemplateUseCase)
    private readonly deleteTemplate: DeleteOwnedImportMappingTemplateUseCase,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List the saved column mappings of the holder' })
  @ApiOkResponse({
    schema: {
      properties: { items: { items: templateSchema, type: 'array' } },
      required: ['items'],
      type: 'object',
    },
  })
  public async list(
    @Req() request: FastifyRequest,
  ): Promise<{ items: ImportMappingTemplateResponse[] }> {
    const templates = await this.listTemplates.execute({
      actorId: this.actorId(request),
    });
    return { items: templates.map(toResponse) };
  }

  @Post()
  @ApiOperation({ summary: 'Save a column mapping under a name' })
  @ApiBody({
    schema: {
      properties: fieldProperties,
      required: Object.keys(fieldProperties),
      type: 'object',
    },
  })
  @ApiCreatedResponse({ schema: templateSchema })
  @ApiBadRequestResponse({ description: 'Invalid name, format or mapping' })
  @ApiConflictResponse({ description: 'Name already used by the holder' })
  public async create(
    @Req() request: FastifyRequest,
    @Body(new ZodValidationPipe(fieldsSchema)) body: TemplateFields,
  ): Promise<ImportMappingTemplateResponse> {
    try {
      return toResponse(
        await this.createTemplate.execute({
          actorId: this.actorId(request),
          ...body,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Put(':id')
  @ApiOperation({
    summary: 'Replace a saved column mapping (optimistic version)',
  })
  @ApiParam({ format: 'uuid', name: 'id', type: 'string' })
  @ApiBody({
    schema: {
      properties: {
        ...fieldProperties,
        version: { minimum: 1, type: 'integer' },
      },
      required: [...Object.keys(fieldProperties), 'version'],
      type: 'object',
    },
  })
  @ApiOkResponse({ schema: templateSchema })
  @ApiBadRequestResponse({ description: 'Invalid name, format or mapping' })
  @ApiNotFoundResponse({ description: 'Owned template not found' })
  @ApiConflictResponse({ description: 'Stale version or name already used' })
  public async update(
    @Req() request: FastifyRequest,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body(new ZodValidationPipe(updateSchema)) body: TemplateUpdate,
  ): Promise<ImportMappingTemplateResponse> {
    try {
      return toResponse(
        await this.updateTemplate.execute({
          actorId: this.actorId(request),
          format: body.format,
          mapping: body.mapping,
          name: body.name,
          templateId: id,
          version: body.version,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Delete a saved column mapping (batches keep their mapping snapshot)',
  })
  @ApiParam({ format: 'uuid', name: 'id', type: 'string' })
  @ApiNoContentResponse({ description: 'Deleted' })
  @ApiNotFoundResponse({ description: 'Owned template not found' })
  public async remove(
    @Req() request: FastifyRequest,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
  ): Promise<void> {
    try {
      await this.deleteTemplate.execute({
        actorId: this.actorId(request),
        templateId: id,
      });
    } catch (error) {
      throw mapError(error);
    }
  }

  private actorId(request: FastifyRequest): string {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    return actor.id;
  }
}
