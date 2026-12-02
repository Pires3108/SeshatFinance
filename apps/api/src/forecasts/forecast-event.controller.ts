import {
  ChangeForecastEventLifecycleUseCase,
  CreateForecastEventUseCase,
  ForecastEventNotFoundError,
  ForecastEventVersionConflictError,
  forecastEventLifecycleActions,
  forecastEventListFilters,
  ForecastOccurrenceAlreadyResolvedError,
  GetForecastEventUseCase,
  InvalidForecastEventReferenceError,
  ListForecastEventsUseCase,
  RescheduleForecastEventUseCase,
  UpdateForecastEventUseCase,
  type ForecastEventView,
} from '@seshat/application';
import {
  CurrencyMismatchError,
  encodeEventOccurrenceId,
  ForecastEventExpiredError,
  ForecastEventLifecycleError,
  forecastDueStatuses,
  forecastEventKinds,
  forecastEventLifecycles,
  InvalidCivilDateError,
  InvalidCurrencyError,
  InvalidForecastEventError,
  InvalidMoneyAmountError,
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
import { PublicErrorException } from '../platform/public-error.exception.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const AMOUNT = /^\d{1,30}(?:\.\d{1,18})?$/u;
const IF_MATCH = /^(?:W\/)?"?(\d{1,9})"?$/u;
const idSchema = z.uuid();
const dateSchema = z.string().regex(DATE);
const instantSchema = z.iso.datetime({ offset: true });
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
  description: z.string().max(255),
  kind: z.enum(forecastEventKinds),
  mandatory: z.boolean(),
  subcategoryId: referenceSchema,
});
const createSchema = termsSchema.extend({
  dueAt: instantSchema.nullable().optional(),
  dueOn: dateSchema.nullable().optional(),
});
const updateSchema = termsSchema.partial();
const rescheduleSchema = z.union([
  z.strictObject({
    dueAt: instantSchema.nullable().optional(),
    dueOn: dateSchema,
  }),
  z.strictObject({ due: z.null() }),
]);
const lifecycleSchema = z.strictObject({
  action: z.enum(forecastEventLifecycleActions),
});
const listQuerySchema = z.strictObject({
  lifecycle: z.enum(forecastEventListFilters).optional(),
});

type CreateRequest = z.infer<typeof createSchema>;
type UpdateRequest = z.infer<typeof updateSchema>;
type RescheduleRequest = z.infer<typeof rescheduleSchema>;
type LifecycleRequest = z.infer<typeof lifecycleSchema>;
type ListQuery = z.infer<typeof listQuerySchema>;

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
  description: { maxLength: 255, minLength: 1, type: 'string' },
  kind: { enum: [...forecastEventKinds], type: 'string' },
  mandatory: {
    description:
      'Mandatory events stay pending when overdue; optional ones expire 48 h after the due instant.',
    type: 'boolean',
  },
  subcategoryId: uuidDoc,
};
const requiredTerms = [
  'amount',
  'currencyCode',
  'currencyMinorUnitScale',
  'description',
  'kind',
  'mandatory',
];
const dueOnDoc: SchemaObject = {
  description:
    'Civil due date in the event zone, from today to the 12-month horizon; null or absent for an undated event.',
  format: 'date',
  nullable: true,
  type: 'string',
};
const dueAtDoc: SchemaObject = {
  description:
    'Optional exact due instant (ISO-8601 with offset); it must fall on dueOn in the event zone.',
  format: 'date-time',
  nullable: true,
  type: 'string',
};
const eventProperties: Record<string, SchemaObject> = {
  ...termsDoc,
  archivedAt: { format: 'date-time', nullable: true, type: 'string' },
  createdAt: { format: 'date-time', type: 'string' },
  dueAt: dueAtDoc,
  dueInstant: {
    description:
      'When the event falls due: dueAt, or the start of the day after dueOn in the event zone. Null when undated.',
    format: 'date-time',
    nullable: true,
    type: 'string',
  },
  dueOn: dueOnDoc,
  id: { format: 'uuid', type: 'string' },
  lifecycle: { enum: [...forecastEventLifecycles], type: 'string' },
  occurrenceId: {
    description: 'Stable opaque occurrence id (e.<id>) used by the projection.',
    type: 'string',
  },
  realizedTransactionId: {
    description:
      'Entry recorded when the holder registered that the event happened ("realizado declarado"); null while it is still expected. A realized event changes only through its occurrence.',
    format: 'uuid',
    nullable: true,
    type: 'string',
  },
  status: {
    description:
      'Read-time status: upcoming; overdue (past due, still pending: mandatory forever, optional for 48 h); expired (optional, 48 h or more past due); undated.',
    enum: [...forecastDueStatuses],
    type: 'string',
  },
  timeZone: {
    description: 'IANA zone copied from the profile at registration.',
    type: 'string',
  },
  trashedAt: { format: 'date-time', nullable: true, type: 'string' },
  updatedAt: { format: 'date-time', type: 'string' },
  version: {
    description: 'Concurrency version to send in If-Match.',
    minimum: 1,
    type: 'integer',
  },
};
const eventSchema: SchemaObject = {
  description:
    'A future event. It only describes an expected fact: Seshat Finance never pays, transfers or receives anything, and an event never changes a balance.',
  properties: eventProperties,
  required: Object.keys(eventProperties),
  type: 'object',
};
const ifMatchRequired: ApiHeaderOptions = {
  description: 'Current event version. Missing: 428. Stale: 409.',
  name: 'If-Match',
  required: true,
  schema: { type: 'string' },
};
const idParam = { format: 'uuid', name: 'eventId', type: 'string' } as const;

