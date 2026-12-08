import {
  GetWealthSeriesUseCase,
  InvalidWealthSeriesQueryError,
  MAX_JOURNAL_FILTER_IDS,
  MAX_WEALTH_SERIES_BUCKETS,
  wealthSeriesGranularities,
  type WealthSeriesGranularity,
  type WealthSeriesPoint,
} from '@seshat/application';
import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Inject,
  Query,
  Req,
  UnauthorizedException,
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
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

/** A repeated query key arrives as an array; a single one as a string. */
const idList = z.preprocess(
  (value) =>
    value === undefined || Array.isArray(value) ? value : [value as unknown],
  z.array(z.uuid()).min(1).max(MAX_JOURNAL_FILTER_IDS).optional(),
);
const querySchema = z.strictObject({
  granularity: z.enum(wealthSeriesGranularities),
  from: z.iso.date(),
  to: z.iso.date(),
  accountId: idList,
  categoryId: idList,
});
type SeriesQuery = z.infer<typeof querySchema>;

export type WealthSeriesBucketResponse = Readonly<{
  period: string;
  from: string;
  to: string;
  income: string;
  expense: string;
  net: string;
  balance: string;
  investmentContributions: string;
  investmentRedemptions: string;
  investmentNetFlow: string;
  investmentPosition: string | null;
  positionUnavailable: boolean;
  positionMissingCount: number;
}>;
export type WealthSeriesCurrencyResponse = Readonly<{
  currencyCode: string;
  currencyMinorUnitScale: number;
  buckets: readonly WealthSeriesBucketResponse[];
}>;
export type WealthSeriesResponse = Readonly<{
  granularity: WealthSeriesGranularity;
  from: string;
  to: string;
  series: readonly WealthSeriesCurrencyResponse[];
}>;

const decimal: SchemaObject = {
  pattern: '^-?\\d+(?:\\.\\d+)?$',
  type: 'string',
};
const civilDate: SchemaObject = { format: 'date', type: 'string' };
const bucketProperties: Record<string, SchemaObject> = {
  balance: {
    ...decimal,
    description:
      'Book balance of the selected accounts after every entry dated before `to` (initial balance included).',
  },
  expense: {
    ...decimal,
    description:
      'Sum of expenses, equal to the journal outflow for the same period and filters (card invoice payments included).',
  },
  from: { ...civilDate, description: 'First civil date (inclusive).' },
  income: {
    ...decimal,
    description:
      'Sum of incomes, equal to the journal inflow for the same period and filters.',
  },
  investmentContributions: {
    ...decimal,
    description: 'Registered contributions (aportes) dated in the bucket.',
  },
  investmentNetFlow: {
    ...decimal,
    description: 'investmentContributions - investmentRedemptions.',
  },
  investmentPosition: {
    ...decimal,
    description:
      'Effective investment value on the last day of the bucket; null when positionUnavailable.',
    nullable: true,
  },
  investmentRedemptions: {
    ...decimal,
    description: 'Registered redemptions (resgates) dated in the bucket.',
  },
  net: { ...decimal, description: 'income - expense; may be negative.' },
  period: {
    description: 'YYYY-MM for month, YYYY for year.',
    pattern: '^\\d{4}(?:-\\d{2})?$',
    type: 'string',
  },
  positionMissingCount: {
    description:
      'Investments started by the bucket end without a declared value at or before it.',
    minimum: 0,
    type: 'integer',
  },
  positionUnavailable: {
    description:
      'True when the historical position is unavailable (posição histórica indisponível).',
    type: 'boolean',
  },
  to: {
    ...civilDate,
    description: 'Civil date after the last one (exclusive).',
  },
};
const currencyProperties: Record<string, SchemaObject> = {
  buckets: {
    items: {
      properties: bucketProperties,
      required: Object.keys(bucketProperties),
      type: 'object',
    },
    type: 'array',
  },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
};
const responseSchema: SchemaObject = {
  properties: {
    from: civilDate,
    granularity: { enum: [...wealthSeriesGranularities], type: 'string' },
    series: {
      description:
        'One series per currency, ordered by currency code; never converted nor summed together.',
      items: {
        properties: currencyProperties,
        required: Object.keys(currencyProperties),
        type: 'object',
      },
      type: 'array',
    },
    to: civilDate,
  },
  required: ['from', 'granularity', 'series', 'to'],
  type: 'object',
};

