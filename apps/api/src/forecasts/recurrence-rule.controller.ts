import {
  ChangeRecurrenceRuleLifecycleUseCase,
  CreateRecurrenceRuleUseCase,
  GetRecurrenceRuleUseCase,
  InvalidRecurrenceReferenceError,
  ListRecurrenceRulesUseCase,
  PauseRecurrenceRuleUseCase,
  PreviewRecurrenceOccurrencesUseCase,
  RECURRENCE_PREVIEW_LIMIT,
  RecurrenceRuleNotFoundError,
  RecurrenceRuleVersionConflictError,
  ResumeRecurrenceRuleUseCase,
  ReviseRecurrenceRuleUseCase,
  type RecurrenceRuleView,
} from '@seshat/application';
import {
  CurrencyMismatchError,
  InvalidCivilDateError,
  InvalidCurrencyError,
  InvalidMoneyAmountError,
  InvalidRecurrenceRuleError,
  MAX_RECURRENCE_INTERVAL,
  MAX_RECURRENCE_OCCURRENCES,
  RecurrenceRuleLifecycleError,
  recurrenceCustomUnits,
  recurrenceFrequencies,
  recurrenceKinds,
  recurrenceMissingDayPolicies,
  recurrenceRuleLifecycles,
  recurrenceVersionStatuses,
  type RecurrenceRuleVersionSnapshot,
} from '@seshat/domain';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Patch,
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
  ApiCreatedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
  type ApiHeaderOptions,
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
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const AMOUNT = /^\d{1,30}(?:\.\d{1,18})?$/u;
const IF_MATCH = /^(?:W\/)?"?(\d{1,9})"?$/u;
const idSchema = z.uuid();
const dateSchema = z.string().regex(DATE);
const referenceSchema = z.uuid().nullable().optional();

const termsSchema = z.strictObject({
  accountId: referenceSchema,
  amount: z.string().regex(AMOUNT),
  categoryId: referenceSchema,
  costCenterId: referenceSchema,
  counterpartyId: referenceSchema,
  counterpartyName: z.string().max(120).nullable().optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/u),
  currencyMinorUnitScale: z.number().int().min(0).max(18),
  customUnit: z.enum(recurrenceCustomUnits).nullable().optional(),
  description: z.string().max(255),
  endOn: dateSchema.nullable().optional(),
  frequency: z.enum(recurrenceFrequencies),
  intervalCount: z.number().int().optional(),
  kind: z.enum(recurrenceKinds),
  mandatory: z.boolean(),
  missingDayPolicy: z.enum(recurrenceMissingDayPolicies).optional(),
  occurrenceCount: z.number().int().nullable().optional(),
  subcategoryId: referenceSchema,
  subscription: z.boolean().optional(),
});
const createSchema = termsSchema.extend({ startOn: dateSchema });
const reviseSchema = termsSchema
  .partial()
  .extend({ effectiveFrom: dateSchema });
const fromSchema = z.strictObject({ from: dateSchema });
const lifecycleSchema = z.strictObject({
  action: z.enum(['end', 'trash', 'restore']),
});

type CreateRequest = z.infer<typeof createSchema>;
type ReviseRequest = z.infer<typeof reviseSchema>;
type FromRequest = z.infer<typeof fromSchema>;
type LifecycleRequest = z.infer<typeof lifecycleSchema>;

