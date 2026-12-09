import {
  CreateImportBatchUseCase,
  DiscardOwnedImportBatchUseCase,
  GetOwnedImportBatchUseCase,
  IMPORT_PAGE_MAX_LIMIT,
  ImportAccountUnavailableError,
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  ImportFileRejectedError,
  ImportFileTooLargeError,
  ImportFormatUnavailableError,
  ImportMappingNotApplicableError,
  ImportMappingTemplateFormatMismatchError,
  ImportMappingTemplateNotFoundError,
  ImportRowLimitExceededError,
  InspectImportFileUseCase,
  ListOwnedImportBatchesUseCase,
  type StagedRowRecord,
} from '@seshat/application';
import {
  ImportBatchStateError,
  importBatchStatuses,
  importFailureCodes,
  importFormats,
  stagedRowErrorActions,
  stagedRowErrorCodes,
  stagedRowErrorFields,
  type ImportBatch,
  type ImportMapping,
} from '@seshat/domain';
import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiPayloadTooLargeResponse,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
  ApiUnsupportedMediaTypeResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import {
  idempotencyKeyHeader,
  mapIdempotencyError,
  parseIdempotencyKeyHeader,
} from '../platform/idempotency-key.js';
import { PublicErrorException } from '../platform/public-error.exception.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';
import {
  importMappingFieldSchema,
  importMappingOpenApiSchema,
  mappingResponse,
} from './import-mapping-schema.js';
import { importFileTooLarge, readImportUpload } from './import-upload.js';

const idSchema = z.uuid();
const uploadFieldsSchema = z
  .object({
    accountId: z.uuid(),
    format: z.enum(importFormats).optional(),
    mapping: importMappingFieldSchema.optional(),
    templateId: z.uuid().optional(),
  })
  .strict()
  .refine(
    (fields) => fields.mapping === undefined || fields.templateId === undefined,
    { message: 'Send a mapping or a template, not both.' },
  );
const inspectFieldsSchema = z
  .object({ format: z.enum(importFormats).optional() })
  .strict();
const pageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(IMPORT_PAGE_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

type PageRequest = z.infer<typeof pageSchema>;

function definedPage(query: PageRequest): { limit?: number; offset?: number } {
  return {
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.offset === undefined ? {} : { offset: query.offset }),
  };
}

const batchProperties: Record<string, SchemaObject> = {
  accountId: { format: 'uuid', type: 'string' },
  createdAt: { format: 'date-time', type: 'string' },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
  discardedAt: { format: 'date-time', nullable: true, type: 'string' },
  failureCode: {
    description: 'Why a readable file produced no staged rows.',
    enum: [...importFailureCodes],
    nullable: true,
    type: 'string',
  },
  fileName: {
    description: 'Base name only; the file itself is never stored.',
    maxLength: 120,
    type: 'string',
  },
  format: { enum: [...importFormats], type: 'string' },
  id: { format: 'uuid', type: 'string' },
  mapping: {
    ...importMappingOpenApiSchema,
    description: 'Column mapping the rows were staged with (CSV, XLSX).',
    nullable: true,
  },
  mappingTemplateId: {
    description: 'Template the mapping came from, kept for traceability.',
    format: 'uuid',
    nullable: true,
    type: 'string',
  },
  status: { enum: [...importBatchStatuses], type: 'string' },
  totals: {
    properties: {
      invalid: { minimum: 0, type: 'integer' },
      rows: { minimum: 0, type: 'integer' },
      valid: { minimum: 0, type: 'integer' },
    },
    required: ['rows', 'valid', 'invalid'],
    type: 'object',
  },
  updatedAt: { format: 'date-time', type: 'string' },
  version: { minimum: 1, type: 'integer' },
};
const batchSchema: SchemaObject = {
  description:
    'An import batch. Staged rows never affect balances before confirmation.',
  properties: batchProperties,
  required: Object.keys(batchProperties),
  type: 'object',
};
const rowProperties: Record<string, SchemaObject> = {
  amount: {
    description: 'Unsigned decimal in the batch currency; null when invalid.',
    nullable: true,
    pattern: '^\\d+(?:\\.\\d+)?$',
    type: 'string',
  },
  counterpartyName: { nullable: true, type: 'string' },
  description: { nullable: true, type: 'string' },
  errors: {
    description:
      'Row errors: the field, the reason and the suggested action. Codes only; never values from the file.',
    items: {
      properties: {
        action: { enum: [...stagedRowErrorActions], type: 'string' },
        code: { enum: [...stagedRowErrorCodes], type: 'string' },
        field: { enum: [...stagedRowErrorFields], type: 'string' },
      },
      required: ['field', 'code', 'action'],
      type: 'object',
    },
    type: 'array',
  },
  externalId: { nullable: true, type: 'string' },
  id: { format: 'uuid', type: 'string' },
  kind: { enum: ['income', 'expense'], nullable: true, type: 'string' },
  occurredOn: { format: 'date', nullable: true, type: 'string' },
  rowNumber: { maximum: 10000, minimum: 1, type: 'integer' },
};
const pageProperties: Record<string, SchemaObject> = {
  limit: { maximum: IMPORT_PAGE_MAX_LIMIT, minimum: 1, type: 'integer' },
  offset: { minimum: 0, type: 'integer' },
  totalCount: { minimum: 0, type: 'integer' },
};
const detailsProperties: Record<string, SchemaObject> = {
  batch: batchSchema,
  rows: {
    properties: {
      ...pageProperties,
      items: {
        items: {
          properties: rowProperties,
          required: Object.keys(rowProperties),
          type: 'object',
        },
        type: 'array',
      },
    },
    required: [...Object.keys(pageProperties), 'items'],
    type: 'object',
  },
};
const listProperties: Record<string, SchemaObject> = {
  ...pageProperties,
  items: { items: batchSchema, type: 'array' },
};

