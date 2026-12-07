import {
  ChangeOwnedTransactionLifecycleUseCase,
  CreateTransactionUseCase,
  GetOwnedTransactionUseCase,
  InvalidTransactionInstantRangeError,
  ListOwnedAccountTransactionsUseCase,
  ListOwnedTransactionsBetweenUseCase,
  LinkedRefundConflictError,
  OwnedTransactionNotFoundError,
  TransactionAccountUnavailableError,
  TransactionRequiresTransferMutationError,
  TransactionRequiresCardSettlementMutationError,
  TransactionRequiresInvestmentEventMutationError,
  TransactionRequiresForecastOccurrenceMutationError,
  TransactionVersionConflictError,
  TransactionIdempotencyConflictError,
  UpdateOwnedTransactionUseCase,
} from '@seshat/application';
import {
  InvalidCurrencyError,
  InvalidMoneyAmountError,
  InvalidTransactionError,
  TransactionLifecycleError,
  type Transaction,
  type TransactionSnapshot,
} from '@seshat/domain';
import type { TransactionRevision } from '@seshat/application';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBadRequestResponse,
  ApiBody,
  ApiCreatedResponse,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import { withoutTrashUnlessRequested } from '../platform/lifecycle-filter.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';
import {
  supportedCurrencyCodeSchema,
  supportedCurrencyMinorUnitScaleSchema,
} from '../platform/supported-currency-schema.js';

const idSchema = z.uuid();
const createSchema = z.object({
  categoryId: idSchema.nullable().optional(),
  subcategoryId: idSchema.nullable().optional(),
  costCenterId: idSchema.nullable().optional(),
  tagIds: z.array(idSchema).max(100).optional(),
  amount: z
    .string()
    .max(1002)
    .regex(/^\d+(?:\.\d+)?$/u),
  currencyCode: supportedCurrencyCodeSchema,
  currencyMinorUnitScale: supportedCurrencyMinorUnitScaleSchema,
  description: z.string().trim().min(1).nullable(),
  counterpartyId: idSchema.nullable().optional(),
  counterpartyName: z.string().trim().min(1).max(200).nullable().optional(),
  kind: z.enum(['income', 'expense']),
  observations: z.string().trim().min(1).nullable(),
  occurredAt: z.iso.datetime({ offset: true }),
});
const updateSchema = createSchema
  .omit({
    currencyCode: true,
    currencyMinorUnitScale: true,
  })
  .extend({ expectedVersion: z.number().int().positive().optional() });
const lifecycleSchema = z.object({
  action: z.enum([
    'archive',
    'unarchive',
    'move-to-trash',
    'restore-from-trash',
  ]),
});
const lifecycleFilterSchema = z.enum(['active', 'archived', 'trashed']);
const instantRangeSchema = z.object({
  accountId: idSchema.optional(),
  costCenterId: idSchema.optional(),
  tagId: idSchema.optional(),
  from: z.iso.datetime({ offset: true }),
  kind: z.enum(['income', 'expense']).optional(),
  lifecycle: lifecycleFilterSchema.optional(),
  occurredAtOrder: z.enum(['asc', 'desc']).optional(),
  to: z.iso.datetime({ offset: true }),
});
type CreateRequest = z.infer<typeof createSchema>;
type UpdateRequest = z.infer<typeof updateSchema>;
type LifecycleRequest = z.infer<typeof lifecycleSchema>;
type InstantRangeRequest = z.infer<typeof instantRangeSchema>;
export type TransactionResponse = Readonly<{
  accountId: string;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  tagIds: readonly string[];
  amount: string;
  archivedAt: string | null;
  createdAt: string;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  id: string;
  kind: TransactionSnapshot['kind'];
  lifecycle: TransactionSnapshot['lifecycle'];
  observations: string | null;
  occurredAt: string;
  trashedAt: string | null;
  updatedAt: string;
  version: number;
}>;
type Response = TransactionResponse;