const uuidDoc: SchemaObject = {
  format: 'uuid',
  nullable: true,
  type: 'string',
};
const termsDoc: Record<string, SchemaObject> = {
  accountId: uuidDoc,
  amount: {
    description: 'Positive decimal string in the currency (never a number).',
    pattern: '^\\d+(?:\\.\\d+)?$',
    type: 'string',
  },
  categoryId: uuidDoc,
  costCenterId: uuidDoc,
  counterpartyId: {
    description: 'Owned active counterparty; exclusive with counterpartyName.',
    format: 'uuid',
    nullable: true,
    type: 'string',
  },
  counterpartyName: { maxLength: 120, nullable: true, type: 'string' },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
  customUnit: {
    description: 'Only for the custom frequency.',
    enum: [...recurrenceCustomUnits],
    nullable: true,
    type: 'string',
  },
  description: { maxLength: 255, minLength: 1, type: 'string' },
  endOn: {
    description: 'Inclusive end date; not together with occurrenceCount.',
    format: 'date',
    nullable: true,
    type: 'string',
  },
  frequency: { enum: [...recurrenceFrequencies], type: 'string' },
  intervalCount: {
    description: 'N of "every N units"; 1 unless the frequency is custom.',
    maximum: MAX_RECURRENCE_INTERVAL,
    minimum: 1,
    type: 'integer',
  },
  kind: { enum: [...recurrenceKinds], type: 'string' },
  mandatory: { type: 'boolean' },
  missingDayPolicy: {
    description:
      'Monthly/yearly day missing in a month: last valid day (default) or skip.',
    enum: [...recurrenceMissingDayPolicies],
    type: 'string',
  },
  occurrenceCount: {
    description:
      'Inclusive count over the series, paused and skipped dates included.',
    maximum: MAX_RECURRENCE_OCCURRENCES,
    minimum: 1,
    nullable: true,
    type: 'integer',
  },
  subcategoryId: uuidDoc,
  subscription: {
    description:
      'Marks the series as a subscription (RF-071). Organizational only; default false. Copied to each declared realization.',
    type: 'boolean',
  },
};
const requiredTerms = [
  'amount',
  'currencyCode',
  'currencyMinorUnitScale',
  'description',
  'frequency',
  'kind',
  'mandatory',
];
const versionProperties: Record<string, SchemaObject> = {
  ...termsDoc,
  effectiveFrom: { format: 'date', type: 'string' },
  number: { minimum: 1, type: 'integer' },
  status: { enum: [...recurrenceVersionStatuses], type: 'string' },
};
const versionSchema: SchemaObject = {
  properties: versionProperties,
  required: Object.keys(versionProperties),
  type: 'object',
};
const ruleProperties: Record<string, SchemaObject> = {
  createdAt: { format: 'date-time', type: 'string' },
  current: versionSchema,
  currentVersion: { minimum: 1, type: 'integer' },
  endedOn: { format: 'date', nullable: true, type: 'string' },
  id: { format: 'uuid', type: 'string' },
  lifecycle: { enum: [...recurrenceRuleLifecycles], type: 'string' },
  nextOccurrences: {
    description:
      'Up to three next projected dates from today within 12 months.',
    items: { format: 'date', type: 'string' },
    type: 'array',
  },
  startOn: { format: 'date', type: 'string' },
  timeZone: { type: 'string' },
  updatedAt: { format: 'date-time', type: 'string' },
  version: {
    description: 'Concurrency version to send in If-Match.',
    minimum: 1,
    type: 'integer',
  },
  versions: { items: versionSchema, type: 'array' },
};
const ruleSchema: SchemaObject = {
  description:
    'A recurrence rule. It only projects expected events: Seshat Finance never pays, transfers or receives anything, and a rule never changes a balance.',
  properties: ruleProperties,
  required: Object.keys(ruleProperties),
  type: 'object',
};
const ifMatchRequired: ApiHeaderOptions = {
  description: 'Current rule version. Missing: 428. Stale: 409.',
  name: 'If-Match',
  required: true,
  schema: { type: 'string' },
};
const listQuerySchema = z.strictObject({
  lifecycle: z.enum(recurrenceRuleLifecycles).optional(),
});
type ListQuery = z.infer<typeof listQuerySchema>;
const idParam = { format: 'uuid', name: 'ruleId', type: 'string' } as const;

export type RecurrenceRuleVersionResponse = Readonly<{
  number: number;
  effectiveFrom: string;
  status: string;
  kind: string;
  amount: string;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  mandatory: boolean;
  frequency: string;
  intervalCount: number;
  customUnit: string | null;
  endOn: string | null;
  occurrenceCount: number | null;
  missingDayPolicy: string;
  subscription: boolean;
}>;

export type RecurrenceOccurrencesPreviewResponse = Readonly<{
  occurrences: readonly string[];
  horizonEnd: string;
}>;

