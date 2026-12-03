import {
  ForecastScenarioConflictError,
  ForecastScenarioNotFoundError,
  ManageForecastScenarioUseCase,
  scenarioOccurrenceId,
  type ForecastScenarioSummary,
  type ForecastScenarioView,
} from '@seshat/application';
import {
  InvalidMoneyAmountError,
  restoreScenarioOccurrence,
  scenarioRecurrences,
  type MoneySnapshot,
  type ScenarioHypothesis,
} from '@seshat/domain';
import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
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
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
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
import {
  mapIdempotencyError,
  parseIdempotencyKeyHeader,
} from '../platform/idempotency-key.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';
import {
  mapForecastProjectionError,
  mapOccurrence,
  occurrenceProperties,
  totalProperties,
  type ForecastOccurrenceResponse,
  type ForecastTotalResponse,
} from './forecast-occurrence.controller.js';

const datePattern = '^\\d{4}-\\d{2}-\\d{2}$';
const amountPattern = '^\\d{1,1000}(?:\\.\\d{1,18})?$';
const date = z.string().regex(new RegExp(datePattern, 'u'));
const version = z.number().int().min(1).max(2147483647);
const createSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  from: date.optional(),
  to: date.optional(),
});
const reviseSchema = z
  .strictObject({
    version,
    amount: z.string().regex(new RegExp(amountPattern, 'u')).optional(),
    scheduledOn: date.optional(),
    recurrence: z.enum(scenarioRecurrences).optional(),
    present: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 1);
const deleteSchema = z.strictObject({
  version: z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/u)
    .transform(Number)
    .pipe(version),
});
const scenarioIdSchema = z.uuidv4();
const occurrenceIdSchema = z
  .string()
  .max(160)
  .regex(/^sim\.[A-Za-z0-9._~-]+$/u);

type CreateBody = z.infer<typeof createSchema>;
type ReviseBody = z.infer<typeof reviseSchema>;
type DeleteQuery = z.infer<typeof deleteSchema>;
type ScenarioSummaryResponse = ForecastScenarioSummary &
  Readonly<{ simulation: true }>;
type ScenarioOccurrenceResponse = ForecastOccurrenceResponse &
  Pick<ScenarioHypothesis, 'present' | 'recurrence'>;
type ScenarioResponse = ScenarioSummaryResponse &
  Readonly<{
    hypotheses: readonly ScenarioOccurrenceResponse[];
    occurrences: readonly ScenarioOccurrenceResponse[];
    baseTotals: readonly ForecastTotalResponse[];
    totals: readonly ForecastTotalResponse[];
  }>;
type ScenarioListResponse = Readonly<{
  items: readonly ScenarioSummaryResponse[];
}>;

const dateProperties: SchemaObject = {
  type: 'string',
  format: 'date',
  pattern: datePattern,
};
const versionProperties: SchemaObject = {
  type: 'integer',
  minimum: 1,
  maximum: 2147483647,
};
const recurrenceProperties: SchemaObject = {
  type: 'string',
  enum: [...scenarioRecurrences],
  description:
    'Additional cadence anchored at the selected occurrence, always inside the snapshot window.',
};

function objectSchema(
  properties: NonNullable<SchemaObject['properties']>,
  required = Object.keys(properties),
): SchemaObject {
  return { type: 'object', properties, required, additionalProperties: false };
}

const summarySchema = objectSchema({
  id: { type: 'string', format: 'uuid' },
  name: { type: 'string', minLength: 1, maxLength: 120 },
  version: versionProperties,
  baseVersion: {
    type: 'string',
    pattern: '^[a-f0-9]{64}$',
    description: 'Fingerprint of the originally copied projection and window.',
  },
  from: dateProperties,
  to: dateProperties,
  simulation: { type: 'boolean', enum: [true] },
});
const hypothesisSchema = objectSchema({
  ...occurrenceProperties,
  id: {
    type: 'string',
    description:
      'Scenario-scoped opaque identifier that cannot enter the realization flow.',
  },
  present: { type: 'boolean' },
  recurrence: recurrenceProperties,
});
const totalsSchema: SchemaObject = {
  type: 'array',
  items: objectSchema(totalProperties),
};
const detailSchema = objectSchema({
  ...summarySchema.properties,
  hypotheses: {
    type: 'array',
    items: hypothesisSchema,
    description: 'All editable hypotheses, including excluded hypotheses.',
  },
  occurrences: {
    type: 'array',
    items: hypothesisSchema,
    description: 'Projected occurrences, including generated repetitions.',
  },
  baseTotals: totalsSchema,
  totals: totalsSchema,
});
const scenarioIdParam = {
  name: 'scenarioId',
  schema: { type: 'string', format: 'uuid' },
} as const;

