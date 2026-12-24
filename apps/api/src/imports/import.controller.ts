import {
  ConfirmImportBatchUseCase,
  CreateImportBatchUseCase,
  DecideImportDuplicateUseCase,
  DiscardOwnedImportBatchUseCase,
  EditImportStagedRowUseCase,
  GetOwnedImportBatchUseCase,
  IMPORT_PAGE_MAX_LIMIT,
  ImportAccountUnavailableError,
  importBankTemplateChoices,
  ImportBatchConflictError,
  ImportBatchNotFoundError,
  ImportBatchNotStagedError,
  ImportConfirmationRefusedError,
  ImportFileRejectedError,
  ImportFileTooLargeError,
  ImportFormatUnavailableError,
  ImportMappingNotApplicableError,
  ImportMappingTemplateFormatMismatchError,
  ImportMappingTemplateNotFoundError,
  ImportRowLimitExceededError,
  ImportRowNotDuplicateError,
  ImportStagedRowNotFoundError,
  InspectImportFileUseCase,
  ListOwnedImportBatchesUseCase,
  SetImportStagedRowExclusionUseCase,
  StatementReaderBusyError,
  type ImportBatchSummary,
  type ImportConfirmationRefusal,
  type ImportRowReview,
  type StagedRowRecord,
} from '@seshat/application';
import {
  IMPORT_COUNTERPARTY_NAME_MAX_LENGTH,
  IMPORT_DESCRIPTION_MAX_LENGTH,
  IMPORT_DUPLICATE_REASON_MAX_LENGTH,
  importBankTemplateChecks,
  importBankTemplateConfidences,
  importBankTemplateEvidences,
  importBankTemplateIds,
  importBankTemplateStatuses,
  ImportBatchStateError,
  importDocumentNoticeReasons,
  importDuplicateDecisions,
  importDuplicateMatchFields,
  importDuplicateStatuses,
  InvalidImportDuplicateError,
  importBatchStatuses,
  importExtractionConfidences,
  importFailureCodes,
  importFormats,
  stagedRowErrorActions,
  stagedRowErrorCodes,
  stagedRowErrorFields,
  type ImportBankTemplateReading,
  type ImportBatch,
  type ImportMapping,
  type StagedRowDuplicate,
} from '@seshat/domain';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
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
  ApiServiceUnavailableResponse,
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
    bankTemplate: z.enum(importBankTemplateChoices).optional(),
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

const versionSchema = z.number().int().min(1).max(2_147_483_647);
const versionBodySchema = z.strictObject({ version: versionSchema });
type VersionBody = z.infer<typeof versionBodySchema>;
/**
 * Values are validated by the Domain and come back as row errors; the
 * limits here only bound the request. Amounts are decimal strings, never
 * JSON numbers (precise money).
 */
const rowEditSchema = z.strictObject({
  amount: z.string().max(64).nullable(),
  counterpartyName: z
    .string()
    .max(IMPORT_COUNTERPARTY_NAME_MAX_LENGTH * 4)
    .nullable(),
  description: z
    .string()
    .max(IMPORT_DESCRIPTION_MAX_LENGTH * 4)
    .nullable(),
  kind: z.enum(['income', 'expense']).nullable(),
  occurredOn: z.string().max(32).nullable(),
  version: versionSchema,
});
type RowEditBody = z.infer<typeof rowEditSchema>;
const duplicateDecisionSchema = z.strictObject({
  decision: z.enum(importDuplicateDecisions),
  reason: z
    .string()
    .max(IMPORT_DUPLICATE_REASON_MAX_LENGTH * 4)
    .nullable()
    .optional(),
  version: versionSchema,
});
type DuplicateDecisionBody = z.infer<typeof duplicateDecisionSchema>;

function definedPage(query: PageRequest): { limit?: number; offset?: number } {
  return {
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.offset === undefined ? {} : { offset: query.offset }),
  };
}

