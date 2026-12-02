import {
  DiscardForecastOccurrenceUseCase,
  ReopenForecastOccurrenceUseCase,
  RescheduleForecastOccurrenceUseCase,
  type ForecastOccurrenceDecision,
} from '@seshat/application';
import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import {
  idempotencyKeyHeader,
  parseIdempotencyKeyHeader,
} from '../platform/idempotency-key.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';
import {
  detailSchema,
  mapDetail,
  mapError,
  occurrenceIdSchema,
  occurrenceParam,
  parseIfMatch,
  type ForecastOccurrenceDetailResponse,
} from './forecast-realization.controller.js';

const rescheduleSchema = z.strictObject({
  on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
});
type RescheduleRequest = z.infer<typeof rescheduleSchema>;

const ifMatchHeader = {
  description: 'Current decision version. Missing: 428. Stale: 409.',
  name: 'If-Match',
  required: true,
  schema: { type: 'string' },
} as const;
const decideConflict =
  'FORECAST_OCCURRENCE_ALREADY_RESOLVED: already recorded or discarded (a reschedule is replaced instead). Also: Idempotency-Key reused with another payload or still running, or the rule changed meanwhile.';
const notFound =
  'FORECAST_OCCURRENCE_NOT_FOUND: not an owned recurrence occurrence';

/**
 * Discards or reschedules a recurrence occurrence (US-063, RF-063). Both
 * are internal records of the holder's expectation: no transaction is
 * written, no balance changes (INV-020), and nothing is paid, transferred
 * or received by the platform. They apply to mandatory and optional
 * occurrences, pending, overdue or archived. Future events use their own
 * routes (/forecast-events).
 */
@Controller('forecast-occurrences')
@ApiTags('forecast')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class ForecastOccurrenceDecisionController {
  public constructor(
    @Inject(DiscardForecastOccurrenceUseCase)
    private readonly discardOccurrence: DiscardForecastOccurrenceUseCase,
    @Inject(RescheduleForecastOccurrenceUseCase)
    private readonly rescheduleOccurrence: RescheduleForecastOccurrenceUseCase,
    @Inject(ReopenForecastOccurrenceUseCase)
    private readonly reopenOccurrence: ReopenForecastOccurrenceUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post(':occurrenceId/discard')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Discard a recurrence occurrence: it is no longer expected and leaves the projection',
    description:
      'Records only that the holder no longer expects it. No transaction, no balance change.',
  })
  @ApiParam(occurrenceParam)
  @ApiHeader(idempotencyKeyHeader)
  @ApiOkResponse({
    description:
      'Discarded; an identical retry within 24 h returns this same body.',
    schema: detailSchema,
  })
  @ApiBadRequestResponse({
    description: 'Malformed occurrence id or Idempotency-Key',
  })
  @ApiNotFoundResponse({ description: notFound })
  @ApiConflictResponse({ description: decideConflict })
  @ApiUnprocessableEntityResponse({
    description:
      'FORECAST_OCCURRENCE_NOT_RECURRENCE: a future event occurrence; use /forecast-events.',
  })
  public async discard(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
  ): Promise<ForecastOccurrenceDetailResponse> {
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      return mapDetail(
        await this.discardOccurrence.execute({
          actorId: this.actorId(request),
          idempotencyKey: key,
          occurrenceId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Post(':occurrenceId/reschedule')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Reschedule a recurrence occurrence to a new date; same id, still expected',
    description:
      'The occurrence is projected on the new date and can be recorded there, at most once. The rule is not changed. No transaction, no balance change.',
  })
  @ApiParam(occurrenceParam)
  @ApiHeader(idempotencyKeyHeader)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        on: {
          description:
            'New civil date in the occurrence zone, from today until before today + 12 months.',
          format: 'date',
          type: 'string',
        },
      },
      required: ['on'],
      type: 'object',
    },
  })
  @ApiOkResponse({
    description:
      'Rescheduled; an identical retry within 24 h returns this same body.',
    schema: detailSchema,
  })
  @ApiBadRequestResponse({
    description: 'Malformed body, occurrence id or Idempotency-Key',
  })
  @ApiNotFoundResponse({ description: notFound })
  @ApiConflictResponse({ description: decideConflict })
  @ApiUnprocessableEntityResponse({
    description:
      'FORECAST_RESCHEDULE_DATE_OUT_OF_RANGE: before today or at/after today + 12 months. FORECAST_OCCURRENCE_NOT_RECURRENCE: a future event occurrence. UNPROCESSABLE_REQUEST: impossible date.',
  })
  public async reschedule(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
    @Body(new ZodValidationPipe(rescheduleSchema)) body: RescheduleRequest,
  ): Promise<ForecastOccurrenceDetailResponse> {
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      return mapDetail(
        await this.rescheduleOccurrence.execute({
          actorId: this.actorId(request),
          idempotencyKey: key,
          occurrenceId,
          on: body.on,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Delete(':occurrenceId/discard')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Undo the discard: the occurrence is expected again',
  })
  @ApiParam(occurrenceParam)
  @ApiHeader(ifMatchHeader)
  @ApiOkResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Malformed occurrence id or If-Match' })
  @ApiNotFoundResponse({
    description:
      'FORECAST_OCCURRENCE_NOT_DISCARDED: the owned occurrence is not discarded',
  })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  public undoDiscard(
    @Req() request: FastifyRequest,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<ForecastOccurrenceDetailResponse> {
    return this.reopen(request, occurrenceId, ifMatch, 'discarded');
  }

  @Delete(':occurrenceId/reschedule')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Undo the reschedule: the occurrence is back on its original date',
  })
  @ApiParam(occurrenceParam)
  @ApiHeader(ifMatchHeader)
  @ApiOkResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Malformed occurrence id or If-Match' })
  @ApiNotFoundResponse({
    description:
      'FORECAST_OCCURRENCE_NOT_RESCHEDULED: the owned occurrence is not rescheduled',
  })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  public undoReschedule(
    @Req() request: FastifyRequest,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
    @Headers('if-match') ifMatch: string | undefined,
  ): Promise<ForecastOccurrenceDetailResponse> {
    return this.reopen(request, occurrenceId, ifMatch, 'rescheduled');
  }

  private async reopen(
    request: FastifyRequest,
    occurrenceId: string,
    ifMatch: string | undefined,
    state: ForecastOccurrenceDecision,
  ): Promise<ForecastOccurrenceDetailResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapDetail(
        await this.reopenOccurrence.execute({
          actorId: this.actorId(request),
          expectedVersion,
          occurrenceId,
          state,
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