@Controller('forecast/scenarios')
@ApiTags('forecast')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class ForecastScenarioController {
  public constructor(
    @Inject(ManageForecastScenarioUseCase)
    private readonly scenarios: ManageForecastScenarioUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get()
  @ApiOkResponse({
    schema: objectSchema({ items: { type: 'array', items: summarySchema } }),
  })
  public async list(
    @Req() request: FastifyRequest,
  ): Promise<ScenarioListResponse> {
    const items = await this.scenarios.list(this.actorId(request));
    return { items: items.map(summary) };
  }

  @Post()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', format: 'uuid' },
    description:
      'UUID v4. Within 24 hours, an identical request resolves the same scenario. A deleted scenario returns 404.',
  })
  @ApiBody({
    schema: objectSchema(
      {
        name: { type: 'string', maxLength: 120, minLength: 1 },
        from: dateProperties,
        to: dateProperties,
      },
      ['name'],
    ),
  })
  @ApiCreatedResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Invalid body or idempotency key' })
  @ApiNotFoundResponse({
    description: 'The previously created scenario was deleted',
  })
  @ApiConflictResponse({
    description:
      'Idempotency key reused with a different body or a concurrent creation',
  })
  @ApiUnprocessableEntityResponse({
    description: 'Window invalid or exceeds the projection limits',
  })
  public async create(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') key: unknown,
    @Body(new ZodValidationPipe(createSchema)) body: CreateBody,
  ): Promise<ScenarioResponse> {
    try {
      return detail(
        await this.scenarios.create({
          actorId: this.actorId(request),
          key: parseIdempotencyKeyHeader(key),
          ...body,
        }),
      );
    } catch (error) {
      throw mapScenarioError(error);
    }
  }

  @Get(':scenarioId')
  @ApiParam(scenarioIdParam)
  @ApiOkResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Invalid scenario identifier' })
  @ApiNotFoundResponse({
    description: 'Scenario unavailable to the authenticated holder',
  })
  public async get(
    @Req() request: FastifyRequest,
    @Param('scenarioId', new ZodValidationPipe(scenarioIdSchema))
    scenarioId: string,
  ): Promise<ScenarioResponse> {
    try {
      return detail(
        await this.scenarios.get(this.actorId(request), scenarioId),
      );
    } catch (error) {
      throw mapScenarioError(error);
    }
  }

  @Patch(':scenarioId/occurrences/:occurrenceId')
  @ApiParam(scenarioIdParam)
  @ApiParam({ name: 'occurrenceId', schema: { type: 'string' } })
  @ApiBody({
    schema: {
      ...objectSchema(
        {
          version: versionProperties,
          amount: { type: 'string', pattern: amountPattern },
          scheduledOn: dateProperties,
          present: { type: 'boolean' },
          recurrence: recurrenceProperties,
        },
        ['version'],
      ),
      minProperties: 2,
    },
  })
  @ApiOkResponse({ schema: detailSchema })
  @ApiBadRequestResponse({ description: 'Invalid identifiers or body' })
  @ApiNotFoundResponse({
    description:
      'Scenario or hypothesis unavailable to the authenticated holder',
  })
  @ApiConflictResponse({ description: 'The scenario revision changed' })
  @ApiUnprocessableEntityResponse({
    description:
      'Invalid amount, date outside the scenario window or too many occurrences',
  })
  public async revise(
    @Req() request: FastifyRequest,
    @Param('scenarioId', new ZodValidationPipe(scenarioIdSchema))
    scenarioId: string,
    @Param('occurrenceId', new ZodValidationPipe(occurrenceIdSchema))
    occurrenceId: string,
    @Body(new ZodValidationPipe(reviseSchema)) body: ReviseBody,
  ): Promise<ScenarioResponse> {
    const { version: expectedVersion, ...change } = body;
    try {
      return detail(
        await this.scenarios.revise({
          actorId: this.actorId(request),
          id: scenarioId,
          occurrenceId,
          version: expectedVersion,
          change,
        }),
      );
    } catch (error) {
      throw mapScenarioError(error);
    }
  }

  @Delete(':scenarioId')
  @HttpCode(204)
  @ApiParam(scenarioIdParam)
  @ApiQuery({ name: 'version', required: true, schema: versionProperties })
  @ApiNoContentResponse({ description: 'Simulation deleted' })
  @ApiBadRequestResponse({
    description: 'Invalid scenario identifier or version',
  })
  @ApiNotFoundResponse({
    description: 'Scenario unavailable to the authenticated holder',
  })
  @ApiConflictResponse({ description: 'The scenario revision changed' })
  public async delete(
    @Req() request: FastifyRequest,
    @Param('scenarioId', new ZodValidationPipe(scenarioIdSchema))
    scenarioId: string,
    @Query(new ZodValidationPipe(deleteSchema)) query: DeleteQuery,
  ): Promise<void> {
    try {
      await this.scenarios.delete(
        this.actorId(request),
        scenarioId,
        query.version,
      );
    } catch (error) {
      throw mapScenarioError(error);
    }
  }

  private actorId(request: FastifyRequest): string {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    return actor.id;
  }
}