function idListQuery(
  name: string,
  description: string,
): Parameters<typeof ApiQuery>[0] {
  return {
    description: `${description} Repeat the key for several ids (OR).`,
    explode: true,
    name,
    required: false,
    schema: {
      items: { format: 'uuid', type: 'string' },
      maxItems: MAX_JOURNAL_FILTER_IDS,
      type: 'array',
    },
    style: 'form',
  };
}

@Controller('wealth/series')
@ApiTags('wealth-overview')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class WealthSeriesController {
  public constructor(
    @Inject(GetWealthSeriesUseCase)
    private readonly series: GetWealthSeriesUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    description: `Tabular series per currency (RF-066, RNF-043, ADR-050). Every bucket of [from, to) is present, the first and last clipped to the period. At most ${String(MAX_WEALTH_SERIES_BUCKETS.month)} months or ${String(MAX_WEALTH_SERIES_BUCKETS.year)} years. income and expense follow the journal (ADR-049) with the same period, accountId and categoryId; balance follows accountId only; investments ignore both filters. Ids that are not the holder’s match nothing.`,
    summary:
      'Monthly or yearly income, expense, balance and investments of the authenticated owner',
  })
  @ApiQuery({
    enum: [...wealthSeriesGranularities],
    name: 'granularity',
    required: true,
  })
  @ApiQuery({
    description: 'First civil date (inclusive).',
    format: 'date',
    name: 'from',
    required: true,
    type: 'string',
  })
  @ApiQuery({
    description: 'Civil date after the last one (exclusive).',
    format: 'date',
    name: 'to',
    required: true,
    type: 'string',
  })
  @ApiQuery(
    idListQuery(
      'accountId',
      'Owned accounts; limits income, expense and balance.',
    ),
  )
  @ApiQuery(
    idListQuery(
      'categoryId',
      'Owned categories (with subcategories); limits income and expense only.',
    ),
  )
  @ApiOkResponse({ schema: responseSchema })
  @ApiBadRequestResponse({
    description: 'Invalid granularity, period, filter or too many buckets',
  })
  public async read(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(querySchema)) query: SeriesQuery,
  ): Promise<WealthSeriesResponse> {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    try {
      const result = await this.series.execute({
        accountIds: query.accountId,
        actorId: actor.id,
        categoryIds: query.categoryId,
        from: query.from,
        granularity: query.granularity,
        to: query.to,
      });
      return {
        from: result.from.toString(),
        granularity: result.granularity,
        series: result.series.map(({ currency, points }) => ({
          buckets: points.map(mapPoint),
          currencyCode: currency.code,
          currencyMinorUnitScale: currency.minorUnitScale,
        })),
        to: result.to.toString(),
      };
    } catch (error) {
      if (error instanceof InvalidWealthSeriesQueryError)
        throw new BadRequestException('Invalid wealth series query.');
      throw error;
    }
  }
}

function mapPoint(point: WealthSeriesPoint): WealthSeriesBucketResponse {
  return {
    balance: point.balance.toDecimal(),
    expense: point.expense.toDecimal(),
    from: point.from.toString(),
    income: point.income.toDecimal(),
    investmentContributions: point.investmentContributions.toDecimal(),
    investmentNetFlow: point.investmentNetFlow.toDecimal(),
    investmentPosition: point.investmentPosition?.toDecimal() ?? null,
    investmentRedemptions: point.investmentRedemptions.toDecimal(),
    net: point.net.toDecimal(),
    period: point.key,
    positionMissingCount: point.positionMissingCount,
    positionUnavailable: point.positionUnavailable,
    to: point.to.toString(),
  };
}