const inspectionProperties: Record<string, SchemaObject> = {
  failureCode: {
    description: 'Why the content could not be read; null when it was.',
    enum: [...importFailureCodes],
    nullable: true,
    type: 'string',
  },
  format: { enum: [...importFormats], type: 'string' },
  mappingApplicable: {
    description: 'Whether a column mapping applies (CSV, XLSX).',
    type: 'boolean',
  },
  sheets: {
    items: {
      properties: {
        columns: {
          description: 'Labels of row 1, by 0-based column index.',
          items: { type: 'string' },
          type: 'array',
        },
        name: { type: 'string' },
        sampleRows: {
          description: 'Up to 5 rows after row 1, as text.',
          items: { items: { type: 'string' }, type: 'array' },
          maxItems: 5,
          type: 'array',
        },
      },
      required: ['name', 'columns', 'sampleRows'],
      type: 'object',
    },
    type: 'array',
  },
  suggestedMapping: {
    ...importMappingOpenApiSchema,
    description: 'Mapping from the known header aliases; null when none match.',
    nullable: true,
  },
};

export type ImportInspectionResponse = Readonly<{
  format: string;
  mappingApplicable: boolean;
  sheets: readonly Readonly<{
    name: string;
    columns: readonly string[];
    sampleRows: readonly (readonly string[])[];
  }>[];
  suggestedMapping: ImportMapping | null;
  failureCode: string | null;
}>;

export type ImportBatchResponse = Readonly<{
  id: string;
  accountId: string;
  fileName: string;
  format: string;
  status: string;
  failureCode: string | null;
  currencyCode: string;
  currencyMinorUnitScale: number;
  totals: Readonly<{ rows: number; valid: number; invalid: number }>;
  mapping: ImportMapping | null;
  mappingTemplateId: string | null;
  createdAt: string;
  updatedAt: string;
  discardedAt: string | null;
  version: number;
}>;

type PageResponse<Item> = Readonly<{
  items: readonly Item[];
  offset: number;
  limit: number;
  totalCount: number;
}>;

export type ImportBatchDetailsResponse = Readonly<{
  batch: ImportBatchResponse;
  rows: PageResponse<StagedRowRecord>;
}>;

const pageQueries = [
  {
    description: `Page size, 1 to ${String(IMPORT_PAGE_MAX_LIMIT)} (default 50)`,
    name: 'limit',
    required: false,
    type: 'integer',
  },
  {
    description: 'Items to skip (default 0)',
    name: 'offset',
    required: false,
    type: 'integer',
  },
] as const;

