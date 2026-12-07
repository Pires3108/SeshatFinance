import {
  CardPurchaseCategoryUnavailableError,
  CardPurchaseCurrencyMismatchError,
  CreditCardNotFoundError,
  InvalidCardPurchaseFilterError,
  ListCardPurchasesUseCase,
  RegisterCardPurchaseUseCase,
  SummarizeCardPurchasesUseCase,
  type CardPurchaseFilters,
  type CardPurchaseTotal,
} from '@seshat/application';
import {
  InvalidCardPurchaseError,
  InvalidCurrencyError,
  InvalidMoneyAmountError,
  type CardPurchase,
} from '@seshat/domain';
import {
  applyDecorators,
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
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

const cardIdSchema = z.uuid();
const createSchema = z.object({
  amount: z
    .string()
    .max(1002)
    .regex(/^\d+(?:\.\d+)?$/u),
  categoryId: z.uuid().nullable().optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/u),
  currencyMinorUnitScale: z.number().int().min(0).max(18),
  description: z.string().trim().min(1).max(500),
  externalId: z.string().max(255).nullable().optional(),
  occurredAt: z.iso.datetime({ offset: true }),
});
const flag = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();
const listSchema = z.object({
  cycleClosesOn: z.iso.date().optional(),
  cycleFrom: z.iso.date().optional(),
  cycleTo: z.iso.date().optional(),
  installment: flag,
  invoiceStatus: z.enum(['open', 'closed']).optional(),
  settlementDeclared: flag,
});

type CreateRequest = z.infer<typeof createSchema>;
type ListRequest = z.infer<typeof listSchema>;
export type PurchaseTotalResponse = Readonly<{
  amount: string;
  count: number;
  currencyCode: string;
  currencyMinorUnitScale: number;
}>;
export type PurchaseResponse = Readonly<{
  amount: string;
  cardId: string;
  categoryId: string | null;
  createdAt: string;
  currencyCode: string;
  currencyMinorUnitScale: number;
  cycleClosesOn: string;
  description: string;
  externalId: string | null;
  id: string;
  occurredAt: string;
  postedAfterClose: boolean;
}>;

const decimal = {
  pattern: '^\\d+(?:\\.\\d+)?$',
  type: 'string',
} as const;
export const purchaseSchema: SchemaObject = {
  description:
    'A purchase already made outside Seshat Finance: one expense and the same card obligation. It never changes the paying account balance.',
  properties: {
    amount: decimal,
    cardId: { format: 'uuid', type: 'string' },
    categoryId: { format: 'uuid', nullable: true, type: 'string' },
    createdAt: { format: 'date-time', type: 'string' },
    currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
    currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
    cycleClosesOn: {
      description: 'Closing date of the single cycle the purchase belongs to.',
      format: 'date',
      type: 'string',
    },
    description: { type: 'string' },
    externalId: { nullable: true, type: 'string' },
    id: { format: 'uuid', type: 'string' },
    occurredAt: { format: 'date-time', type: 'string' },
    postedAfterClose: {
      description:
        'True when its own cycle was already closed and it joined the next open invoice.',
      type: 'boolean',
    },
  },
  required: [
    'amount',
    'cardId',
    'categoryId',
    'createdAt',
    'currencyCode',
    'currencyMinorUnitScale',
    'cycleClosesOn',
    'description',
    'externalId',
    'id',
    'occurredAt',
    'postedAfterClose',
  ],
  type: 'object',
};