const responseSchema: SchemaObject = {
  properties: {
    accountId: { format: 'uuid', type: 'string' },
    categoryId: { format: 'uuid', nullable: true, type: 'string' },
    subcategoryId: { format: 'uuid', nullable: true, type: 'string' },
    costCenterId: { format: 'uuid', nullable: true, type: 'string' },
    tagIds: { type: 'array', items: { format: 'uuid', type: 'string' } },
    amount: { pattern: '^\\d+(?:\\.\\d+)?$', type: 'string' },
    archivedAt: { format: 'date-time', nullable: true, type: 'string' },
    createdAt: { format: 'date-time', type: 'string' },
    currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
    currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
    description: { nullable: true, type: 'string' },
    counterpartyId: { format: 'uuid', nullable: true, type: 'string' },
    counterpartyName: { nullable: true, type: 'string' },
    id: { format: 'uuid', type: 'string' },
    kind: { enum: ['income', 'expense'], type: 'string' },
    lifecycle: { enum: ['active', 'archived', 'trashed'], type: 'string' },
    observations: { nullable: true, type: 'string' },
    occurredAt: { format: 'date-time', type: 'string' },
    trashedAt: { format: 'date-time', nullable: true, type: 'string' },
    updatedAt: { format: 'date-time', type: 'string' },
    version: { minimum: 1, type: 'integer' },
  },
  required: [
    'accountId',
    'categoryId',
    'subcategoryId',
    'costCenterId',
    'tagIds',
    'amount',
    'archivedAt',
    'createdAt',
    'counterpartyId',
    'counterpartyName',
    'currencyCode',
    'currencyMinorUnitScale',
    'description',
    'id',
    'kind',
    'lifecycle',
    'observations',
    'occurredAt',
    'trashedAt',
    'updatedAt',
    'version',
  ],
  type: 'object',
};
export const transactionResponseSchema: SchemaObject = responseSchema;