function summary({
  id,
  name,
  version,
  baseVersion,
  from,
  to,
}: ForecastScenarioSummary): ScenarioSummaryResponse {
  return { id, name, version, baseVersion, from, to, simulation: true };
}

function detail(scenario: ForecastScenarioView): ScenarioResponse {
  const { projection } = scenario;
  const anchorDates = new Map(
    scenario.hypotheses.map((hypothesis) => [
      hypothesis.id,
      hypothesis.scheduledOn,
    ]),
  );
  const mapHypothesis = (
    hypothesis: ScenarioHypothesis,
  ): ScenarioOccurrenceResponse => {
    const anchorId = scenarioOccurrenceId(scenario.id, hypothesis);
    const id =
      anchorDates.get(hypothesis.id) === hypothesis.scheduledOn
        ? anchorId
        : `${anchorId}~${hypothesis.scheduledOn}`;
    return {
      ...mapOccurrence(restoreScenarioOccurrence(hypothesis)),
      id,
      present: hypothesis.present,
      recurrence: hypothesis.recurrence,
    };
  };
  return {
    ...summary(scenario),
    hypotheses: scenario.hypotheses.map(mapHypothesis),
    occurrences: projection.occurrences.map(mapHypothesis),
    baseTotals: scenario.baseTotals.map(mapTotal),
    totals: projection.totals.map(({ expense, income }) =>
      mapTotal({ expense: expense.toSnapshot(), income: income.toSnapshot() }),
    ),
  };
}

function mapTotal({
  expense,
  income,
}: Readonly<{
  expense: MoneySnapshot;
  income: MoneySnapshot;
}>): ForecastTotalResponse {
  return {
    currencyCode: income.currency.code,
    currencyMinorUnitScale: income.currency.minorUnitScale,
    income: income.amount,
    expense: expense.amount,
  };
}

function mapScenarioError(error: unknown): Error {
  if (error instanceof ForecastScenarioNotFoundError)
    return new NotFoundException('Simulação ou hipótese indisponível.');
  if (error instanceof ForecastScenarioConflictError)
    return new ConflictException('A revisão da simulação mudou.');
  if (error instanceof InvalidMoneyAmountError)
    return new UnprocessableEntityException(
      'Informe um valor positivo com a precisão da moeda original.',
    );
  return mapIdempotencyError(error) ?? mapForecastProjectionError(error);
}
