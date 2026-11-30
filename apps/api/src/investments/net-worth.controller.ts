import { GetNetWorthUseCase } from '@seshat/application';
import { convertedAmount, type NetWorthItem } from '@seshat/domain';
import {
  Controller,
  Get,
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

const amountDoc: SchemaObject = {
  pattern: '^-?\\d+(?:\\.\\d+)?$',
  type: 'string',
};
const quoteDoc: SchemaObject = {
  description:
    'Manual quote used for the conversion; null in BRL or without a quote.',
  nullable: true,
  properties: {
    effectiveAt: { format: 'date-time', type: 'string' },
    id: { format: 'uuid', type: 'string' },
    inverted: { type: 'boolean' },
    rate: { pattern: '^\\d+(?:\\.\\d+)?$', type: 'string' },
    source: { type: 'string' },
  },
  required: ['effectiveAt', 'id', 'inverted', 'rate', 'source'],
  type: 'object',
};
const itemProperties: Record<string, SchemaObject> = {
  amount: { ...amountDoc, description: 'Original amount, never changed.' },
  convertedAmount: {
    ...amountDoc,
    description: 'Amount in BRL; null when no quote is in force.',
    nullable: true,
  },
  conversionStatus: {
    enum: ['same-currency', 'available', 'unavailable'],
    type: 'string',
  },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  id: { format: 'uuid', type: 'string' },
  quote: quoteDoc,
};
const itemSchema: SchemaObject = {
  properties: itemProperties,
  required: Object.keys(itemProperties),
  type: 'object',
};
const investmentProperties: Record<string, SchemaObject> = {
  ...itemProperties,
  lifecycle: { enum: ['active', 'archived'], type: 'string' },
  name: { type: 'string' },
  valueSource: { enum: ['reported', 'flows-only'], type: 'string' },
};
const netWorthProperties: Record<string, SchemaObject> = {
  accounts: { items: itemSchema, type: 'array' },
  accountsTotal: {
    ...amountDoc,
    description: 'Book balances of active and archived accounts, in BRL.',
  },
  at: { format: 'date-time', type: 'string' },
  currencyCode: { enum: ['BRL'], type: 'string' },
  investedTotal: {
    ...amountDoc,
    description: 'Effective values of active and archived investments, in BRL.',
  },
  investments: {
    items: {
      properties: investmentProperties,
      required: Object.keys(investmentProperties),
      type: 'object',
    },
    type: 'array',
  },
  total: {
    ...amountDoc,
    description: 'Net worth: accounts total plus invested total.',
  },
  unconvertedCount: {
    description:
      'Items left out of the totals because no quote is in force (never counted as zero).',
    minimum: 0,
    type: 'integer',
  },
};

type ItemResponse = Readonly<{
  id: string;
  amount: string;
  currencyCode: string;
  convertedAmount: string | null;
  conversionStatus: string;
  quote: Readonly<{
    id: string;
    rate: string;
    inverted: boolean;
    source: string;
    effectiveAt: string;
  }> | null;
}>;

export type NetWorthResponse = Readonly<{
  at: string;
  currencyCode: string;
  accountsTotal: string;
  investedTotal: string;
  total: string;
  unconvertedCount: number;
  accounts: readonly ItemResponse[];
  investments: readonly (ItemResponse &
    Readonly<{ name: string; lifecycle: string; valueSource: string }>)[];
}>;

@Controller('net-worth')
@ApiTags('investments')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class NetWorthController {
  public constructor(
    @Inject(GetNetWorthUseCase)
    private readonly getNetWorth: GetNetWorthUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      'Consolidated net worth in BRL: account balances plus invested values, with manual quotes',
  })
  @ApiOkResponse({
    schema: {
      description:
        'Presentation only: conversions never change stored amounts; items without a quote stay apart.',
      properties: netWorthProperties,
      required: Object.keys(netWorthProperties),
      type: 'object',
    },
  })
  public async read(@Req() request: FastifyRequest): Promise<NetWorthResponse> {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    const view = await this.getNetWorth.execute(actor.id);
    const { netWorth } = view;
    const byId = new Map(
      view.investments.map((entry) => [entry.investment.id, entry]),
    );
    return {
      accounts: netWorth.accounts.map(mapItem),
      accountsTotal: netWorth.accountsTotal.toDecimal(),
      at: view.at.toISOString(),
      currencyCode: netWorth.currency.code,
      investedTotal: netWorth.investedTotal.toDecimal(),
      investments: netWorth.investments.map((item) => {
        const entry = byId.get(item.id);
        const snapshot = entry?.investment.toSnapshot();
        return {
          ...mapItem(item),
          lifecycle: snapshot?.lifecycle ?? 'active',
          name: snapshot?.name ?? '',
          valueSource: entry?.position.valueSource ?? 'flows-only',
        };
      }),
      total: netWorth.total.toDecimal(),
      unconvertedCount: netWorth.unconvertedCount,
    };
  }
}

function mapItem(item: NetWorthItem): ItemResponse {
  const converted = convertedAmount(item);
  const conversion = item.conversion;
  return {
    amount: item.original.toDecimal(),
    conversionStatus: conversion.status,
    convertedAmount: converted?.toDecimal() ?? null,
    currencyCode: item.original.currency.code,
    id: item.id,
    quote:
      conversion.status === 'available'
        ? {
            effectiveAt: conversion.effectiveAt.toISOString(),
            id: conversion.quoteId,
            inverted: conversion.inverted,
            rate: conversion.rate,
            source: conversion.source,
          }
        : null,
  };
}