@Controller('imports')
@ApiTags('imports')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class ImportController {
  public constructor(
    @Inject(CreateImportBatchUseCase)
    private readonly createBatch: CreateImportBatchUseCase,
    @Inject(GetOwnedImportBatchUseCase)
    private readonly getBatch: GetOwnedImportBatchUseCase,
    @Inject(ListOwnedImportBatchesUseCase)
    private readonly listBatches: ListOwnedImportBatchesUseCase,
    @Inject(DiscardOwnedImportBatchUseCase)
    private readonly discardBatch: DiscardOwnedImportBatchUseCase,
    @Inject(InspectImportFileUseCase)
    private readonly inspectFile: InspectImportFileUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post()
  @ApiOperation({
    summary:
      'Upload one statement file and stage its rows for preview (never stored)',
  })
  @ApiHeader(idempotencyKeyHeader)
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      properties: {
        accountId: { format: 'uuid', type: 'string' },
        file: {
          description: 'One .ofx, .csv, .json or .xlsx file up to 5 MiB.',
          format: 'binary',
          type: 'string',
        },
        format: {
          description: 'Optional hint; must match the file extension.',
          enum: [...importFormats],
          type: 'string',
        },
        mapping: {
          description:
            'Optional column mapping v1 as a JSON string (CSV, XLSX; ignored for OFX and JSON). See ImportMapping.',
          maxLength: 2048,
          type: 'string',
        },
        templateId: {
          description:
            'Optional saved mapping template of the holder; not with mapping.',
          format: 'uuid',
          type: 'string',
        },
      },
      required: ['accountId', 'file'],
      type: 'object',
    },
  })
  @ApiCreatedResponse({ schema: batchSchema })
  @ApiBadRequestResponse({
    description: 'Missing file, invalid fields or idempotency key',
  })
  @ApiNotFoundResponse({
    description: 'Owned active account or mapping template not found',
  })
  @ApiConflictResponse({ description: 'Idempotency key reused or in use' })
  @ApiPayloadTooLargeResponse({ description: 'File over 5 MiB' })
  @ApiUnsupportedMediaTypeResponse({
    description: 'Not multipart, or file type, extension or content rejected',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Over 10 000 rows, format not available yet, or a template of another format',
  })
  public async create(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<ImportBatchResponse> {
    const actorId = this.actorId(request);
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    const upload = await readImportUpload(request);
    const fields = uploadFieldsSchema.safeParse(upload.fields);
    if (!fields.success) {
      throw new BadRequestException('Invalid import request.');
    }
    try {
      return mapBatch(
        await this.createBatch.execute({
          accountId: fields.data.accountId,
          actorId,
          bytes: upload.bytes,
          declaredFormat: fields.data.format,
          fileName: upload.fileName,
          idempotencyKey: key,
          mapping: fields.data.mapping,
          templateId: fields.data.templateId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post('inspect')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Read a statement file in memory and return its sheets, columns and a suggested mapping (nothing is stored)',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      properties: {
        file: {
          description: 'One .ofx, .csv, .json or .xlsx file up to 5 MiB.',
          format: 'binary',
          type: 'string',
        },
        format: {
          description: 'Optional hint; must match the file extension.',
          enum: [...importFormats],
          type: 'string',
        },
      },
      required: ['file'],
      type: 'object',
    },
  })
  @ApiOkResponse({
    schema: {
      properties: inspectionProperties,
      required: Object.keys(inspectionProperties),
      type: 'object',
    },
  })
  @ApiBadRequestResponse({ description: 'Missing file or invalid fields' })
  @ApiPayloadTooLargeResponse({ description: 'File over 5 MiB' })
  @ApiUnsupportedMediaTypeResponse({
    description:
      'Not multipart, or file type, extension, archive or content rejected',
  })
  public async inspect(
    @Req() request: FastifyRequest,
  ): Promise<ImportInspectionResponse> {
    this.actorId(request);
    const upload = await readImportUpload(request);
    const fields = inspectFieldsSchema.safeParse(upload.fields);
    if (!fields.success) {
      throw new BadRequestException('Invalid import request.');
    }
    try {
      const result = this.inspectFile.execute({
        bytes: upload.bytes,
        declaredFormat: fields.data.format,
        fileName: upload.fileName,
      });
      return {
        failureCode: result.failureCode,
        format: result.format,
        mappingApplicable: result.mappingApplicable,
        sheets: result.sheets.map((sheet) => ({
          columns: [...sheet.columns],
          name: sheet.name,
          sampleRows: sheet.sampleRows.map((row) => [...row]),
        })),
        suggestedMapping:
          result.suggestedMapping === null
            ? null
            : mappingResponse(result.suggestedMapping),
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get()
  @ApiOperation({ summary: 'List import batches of the holder, newest first' })
  @ApiQuery(pageQueries[0])
  @ApiQuery(pageQueries[1])
  @ApiOkResponse({
    schema: {
      properties: listProperties,
      required: Object.keys(listProperties),
      type: 'object',
    },
  })
  public async list(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(pageSchema)) query: PageRequest,
  ): Promise<PageResponse<ImportBatchResponse>> {
    const result = await this.listBatches.execute({
      actorId: this.actorId(request),
      ...definedPage(query),
    });
    return {
      items: result.batches.map(mapBatch),
      limit: result.limit,
      offset: result.offset,
      totalCount: result.totalCount,
    };
  }

  @Get(':batchId')
  @ApiOperation({ summary: 'Read an owned import batch with staged rows' })
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiQuery(pageQueries[0])
  @ApiQuery(pageQueries[1])
  @ApiOkResponse({
    schema: {
      properties: detailsProperties,
      required: Object.keys(detailsProperties),
      type: 'object',
    },
  })
  @ApiNotFoundResponse({ description: 'Owned import batch not found' })
  public async get(
    @Req() request: FastifyRequest,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
    @Query(new ZodValidationPipe(pageSchema)) query: PageRequest,
  ): Promise<ImportBatchDetailsResponse> {
    try {
      const details = await this.getBatch.execute({
        actorId: this.actorId(request),
        batchId,
        ...definedPage(query),
      });
      return {
        batch: mapBatch(details.batch),
        rows: {
          items: details.rows.rows.map((row) => ({
            amount: row.amount,
            counterpartyName: row.counterpartyName,
            description: row.description,
            errors: row.errors.map(({ action, code, field }) => ({
              action,
              code,
              field,
            })),
            externalId: row.externalId,
            id: row.id,
            kind: row.kind,
            occurredOn: row.occurredOn,
            rowNumber: row.rowNumber,
          })),
          limit: details.limit,
          offset: details.offset,
          totalCount: details.rows.totalCount,
        },
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':batchId/discard')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Discard an unconfirmed import batch and delete its staged rows',
  })
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiOkResponse({ schema: batchSchema })
  @ApiNotFoundResponse({ description: 'Owned import batch not found' })
  @ApiConflictResponse({ description: 'Batch changed by another request' })
  @ApiUnprocessableEntityResponse({
    description: 'Batch already confirmed or discarded',
  })
  public async discard(
    @Req() request: FastifyRequest,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
  ): Promise<ImportBatchResponse> {
    try {
      return mapBatch(
        await this.discardBatch.execute({
          actorId: this.actorId(request),
          batchId,
        }),
      );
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

export function mapBatch(batch: ImportBatch): ImportBatchResponse {
  const value = batch.toSnapshot();
  return {
    accountId: value.accountId,
    createdAt: value.createdAt.toISOString(),
    currencyCode: value.currency.code,
    currencyMinorUnitScale: value.currency.minorUnitScale,
    discardedAt: value.discardedAt?.toISOString() ?? null,
    failureCode: value.failureCode,
    fileName: value.fileName,
    format: value.format,
    id: value.id,
    mapping: value.mapping === null ? null : mappingResponse(value.mapping),
    mappingTemplateId: value.mappingTemplateId,
    status: value.status,
    totals: { ...value.totals },
    updatedAt: value.updatedAt.toISOString(),
    version: value.version,
  };
}

function mapError(error: unknown): Error {
  const idempotencyError = mapIdempotencyError(error);
  if (idempotencyError !== undefined) return idempotencyError;
  if (error instanceof ImportFileTooLargeError) return importFileTooLarge();
  if (error instanceof ImportFileRejectedError) {
    return new PublicErrorException(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'IMPORT_UNSUPPORTED_FILE',
      'O arquivo não é de um tipo aceito ou o conteúdo não corresponde à extensão.',
    );
  }
  if (error instanceof ImportFormatUnavailableError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_FORMAT_UNAVAILABLE',
      'Este formato de importação ainda não está disponível.',
    );
  }
  if (error instanceof ImportRowLimitExceededError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_TOO_MANY_ROWS',
      'O arquivo excede o limite de 10.000 linhas.',
    );
  }
  if (error instanceof ImportAccountUnavailableError) {
    return new NotFoundException('Account not found.');
  }
  if (error instanceof ImportMappingNotApplicableError) {
    return new BadRequestException('Invalid import request.');
  }
  if (error instanceof ImportMappingTemplateNotFoundError) {
    return new NotFoundException('Import mapping template not found.');
  }
  if (error instanceof ImportMappingTemplateFormatMismatchError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_TEMPLATE_FORMAT_MISMATCH',
      'O modelo de mapeamento é de outro formato de arquivo.',
    );
  }
  if (error instanceof ImportBatchNotFoundError) {
    return new NotFoundException('Import batch not found.');
  }
  if (error instanceof ImportBatchConflictError) {
    return new ConflictException(error.message);
  }
  if (error instanceof ImportBatchStateError) {
    return new UnprocessableEntityException('Import batch state.');
  }
  return error instanceof Error ? error : new Error('Unknown import error.');
}
