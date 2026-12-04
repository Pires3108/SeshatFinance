import { GetWealthOverviewUseCase } from '@seshat/application';
import {
  wealthMetricNames,
  type WealthMetric,
  type WealthOverview,
} from '@seshat/domain';
import {
  Controller,
  Get,
  Header,
  Inject,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';

const dateTime: SchemaObject = { type: 'string', format: 'date-time' };
const currencyCode: SchemaObject = { type: 'string', pattern: '^[A-Z]{3}$' };
const quoteProperties: Record<string, SchemaObject> = {
  effectiveAt: dateTime,
  id: { type: 'string', format: 'uuid' },
  inverted: { type: 'boolean' },
  rate: { type: 'string', pattern: '^\\d+(?:\\.\\d+)?$' },
  source: { type: 'string' },
  sourceCurrencyCode: currencyCode,
  targetCurrencyCode: currencyCode,
};
const nativeTotalProperties: Record<string, SchemaObject> = {
  amount: { type: 'string', pattern: '^-?\\d+(?:\\.\\d+)?$' },
  currencyCode,
  currencyMinorUnitScale: { type: 'integer', minimum: 0 },
  conversionStatus: {
    type: 'string',
    enum: ['same-currency', 'available', 'unavailable'],
  },
  quoteId: { type: 'string', format: 'uuid', nullable: true },
};
const metricProperties: Record<string, SchemaObject> = {
  amount: { type: 'string', pattern: '^-?\\d+\\.\\d{2}$', nullable: true },
  asOf: dateTime,
  coverage: { type: 'string', enum: ['complete', 'partial', 'unavailable'] },
  currencyCode: { type: 'string', enum: ['BRL'] },
  missingQuoteCount: { type: 'integer', minimum: 0 },
  missingValuationCount: { type: 'integer', minimum: 0 },
  nativeTotals: {
    type: 'array',
    items: {
      type: 'object',
      properties: nativeTotalProperties,
      required: Object.keys(nativeTotalProperties),
    },
  },
  quotes: {
    type: 'array',
    items: {
      type: 'object',
      properties: quoteProperties,
      required: Object.keys(quoteProperties),
    },
  },
};
const metricSchema: SchemaObject = {
  type: 'object',
  properties: metricProperties,
  required: Object.keys(metricProperties),
};

type MetricResponse = Readonly<{
  amount: string | null;
  asOf: string;
  coverage: WealthMetric['coverage'];
  currencyCode: 'BRL';
  missingQuoteCount: number;
  missingValuationCount: number;
  nativeTotals: readonly Readonly<{
    amount: string;
    currencyCode: string;
    currencyMinorUnitScale: number;
    conversionStatus: WealthMetric['nativeTotals'][number]['conversion']['status'];
    quoteId: string | null;
  }>[];
  quotes: readonly (Omit<WealthMetric['quotes'][number], 'effectiveAt'> &
    Readonly<{ effectiveAt: string }>)[];
}>;

type WealthOverviewResponse = Readonly<{
  empty: boolean;
  metrics: Readonly<Record<keyof WealthOverview['metrics'], MetricResponse>>;
}>;

@Controller('wealth-overview')
@ApiTags('wealth-overview')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class WealthOverviewController {
  public constructor(
    @Inject(GetWealthOverviewUseCase)
    private readonly overview: GetWealthOverviewUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      'Read the five current wealth metrics in BRL for the authenticated owner',
  })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        empty: { type: 'boolean' },
        metrics: {
          type: 'object',
          required: [...wealthMetricNames],
          properties: Object.fromEntries(
            wealthMetricNames.map((key) => [key, metricSchema]),
          ),
        },
      },
      required: ['empty', 'metrics'],
    },
  })
  public async read(
    @Req() request: FastifyRequest,
  ): Promise<WealthOverviewResponse> {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    const { asOf, empty, metrics } = await this.overview.execute(actor.id);
    return {
      empty,
      metrics: {
        available: mapMetric(metrics.available, asOf),
        saved: mapMetric(metrics.saved, asOf),
        invested: mapMetric(metrics.invested, asOf),
        debts: mapMetric(metrics.debts, asOf),
        netWorth: mapMetric(metrics.netWorth, asOf),
      },
    };
  }
}

function mapMetric(metric: WealthMetric, asOf: Date): MetricResponse {
  return {
    amount: metric.amount?.toDecimal() ?? null,
    asOf: asOf.toISOString(),
    coverage: metric.coverage,
    currencyCode: 'BRL',
    missingQuoteCount: metric.missingQuoteCount,
    missingValuationCount: metric.missingValuationCount,
    nativeTotals: metric.nativeTotals.map(({ amount, conversion }) => ({
      amount: amount.toDecimal(),
      currencyCode: amount.currency.code,
      currencyMinorUnitScale: amount.currency.minorUnitScale,
      conversionStatus: conversion.status,
      quoteId: conversion.status === 'available' ? conversion.quoteId : null,
    })),
    quotes: metric.quotes.map((quote) => ({
      ...quote,
      effectiveAt: quote.effectiveAt.toISOString(),
    })),
  };
}
