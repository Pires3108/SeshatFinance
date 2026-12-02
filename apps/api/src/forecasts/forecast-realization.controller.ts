import {
  ConfirmForecastOccurrenceUseCase,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceNotDecidedError,
  ForecastOccurrenceNotFoundError,
  ForecastOccurrenceNotRealizedError,
  ForecastOccurrenceNotRecurrenceError,
  ForecastRealizationVersionConflictError,
  GetForecastOccurrenceUseCase,
  InvalidForecastRealizationReferenceError,
  UndoForecastOccurrenceRealizationUseCase,
  type ForecastOccurrenceView,
} from '@seshat/application';
import {
  CurrencyMismatchError,
  FutureRealizationDateError,
  InvalidCivilDateError,
  InvalidMoneyAmountError,
  InvalidOccurrenceIdError,
  InvalidOccurrenceResolutionError,
  InvalidRescheduleDateError,
  InvalidTransactionError,
  MAX_OCCURRENCE_ID_LENGTH,
  OccurrenceResolutionUndoneError,
} from '@seshat/domain';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Post,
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
  ApiResponse,
  ApiTags,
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
import {
  mapOccurrence,
  occurrenceProperties,
  type ForecastOccurrenceResponse,
} from './forecast-occurrence.controller.js';

const AMOUNT = /^\d{1,30}(?:\.\d{1,18})?$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const IF_MATCH = /^(?:W\/)?"?(\d{1,9})"?$/u;
export const occurrenceIdSchema = z
  .string()
  .min(1)
  .max(MAX_OCCURRENCE_ID_LENGTH)
  .regex(/^[0-9a-z.-]+$/u);
const nullableUuid = z.uuid().nullable().optional();
const confirmSchema = z.strictObject({
  accountId: z.uuid(),
  amount: z.string().max(49).regex(AMOUNT),
  categoryId: nullableUuid,
  costCenterId: nullableUuid,
  counterpartyId: nullableUuid,
  counterpartyName: z.string().trim().min(1).max(200).nullable().optional(),
  description: z.string().trim().min(1).max(255).nullable().optional(),
  occurredOn: z.string().regex(DATE),
  subcategoryId: nullableUuid,
});
type ConfirmRequest = z.infer<typeof confirmSchema>;

const uuidDoc: SchemaObject = { format: 'uuid', type: 'string' };
const nullableUuidDoc: SchemaObject = { ...uuidDoc, nullable: true };
const confirmDoc: Record<string, SchemaObject> = {
  accountId: {
    ...uuidDoc,
    description:
      'Owned active account where the holder records that it happened, in the occurrence currency. Required.',
  },
  amount: {
    description:
      'Positive decimal string in the occurrence currency (never a number); may differ from the projected amount.',
    type: 'string',
  },
  categoryId: {
    ...nullableUuidDoc,
    description: 'Absent keeps the projected value; null clears it.',
  },
  costCenterId: nullableUuidDoc,
  counterpartyId: {
    ...nullableUuidDoc,
    description:
      'Registered counterparty, exclusive with counterpartyName. Sending either replaces both.',
  },
  counterpartyName: { maxLength: 200, nullable: true, type: 'string' },
  description: {
    description: 'Absent keeps the projected description.',
    maxLength: 255,
    nullable: true,
    type: 'string',
  },
  occurredOn: {
    description:
      'Civil date in the occurrence zone when it happened: today or earlier (a future date answers 422).',
    format: 'date',
    type: 'string',
  },
  subcategoryId: nullableUuidDoc,
};
const realizationProperties: Record<string, SchemaObject> = {
  confirmedAt: { format: 'date-time', type: 'string' },
  resolutionId: uuidDoc,
  transactionId: {
    ...uuidDoc,
    description: 'The ordinary income or expense recorded by the holder.',
  },
  version: {
    description: 'Send in If-Match to undo the realization.',
    minimum: 1,
    type: 'integer',
  },
};
const decisionProperties: Record<string, SchemaObject> = {
  decidedAt: { format: 'date-time', type: 'string' },
  rescheduledOn: {
    description: 'New civil date of a reschedule; null for a discard.',
    format: 'date',
    nullable: true,
    type: 'string',
  },
  resolutionId: uuidDoc,
  state: { enum: ['discarded', 'rescheduled'], type: 'string' },
  version: {
    description: 'Send in If-Match to undo the discard or the reschedule.',
    minimum: 1,
    type: 'integer',
  },
};
const detailProperties: Record<string, SchemaObject> = {
  ...occurrenceProperties,
  decision: {
    description:
      'The active discard or reschedule (US-063); null otherwise. Neither records a transaction.',
    nullable: true,
    properties: decisionProperties,
    required: Object.keys(decisionProperties),
    type: 'object',
  },
  realization: {
    description: 'The declared realization; null while projected.',
    nullable: true,
    properties: realizationProperties,
    required: Object.keys(realizationProperties),
    type: 'object',
  },
  state: {
    description:
      'projected: still expected. confirmed: the holder recorded that it happened; the projected terms are the copy kept for audit. discarded: the holder no longer expects it; it left the projection. rescheduled: still expected, on scheduledOn (the new date) with the same id; it can be recorded there.',
    enum: ['projected', 'confirmed', 'discarded', 'rescheduled'],
    type: 'string',
  },
};
export const detailSchema: SchemaObject = {
  description:
    'One occurrence and the prefill of the "registrar que aconteceu" form. Seshat Finance never pays, transfers or receives anything.',
  properties: detailProperties,
  required: Object.keys(detailProperties),
  type: 'object',
};
export const occurrenceParam = {
  description: 'Opaque occurrence id from GET /forecast/occurrences.',
  name: 'occurrenceId',
  type: 'string',
} as const;

