import {
  InvalidTransactionJournalCursorError,
  InvalidTransactionJournalQueryError,
  journalDirections,
  journalSortKeys,
  ListTransactionJournalUseCase,
  MAX_JOURNAL_FILTER_IDS,
  MAX_JOURNAL_PAGE_SIZE,
  type JournalDirection,
  type JournalSort,
  type JournalTotal,
} from '@seshat/application';
import {
  BadRequestException,
  Controller,
  Get,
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
import {
  mapTransaction,
  transactionResponseSchema,
  type TransactionResponse,
} from './transaction.controller.js';

/** A repeated query key arrives as an array; a single one as a string. */
const idList = z.preprocess(
  (value) =>
    value === undefined || Array.isArray(value) ? value : [value as unknown],
  z.array(z.uuid()).min(1).max(MAX_JOURNAL_FILTER_IDS).optional(),
);
const flag = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();
const querySchema = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
  accountId: idList,
  kind: z.enum(['income', 'expense']).optional(),
  categoryId: idList,
  counterpartyId: idList,
  costCenterId: idList,
  tagId: idList,
  debt: flag,
  installment: flag,
  subscription: flag,
  lifecycle: z.enum(['active', 'archived', 'trashed']).optional(),
  sort: z.enum(journalSortKeys).optional(),
  direction: z.enum(journalDirections).optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/u)
    .transform(Number)
    .optional(),
  cursor: z.string().min(1).max(1100).optional(),
});
type JournalQuery = z.infer<typeof querySchema>;

export type JournalItemResponse = TransactionResponse &
  Readonly<{
    timeZone: string;
    civilDate: string;
    subscription: boolean;
    cardSettlement: boolean;
    accountTrashed: boolean;
  }>;
export type JournalTotalResponse = Readonly<{
  currencyCode: string;
  currencyMinorUnitScale: number;
  inflow: string;
  outflow: string;
  net: string;
  count: number;
}>;
export type JournalResponse = Readonly<{
  from: string;
  to: string;
  sort: JournalSort;
  direction: JournalDirection;
  limit: number;
  items: readonly JournalItemResponse[];
  nextCursor: string | null;
  totals: readonly JournalTotalResponse[];
}>;