export type ForecastEventResponse = Readonly<{
  id: string;
  occurrenceId: string;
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
  dueOn: string | null;
  dueAt: string | null;
  dueInstant: string | null;
  timeZone: string;
  status: string;
  lifecycle: string;
  realizedTransactionId: string | null;
  version: number;
  archivedAt: string | null;
  trashedAt: string | null;
  createdAt: string;
  updatedAt: string;
}>;

@Controller('forecast-events')
@ApiTags('forecast-events')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class ForecastEventController {
  public constructor(
    @Inject(CreateForecastEventUseCase)
    private readonly createEvent: CreateForecastEventUseCase,
    @Inject(ListForecastEventsUseCase)
    private readonly listEvents: ListForecastEventsUseCase,
    @Inject(GetForecastEventUseCase)
    private readonly getEvent: GetForecastEventUseCase,
    @Inject(UpdateForecastEventUseCase)
    private readonly updateEvent: UpdateForecastEventUseCase,
    @Inject(RescheduleForecastEventUseCase)
    private readonly rescheduleEvent: RescheduleForecastEventUseCase,
    @Inject(ChangeForecastEventLifecycleUseCase)
    private readonly changeLifecycle: ChangeForecastEventLifecycleUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post()
  @ApiOperation({
    summary:
      'Register a future event; it never creates a transaction nor changes a balance',
  })
  @ApiHeader(idempotencyKeyHeader)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: { ...termsDoc, dueAt: dueAtDoc, dueOn: dueOnDoc },
      required: requiredTerms,
      type: 'object',
    },
  })
  @ApiCreatedResponse({ schema: eventSchema })
  @ApiBadRequestResponse({ description: 'Malformed request or key' })
  @ApiConflictResponse({ description: 'Idempotency key reused' })
  @ApiUnprocessableEntityResponse({
    description:
      'Due date before today or beyond the horizon, instant off the due date, or reference not available',
  })
  public async create(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createSchema)) body: CreateRequest,
  ): Promise<ForecastEventResponse> {
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      return mapForecastEvent(
        await this.createEvent.execute({
          ...body,
          actorId: this.actorId(request),
          idempotencyKey: key,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get()
  @ApiOperation({
    summary:
      'List future events by read-time lifecycle: active = stored active, not expired and not realized (default); archived = stored archived plus optional events 48 h or more past due; trashed; realized = events the holder recorded as happened. Undated events included.',
  })
  @ApiQuery({
    description: 'Lifecycle to list; defaults to active.',
    enum: [...forecastEventListFilters],
    name: 'lifecycle',
    required: false,
  })
  @ApiOkResponse({ schema: { items: eventSchema, type: 'array' } })
  @ApiBadRequestResponse({ description: 'Unknown lifecycle' })
  public async list(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(listQuerySchema)) query: ListQuery,
  ): Promise<readonly ForecastEventResponse[]> {
    return (
      await this.listEvents.execute(this.actorId(request), query.lifecycle)
    ).map(mapForecastEvent);
  }

  @Get(':eventId')
  @ApiOperation({ summary: 'Read one owned future event' })
  @ApiParam(idParam)
  @ApiOkResponse({ schema: eventSchema })
  @ApiNotFoundResponse({ description: 'Owned event not found' })
  public async get(
    @Req() request: FastifyRequest,
    @Param('eventId', new ZodValidationPipe(idSchema)) eventId: string,
  ): Promise<ForecastEventResponse> {
    try {
      return mapForecastEvent(
        await this.getEvent.execute({
          actorId: this.actorId(request),
          eventId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Patch(':eventId')
  @ApiOperation({
    summary:
      'Edit the terms of an active event; the due date changes only by rescheduling',
  })
  @ApiParam(idParam)
  @ApiHeader(ifMatchRequired)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: termsDoc,
      type: 'object',
    },
  })
  @ApiOkResponse({ schema: eventSchema })
  @ApiBadRequestResponse({ description: 'Malformed request or If-Match' })
  @ApiNotFoundResponse({ description: 'Owned event not found' })
  @ApiConflictResponse({
    description:
      'Stale If-Match version. FORECAST_OCCURRENCE_ALREADY_RESOLVED: the holder recorded that the event happened; undo that record first.',
  })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  @ApiUnprocessableEntityResponse({
    description: 'Not active, impossible combination or reference',
  })
  public async update(
    @Req() request: FastifyRequest,
    @Param('eventId', new ZodValidationPipe(idSchema)) eventId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(updateSchema)) body: UpdateRequest,
  ): Promise<ForecastEventResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapForecastEvent(
        await this.updateEvent.execute({
          ...body,
          actorId: this.actorId(request),
          eventId,
          expectedVersion,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':eventId/reschedule')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Move the due date to today or later within 12 months, or remove it ({"due": null}); an archived event becomes active',
  })
  @ApiParam(idParam)
  @ApiHeader(ifMatchRequired)
  @ApiBody({
    schema: {
      oneOf: [
        {
          additionalProperties: false,
          properties: {
            dueAt: dueAtDoc,
            dueOn: {
              description:
                'Civil due date in the event zone, from today to the 12-month horizon.',
              format: 'date',
              type: 'string',
            },
          },
          required: ['dueOn'],
          type: 'object',
        },
        {
          additionalProperties: false,
          properties: {
            due: {
              description: 'null removes the due date (undated event).',
              enum: [null],
              nullable: true,
              type: 'string',
            },
          },
          required: ['due'],
          type: 'object',
        },
      ],
    },
  })
  @ApiOkResponse({ schema: eventSchema })
  @ApiBadRequestResponse({ description: 'Malformed request or If-Match' })
  @ApiNotFoundResponse({ description: 'Owned event not found' })
  @ApiConflictResponse({
    description:
      'Stale If-Match version. FORECAST_OCCURRENCE_ALREADY_RESOLVED: the holder recorded that the event happened; undo that record first.',
  })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  @ApiUnprocessableEntityResponse({
    description:
      'Trashed event, date before today or beyond the horizon, or instant off the date',
  })
  public async reschedule(
    @Req() request: FastifyRequest,
    @Param('eventId', new ZodValidationPipe(idSchema)) eventId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(rescheduleSchema)) body: RescheduleRequest,
  ): Promise<ForecastEventResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    const due =
      'due' in body
        ? { dueAt: null, dueOn: null }
        : { dueAt: body.dueAt ?? null, dueOn: body.dueOn };
    try {
      return mapForecastEvent(
        await this.rescheduleEvent.execute({
          ...due,
          actorId: this.actorId(request),
          eventId,
          expectedVersion,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':eventId/lifecycle')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Archive, restore (archived to active), move to trash or restore from the trash',
  })
  @ApiParam(idParam)
  @ApiHeader(ifMatchRequired)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        action: { enum: [...forecastEventLifecycleActions], type: 'string' },
      },
      required: ['action'],
      type: 'object',
    },
  })
  @ApiOkResponse({ schema: eventSchema })
  @ApiNotFoundResponse({ description: 'Owned event not found' })
  @ApiConflictResponse({
    description:
      'Stale If-Match version. FORECAST_OCCURRENCE_ALREADY_RESOLVED: the holder recorded that the event happened; undo that record first.',
  })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  @ApiUnprocessableEntityResponse({
    description:
      'Transition not allowed from the current lifecycle. FORECAST_EVENT_EXPIRED: restoring an optional event 48 h or more past due is refused; reschedule it instead.',
  })
  public async lifecycle(
    @Req() request: FastifyRequest,
    @Param('eventId', new ZodValidationPipe(idSchema)) eventId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(lifecycleSchema)) body: LifecycleRequest,
  ): Promise<ForecastEventResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapForecastEvent(
        await this.changeLifecycle.execute({
          action: body.action,
          actorId: this.actorId(request),
          eventId,
          expectedVersion,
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

/** `If-Match: 3`, `"3"` or `W/"3"`; 428 when missing (ADR-045). */
function parseIfMatch(value: string | undefined): number {
  if (value === undefined || value.trim() === '') {
    throw new HttpException(
      'If-Match with the event version is required.',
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

export function mapForecastEvent(
  view: ForecastEventView,
): ForecastEventResponse {
  const value = view.event.toSnapshot();
  return {
    accountId: value.accountId,
    amount: value.amount.amount,
    archivedAt: value.archivedAt?.toISOString() ?? null,
    categoryId: value.categoryId,
    costCenterId: value.costCenterId,
    counterpartyId: value.counterpartyId,
    counterpartyName: value.counterpartyName,
    createdAt: value.createdAt.toISOString(),
    currencyCode: value.amount.currency.code,
    currencyMinorUnitScale: value.amount.currency.minorUnitScale,
    description: value.description,
    dueAt: value.dueAt?.toISOString() ?? null,
    dueInstant: view.dueInstant?.toISOString() ?? null,
    dueOn: value.dueOn,
    id: value.id,
    kind: value.kind,
    lifecycle: value.lifecycle,
    mandatory: value.mandatory,
    occurrenceId: encodeEventOccurrenceId(value.id),
    realizedTransactionId: view.realizedTransactionId,
    status: view.status,
    subcategoryId: value.subcategoryId,
    timeZone: value.timeZone,
    trashedAt: value.trashedAt?.toISOString() ?? null,
    updatedAt: value.updatedAt.toISOString(),
    version: value.version,
  };
}

function mapError(error: unknown): Error {
  const idempotencyError = mapIdempotencyError(error);
  if (idempotencyError !== undefined) return idempotencyError;
  if (error instanceof ForecastEventNotFoundError) {
    return new NotFoundException('Future event not found.');
  }
  if (error instanceof ForecastOccurrenceAlreadyResolvedError) {
    return new PublicErrorException(
      HttpStatus.CONFLICT,
      'FORECAST_OCCURRENCE_ALREADY_RESOLVED',
      'Já foi registrado que este evento aconteceu. Desfaça o registro para alterá-lo.',
    );
  }
  if (error instanceof ForecastEventVersionConflictError) {
    return new ConflictException(error.message);
  }
  if (error instanceof ForecastEventExpiredError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'FORECAST_EVENT_EXPIRED',
      'Reagende o evento para restaurá-lo.',
    );
  }
  if (
    error instanceof InvalidForecastEventError ||
    error instanceof ForecastEventLifecycleError ||
    error instanceof InvalidForecastEventReferenceError ||
    error instanceof InvalidCivilDateError ||
    error instanceof InvalidCurrencyError ||
    error instanceof InvalidMoneyAmountError ||
    error instanceof CurrencyMismatchError
  ) {
    return new UnprocessableEntityException(
      'The future event cannot be applied.',
    );
  }
  return error instanceof Error
    ? error
    : new Error('Unknown future event error.');
}
