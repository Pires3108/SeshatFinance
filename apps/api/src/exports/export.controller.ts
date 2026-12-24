import { Readable } from 'node:stream';

import {
  DeleteOwnedExportUseCase,
  EXPORT_SETS,
  exportFailureCodes,
  exportFormats,
  ExportLimitError,
  ExportNotFoundError,
  ExportScopeUnavailableError,
  exportStatuses,
  GetOwnedExportUseCase,
  InvalidExportSelectionError,
  IssueExportDownloadLinkUseCase,
  ListOwnedExportsUseCase,
  MAX_EXPORT_FILTER_IDS,
  OpenOwnedExportFileUseCase,
  RequestExportUseCase,
  type ExportLimitReason,
  type ExportView,
} from '@seshat/application';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  StreamableFile,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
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
import { ExportsEnabledGuard } from './exports-enabled.guard.js';

const recordStates = ['active', 'archived', 'trashed'] as const;
const idSchema = z.uuid().toLowerCase();
const idsSchema = z.array(idSchema).min(1).max(MAX_EXPORT_FILTER_IDS);
/** The Application validates the period and the time zone again. */
const requestSchema = z.strictObject({
  accountIds: idsSchema.optional(),
  categoryIds: idsSchema.optional(),
  counterpartyIds: idsSchema.optional(),
  format: z.enum(exportFormats),
  from: z.iso.date().nullable().optional(),
  sets: z.array(z.enum(EXPORT_SETS)).min(1).max(EXPORT_SETS.length),
  states: z.array(z.enum(recordStates)).min(1).max(3).optional(),
  timeZone: z.string().min(1).max(64),
  toExclusive: z.iso.date().nullable().optional(),
});
/** Refused like an unknown export, without saying what is wrong. */
const linkSchema = z.object({
  expires: z.string().regex(/^\d{13}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
});
type ExportRequestBody = z.infer<typeof requestSchema>;

const idList: SchemaObject = {
  items: { format: 'uuid', type: 'string' },
  maxItems: MAX_EXPORT_FILTER_IDS,
  minItems: 1,
  type: 'array',
};
const selectionProperties: Record<string, SchemaObject> = {
  accountIds: idList,
  categoryIds: idList,
  counterpartyIds: idList,
  from: {
    description: 'First civil date of the period, inclusive.',
    format: 'date',
    nullable: true,
    type: 'string',
  },
  sets: {
    description: 'Data sets of the export contract v1 (ADR-060).',
    items: { enum: [...EXPORT_SETS], type: 'string' },
    minItems: 1,
    type: 'array',
  },
  states: {
    description: 'Default: active and archived. The trash only on request.',
    items: { enum: [...recordStates], type: 'string' },
    minItems: 1,
    type: 'array',
  },
  timeZone: { description: 'IANA name.', maxLength: 64, type: 'string' },
  toExclusive: {
    description: 'Civil date after the last one of the period, exclusive.',
    format: 'date',
    nullable: true,
    type: 'string',
  },
};
const exportProperties: Record<string, SchemaObject> = {
  completedAt: { format: 'date-time', nullable: true, type: 'string' },
  expiresAt: {
    description: 'The file cannot be downloaded from this instant on.',
    format: 'date-time',
    nullable: true,
    type: 'string',
  },
  failureCode: {
    description: 'Set only when the status is failed.',
    enum: [...exportFailureCodes],
    nullable: true,
    type: 'string',
  },
  format: { enum: [...exportFormats], type: 'string' },
  id: { format: 'uuid', type: 'string' },
  recordsTotal: {
    description: 'Null until the records are counted.',
    minimum: 0,
    nullable: true,
    type: 'integer',
  },
  recordsWritten: { minimum: 0, type: 'integer' },
  requestedAt: { format: 'date-time', type: 'string' },
  selection: {
    description: 'Scope frozen when the export was requested.',
    properties: selectionProperties,
    required: ['sets', 'states', 'timeZone', 'from', 'toExclusive'],
    type: 'object',
  },
  sizeBytes: {
    description: 'Size of the download.',
    minimum: 1,
    nullable: true,
    type: 'integer',
  },
  status: { enum: [...exportStatuses], type: 'string' },
};
const exportSchema: SchemaObject = {
  description: 'State and counts of an export; never exported values.',
  properties: exportProperties,
  required: Object.keys(exportProperties),
  type: 'object',
};

const linkProperties: Record<string, SchemaObject> = {
  expiresAt: {
    description: 'The link stops working at this instant.',
    format: 'date-time',
    type: 'string',
  },
  url: {
    description:
      'Path in this API. It also needs the session of the holder, and must not be logged.',
    type: 'string',
  },
};

type ExportLinkResponse = Readonly<{ expiresAt: string; url: string }>;

const limitErrors: Readonly<
  Record<ExportLimitReason, () => PublicErrorException>
> = {
  active: () =>
    new PublicErrorException(
      HttpStatus.CONFLICT,
      'EXPORT_ALREADY_ACTIVE',
      'Já existe uma exportação em andamento. Aguarde a conclusão ou exclua-a.',
    ),
  files: () =>
    new PublicErrorException(
      HttpStatus.CONFLICT,
      'EXPORT_FILE_LIMIT',
      'Você já tem o máximo de arquivos disponíveis. Exclua um deles ou aguarde expirar.',
    ),
  system: () =>
    new PublicErrorException(
      HttpStatus.TOO_MANY_REQUESTS,
      'EXPORT_QUEUE_FULL',
      'Há muitas exportações em andamento. Tente novamente mais tarde.',
    ),
};

/** US-085, ADR-062. Off by default: see ExportsEnabledGuard. */
@Controller('exports')
@ApiTags('exports')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Authentication required' })
@ApiServiceUnavailableResponse({
  description: 'Exports are on without usable encryption keys',
})
@UseGuards(ExportsEnabledGuard, BearerAuthGuard)
export class ExportController {
  public constructor(
    @Inject(RequestExportUseCase)
    private readonly requestExport: RequestExportUseCase,
    @Inject(ListOwnedExportsUseCase)
    private readonly listExports: ListOwnedExportsUseCase,
    @Inject(GetOwnedExportUseCase)
    private readonly getExport: GetOwnedExportUseCase,
    @Inject(IssueExportDownloadLinkUseCase)
    private readonly issueLink: IssueExportDownloadLinkUseCase,
    @Inject(OpenOwnedExportFileUseCase)
    private readonly openFile: OpenOwnedExportFileUseCase,
    @Inject(DeleteOwnedExportUseCase)
    private readonly deleteExport: DeleteOwnedExportUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Request an export, generated in the background (off by default)',
  })
  @ApiHeader(idempotencyKeyHeader)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        ...selectionProperties,
        format: {
          description: 'csv downloads as one ZIP with a CSV per set.',
          enum: [...exportFormats],
          type: 'string',
        },
      },
      required: ['format', 'sets', 'timeZone'],
      type: 'object',
    },
  })
  @ApiAcceptedResponse({ schema: exportSchema })
  @ApiBadRequestResponse({
    description: 'Invalid selection or idempotency key',
  })
  @ApiNotFoundResponse({ description: 'Exports are off' })
  @ApiConflictResponse({
    description:
      'EXPORT_ALREADY_ACTIVE, EXPORT_FILE_LIMIT, or idempotency key reused or in use',
  })
  @ApiUnprocessableEntityResponse({
    description: 'EXPORT_SCOPE_UNAVAILABLE: a selected id is not available',
  })
  @ApiTooManyRequestsResponse({ description: 'EXPORT_QUEUE_FULL' })
  public async create(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(requestSchema)) body: ExportRequestBody,
  ): Promise<ExportView> {
    const ownerId = this.actorId(request);
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    const { format, ...selection } = body;
    try {
      return await this.requestExport.execute({
        format,
        idempotencyKey: key,
        ownerId,
        selection,
      });
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'List the 20 most recent exports of the holder' })
  @ApiOkResponse({
    schema: {
      properties: { items: { items: exportSchema, type: 'array' } },
      required: ['items'],
      type: 'object',
    },
  })
  @ApiNotFoundResponse({ description: 'Exports are off' })
  public async list(
    @Req() request: FastifyRequest,
  ): Promise<Readonly<{ items: readonly ExportView[] }>> {
    return {
      items: await this.listExports.execute({
        ownerId: this.actorId(request),
      }),
    };
  }

  @Get(':exportId')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Get the state and progress of an export' })
  @ApiParam({ format: 'uuid', name: 'exportId', type: 'string' })
  @ApiOkResponse({ schema: exportSchema })
  @ApiNotFoundResponse({ description: 'Export not found, or exports are off' })
  public async get(
    @Req() request: FastifyRequest,
    @Param('exportId') exportId: string,
  ): Promise<ExportView> {
    const ownerId = this.actorId(request);
    try {
      return await this.getExport.execute({
        exportId: parseExportId(exportId),
        ownerId,
      });
    } catch (error) {
      throw mapError(error);
    }
  }

  @Delete(':exportId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Delete an export and its file, in any state, before it expires',
  })
  @ApiParam({ format: 'uuid', name: 'exportId', type: 'string' })
  @ApiNoContentResponse({ description: 'Export deleted' })
  @ApiNotFoundResponse({
    description:
      'The same answer for an unknown, foreign or already deleted export',
  })
  public async remove(
    @Req() request: FastifyRequest,
    @Param('exportId') exportId: string,
  ): Promise<void> {
    const ownerId = this.actorId(request);
    try {
      await this.deleteExport.execute({
        exportId: parseExportId(exportId),
        ownerId,
      });
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':exportId/download-link')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary: 'Issue a signed download link that works for 60 seconds',
  })
  @ApiParam({ format: 'uuid', name: 'exportId', type: 'string' })
  @ApiOkResponse({
    schema: {
      properties: linkProperties,
      required: Object.keys(linkProperties),
      type: 'object',
    },
  })
  @ApiNotFoundResponse({
    description:
      'The same answer for an unknown, foreign, unfinished, expired or no longer authorized export',
  })
  public async link(
    @Req() request: FastifyRequest,
    @Param('exportId') exportId: string,
  ): Promise<ExportLinkResponse> {
    const ownerId = this.actorId(request);
    try {
      const id = parseExportId(exportId);
      const { expiresAt, signature } = await this.issueLink.execute({
        exportId: id,
        ownerId,
      });
      return {
        expiresAt: expiresAt.toISOString(),
        url: `/api/v1/exports/${id}/file?expires=${String(expiresAt.getTime())}&signature=${signature}`,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get(':exportId/file')
  @Header('Cache-Control', 'private, no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Header('X-Content-Type-Options', 'nosniff')
  @ApiOperation({
    summary: 'Download the file of a link, authorized again on every request',
  })
  @ApiParam({ format: 'uuid', name: 'exportId', type: 'string' })
  @ApiQuery({ name: 'expires', required: true, type: 'string' })
  @ApiQuery({ name: 'signature', required: true, type: 'string' })
  @ApiProduces('application/zip', 'application/json')
  @ApiOkResponse({ schema: { format: 'binary', type: 'string' } })
  @ApiNotFoundResponse({
    description:
      'The same answer for an unknown, foreign, unfinished, expired or no longer authorized export, and for an invalid or expired link',
  })
  public async download(
    @Req() request: FastifyRequest,
    @Param('exportId') exportId: string,
    @Query() query: unknown,
  ): Promise<StreamableFile> {
    const ownerId = this.actorId(request);
    try {
      const link = linkSchema.safeParse(query);
      if (!link.success) throw new ExportNotFoundError();
      const file = await this.openFile.execute({
        exportId: parseExportId(exportId),
        link: {
          expiresAt: new Date(Number(link.data.expires)),
          signature: link.data.signature,
        },
        ownerId,
      });
      return new StreamableFile(
        Readable.from(file.content, { objectMode: false }),
        {
          disposition: `attachment; filename="${file.fileName}"`,
          length: file.sizeBytes,
          type: file.contentType,
        },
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

/** A malformed id is as unknown as any other. */
function parseExportId(value: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new ExportNotFoundError();
  return parsed.data;
}

function mapError(error: unknown): unknown {
  if (error instanceof ExportNotFoundError) return new NotFoundException();
  if (error instanceof ExportLimitError) return limitErrors[error.reason]();
  if (error instanceof InvalidExportSelectionError)
    return new BadRequestException('Invalid export selection.');
  if (error instanceof ExportScopeUnavailableError)
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'EXPORT_SCOPE_UNAVAILABLE',
      'Um dos filtros escolhidos não está disponível.',
    );
  return mapIdempotencyError(error) ?? error;
}