export type ForecastOccurrenceDetailResponse = ForecastOccurrenceResponse &
  Readonly<{
    state: 'projected' | 'confirmed' | 'discarded' | 'rescheduled';
    decision: Readonly<{
      resolutionId: string;
      state: 'discarded' | 'rescheduled';
      rescheduledOn: string | null;
      decidedAt: string;
      version: number;
    }> | null;
    realization: Readonly<{
      resolutionId: string;
      transactionId: string;
      confirmedAt: string;
      version: number;
    }> | null;
  }>;

/**
 * Records that a projected occurrence happened (US-062, ADR-045). The
 * holder declares a fact that took place outside Seshat Finance; the API
 * only writes the internal record, never a payment or a transfer.
 */
@Controller('forecast-occurrences')
@ApiTags('forecast')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class ForecastRealizationController {
  public constructor(
    @Inject(GetForecastOccurrenceUseCase)
    private readonly getOccurrence: GetForecastOccurrenceUseCase,
    @Inject(ConfirmForecastOccurrenceUseCase)
    private readonly confirmOccurrence: ConfirmForecastOccurrenceUseCase,
    @Inject(UndoForecastOccurrenceRealizationUseCase)
    private readonly undoRealization: UndoForecastOccurrenceRealizationUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get(':occurrenceId')
  @ApiOperation({
    summary:
      'An occurrence with its state and the prefill to record that it happened',
  })
  @ApiParam(occurrenceParam)
  @ApiOkResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Malformed occurrence id' })
  @ApiNotFoundResponse({
    description: 'FORECAST_OCCURRENCE_NOT_FOUND: not an owned occurrence',
  })
  public async get(
    @Req() request: FastifyRequest,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
  ): Promise<ForecastOccurrenceDetailResponse> {
    try {
      return mapDetail(
        await this.getOccurrence.execute({
          actorId: this.actorId(request),
          occurrenceId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':occurrenceId/realization')
  @ApiOperation({
    summary:
      'Record that the occurrence happened outside Seshat Finance (registrar que aconteceu)',
    description:
      'Writes one ordinary income or expense linked to the occurrence. It is a declaration only: nothing is paid, transferred or received by the platform. At most one active record per occurrence.',
  })
  @ApiParam(occurrenceParam)
  @ApiHeader(idempotencyKeyHeader)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: confirmDoc,
      required: ['accountId', 'amount', 'occurredOn'],
      type: 'object',
    },
  })
  @ApiCreatedResponse({
    description:
      'Recorded; an identical retry within 24 h returns this same body.',
    schema: detailSchema,
  })
  @ApiBadRequestResponse({
    description: 'Malformed body, occurrence id or Idempotency-Key',
  })
  @ApiNotFoundResponse({
    description: 'FORECAST_OCCURRENCE_NOT_FOUND: not an owned occurrence',
  })
  @ApiConflictResponse({
    description:
      'FORECAST_OCCURRENCE_ALREADY_RESOLVED: already recorded by another request. Also: Idempotency-Key reused with another payload or still running, or the rule or event changed meanwhile.',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'FORECAST_REALIZATION_FUTURE_DATE: occurredOn after today in the occurrence zone. FORECAST_REALIZATION_REFERENCE_UNAVAILABLE: account (inactive, other holder or other currency) or classification unavailable. UNPROCESSABLE_REQUEST: invalid amount or date.',
  })
  public async confirm(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
    @Body(new ZodValidationPipe(confirmSchema)) body: ConfirmRequest,
  ): Promise<ForecastOccurrenceDetailResponse> {
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      return mapDetail(
        await this.confirmOccurrence.execute({
          ...body,
          actorId: this.actorId(request),
          idempotencyKey: key,
          occurrenceId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Delete(':occurrenceId/realization')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Undo the record: the linked entry goes to the trash and the occurrence is projected again',
  })
  @ApiParam(occurrenceParam)
  @ApiHeader({
    description: 'Current realization version. Missing: 428. Stale: 409.',
    name: 'If-Match',
    required: true,
    schema: { type: 'string' },
  })
  @ApiOkResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Malformed occurrence id or If-Match' })
  @ApiNotFoundResponse({
    description:
      'FORECAST_OCCURRENCE_NOT_REALIZED: the owned occurrence has no recorded realization',
  })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  public async undo(
    @Req() request: FastifyRequest,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<ForecastOccurrenceDetailResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapDetail(
        await this.undoRealization.execute({
          actorId: this.actorId(request),
          expectedVersion,
          occurrenceId,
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
export function parseIfMatch(value: string | undefined): number {
  if (value === undefined || value.trim() === '') {
    throw new HttpException(
      'If-Match with the resolution version is required.',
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

export function mapDetail(
  view: ForecastOccurrenceView,
): ForecastOccurrenceDetailResponse {
  const resolution = view.resolution?.toSnapshot() ?? null;
  const decided =
    resolution !== null &&
    (resolution.state === 'discarded' || resolution.state === 'rescheduled')
      ? resolution.state
      : null;
  return {
    ...mapOccurrence(view.occurrence),
    decision:
      resolution === null || decided === null
        ? null
        : {
            decidedAt: resolution.createdAt.toISOString(),
            rescheduledOn: resolution.rescheduledOn,
            resolutionId: resolution.id,
            state: decided,
            version: resolution.version,
          },
    realization:
      resolution?.transactionId == null
        ? null
        : {
            confirmedAt: resolution.createdAt.toISOString(),
            resolutionId: resolution.id,
            transactionId: resolution.transactionId,
            version: resolution.version,
          },
    state: view.state,
  };
}

export function mapError(error: unknown): Error {
  const idempotencyError = mapIdempotencyError(error);
  if (idempotencyError !== undefined) return idempotencyError;
  if (error instanceof InvalidOccurrenceIdError) {
    return new BadRequestException('Invalid occurrence id.');
  }
  if (error instanceof ForecastOccurrenceNotDecidedError) {
    return new PublicErrorException(
      HttpStatus.NOT_FOUND,
      error.state === 'discarded'
        ? 'FORECAST_OCCURRENCE_NOT_DISCARDED'
        : 'FORECAST_OCCURRENCE_NOT_RESCHEDULED',
      error.state === 'discarded'
        ? 'Esta ocorrência não está descartada.'
        : 'Esta ocorrência não está reagendada.',
    );
  }
  if (error instanceof ForecastOccurrenceNotRecurrenceError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'FORECAST_OCCURRENCE_NOT_RECURRENCE',
      'Para eventos futuros, use as ações do próprio evento.',
    );
  }
  if (error instanceof InvalidRescheduleDateError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'FORECAST_RESCHEDULE_DATE_OUT_OF_RANGE',
      'Escolha uma data de hoje até 12 meses à frente.',
    );
  }
  if (error instanceof ForecastOccurrenceNotFoundError) {
    return new PublicErrorException(
      HttpStatus.NOT_FOUND,
      'FORECAST_OCCURRENCE_NOT_FOUND',
      'Ocorrência não encontrada.',
    );
  }
  if (error instanceof ForecastOccurrenceNotRealizedError) {
    return new PublicErrorException(
      HttpStatus.NOT_FOUND,
      'FORECAST_OCCURRENCE_NOT_REALIZED',
      'Não há registro de que esta ocorrência aconteceu.',
    );
  }
  if (error instanceof ForecastOccurrenceAlreadyResolvedError) {
    return new PublicErrorException(
      HttpStatus.CONFLICT,
      'FORECAST_OCCURRENCE_ALREADY_RESOLVED',
      'Esta ocorrência já foi registrada ou descartada.',
    );
  }
  if (
    error instanceof ForecastRealizationVersionConflictError ||
    error instanceof OccurrenceResolutionUndoneError
  ) {
    return new ConflictException(error.message);
  }
  if (error instanceof FutureRealizationDateError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'FORECAST_REALIZATION_FUTURE_DATE',
      'Informe a data de hoje ou uma data anterior: registre só o que já aconteceu.',
    );
  }
  if (error instanceof InvalidForecastRealizationReferenceError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'FORECAST_REALIZATION_REFERENCE_UNAVAILABLE',
      'Escolha uma conta ativa na moeda da ocorrência e classificações disponíveis.',
    );
  }
  if (
    error instanceof InvalidCivilDateError ||
    error instanceof InvalidMoneyAmountError ||
    error instanceof CurrencyMismatchError ||
    error instanceof InvalidTransactionError ||
    error instanceof InvalidOccurrenceResolutionError
  ) {
    return new UnprocessableEntityException(
      'The realization cannot be recorded.',
    );
  }
  return error instanceof Error
    ? error
    : new Error('Unknown forecast realization error.');
}