const signedDecimal: SchemaObject = {
  pattern: '^-?\\d+(?:\\.\\d+)?$',
  type: 'string',
};
const itemSchema: SchemaObject = {
  ...transactionResponseSchema,
  properties: {
    ...transactionResponseSchema.properties,
    accountTrashed: {
      description:
        'The account is in the trash, so the entry is listed only with lifecycle=trashed.',
      type: 'boolean',
    },
    cardSettlement: {
      description: 'Account effect of a declared card invoice settlement.',
      type: 'boolean',
    },
    civilDate: {
      description: 'Civil date of the entry in its own time zone (ADR-034).',
      format: 'date',
      type: 'string',
    },
    subscription: {
      description:
        'Realization of a recurrence marked as a subscription (RF-071).',
      type: 'boolean',
    },
    timeZone: { type: 'string' },
  },
  required: [
    ...(transactionResponseSchema.required ?? []),
    'accountTrashed',
    'cardSettlement',
    'civilDate',
    'subscription',
    'timeZone',
  ],
};
const totalProperties: Record<string, SchemaObject> = {
  count: { minimum: 0, type: 'integer' },
  currencyCode: { pattern: '^[A-Z]{3}$', type: 'string' },
  currencyMinorUnitScale: { maximum: 18, minimum: 0, type: 'integer' },
  inflow: { ...signedDecimal, description: 'Sum of incomes.' },
  net: { ...signedDecimal, description: 'inflow - outflow; may be negative.' },
  outflow: { ...signedDecimal, description: 'Sum of expenses.' },
};
const responseSchema: SchemaObject = {
  properties: {
    direction: { enum: [...journalDirections], type: 'string' },
    from: { format: 'date', type: 'string' },
    items: { items: itemSchema, type: 'array' },
    limit: { maximum: MAX_JOURNAL_PAGE_SIZE, minimum: 1, type: 'integer' },
    nextCursor: {
      description: 'Opaque; null on the last page. Send it back as cursor.',
      nullable: true,
      type: 'string',
    },
    sort: { enum: [...journalSortKeys], type: 'string' },
    to: { format: 'date', type: 'string' },
    totals: {
      description:
        'Per currency, over the whole filtered set (not the page); unchanged while paging. Currencies are never summed together.',
      items: {
        properties: totalProperties,
        required: Object.keys(totalProperties),
        type: 'object',
      },
      type: 'array',
    },
  },
  required: [
    'direction',
    'from',
    'items',
    'limit',
    'nextCursor',
    'sort',
    'to',
    'totals',
  ],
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

function flagQuery(
  name: string,
  description: string,
): Parameters<typeof ApiQuery>[0] {
  return { description, enum: ['true', 'false'], name, required: false };
}

@Controller('transactions/journal')
@ApiTags('transactions')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class TransactionJournalController {
  public constructor(
    @Inject(ListTransactionJournalUseCase)
    private readonly journal: ListTransactionJournalUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get()
  @ApiOperation({
    description:
      'Filters combine with AND; ids of one filter combine with OR. The period [from, to) is read in the time zone stored on each transaction (ADR-034). Ids that are not the holder’s match nothing: the page and the totals are empty, as for an id that does not exist (ADR-049).',
    summary:
      'Owned journal with combinable filters, date or amount ordering, keyset pages and per-currency totals',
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
  @ApiQuery(idListQuery('accountId', 'Owned accounts.'))
  @ApiQuery({ enum: ['income', 'expense'], name: 'kind', required: false })
  @ApiQuery(
    idListQuery(
      'categoryId',
      'Owned categories; a category also matches its subcategories.',
    ),
  )
  @ApiQuery(idListQuery('counterpartyId', 'Owned counterparties (entidades).'))
  @ApiQuery(idListQuery('costCenterId', 'Owned cost centers.'))
  @ApiQuery(idListQuery('tagId', 'Owned tags.'))
  @ApiQuery(
    flagQuery(
      'debt',
      'true: account effects of declared card invoice settlements; false: every other entry.',
    ),
  )
  @ApiQuery(
    flagQuery(
      'installment',
      'true: settlements of an invoice cycle with an installment charge; false: every other entry.',
    ),
  )
  @ApiQuery(
    flagQuery(
      'subscription',
      'true: realizations of a recurrence marked as a subscription.',
    ),
  )
  @ApiQuery({
    description:
      'Without it: active and archived. The trash only with lifecycle=trashed.',
    enum: ['active', 'archived', 'trashed'],
    name: 'lifecycle',
    required: false,
  })
  @ApiQuery({
    description:
      'date (default) or amount. Amount groups by currency code ascending, then orders the signed amount (income +, expense -) in the direction; ties by id.',
    enum: [...journalSortKeys],
    name: 'sort',
    required: false,
  })
  @ApiQuery({
    description: 'asc (default) or desc.',
    enum: [...journalDirections],
    name: 'direction',
    required: false,
  })
  @ApiQuery({
    description: 'Page size from 1 to 200; default 50.',
    name: 'limit',
    required: false,
    schema: { maximum: MAX_JOURNAL_PAGE_SIZE, minimum: 1, type: 'integer' },
  })
  @ApiQuery({
    description: 'nextCursor of the previous page, with the same sort.',
    name: 'cursor',
    required: false,
    type: 'string',
  })
  @ApiOkResponse({ schema: responseSchema })
  @ApiBadRequestResponse({ description: 'Invalid filter, period or cursor' })
  public async list(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(querySchema)) query: JournalQuery,
  ): Promise<JournalResponse> {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    try {
      const page = await this.journal.execute({
        accountIds: query.accountId,
        actorId: actor.id,
        categoryIds: query.categoryId,
        costCenterIds: query.costCenterId,
        counterpartyIds: query.counterpartyId,
        cursor: query.cursor,
        debt: query.debt,
        direction: query.direction,
        from: query.from,
        installment: query.installment,
        kind: query.kind,
        lifecycle: query.lifecycle,
        limit: query.limit,
        sort: query.sort,
        subscription: query.subscription,
        tagIds: query.tagId,
        to: query.to,
      });
      return {
        direction: page.direction,
        from: page.from,
        items: page.entries.map((entry) => ({
          ...mapTransaction(entry.transaction),
          accountTrashed: entry.accountTrashed,
          cardSettlement: entry.cardSettlement,
          civilDate: entry.civilDate,
          subscription: entry.subscription,
          timeZone: entry.timeZone,
        })),
        limit: page.limit,
        nextCursor: page.nextCursor,
        sort: page.sort,
        to: page.to,
        totals: page.totals.map(mapTotal),
      };
    } catch (error) {
      if (error instanceof InvalidTransactionJournalCursorError)
        throw new BadRequestException('Invalid cursor.');
      if (error instanceof InvalidTransactionJournalQueryError)
        throw new BadRequestException('Invalid journal query.');
      throw error;
    }
  }
}

function mapTotal(total: JournalTotal): JournalTotalResponse {
  return {
    count: total.count,
    currencyCode: total.inflow.currency.code,
    currencyMinorUnitScale: total.inflow.currency.minorUnitScale,
    inflow: total.inflow.toDecimal(),
    net: total.net.toDecimal(),
    outflow: total.outflow.toDecimal(),
  };
}