@Controller('credit-cards/:cardId/purchases')
@ApiTags('credit-cards')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class CardPurchaseController {
  public constructor(
    @Inject(RegisterCardPurchaseUseCase)
    private readonly registerPurchase: RegisterCardPurchaseUseCase,
    @Inject(ListCardPurchasesUseCase)
    private readonly listPurchases: ListCardPurchasesUseCase,
    @Inject(SummarizeCardPurchasesUseCase)
    private readonly summarizePurchases: SummarizeCardPurchasesUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post()
  @ApiOperation({
    summary: 'Record a purchase already made with an owned credit card',
  })
  @ApiParam({ format: 'uuid', name: 'cardId', type: 'string' })
  @ApiHeader(idempotencyKeyHeader)
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        amount: decimal,
        categoryId: { format: 'uuid', nullable: true, type: 'string' },
        currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
        currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
        description: { maxLength: 500, minLength: 1, type: 'string' },
        externalId: { maxLength: 255, nullable: true, type: 'string' },
        occurredAt: { format: 'date-time', type: 'string' },
      },
      required: [
        'amount',
        'currencyCode',
        'currencyMinorUnitScale',
        'description',
        'occurredAt',
      ],
      type: 'object',
    },
  })
  @ApiCreatedResponse({ schema: purchaseSchema })
  @ApiBadRequestResponse({ description: 'Invalid request or idempotency key' })
  @ApiNotFoundResponse({ description: 'Owned card or category not found' })
  @ApiConflictResponse({
    description:
      'Idempotency key reused with a different payload or still in progress',
  })
  @ApiUnprocessableEntityResponse({
    description: 'Purchase currency differs from the card currency',
  })
  public async create(
    @Req() request: FastifyRequest,
    @Param('cardId', new ZodValidationPipe(cardIdSchema)) cardId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createSchema)) body: CreateRequest,
  ): Promise<PurchaseResponse> {
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      return mapPurchase(
        await this.registerPurchase.execute({
          ...body,
          actorId: this.actorId(request),
          cardId,
          idempotencyKey: key,
          occurredAt: new Date(body.occurredAt),
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get()
  @ApiOperation({
    description:
      'Filters combine with AND (ADR-049). The cycle filters (cycleClosesOn, cycleFrom/cycleTo, invoiceStatus, settlementDeclared) apply to the cycles where the purchase is charged: its own cycle without an installment plan, otherwise the cycles of its installments not removed by a prepayment or renegotiation, and of a prepayment (ADR-042). A purchase matches when one such cycle meets all of them. At most 500 purchases, by date then id; use the totals endpoint for the whole selection.',
    summary: 'List purchases of an owned credit card',
  })
  @ApiParam({ format: 'uuid', name: 'cardId', type: 'string' })
  @PurchaseFilterQueries()
  @ApiOkResponse({ schema: { items: purchaseSchema, type: 'array' } })
  @ApiBadRequestResponse({ description: 'Invalid filter' })
  @ApiNotFoundResponse({ description: 'Owned card not found' })
  public async list(
    @Req() request: FastifyRequest,
    @Param('cardId', new ZodValidationPipe(cardIdSchema)) cardId: string,
    @Query(new ZodValidationPipe(listSchema)) query: ListRequest,
  ): Promise<readonly PurchaseResponse[]> {
    try {
      const purchases = await this.listPurchases.execute({
        actorId: this.actorId(request),
        cardId,
        ...filtersOf(query),
      });
      return purchases.map(mapPurchase);
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get('totals')
  @ApiOperation({
    description:
      'Per currency, over every purchase that matches the same filters as the list; count is the number of purchases. Without a cycle filter, amount is the sum of the purchase amounts. With a cycle filter, amount is the sum of the charges of those purchases in the matching cycles (installments and prepayments), so the total of one cycle agrees with the invoice composition (ADR-042, ADR-049). Separate from the journal totals: a purchase is a card obligation, not an account entry.',
    summary: 'Totals of the purchases of an owned credit card',
  })
  @ApiParam({ format: 'uuid', name: 'cardId', type: 'string' })
  @PurchaseFilterQueries()
  @ApiOkResponse({
    schema: {
      items: {
        properties: {
          amount: decimal,
          count: { minimum: 0, type: 'integer' },
          currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
          currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
        },
        required: ['amount', 'count', 'currencyCode', 'currencyMinorUnitScale'],
        type: 'object',
      },
      type: 'array',
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid filter' })
  @ApiNotFoundResponse({ description: 'Owned card not found' })
  public async totals(
    @Req() request: FastifyRequest,
    @Param('cardId', new ZodValidationPipe(cardIdSchema)) cardId: string,
    @Query(new ZodValidationPipe(listSchema)) query: ListRequest,
  ): Promise<readonly PurchaseTotalResponse[]> {
    try {
      const totals = await this.summarizePurchases.execute({
        actorId: this.actorId(request),
        cardId,
        ...filtersOf(query),
      });
      return totals.map(mapTotal);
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

function PurchaseFilterQueries(): MethodDecorator {
  return applyDecorators(
    ApiQuery({
      description:
        'Only purchases charged in the cycle closing on this date (the purchase cycle, or the cycle of an installment)',
      format: 'date',
      name: 'cycleClosesOn',
      required: false,
      type: 'string',
    }),
    ApiQuery({
      description: 'Charged in cycles closing on or after this date',
      format: 'date',
      name: 'cycleFrom',
      required: false,
      type: 'string',
    }),
    ApiQuery({
      description: 'Charged in cycles closing before this date (exclusive)',
      format: 'date',
      name: 'cycleTo',
      required: false,
      type: 'string',
    }),
    ApiQuery({
      description: 'true: purchases with an installment plan; false: without',
      enum: ['true', 'false'],
      name: 'installment',
      required: false,
    }),
    ApiQuery({
      description:
        'State of the invoice of a cycle where the purchase is charged; a cycle without invoice is open',
      enum: ['open', 'closed'],
      name: 'invoiceStatus',
      required: false,
    }),
    ApiQuery({
      description:
        'true: a settlement (linked account entry) was declared for the invoice of a cycle where the purchase is charged; false: for a cycle without one',
      enum: ['true', 'false'],
      name: 'settlementDeclared',
      required: false,
    }),
  );
}

function filtersOf(query: ListRequest): CardPurchaseFilters {
  return {
    ...(query.cycleClosesOn === undefined
      ? {}
      : { cycleClosesOn: query.cycleClosesOn }),
    ...(query.cycleFrom === undefined ? {} : { cycleFrom: query.cycleFrom }),
    ...(query.cycleTo === undefined ? {} : { cycleTo: query.cycleTo }),
    ...(query.installment === undefined
      ? {}
      : { installment: query.installment }),
    ...(query.invoiceStatus === undefined
      ? {}
      : { invoiceStatus: query.invoiceStatus }),
    ...(query.settlementDeclared === undefined
      ? {}
      : { settlementDeclared: query.settlementDeclared }),
  };
}

function mapTotal(total: CardPurchaseTotal): PurchaseTotalResponse {
  return {
    amount: total.amount.toDecimal(),
    count: total.count,
    currencyCode: total.amount.currency.code,
    currencyMinorUnitScale: total.amount.currency.minorUnitScale,
  };
}

export function mapPurchase(purchase: CardPurchase): PurchaseResponse {
  const value = purchase.toSnapshot();
  return {
    amount: value.amount.amount,
    cardId: value.cardId,
    categoryId: value.categoryId,
    createdAt: value.createdAt.toISOString(),
    currencyCode: value.amount.currency.code,
    currencyMinorUnitScale: value.amount.currency.minorUnitScale,
    cycleClosesOn: value.cycleClosesOn,
    description: value.description,
    externalId: value.externalId,
    id: value.id,
    occurredAt: value.occurredAt.toISOString(),
    postedAfterClose: value.postedAfterClose,
  };
}

function mapError(error: unknown): Error {
  const idempotencyError = mapIdempotencyError(error);
  if (idempotencyError !== undefined) return idempotencyError;
  if (
    error instanceof CreditCardNotFoundError ||
    error instanceof CardPurchaseCategoryUnavailableError
  ) {
    return new NotFoundException('Credit card or category not found.');
  }
  if (error instanceof CardPurchaseCurrencyMismatchError) {
    return new UnprocessableEntityException(
      'Purchase currency must match the card currency.',
    );
  }
  if (
    error instanceof InvalidCardPurchaseError ||
    error instanceof InvalidCardPurchaseFilterError ||
    error instanceof InvalidCurrencyError ||
    error instanceof InvalidMoneyAmountError
  ) {
    return new BadRequestException('Invalid card purchase.');
  }
  return error instanceof Error ? error : new Error('Unknown purchase error.');
}