export type RecurrenceRuleResponse = Readonly<{
  id: string;
  startOn: string;
  timeZone: string;
  lifecycle: string;
  endedOn: string | null;
  version: number;
  currentVersion: number;
  current: RecurrenceRuleVersionResponse;
  versions: readonly RecurrenceRuleVersionResponse[];
  nextOccurrences: readonly string[];
  createdAt: string;
  updatedAt: string;
}>;

@Controller('recurrences')
@ApiTags('recurrences')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class RecurrenceRuleController {
  public constructor(
    @Inject(CreateRecurrenceRuleUseCase)
    private readonly createRule: CreateRecurrenceRuleUseCase,
    @Inject(ListRecurrenceRulesUseCase)
    private readonly listRules: ListRecurrenceRulesUseCase,
    @Inject(GetRecurrenceRuleUseCase)
    private readonly getRule: GetRecurrenceRuleUseCase,
    @Inject(ReviseRecurrenceRuleUseCase)
    private readonly reviseRule: ReviseRecurrenceRuleUseCase,
    @Inject(PauseRecurrenceRuleUseCase)
    private readonly pauseRule: PauseRecurrenceRuleUseCase,
    @Inject(ResumeRecurrenceRuleUseCase)
    private readonly resumeRule: ResumeRecurrenceRuleUseCase,
    @Inject(ChangeRecurrenceRuleLifecycleUseCase)
    private readonly changeLifecycle: ChangeRecurrenceRuleLifecycleUseCase,
    @Inject(PreviewRecurrenceOccurrencesUseCase)
    private readonly previewRule: PreviewRecurrenceOccurrencesUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post()
  @ApiOperation({
    summary:
      'Register a recurrence rule; it never creates a transaction nor changes a balance',
  })
  @ApiHeader(idempotencyKeyHeader)
  @ApiBody({ schema: createBodyDoc() })
  @ApiCreatedResponse({ schema: ruleSchema })
  @ApiBadRequestResponse({ description: 'Malformed request or key' })
  @ApiConflictResponse({ description: 'Idempotency key reused' })
  @ApiUnprocessableEntityResponse({
    description: 'Impossible combination or reference not available',
  })
  public async create(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createSchema)) body: CreateRequest,
  ): Promise<RecurrenceRuleResponse> {
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      return mapRecurrenceRule(
        await this.createRule.execute({
          ...body,
          actorId: this.actorId(request),
          idempotencyKey: key,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post('preview')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Preview the next dates of an unsaved rule within the 12-month horizon; writes nothing',
  })
  @ApiBody({ schema: createBodyDoc() })
  @ApiOkResponse({
    schema: {
      properties: {
        horizonEnd: {
          description: 'Exclusive end of the horizon (today + 12 months).',
          format: 'date',
          type: 'string',
        },
        occurrences: {
          description: `Up to ${String(RECURRENCE_PREVIEW_LIMIT)} next projected dates from today.`,
          items: { format: 'date', type: 'string' },
          maxItems: RECURRENCE_PREVIEW_LIMIT,
          type: 'array',
        },
      },
      required: ['occurrences', 'horizonEnd'],
      type: 'object',
    },
  })
  @ApiBadRequestResponse({ description: 'Malformed request' })
  @ApiUnprocessableEntityResponse({ description: 'Impossible combination' })
  public async preview(
    @Req() request: FastifyRequest,
    @Body(new ZodValidationPipe(createSchema)) body: CreateRequest,
  ): Promise<RecurrenceOccurrencesPreviewResponse> {
    try {
      const result = await this.previewRule.execute({
        ...body,
        actorId: this.actorId(request),
      });
      return {
        horizonEnd: result.horizon.toExclusive.toString(),
        occurrences: result.occurrences.map((date) => date.toString()),
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get()
  @ApiOperation({
    summary: 'List the holder recurrence rules (active and ended by default)',
  })
  @ApiQuery({
    description:
      'Only rules in this lifecycle; without it, trashed are hidden.',
    enum: [...recurrenceRuleLifecycles],
    name: 'lifecycle',
    required: false,
  })
  @ApiOkResponse({ schema: { items: ruleSchema, type: 'array' } })
  @ApiBadRequestResponse({ description: 'Unknown lifecycle' })
  public async list(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(listQuerySchema)) query: ListQuery,
  ): Promise<readonly RecurrenceRuleResponse[]> {
    return (
      await this.listRules.execute(this.actorId(request), query.lifecycle)
    ).map(mapRecurrenceRule);
  }

  @Get(':ruleId')
  @ApiOperation({ summary: 'Read one owned recurrence rule' })
  @ApiParam(idParam)
  @ApiOkResponse({ schema: ruleSchema })
  @ApiNotFoundResponse({ description: 'Owned rule not found' })
  public async get(
    @Req() request: FastifyRequest,
    @Param('ruleId', new ZodValidationPipe(idSchema)) ruleId: string,
  ): Promise<RecurrenceRuleResponse> {
    try {
      return mapRecurrenceRule(
        await this.getRule.execute({ actorId: this.actorId(request), ruleId }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Patch(':ruleId')
  @ApiOperation({
    summary:
      'Change the terms from effectiveFrom on (version v+1); earlier dates keep theirs',
  })
  @ApiParam(idParam)
  @ApiHeader(ifMatchRequired)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        ...termsDoc,
        effectiveFrom: { format: 'date', type: 'string' },
      },
      required: ['effectiveFrom'],
      type: 'object',
    },
  })
  @ApiOkResponse({ schema: ruleSchema })
  @ApiBadRequestResponse({ description: 'Malformed request or If-Match' })
  @ApiNotFoundResponse({ description: 'Owned rule not found' })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  @ApiUnprocessableEntityResponse({
    description: 'Impossible combination, reference or lifecycle',
  })
  public async revise(
    @Req() request: FastifyRequest,
    @Param('ruleId', new ZodValidationPipe(idSchema)) ruleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(reviseSchema)) body: ReviseRequest,
  ): Promise<RecurrenceRuleResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapRecurrenceRule(
        await this.reviseRule.execute({
          ...body,
          actorId: this.actorId(request),
          expectedVersion,
          ruleId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':ruleId/pause')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Pause from a date on; paused dates are not projected',
  })
  @ApiParam(idParam)
  @ApiHeader(ifMatchRequired)
  @ApiBody({ schema: fromDoc() })
  @ApiOkResponse({ schema: ruleSchema })
  @ApiNotFoundResponse({ description: 'Owned rule not found' })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  @ApiUnprocessableEntityResponse({
    description: 'Already paused, not active or date before the newest version',
  })
  public async pause(
    @Req() request: FastifyRequest,
    @Param('ruleId', new ZodValidationPipe(idSchema)) ruleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(fromSchema)) body: FromRequest,
  ): Promise<RecurrenceRuleResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapRecurrenceRule(
        await this.pauseRule.execute({
          actorId: this.actorId(request),
          expectedVersion,
          from: body.from,
          ruleId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':ruleId/resume')
  @HttpCode(200)
  @ApiOperation({ summary: 'Resume a paused rule from a date on' })
  @ApiParam(idParam)
  @ApiHeader(ifMatchRequired)
  @ApiBody({ schema: fromDoc() })
  @ApiOkResponse({ schema: ruleSchema })
  @ApiNotFoundResponse({ description: 'Owned rule not found' })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  @ApiUnprocessableEntityResponse({
    description: 'Not paused, not active or date before the newest version',
  })
  public async resume(
    @Req() request: FastifyRequest,
    @Param('ruleId', new ZodValidationPipe(idSchema)) ruleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(fromSchema)) body: FromRequest,
  ): Promise<RecurrenceRuleResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapRecurrenceRule(
        await this.resumeRule.execute({
          actorId: this.actorId(request),
          expectedVersion,
          from: body.from,
          ruleId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':ruleId/lifecycle')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'End (keeps today, stops later occurrences), move to trash or restore',
  })
  @ApiParam(idParam)
  @ApiHeader(ifMatchRequired)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        action: { enum: ['end', 'trash', 'restore'], type: 'string' },
      },
      required: ['action'],
      type: 'object',
    },
  })
  @ApiOkResponse({ schema: ruleSchema })
  @ApiNotFoundResponse({ description: 'Owned rule not found' })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  @ApiUnprocessableEntityResponse({
    description: 'Transition not allowed from the current lifecycle',
  })
  public async lifecycle(
    @Req() request: FastifyRequest,
    @Param('ruleId', new ZodValidationPipe(idSchema)) ruleId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(lifecycleSchema)) body: LifecycleRequest,
  ): Promise<RecurrenceRuleResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapRecurrenceRule(
        await this.changeLifecycle.execute({
          action: body.action,
          actorId: this.actorId(request),
          expectedVersion,
          ruleId,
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

function createBodyDoc(): SchemaObject {
  return {
    additionalProperties: false,
    properties: {
      ...termsDoc,
      startOn: {
        description: 'Anchor and first occurrence; fixed after creation.',
        format: 'date',
        type: 'string',
      },
    },
    required: [...requiredTerms, 'startOn'],
    type: 'object',
  };
}

function fromDoc(): SchemaObject {
  return {
    additionalProperties: false,
    properties: { from: { format: 'date', type: 'string' } },
    required: ['from'],
    type: 'object',
  };
}

/** `If-Match: 3`, `"3"` or `W/"3"`; 428 when missing (ADR-045). */
function parseIfMatch(value: string | undefined): number {
  if (value === undefined || value.trim() === '') {
    throw new HttpException(
      'If-Match with the rule version is required.',
      HttpStatus.PRECONDITION_REQUIRED,
    );
  }
  const match = IF_MATCH.exec(value.trim());
  const version = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new BadRequestException('Invalid If-Match version.');
  }
  return version;
}

export function mapRecurrenceRule(
  view: RecurrenceRuleView,
): RecurrenceRuleResponse {
  const snapshot = view.rule.toSnapshot();
  const versions = snapshot.versions.map(mapVersion);
  return {
    createdAt: snapshot.createdAt.toISOString(),
    current: mapVersion(view.rule.latest),
    currentVersion: view.rule.currentVersion,
    endedOn: snapshot.endedOn,
    id: snapshot.id,
    lifecycle: snapshot.lifecycle,
    nextOccurrences: view.nextOccurrences.map((date) => date.toString()),
    startOn: snapshot.startOn,
    timeZone: snapshot.timeZone,
    updatedAt: snapshot.updatedAt.toISOString(),
    version: snapshot.version,
    versions,
  };
}

function mapVersion(
  item: RecurrenceRuleVersionSnapshot,
): RecurrenceRuleVersionResponse {
  return {
    accountId: item.accountId,
    amount: item.amount.amount,
    categoryId: item.categoryId,
    costCenterId: item.costCenterId,
    counterpartyId: item.counterpartyId,
    counterpartyName: item.counterpartyName,
    currencyCode: item.amount.currency.code,
    currencyMinorUnitScale: item.amount.currency.minorUnitScale,
    customUnit: item.customUnit,
    description: item.description,
    effectiveFrom: item.effectiveFrom,
    endOn: item.endOn,
    frequency: item.frequency,
    intervalCount: item.intervalCount,
    kind: item.kind,
    mandatory: item.mandatory,
    missingDayPolicy: item.missingDayPolicy,
    number: item.number,
    occurrenceCount: item.occurrenceCount,
    status: item.status,
    subcategoryId: item.subcategoryId,
    subscription: item.subscription,
  };
}

function mapError(error: unknown): Error {
  const idempotencyError = mapIdempotencyError(error);
  if (idempotencyError !== undefined) return idempotencyError;
  if (error instanceof RecurrenceRuleNotFoundError) {
    return new NotFoundException('Recurrence rule not found.');
  }
  if (error instanceof RecurrenceRuleVersionConflictError) {
    return new ConflictException(error.message);
  }
  if (
    error instanceof InvalidRecurrenceRuleError ||
    error instanceof RecurrenceRuleLifecycleError ||
    error instanceof InvalidRecurrenceReferenceError ||
    error instanceof InvalidCivilDateError ||
    error instanceof InvalidCurrencyError ||
    error instanceof InvalidMoneyAmountError ||
    error instanceof CurrencyMismatchError
  ) {
    return new UnprocessableEntityException(
      'The recurrence rule cannot be applied.',
    );
  }
  return error instanceof Error
    ? error
    : new Error('Unknown recurrence rule error.');
}
