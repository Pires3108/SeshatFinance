import {
  InvestmentCurrentValueVersionConflictError,
  InvestmentNotFoundError,
  InvestmentUnavailableForValueError,
  ReadInvestmentPositionUseCase,
  ReportInvestmentCurrentValueUseCase,
  type InvestmentPositionView,
} from '@seshat/application';
import {
  InvalidCivilDateError,
  InvalidInvestmentCurrentValueError,
  InvalidMoneyAmountError,
} from '@seshat/domain';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  Put,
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
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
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
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

const idSchema = z.uuid();
const reportSchema = z.object({
  amount: z
    .string()
    .max(40)
    .regex(/^\d+(?:\.\d+)?$/u),
  expectedVersion: z.number().int().min(0),
  referenceDate: z.iso.date(),
});

type ReportRequest = z.infer<typeof reportSchema>;

const moneyDoc = (description: string): SchemaObject => ({
  description,
  pattern: '^-?\\d+(?:\\.\\d+)?$',
  type: 'string',
});
const positionProperties: Record<string, SchemaObject> = {
  contributions: moneyDoc('Sum of active aportes.'),
  cost: moneyDoc(
    'Weighted average cost, computed exactly and rounded once (HALF_UP).',
  ),
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { minimum: 0, type: 'integer' },
  currentValue: {
    description: 'The declared current value, or null if none was reported.',
    nullable: true,
    properties: {
      amount: moneyDoc('Declared value in the investment currency.'),
      referenceDate: { format: 'date', type: 'string' },
      updatedAt: { format: 'date-time', type: 'string' },
      version: { minimum: 1, type: 'integer' },
    },
    required: ['amount', 'referenceDate', 'updatedAt', 'version'],
    type: 'object',
  },
  currentValueVersion: {
    description: '0 while no value was reported; send it as expectedVersion.',
    minimum: 0,
    type: 'integer',
  },
  daysInvested: { minimum: 0, type: 'integer' },
  effectiveValue: moneyDoc(
    'Declared value plus the aportes, reinvested income and minus the resgates dated after its reference date.',
  ),
  fees: moneyDoc('Fees paid.'),
  incomePaidOut: moneyDoc('Income that entered an account.'),
  incomeReceived: moneyDoc('Rendimentos, dividendos e juros.'),
  incomeReinvested: moneyDoc('Income kept inside the investment.'),
  investmentId: { format: 'uuid', type: 'string' },
  nominalResult: moneyDoc(
    'Effective value + resgates + income paid out − aportes − fees − taxes.',
  ),
  quantity: {
    description: 'Quantity in custody; null for types tracked by value.',
    nullable: true,
    pattern: '^\\d+(?:\\.\\d+)?$',
    type: 'string',
  },
  redemptions: moneyDoc('Sum of active resgates.'),
  returnPercent: {
    description:
      'Nominal result over aportes, in percent with 4 places (HALF_UP); null without aportes.',
    nullable: true,
    pattern: '^-?\\d+\\.\\d{4}$',
    type: 'string',
  },
  taxes: moneyDoc('Taxes paid.'),
  valueSource: { enum: ['reported', 'flows-only'], type: 'string' },
};
const positionSchema: SchemaObject = {
  description:
    'Derived position of a manual investment. Cost, value and income are separate amounts; nothing is fetched from a market.',
  properties: positionProperties,
  required: Object.keys(positionProperties),
  type: 'object',
};

export type InvestmentPositionResponse = Readonly<{
  investmentId: string;
  currencyCode: string;
  currencyMinorUnitScale: number;
  quantity: string | null;
  cost: string;
  contributions: string;
  redemptions: string;
  incomeReceived: string;
  incomePaidOut: string;
  incomeReinvested: string;
  fees: string;
  taxes: string;
  effectiveValue: string;
  valueSource: string;
  nominalResult: string;
  returnPercent: string | null;
  daysInvested: number;
  currentValue: Readonly<{
    amount: string;
    referenceDate: string;
    updatedAt: string;
    version: number;
  }> | null;
  currentValueVersion: number;
}>;