const bankTemplateProperties: Record<string, SchemaObject> = {
  balanceCheck: {
    description:
      'Printed balances and totals against the rows read; rows: where they stop matching (at most 50, may be empty).',
    properties: {
      result: { enum: [...importBankTemplateChecks], type: 'string' },
      rows: { items: { minimum: 1, type: 'integer' }, type: 'array' },
    },
    required: ['result', 'rows'],
    type: 'object',
  },
  confidence: {
    description:
      'high: the file names the institution. medium: only its layout tells.',
    enum: [...importBankTemplateConfidences],
    type: 'string',
  },
  evidence: {
    description: 'What identified the layout; codes only.',
    items: { enum: [...importBankTemplateEvidences], type: 'string' },
    type: 'array',
  },
  status: {
    description:
      'applied: the template read the rows. layout_changed: the file resembles the institution but not the known layout, so the generic reader was used. refused: the holder chose not to use it.',
    enum: [...importBankTemplateStatuses],
    type: 'string',
  },
  template: { enum: [...importBankTemplateIds], type: 'string' },
  version: {
    description: 'Layout version of the template.',
    minimum: 1,
    type: 'integer',
  },
};
const bankTemplateSchema: SchemaObject = {
  description:
    'Bank template found in the file (US-079); null when none matches.',
  nullable: true,
  properties: bankTemplateProperties,
  required: Object.keys(bankTemplateProperties),
  type: 'object',
};
const batchProperties: Record<string, SchemaObject> = {
  accountId: { format: 'uuid', type: 'string' },
  bankTemplate: bankTemplateSchema,
  createdAt: { format: 'date-time', type: 'string' },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
  discardedAt: { format: 'date-time', nullable: true, type: 'string' },
  document: {
    description:
      'Pages read from a PDF and the ones to check before confirming (US-077); null for other formats and failed files.',
    nullable: true,
    properties: {
      notices: {
        items: {
          properties: {
            lines: {
              description:
                'Printed lines left out, counted from the top of the page; only with summary_lines and unmatched_lines.',
              items: { minimum: 1, type: 'integer' },
              type: 'array',
            },
            page: { minimum: 1, type: 'integer' },
            reason: {
              description:
                'unreadable: the page could not be read. no_rows: no entry was recognized on it. images: images cover a relevant part beside the recognized rows. slanted_text: text drawn at an angle was left out. summary_lines: lines labelled like a balance or a total, which may be entries, were left out. unmatched_lines: other lines that look like entries became no row.',
              enum: [...importDocumentNoticeReasons],
              type: 'string',
            },
          },
          required: ['page', 'reason'],
          type: 'object',
        },
        type: 'array',
      },
      pageCount: { minimum: 1, type: 'integer' },
    },
    required: ['pageCount', 'notices'],
    type: 'object',
  },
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
  confirmedAt: {
    description: 'When the batch was confirmed; null otherwise.',
    format: 'date-time',
    nullable: true,
    type: 'string',
  },
  version: {
    description:
      'Staging version: send it back to edit, exclude, include or confirm.',
    minimum: 1,
    type: 'integer',
  },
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
  edited: {
    description:
      'Whether the holder edited the row (values shown are the edited ones).',
    type: 'boolean',
  },
  excluded: {
    description: 'Kept in the batch but never confirmed.',
    type: 'boolean',
  },
  externalId: { nullable: true, type: 'string' },
  extraction: {
    description:
      'Where a PDF row was read, in points from the top-left corner of the page, and how surely; null for other formats.',
    nullable: true,
    properties: {
      confidence: { enum: [...importExtractionConfidences], type: 'string' },
      page: { minimum: 1, type: 'integer' },
      x: { minimum: 0, type: 'integer' },
      y: { minimum: 0, type: 'integer' },
    },
    required: ['page', 'x', 'y', 'confidence'],
    type: 'object',
  },
  id: { format: 'uuid', type: 'string' },
  kind: { enum: ['income', 'expense'], nullable: true, type: 'string' },
  occurredOn: { format: 'date', nullable: true, type: 'string' },
  rowNumber: { maximum: 10000, minimum: 1, type: 'integer' },
  duplicate: {
    description:
      'Duplicate suspicion (US-075, rule v1) and the holder decision; null when none. Candidates are only entries of the same owner and account, or earlier rows of the same file.',
    nullable: true,
    properties: {
      decidedAt: { format: 'date-time', nullable: true, type: 'string' },
      decision: {
        description:
          'keep_existing: the row is not recorded. import_new and keep_both: the row is recorded and the compared entry is left untouched. Null while undecided.',
        enum: [...importDuplicateDecisions],
        nullable: true,
        type: 'string',
      },
      evidence: {
        properties: {
          candidate: {
            description:
              'Snapshot of the compared record when it was compared. id is set for kind transaction, rowNumber for kind staged_row.',
            properties: {
              amount: {
                description: 'Unsigned decimal in the candidate currency.',
                nullable: true,
                type: 'string',
              },
              counterpartyName: { nullable: true, type: 'string' },
              currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
              description: { nullable: true, type: 'string' },
              entryKind: {
                enum: ['income', 'expense'],
                nullable: true,
                type: 'string',
              },
              id: { format: 'uuid', nullable: true, type: 'string' },
              kind: { enum: ['transaction', 'staged_row'], type: 'string' },
              occurredOn: { format: 'date', nullable: true, type: 'string' },
              rowNumber: {
                maximum: 10000,
                minimum: 1,
                nullable: true,
                type: 'integer',
              },
            },
            required: [
              'kind',
              'id',
              'rowNumber',
              'occurredOn',
              'entryKind',
              'amount',
              'currencyCode',
              'description',
              'counterpartyName',
            ],
            type: 'object',
          },
          matchedFields: {
            items: { enum: [...importDuplicateMatchFields], type: 'string' },
            type: 'array',
          },
          ruleVersion: { minimum: 1, type: 'integer' },
        },
        required: ['candidate', 'matchedFields', 'ruleVersion'],
        type: 'object',
      },
      reason: {
        description: 'Optional note the holder gave with the decision.',
        maxLength: IMPORT_DUPLICATE_REASON_MAX_LENGTH,
        nullable: true,
        type: 'string',
      },
      status: { enum: [...importDuplicateStatuses], type: 'string' },
    },
    required: ['status', 'decision', 'decidedAt', 'reason', 'evidence'],
    type: 'object',
  },
};
const rowSchema: SchemaObject = {
  properties: rowProperties,
  required: Object.keys(rowProperties),
  type: 'object',
};
const decimalSchema = (description: string): SchemaObject => ({
  description,
  pattern: '^-?\\d+(?:\\.\\d+)?$',
  type: 'string',
});
const effectProperties: Record<string, SchemaObject> = {
  accountId: { format: 'uuid', type: 'string' },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
  expense: decimalSchema('Sum of included valid expenses.'),
  income: decimalSchema('Sum of included valid incomes.'),
  net: decimalSchema('income − expense; may be negative.'),
};
const summaryProperties: Record<string, SchemaObject> = {
  effects: {
    description:
      'Predicted effect of the confirmation per account and currency.',
    items: {
      properties: effectProperties,
      required: Object.keys(effectProperties),
      type: 'object',
    },
    type: 'array',
  },
  duplicates: {
    description:
      'Duplicate suspicions among included rows. Confirmation needs undecided = 0; keptExisting rows are not recorded and are left out of effects.',
    properties: {
      exact: { minimum: 0, type: 'integer' },
      keptExisting: { minimum: 0, type: 'integer' },
      suspected: { minimum: 0, type: 'integer' },
      undecided: { minimum: 0, type: 'integer' },
    },
    required: ['exact', 'suspected', 'undecided', 'keptExisting'],
    type: 'object',
  },
  excluded: { minimum: 0, type: 'integer' },
  invalid: {
    description: 'Included rows with errors; confirmation needs 0.',
    minimum: 0,
    type: 'integer',
  },
  rows: { minimum: 0, type: 'integer' },
  valid: {
    description: 'Included rows without errors: what is confirmed.',
    minimum: 0,
    type: 'integer',
  },
};
const summarySchema: SchemaObject = {
  description: 'Batch summary for the review screen.',
  properties: summaryProperties,
  required: Object.keys(summaryProperties),
  type: 'object',
};
const reviewProperties: Record<string, SchemaObject> = {
  batch: batchSchema,
  row: rowSchema,
  summary: summarySchema,
};
const confirmationProperties: Record<string, SchemaObject> = {
  batch: batchSchema,
  importedCount: {
    description: 'Entries recorded by the confirmation.',
    minimum: 0,
    type: 'integer',
  },
  skippedCount: {
    description:
      'Included rows not recorded because the holder kept the existing entry.',
    minimum: 0,
    type: 'integer',
  },
};
const versionBodyOpenApi: SchemaObject = {
  properties: { version: { minimum: 1, type: 'integer' } },
  required: ['version'],
  type: 'object',
};
const pageProperties: Record<string, SchemaObject> = {
  limit: { maximum: IMPORT_PAGE_MAX_LIMIT, minimum: 1, type: 'integer' },
  offset: { minimum: 0, type: 'integer' },
  totalCount: { minimum: 0, type: 'integer' },
};
const detailsProperties: Record<string, SchemaObject> = {
  batch: batchSchema,
  summary: summarySchema,
  rows: {
    properties: {
      ...pageProperties,
      items: { items: rowSchema, type: 'array' },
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
  bankTemplate: {
    ...bankTemplateSchema,
    description:
      'Bank template an upload without a mapping would use, for a CSV; null when none. Other formats tell it in the batch.',
  },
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

export type ImportBankTemplateResponse = Readonly<{
  template: string;
  version: number;
  status: string;
  confidence: string;
  evidence: readonly string[];
  balanceCheck: Readonly<{ result: string; rows: readonly number[] }>;
}>;

export type ImportInspectionResponse = Readonly<{
  bankTemplate: ImportBankTemplateResponse | null;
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
  bankTemplate: ImportBankTemplateResponse | null;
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
  document: Readonly<{
    pageCount: number;
    notices: readonly Readonly<{
      lines?: readonly number[];
      page: number;
      reason: string;
    }>[];
  }> | null;
  createdAt: string;
  updatedAt: string;
  discardedAt: string | null;
  confirmedAt: string | null;
  version: number;
}>;

export type ImportStagedRowResponse = Readonly<{
  id: string;
  rowNumber: number;
  occurredOn: string | null;
  kind: string | null;
  amount: string | null;
  description: string | null;
  externalId: string | null;
  counterpartyName: string | null;
  errors: readonly Readonly<{ field: string; code: string; action: string }>[];
  excluded: boolean;
  edited: boolean;
  extraction: Readonly<{
    page: number;
    x: number;
    y: number;
    confidence: string;
  }> | null;
  duplicate: ImportRowDuplicateResponse | null;
}>;

export type ImportRowDuplicateResponse = Readonly<{
  status: string;
  decision: string | null;
  decidedAt: string | null;
  reason: string | null;
  evidence: Readonly<{
    ruleVersion: number;
    matchedFields: readonly string[];
    candidate: Readonly<{
      kind: 'transaction' | 'staged_row';
      id: string | null;
      rowNumber: number | null;
      occurredOn: string | null;
      entryKind: string | null;
      amount: string | null;
      currencyCode: string;
      description: string | null;
      counterpartyName: string | null;
    }>;
  }>;
}>;

export type ImportBatchSummaryResponse = Readonly<{
  rows: number;
  valid: number;
  invalid: number;
  excluded: number;
  duplicates: Readonly<{
    exact: number;
    suspected: number;
    undecided: number;
    keptExisting: number;
  }>;
  effects: readonly Readonly<{
    accountId: string;
    currencyCode: string;
    currencyMinorUnitScale: number;
    income: string;
    expense: string;
    net: string;
  }>[];
}>;

export type ImportRowReviewResponse = Readonly<{
  batch: ImportBatchResponse;
  row: ImportStagedRowResponse;
  summary: ImportBatchSummaryResponse;
}>;

export type ImportConfirmationResponse = Readonly<{
  batch: ImportBatchResponse;
  importedCount: number;
  skippedCount: number;
}>;

type PageResponse<Item> = Readonly<{
  items: readonly Item[];
  offset: number;
  limit: number;
  totalCount: number;
}>;

export type ImportBatchDetailsResponse = Readonly<{
  batch: ImportBatchResponse;
  summary: ImportBatchSummaryResponse;
  rows: PageResponse<ImportStagedRowResponse>;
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
    @Inject(EditImportStagedRowUseCase)
    private readonly editRow: EditImportStagedRowUseCase,
    @Inject(SetImportStagedRowExclusionUseCase)
    private readonly setExclusion: SetImportStagedRowExclusionUseCase,
    @Inject(ConfirmImportBatchUseCase)
    private readonly confirmBatch: ConfirmImportBatchUseCase,
    @Inject(DecideImportDuplicateUseCase)
    private readonly decideDuplicate: DecideImportDuplicateUseCase,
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
        bankTemplate: {
          description:
            'auto (default) uses the bank template found in the file; none refuses it. A mapping or a templateId also refuses it.',
          enum: [...importBankTemplateChoices],
          type: 'string',
        },
        file: {
          description:
            'One .ofx, .csv, .json, .xlsx or digital .pdf file up to 5 MiB.',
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
  @ApiServiceUnavailableResponse({
    description:
      'IMPORT_READER_BUSY: too many PDF files being read, or another one of the holder; send it again',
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
          bankTemplate: fields.data.bankTemplate,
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
          description:
            'One .ofx, .csv, .json, .xlsx or digital .pdf file up to 5 MiB.',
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
        bankTemplate: mapBankTemplate(result.bankTemplate),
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
          items: details.rows.rows.map(mapRow),
          limit: details.limit,
          offset: details.offset,
          totalCount: details.rows.totalCount,
        },
        summary: mapSummary(details.summary),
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

  @Put(':batchId/rows/:rowId')
  @ApiOperation({
    summary:
      'Edit a staged row and revalidate it (never touches entries or balances)',
  })
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiParam({ format: 'uuid', name: 'rowId', type: 'string' })
  @ApiBody({
    schema: {
      description:
        'Replaces every editable value. Invalid values are saved as null and reported in row.errors.',
      properties: {
        amount: {
          description: 'Unsigned decimal string; kind gives the direction.',
          nullable: true,
          type: 'string',
        },
        counterpartyName: { nullable: true, type: 'string' },
        description: { nullable: true, type: 'string' },
        kind: { enum: ['income', 'expense'], nullable: true, type: 'string' },
        occurredOn: {
          description: 'Civil date YYYY-MM-DD.',
          nullable: true,
          type: 'string',
        },
        version: { minimum: 1, type: 'integer' },
      },
      required: [
        'occurredOn',
        'kind',
        'amount',
        'description',
        'counterpartyName',
        'version',
      ],
      type: 'object',
    },
  })
  @ApiOkResponse({
    schema: {
      properties: reviewProperties,
      required: Object.keys(reviewProperties),
      type: 'object',
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid payload' })
  @ApiNotFoundResponse({ description: 'Owned import batch or row not found' })
  @ApiConflictResponse({
    description: 'IMPORT_BATCH_VERSION_CONFLICT: stale staging version',
  })
  @ApiUnprocessableEntityResponse({
    description: 'IMPORT_BATCH_NOT_STAGED: batch no longer in preview',
  })
  public async updateRow(
    @Req() request: FastifyRequest,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
    @Param('rowId', new ZodValidationPipe(idSchema)) rowId: string,
    @Body(new ZodValidationPipe(rowEditSchema)) body: RowEditBody,
  ): Promise<ImportRowReviewResponse> {
    try {
      return mapReview(
        await this.editRow.execute({
          actorId: this.actorId(request),
          amount: body.amount,
          batchId,
          counterpartyName: body.counterpartyName,
          description: body.description,
          kind: body.kind,
          occurredOn: body.occurredOn,
          rowId,
          version: body.version,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':batchId/rows/:rowId/exclude')
  @HttpCode(200)
  @ApiOperation({ summary: 'Exclude a staged row from the confirmation' })
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiParam({ format: 'uuid', name: 'rowId', type: 'string' })
  @ApiBody({ schema: versionBodyOpenApi })
  @ApiOkResponse({
    schema: {
      properties: reviewProperties,
      required: Object.keys(reviewProperties),
      type: 'object',
    },
  })
  @ApiNotFoundResponse({ description: 'Owned import batch or row not found' })
  @ApiConflictResponse({
    description: 'IMPORT_BATCH_VERSION_CONFLICT: stale staging version',
  })
  @ApiUnprocessableEntityResponse({
    description: 'IMPORT_BATCH_NOT_STAGED: batch no longer in preview',
  })
  public async excludeRow(
    @Req() request: FastifyRequest,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
    @Param('rowId', new ZodValidationPipe(idSchema)) rowId: string,
    @Body(new ZodValidationPipe(versionBodySchema)) body: VersionBody,
  ): Promise<ImportRowReviewResponse> {
    return this.changeExclusion(request, batchId, rowId, body.version, true);
  }

  @Post(':batchId/rows/:rowId/include')
  @HttpCode(200)
  @ApiOperation({ summary: 'Include an excluded staged row again' })
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiParam({ format: 'uuid', name: 'rowId', type: 'string' })
  @ApiBody({ schema: versionBodyOpenApi })
  @ApiOkResponse({
    schema: {
      properties: reviewProperties,
      required: Object.keys(reviewProperties),
      type: 'object',
    },
  })
  @ApiNotFoundResponse({ description: 'Owned import batch or row not found' })
  @ApiConflictResponse({
    description: 'IMPORT_BATCH_VERSION_CONFLICT: stale staging version',
  })
  @ApiUnprocessableEntityResponse({
    description: 'IMPORT_BATCH_NOT_STAGED: batch no longer in preview',
  })
  public async includeRow(
    @Req() request: FastifyRequest,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
    @Param('rowId', new ZodValidationPipe(idSchema)) rowId: string,
    @Body(new ZodValidationPipe(versionBodySchema)) body: VersionBody,
  ): Promise<ImportRowReviewResponse> {
    return this.changeExclusion(request, batchId, rowId, body.version, false);
  }

  @Post(':batchId/rows/:rowId/duplicate-decision')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Decide on a duplicate suspicion: keep the existing entry, import the new row or keep both (revisable until confirmation; never changes the existing entry)',
  })
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiParam({ format: 'uuid', name: 'rowId', type: 'string' })
  @ApiBody({
    schema: {
      properties: {
        decision: { enum: [...importDuplicateDecisions], type: 'string' },
        reason: {
          description: `Optional note, up to ${String(IMPORT_DUPLICATE_REASON_MAX_LENGTH)} characters.`,
          nullable: true,
          type: 'string',
        },
        version: { minimum: 1, type: 'integer' },
      },
      required: ['decision', 'version'],
      type: 'object',
    },
  })
  @ApiOkResponse({
    schema: {
      properties: reviewProperties,
      required: Object.keys(reviewProperties),
      type: 'object',
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid payload' })
  @ApiNotFoundResponse({ description: 'Owned import batch or row not found' })
  @ApiConflictResponse({
    description: 'IMPORT_BATCH_VERSION_CONFLICT: stale staging version',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'IMPORT_BATCH_NOT_STAGED (batch no longer in preview) or IMPORT_ROW_NOT_DUPLICATE (row has no suspicion)',
  })
  public async decideRowDuplicate(
    @Req() request: FastifyRequest,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
    @Param('rowId', new ZodValidationPipe(idSchema)) rowId: string,
    @Body(new ZodValidationPipe(duplicateDecisionSchema))
    body: DuplicateDecisionBody,
  ): Promise<ImportRowReviewResponse> {
    try {
      return mapReview(
        await this.decideDuplicate.execute({
          actorId: this.actorId(request),
          batchId,
          decision: body.decision,
          reason: body.reason ?? null,
          rowId,
          version: body.version,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':batchId/confirm')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Confirm a reviewed batch: records its included valid rows as entries, all or nothing',
  })
  @ApiHeader(idempotencyKeyHeader)
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiBody({ schema: versionBodyOpenApi })
  @ApiOkResponse({
    schema: {
      properties: confirmationProperties,
      required: Object.keys(confirmationProperties),
      type: 'object',
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid payload or idempotency key' })
  @ApiNotFoundResponse({ description: 'Owned import batch not found' })
  @ApiConflictResponse({
    description:
      'IMPORT_BATCH_VERSION_CONFLICT (stale version or a concurrent change), IMPORT_BATCH_DUPLICATES_CHANGED (a compared entry changed or a new candidate appeared: nothing was written, the affected rows need a new decision and the batch version moved), or idempotency key reused or in use',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'IMPORT_BATCH_NOT_STAGED, IMPORT_BATCH_HAS_INVALID_ROWS, IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES, IMPORT_BATCH_NOTHING_TO_CONFIRM or IMPORT_ACCOUNT_UNAVAILABLE',
  })
  public async confirm(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
    @Body(new ZodValidationPipe(versionBodySchema)) body: VersionBody,
  ): Promise<ImportConfirmationResponse> {
    const actorId = this.actorId(request);
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      const result = await this.confirmBatch.execute({
        actorId,
        batchId,
        idempotencyKey: key,
        version: body.version,
      });
      return {
        batch: mapBatch(result.batch),
        importedCount: result.importedCount,
        skippedCount: result.skippedCount,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  private async changeExclusion(
    request: FastifyRequest,
    batchId: string,
    rowId: string,
    version: number,
    excluded: boolean,
  ): Promise<ImportRowReviewResponse> {
    try {
      return mapReview(
        await this.setExclusion.execute({
          actorId: this.actorId(request),
          batchId,
          excluded,
          rowId,
          version,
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

function mapBankTemplate(
  value: ImportBankTemplateReading | null | undefined,
): ImportBankTemplateResponse | null {
  return value == null
    ? null
    : {
        balanceCheck: {
          result: value.balanceCheck.result,
          rows: [...value.balanceCheck.rows],
        },
        confidence: value.confidence,
        evidence: [...value.evidence],
        status: value.status,
        template: value.template,
        version: value.version,
      };
}

export function mapBatch(batch: ImportBatch): ImportBatchResponse {
  const value = batch.toSnapshot();
  return {
    accountId: value.accountId,
    bankTemplate: mapBankTemplate(value.bankTemplate),
    createdAt: value.createdAt.toISOString(),
    currencyCode: value.currency.code,
    currencyMinorUnitScale: value.currency.minorUnitScale,
    confirmedAt: value.confirmedAt?.toISOString() ?? null,
    discardedAt: value.discardedAt?.toISOString() ?? null,
    document:
      value.document == null
        ? null
        : {
            notices: value.document.notices.map(({ lines, page, reason }) => ({
              ...(lines === undefined ? {} : { lines }),
              page,
              reason,
            })),
            pageCount: value.document.pageCount,
          },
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

function mapRow(row: StagedRowRecord): ImportStagedRowResponse {
  return {
    amount: row.amount,
    counterpartyName: row.counterpartyName,
    description: row.description,
    duplicate: mapDuplicate(row.duplicate ?? null),
    edited: row.editedAt !== null,
    errors: row.errors.map(({ action, code, field }) => ({
      action,
      code,
      field,
    })),
    excluded: row.excluded,
    externalId: row.externalId,
    extraction: row.extraction == null ? null : { ...row.extraction },
    id: row.id,
    kind: row.kind,
    occurredOn: row.occurredOn,
    rowNumber: row.rowNumber,
  };
}

/** Only the owner's own candidate values; never version metadata. */
function mapDuplicate(
  duplicate: StagedRowDuplicate | null,
): ImportRowDuplicateResponse | null {
  if (duplicate === null) return null;
  const { candidate } = duplicate.evidence;
  return {
    decidedAt: duplicate.decidedAt?.toISOString() ?? null,
    decision: duplicate.decision,
    evidence: {
      candidate: {
        amount: candidate.amount,
        counterpartyName: candidate.counterpartyName,
        currencyCode: candidate.currencyCode,
        description: candidate.description,
        entryKind: candidate.entryKind,
        id: candidate.kind === 'transaction' ? candidate.id : null,
        kind: candidate.kind,
        occurredOn: candidate.occurredOn,
        rowNumber: candidate.kind === 'staged_row' ? candidate.rowNumber : null,
      },
      matchedFields: [...duplicate.evidence.matchedFields],
      ruleVersion: duplicate.evidence.ruleVersion,
    },
    reason: duplicate.reason,
    status: duplicate.evidence.status,
  };
}

function mapSummary(summary: ImportBatchSummary): ImportBatchSummaryResponse {
  return {
    effects: summary.effects.map((effect) => ({
      accountId: effect.accountId,
      currencyCode: effect.currency.code,
      currencyMinorUnitScale: effect.currency.minorUnitScale,
      expense: effect.expense,
      income: effect.income,
      net: effect.net,
    })),
    duplicates: { ...summary.duplicates },
    excluded: summary.excluded,
    invalid: summary.invalid,
    rows: summary.rows,
    valid: summary.valid,
  };
}

function mapReview(review: ImportRowReview): ImportRowReviewResponse {
  return {
    batch: mapBatch(review.batch),
    row: mapRow(review.row),
    summary: mapSummary(review.summary),
  };
}

const confirmationRefusals: Readonly<
  Record<ImportConfirmationRefusal, readonly [code: string, message: string]>
> = {
  account_unavailable: [
    'IMPORT_ACCOUNT_UNAVAILABLE',
    'A conta de destino não está mais ativa nesta moeda.',
  ],
  duplicates_changed: [
    'IMPORT_BATCH_DUPLICATES_CHANGED',
    'Um lançamento comparado mudou ou surgiu uma nova possível duplicidade. Revise as linhas marcadas antes de confirmar.',
  ],
  invalid_rows: [
    'IMPORT_BATCH_HAS_INVALID_ROWS',
    'Corrija ou exclua as linhas com erro antes de confirmar.',
  ],
  nothing_to_confirm: [
    'IMPORT_BATCH_NOTHING_TO_CONFIRM',
    'Não há linhas incluídas para confirmar.',
  ],
  undecided_duplicates: [
    'IMPORT_BATCH_HAS_UNDECIDED_DUPLICATES',
    'Decida as possíveis duplicidades antes de confirmar.',
  ],
};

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
  if (error instanceof StatementReaderBusyError) {
    return new PublicErrorException(
      HttpStatus.SERVICE_UNAVAILABLE,
      'IMPORT_READER_BUSY',
      'Há arquivos sendo lidos agora. Espere a leitura em andamento e tente de novo.',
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
  if (error instanceof ImportStagedRowNotFoundError) {
    return new NotFoundException('Import row not found.');
  }
  if (error instanceof ImportBatchConflictError) {
    return new PublicErrorException(
      HttpStatus.CONFLICT,
      'IMPORT_BATCH_VERSION_CONFLICT',
      'O lote foi alterado por outra operação. Recarregue a prévia.',
    );
  }
  if (error instanceof ImportBatchNotStagedError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_BATCH_NOT_STAGED',
      'O lote não está mais em prévia.',
    );
  }
  if (error instanceof ImportConfirmationRefusedError) {
    const [code, message] = confirmationRefusals[error.reason];
    return new PublicErrorException(
      error.reason === 'duplicates_changed'
        ? HttpStatus.CONFLICT
        : HttpStatus.UNPROCESSABLE_ENTITY,
      code,
      message,
    );
  }
  if (error instanceof ImportRowNotDuplicateError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_ROW_NOT_DUPLICATE',
      'Esta linha não tem possível duplicidade para decidir.',
    );
  }
  if (error instanceof InvalidImportDuplicateError) {
    return new BadRequestException('Invalid duplicate decision.');
  }
  if (error instanceof ImportBatchStateError) {
    return new UnprocessableEntityException('Import batch state.');
  }
  return error instanceof Error ? error : new Error('Unknown import error.');
}
