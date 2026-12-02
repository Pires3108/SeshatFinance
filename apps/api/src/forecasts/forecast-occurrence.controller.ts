import {
  ForecastSourceLimitError,
  ListForecastOccurrencesUseCase,
  type ForecastOccurrencesView,
} from '@seshat/application';
import {
  InvalidCivilDateError,
  ForecastWindowTooLargeError,
  InvalidForecastWindowError,
  MAX_PROJECTED_OCCURRENCES,
  projectionSourceKinds,
  recurrenceKinds,
  type ProjectedOccurrence,
} from '@seshat/domain';
import {
  Controller,
  Get,
  HttpStatus,
  Inject,
  Query,
  Req,
  UnauthorizedException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import { PublicErrorException } from '../platform/public-error.exception.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const querySchema = z.strictObject({
  from: dateSchema.optional(),
  to: dateSchema.optional(),
});
type OccurrencesQuery = z.infer<typeof querySchema>;

const nullableUuid: SchemaObject = {
  format: 'uuid',
  nullable: true,
  type: 'string',
};
export const occurrenceProperties: Record<string, SchemaObject> = {
  accountId: nullableUuid,
  amount: {
    description: 'Positive decimal string in the currency (never a number).',
    type: 'string',
  },
  categoryId: nullableUuid,
  costCenterId: nullableUuid,
  counterpartyId: nullableUuid,
  counterpartyName: { nullable: true, type: 'string' },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
  description: { type: 'string' },
  dueAt: {
    description:
      'Exact due instant of an event that has one; null for recurrences and date-only events.',
    format: 'date-time',
    nullable: true,
    type: 'string',
  },
  eventId: {
    description: 'Future event of an event occurrence; null for recurrences.',
    format: 'uuid',
    nullable: true,
    type: 'string',
  },
  id: {
    description:
      'Stable opaque occurrence id (rule + version + civil date, or the event); URL-safe.',
    type: 'string',
  },
  kind: { enum: [...recurrenceKinds], type: 'string' },
  mandatory: { type: 'boolean' },
  ruleId: {
    description: 'Rule of a recurrence occurrence; null for events.',
    format: 'uuid',
    nullable: true,
    type: 'string',
  },
  ruleVersion: { minimum: 1, nullable: true, type: 'integer' },
  scheduledOn: {
    description: 'Civil date: the recurrence date or the event due date.',
    format: 'date',
    type: 'string',
  },
  source: { enum: [...projectionSourceKinds], type: 'string' },
  subcategoryId: nullableUuid,
  timeZone: { type: 'string' },
};
const totalProperties: Record<string, SchemaObject> = {
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
  expense: { description: 'Decimal string.', type: 'string' },
  income: { description: 'Decimal string.', type: 'string' },
};
const responseProperties: Record<string, SchemaObject> = {
  from: {
    description: 'Inclusive civil date.',
    format: 'date',
    type: 'string',
  },
  horizonEnd: {
    description: 'Exclusive end of the 12-month horizon (today + 12 months).',
    format: 'date',
    type: 'string',
  },
  occurrences: {
    items: {
      properties: occurrenceProperties,
      required: Object.keys(occurrenceProperties),
      type: 'object',
    },
    type: 'array',
  },
  to: { description: 'Exclusive civil date.', format: 'date', type: 'string' },
  totals: {
    description:
      'Projected income and expense per currency; currencies are never summed together.',
    items: {
      properties: totalProperties,
      required: Object.keys(totalProperties),
      type: 'object',
    },
    type: 'array',
  },
};

export type ForecastOccurrenceResponse = Readonly<{
  id: string;
  source: string;
  ruleId: string | null;
  ruleVersion: number | null;
  eventId: string | null;
  scheduledOn: string;
  dueAt: string | null;
  timeZone: string;
  kind: string;
  amount: string;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string;
  mandatory: boolean;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
}>;

export type ForecastTotalResponse = Readonly<{
  currencyCode: string;
  currencyMinorUnitScale: number;
  income: string;
  expense: string;
}>;

export type ForecastOccurrencesResponse = Readonly<{
  from: string;
  to: string;
  horizonEnd: string;
  occurrences: readonly ForecastOccurrenceResponse[];
  totals: readonly ForecastTotalResponse[];
}>;