@Controller()
@ApiTags('transactions')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class TransactionController {
  public constructor(
    @Inject(CreateTransactionUseCase)
    private readonly createTransaction: CreateTransactionUseCase,
    @Inject(GetOwnedTransactionUseCase)
    private readonly getTransaction: GetOwnedTransactionUseCase,
    @Inject(ListOwnedAccountTransactionsUseCase)
    private readonly listTransactions: ListOwnedAccountTransactionsUseCase,
    @Inject(ListOwnedTransactionsBetweenUseCase)
    private readonly listTransactionsBetween: ListOwnedTransactionsBetweenUseCase,
    @Inject(UpdateOwnedTransactionUseCase)
    private readonly updateTransaction: UpdateOwnedTransactionUseCase,
    @Inject(ChangeOwnedTransactionLifecycleUseCase)
    private readonly changeLifecycle: ChangeOwnedTransactionLifecycleUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post('accounts/:accountId/transactions')
  @ApiOperation({
    summary: 'Record an income or expense declared by the authenticated user',
  })
  @ApiParam({ format: 'uuid', name: 'accountId', type: 'string' })
  @ApiBody({ schema: createBodySchema() })
  @ApiCreatedResponse({ schema: responseSchema })
  @ApiBadRequestResponse({
    description: 'Request validation failed before recording a transaction',
    schema: {
      additionalProperties: false,
      properties: {
        error: {
          additionalProperties: false,
          properties: {
            code: { enum: ['INVALID_REQUEST'], type: 'string' },
            correlationId: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['code', 'correlationId', 'message'],
          type: 'object',
        },
      },
      required: ['error'],
      type: 'object',
    },
  })
  public async create(
    @Req() request: FastifyRequest,
    @Param('accountId', new ZodValidationPipe(idSchema)) accountId: string,
    @Body(new ZodValidationPipe(createSchema)) body: CreateRequest,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<Response> {
    try {
      if (body.counterpartyId != null && body.counterpartyName != null)
        throw new BadRequestException(
          'Informe entidade ou texto livre, não ambos.',
        );
      const {
        counterpartyId,
        counterpartyName,
        categoryId,
        subcategoryId,
        costCenterId,
        tagIds,
        ...details
      } = body;
      if (
        idempotencyKey !== undefined &&
        (idempotencyKey.length < 1 || idempotencyKey.length > 128)
      )
        throw new BadRequestException('Invalid idempotency key.');
      return mapTransaction(
        await this.createTransaction.execute({
          accountId,
          actorId: this.actorId(request),
          ...details,
          ...(categoryId === undefined ? {} : { categoryId }),
          ...(subcategoryId === undefined ? {} : { subcategoryId }),
          ...(costCenterId === undefined ? {} : { costCenterId }),
          ...(tagIds === undefined ? {} : { tagIds }),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          ...(counterpartyId === undefined ? {} : { counterpartyId }),
          ...(counterpartyName === undefined ? {} : { counterpartyName }),
          occurredAt: new Date(body.occurredAt),
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get('accounts/:accountId/transactions')
  @ApiOperation({ summary: 'List transactions for an owned account' })
  @ApiParam({ format: 'uuid', name: 'accountId', type: 'string' })
  @ApiQuery({
    enum: ['active', 'archived', 'trashed'],
    name: 'lifecycle',
    required: false,
  })
  @ApiOkResponse({ schema: { items: responseSchema, type: 'array' } })
  public async list(
    @Req() request: FastifyRequest,
    @Param('accountId', new ZodValidationPipe(idSchema)) accountId: string,
    @Query('lifecycle', new ZodValidationPipe(lifecycleFilterSchema.optional()))
    lifecycle?: z.infer<typeof lifecycleFilterSchema>,
  ): Promise<readonly Response[]> {
    try {
      return withoutTrashUnlessRequested(
        await this.listTransactions.execute(
          accountId,
          this.actorId(request),
          lifecycle,
        ),
        lifecycle,
      ).map(mapTransaction);
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get('transactions')
  @ApiOperation({
    summary: 'List owned transactions in an explicit instant range',
  })
  @ApiQuery({
    format: 'date-time',
    name: 'from',
    required: true,
    type: 'string',
  })
  @ApiQuery({ format: 'date-time', name: 'to', required: true, type: 'string' })
  @ApiQuery({ format: 'uuid', name: 'accountId', required: false })
  @ApiQuery({ format: 'uuid', name: 'costCenterId', required: false })
  @ApiQuery({ format: 'uuid', name: 'tagId', required: false })
  @ApiQuery({ enum: ['income', 'expense'], name: 'kind', required: false })
  @ApiQuery({
    enum: ['active', 'archived', 'trashed'],
    name: 'lifecycle',
    required: false,
  })
  @ApiQuery({ enum: ['asc', 'desc'], name: 'occurredAtOrder', required: false })
  @ApiOkResponse({ schema: { items: responseSchema, type: 'array' } })
  public async listBetween(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(instantRangeSchema))
    query: InstantRangeRequest,
  ): Promise<readonly Response[]> {
    try {
      return withoutTrashUnlessRequested(
        await this.listTransactionsBetween.execute(
          this.actorId(request),
          new Date(query.from),
          new Date(query.to),
          query.lifecycle,
          {
            ...(query.accountId === undefined
              ? {}
              : { accountId: query.accountId }),
            ...(query.costCenterId === undefined
              ? {}
              : { costCenterId: query.costCenterId }),
            ...(query.kind === undefined ? {} : { kind: query.kind }),
            ...(query.tagId === undefined ? {} : { tagId: query.tagId }),
            ...(query.occurredAtOrder === undefined
              ? {}
              : { occurredAtOrder: query.occurredAtOrder }),
          },
        ),
        query.lifecycle,
      ).map(mapTransaction);
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get('transactions/:transactionId')
  @ApiOperation({
    summary: 'Get a transaction owned by the authenticated user',
  })
  @ApiParam({ format: 'uuid', name: 'transactionId', type: 'string' })
  @ApiOkResponse({ schema: responseSchema })
  @ApiNotFoundResponse({ description: 'Owned transaction was not found' })
  public async get(
    @Req() request: FastifyRequest,
    @Param('transactionId', new ZodValidationPipe(idSchema))
    transactionId: string,
  ): Promise<Response> {
    const transaction = await this.getTransaction.execute(
      transactionId,
      this.actorId(request),
    );
    if (transaction === null)
      throw new NotFoundException('Transaction not found.');
    return mapTransaction(transaction);
  }

  @Get('transactions/:transactionId/revisions')
  @ApiOperation({
    summary: 'List private edit history for an owned transaction',
  })
  @ApiParam({ format: 'uuid', name: 'transactionId', type: 'string' })
  public async revisions(
    @Req() request: FastifyRequest,
    @Param('transactionId', new ZodValidationPipe(idSchema))
    transactionId: string,
  ): Promise<readonly TransactionRevision[]> {
    try {
      return await this.getTransaction.revisions(
        transactionId,
        this.actorId(request),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Patch('transactions/:transactionId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update an owned transaction' })
  @ApiParam({ format: 'uuid', name: 'transactionId', type: 'string' })
  @ApiBody({ schema: updateBodySchema() })
  @ApiOkResponse({ schema: responseSchema })
  @ApiNotFoundResponse({ description: 'Owned transaction was not found' })
  @ApiConflictResponse({
    description: 'Transaction changed concurrently or belongs to a transfer',
  })
  public async update(
    @Req() request: FastifyRequest,
    @Param('transactionId', new ZodValidationPipe(idSchema))
    transactionId: string,
    @Body(new ZodValidationPipe(updateSchema)) body: UpdateRequest,
  ): Promise<Response> {
    try {
      if (body.counterpartyId != null && body.counterpartyName != null)
        throw new BadRequestException(
          'Informe entidade ou texto livre, não ambos.',
        );
      const {
        counterpartyId,
        counterpartyName,
        categoryId,
        subcategoryId,
        costCenterId,
        tagIds,
        expectedVersion,
        ...details
      } = body;
      return mapTransaction(
        await this.updateTransaction.execute({
          actorId: this.actorId(request),
          ...details,
          ...(categoryId === undefined ? {} : { categoryId }),
          ...(subcategoryId === undefined ? {} : { subcategoryId }),
          ...(costCenterId === undefined ? {} : { costCenterId }),
          ...(tagIds === undefined ? {} : { tagIds }),
          ...(expectedVersion === undefined ? {} : { expectedVersion }),
          ...(counterpartyId === undefined ? {} : { counterpartyId }),
          ...(counterpartyName === undefined ? {} : { counterpartyName }),
          occurredAt: new Date(body.occurredAt),
          transactionId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Patch('transactions/:transactionId/lifecycle')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Change an owned transaction lifecycle' })
  @ApiParam({ format: 'uuid', name: 'transactionId', type: 'string' })
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: {
        action: {
          enum: ['archive', 'unarchive', 'move-to-trash', 'restore-from-trash'],
          type: 'string',
        },
      },
      required: ['action'],
      type: 'object',
    },
  })
  @ApiOkResponse({ schema: responseSchema })
  @ApiNotFoundResponse({ description: 'Owned transaction was not found' })
  @ApiConflictResponse({
    description: 'Transaction changed concurrently or belongs to a transfer',
  })
  public async lifecycle(
    @Req() request: FastifyRequest,
    @Param('transactionId', new ZodValidationPipe(idSchema))
    transactionId: string,
    @Body(new ZodValidationPipe(lifecycleSchema)) body: LifecycleRequest,
  ): Promise<Response> {
    try {
      return mapTransaction(
        await this.changeLifecycle.execute({
          action: body.action,
          actorId: this.actorId(request),
          transactionId,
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

export function mapTransaction(transaction: Transaction): Response {
  const value = transaction.toSnapshot();
  return {
    accountId: value.accountId,
    categoryId: value.categoryId ?? null,
    subcategoryId: value.subcategoryId ?? null,
    costCenterId: value.costCenterId ?? null,
    tagIds: value.tagIds ?? [],
    amount: value.amount.amount,
    archivedAt: value.archivedAt?.toISOString() ?? null,
    createdAt: value.createdAt.toISOString(),
    currencyCode: value.amount.currency.code,
    currencyMinorUnitScale: value.amount.currency.minorUnitScale,
    description: value.description,
    counterpartyId: value.counterpartyId ?? null,
    counterpartyName: value.counterpartyName ?? null,
    id: value.id,
    kind: value.kind,
    lifecycle: value.lifecycle,
    observations: value.observations,
    occurredAt: value.occurredAt.toISOString(),
    trashedAt: value.trashedAt?.toISOString() ?? null,
    updatedAt: value.updatedAt.toISOString(),
    version: value.version,
  };
}

function mapError(error: unknown): Error {
  if (error instanceof OwnedTransactionNotFoundError)
    return new NotFoundException('Transaction not found.');
  if (error instanceof TransactionAccountUnavailableError)
    return new NotFoundException('Account not found.');
  if (error instanceof TransactionVersionConflictError)
    return new ConflictException('Transaction was modified concurrently.');
  if (error instanceof TransactionIdempotencyConflictError)
    return new ConflictException(
      'Idempotency key was used for a different transaction.',
    );
  if (error instanceof TransactionRequiresCardSettlementMutationError)
    return new ConflictException(
      'Card settlement entries cannot be changed on their own.',
    );
  if (error instanceof TransactionRequiresInvestmentEventMutationError)
    return new ConflictException(
      'Investment event entries must be changed through the investment event.',
    );
  if (error instanceof TransactionRequiresForecastOccurrenceMutationError)
    return new ConflictException(
      'Recorded realizations change only through the forecast occurrence.',
    );
  if (error instanceof TransactionRequiresTransferMutationError)
    return new ConflictException(
      'Transfer entries must be changed through the transfer endpoint.',
    );
  if (error instanceof LinkedRefundConflictError)
    return new ConflictException(
      'O vínculo de reembolso impede essa alteração.',
    );
  if (
    error instanceof InvalidCurrencyError ||
    error instanceof InvalidMoneyAmountError ||
    error instanceof InvalidTransactionInstantRangeError ||
    error instanceof InvalidTransactionError ||
    error instanceof TransactionLifecycleError
  )
    return new BadRequestException('Invalid transaction operation.');
  return error instanceof Error
    ? error
    : new Error('Unknown transaction error.');
}

function updateBodySchema(): SchemaObject {
  const schema = createBodySchema();
  const properties: Record<string, SchemaObject> = {
    ...schema.properties,
    expectedVersion: { minimum: 1, type: 'integer' },
  };
  delete properties.currencyCode;
  delete properties.currencyMinorUnitScale;
  return {
    ...schema,
    properties,
    required: ['amount', 'description', 'kind', 'observations', 'occurredAt'],
  };
}

function createBodySchema(): SchemaObject {
  return {
    additionalProperties: false,
    properties: {
      categoryId: { format: 'uuid', nullable: true, type: 'string' },
      subcategoryId: { format: 'uuid', nullable: true, type: 'string' },
      costCenterId: { format: 'uuid', nullable: true, type: 'string' },
      tagIds: { type: 'array', items: { format: 'uuid', type: 'string' } },
      amount: {
        maxLength: 1002,
        pattern: '^\\d+(?:\\.\\d+)?$',
        type: 'string',
      },
      currencyCode: { enum: ['BRL', 'USD', 'EUR'], type: 'string' },
      currencyMinorUnitScale: { maximum: 2, minimum: 2, type: 'integer' },
      description: { nullable: true, type: 'string' },
      counterpartyId: { format: 'uuid', nullable: true, type: 'string' },
      counterpartyName: { maxLength: 200, nullable: true, type: 'string' },
      kind: { enum: ['income', 'expense'], type: 'string' },
      observations: { nullable: true, type: 'string' },
      occurredAt: { format: 'date-time', type: 'string' },
    },
    required: [
      'amount',
      'currencyCode',
      'currencyMinorUnitScale',
      'description',
      'kind',
      'observations',
      'occurredAt',
    ],
    type: 'object',
  };
}