@Controller('investments/:investmentId')
@ApiTags('investments')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class InvestmentPositionController {
  public constructor(
    @Inject(ReadInvestmentPositionUseCase)
    private readonly readPosition: ReadInvestmentPositionUseCase,
    @Inject(ReportInvestmentCurrentValueUseCase)
    private readonly reportValue: ReportInvestmentCurrentValueUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get('position')
  @ApiOperation({
    summary:
      'Read the quantity, cost, effective value, income and return of an owned investment',
  })
  @ApiParam({ format: 'uuid', name: 'investmentId', type: 'string' })
  @ApiOkResponse({ schema: positionSchema })
  @ApiNotFoundResponse({ description: 'Owned investment not found' })
  public async position(
    @Req() request: FastifyRequest,
    @Param('investmentId', new ZodValidationPipe(idSchema))
    investmentId: string,
  ): Promise<InvestmentPositionResponse> {
    try {
      return mapPosition(
        await this.readPosition.execute({
          actorId: this.actorId(request),
          investmentId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Put('current-value')
  @ApiOperation({
    summary:
      'Declare the current value of an investment on a reference date; no account moves',
  })
  @ApiParam({ format: 'uuid', name: 'investmentId', type: 'string' })
  @ApiHeader(idempotencyKeyHeader)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        amount: {
          description: 'Non-negative value in the investment currency.',
          pattern: '^\\d+(?:\\.\\d+)?$',
          type: 'string',
        },
        expectedVersion: {
          description: '0 when no value was reported yet',
          minimum: 0,
          type: 'integer',
        },
        referenceDate: {
          description:
            'Civil date the value refers to; not before the start date nor after today.',
          format: 'date',
          type: 'string',
        },
      },
      required: ['amount', 'expectedVersion', 'referenceDate'],
      type: 'object',
    },
  })
  @ApiOkResponse({ schema: positionSchema })
  @ApiBadRequestResponse({ description: 'Invalid value or idempotency key' })
  @ApiNotFoundResponse({ description: 'Owned investment not found' })
  @ApiConflictResponse({
    description:
      'Value changed by another request, or idempotency key reused with a different payload',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'Investment not active, date out of range or the value is unchanged',
  })
  public async report(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('investmentId', new ZodValidationPipe(idSchema))
    investmentId: string,
    @Body(new ZodValidationPipe(reportSchema)) body: ReportRequest,
  ): Promise<InvestmentPositionResponse> {
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    const actorId = this.actorId(request);
    try {
      await this.reportValue.execute({
        ...body,
        actorId,
        idempotencyKey: key,
        investmentId,
      });
      return mapPosition(
        await this.readPosition.execute({ actorId, investmentId }),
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

export function mapPosition(
  view: InvestmentPositionView,
): InvestmentPositionResponse {
  const { position } = view;
  const currency = view.investment.currency;
  const value = view.currentValue?.toSnapshot() ?? null;
  return {
    contributions: position.contributions.toDecimal(),
    cost: position.cost.toDecimal(),
    currencyCode: currency.code,
    currencyMinorUnitScale: currency.minorUnitScale,
    currentValue:
      value === null
        ? null
        : {
            amount: value.amount.amount,
            referenceDate: value.referenceDate,
            updatedAt: value.updatedAt.toISOString(),
            version: value.version,
          },
    currentValueVersion: value?.version ?? 0,
    daysInvested: position.daysInvested,
    effectiveValue: position.effectiveValue.toDecimal(),
    fees: position.fees.toDecimal(),
    incomePaidOut: position.incomePaidOut.toDecimal(),
    incomeReceived: position.incomeReceived.toDecimal(),
    incomeReinvested: position.incomeReinvested.toDecimal(),
    investmentId: view.investment.id,
    nominalResult: position.nominalResult.toDecimal(),
    quantity: position.quantity,
    redemptions: position.redemptions.toDecimal(),
    returnPercent: position.returnPercent,
    taxes: position.taxes.toDecimal(),
    valueSource: position.valueSource,
  };
}

function mapError(error: unknown): Error {
  const idempotencyError = mapIdempotencyError(error);
  if (idempotencyError !== undefined) return idempotencyError;
  if (error instanceof InvestmentNotFoundError) {
    return new NotFoundException('Investment not found.');
  }
  if (error instanceof InvestmentCurrentValueVersionConflictError) {
    return new ConflictException(error.message);
  }
  if (
    error instanceof InvestmentUnavailableForValueError ||
    error instanceof InvalidInvestmentCurrentValueError
  ) {
    return new UnprocessableEntityException(error.message);
  }
  if (
    error instanceof InvalidMoneyAmountError ||
    error instanceof InvalidCivilDateError
  ) {
    return new BadRequestException(error.message);
  }
  return error instanceof Error
    ? error
    : new Error('Unknown investment position error.');
}