@Controller('forecast')
@ApiTags('forecast')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class ForecastOccurrenceController {
  public constructor(
    @Inject(ListForecastOccurrencesUseCase)
    private readonly listOccurrences: ListForecastOccurrencesUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get('occurrences')
  @ApiOperation({
    summary:
      'Projected occurrences in [from, to) within 12 months; computed on read, never in any balance',
  })
  @ApiQuery({
    description: 'Inclusive civil date; defaults to today in the holder zone.',
    name: 'from',
    required: false,
    schema: { format: 'date', type: 'string' },
  })
  @ApiQuery({
    description:
      'Exclusive civil date; defaults to the horizon end. After it: 422.',
    name: 'to',
    required: false,
    schema: { format: 'date', type: 'string' },
  })
  @ApiOkResponse({
    schema: {
      description:
        'Expected events only (recurrences and active dated future events): Seshat Finance never pays, transfers or receives anything, and a projection never changes a balance. Undated future events are listed by GET /forecast-events.',
      properties: responseProperties,
      required: Object.keys(responseProperties),
      type: 'object',
    },
  })
  @ApiBadRequestResponse({ description: 'Malformed date or unknown parameter' })
  @ApiUnprocessableEntityResponse({
    description: `UNPROCESSABLE_REQUEST: impossible date, from before today, from not before to, or to after the horizon end. FORECAST_WINDOW_TOO_LARGE: more than ${String(MAX_PROJECTED_OCCURRENCES)} occurrences; narrow the window. FORECAST_TOO_MANY_RULES: too many rules overlap the window.`,
  })
  public async list(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(querySchema)) query: OccurrencesQuery,
  ): Promise<ForecastOccurrencesResponse> {
    try {
      return mapView(
        await this.listOccurrences.execute({
          actorId: this.actorId(request),
          from: query.from,
          to: query.to,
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

function mapView(view: ForecastOccurrencesView): ForecastOccurrencesResponse {
  return {
    from: view.window.from.toString(),
    horizonEnd: view.horizon.toExclusive.toString(),
    occurrences: view.occurrences.map(mapOccurrence),
    to: view.window.toExclusive.toString(),
    totals: view.totals.map((total) => ({
      currencyCode: total.currency.code,
      currencyMinorUnitScale: total.currency.minorUnitScale,
      expense: total.expense.toDecimal(),
      income: total.income.toDecimal(),
    })),
  };
}

export function mapOccurrence(
  item: ProjectedOccurrence,
): ForecastOccurrenceResponse {
  return {
    accountId: item.accountId,
    amount: item.amount.toDecimal(),
    categoryId: item.categoryId,
    costCenterId: item.costCenterId,
    counterpartyId: item.counterpartyId,
    counterpartyName: item.counterpartyName,
    currencyCode: item.amount.currency.code,
    currencyMinorUnitScale: item.amount.currency.minorUnitScale,
    description: item.description,
    dueAt: item.dueAt?.toISOString() ?? null,
    eventId: item.eventId,
    id: item.id,
    kind: item.kind,
    mandatory: item.mandatory,
    ruleId: item.ruleId,
    ruleVersion: item.ruleVersion,
    scheduledOn: item.scheduledOn.toString(),
    source: item.source,
    subcategoryId: item.subcategoryId,
    timeZone: item.timeZone,
  };
}

function mapError(error: unknown): Error {
  if (error instanceof ForecastWindowTooLargeError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'FORECAST_WINDOW_TOO_LARGE',
      'O período tem ocorrências demais. Escolha um intervalo menor.',
    );
  }
  if (error instanceof ForecastSourceLimitError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'FORECAST_TOO_MANY_RULES',
      'Há recorrências demais neste período. Escolha um intervalo menor.',
    );
  }
  if (error instanceof InvalidForecastWindowError) {
    return new UnprocessableEntityException(error.message);
  }
  if (error instanceof InvalidCivilDateError) {
    return new UnprocessableEntityException('The date does not exist.');
  }
  return error instanceof Error
    ? error
    : new Error('Unknown forecast occurrence error.');
}
