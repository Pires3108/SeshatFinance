import {
  InvalidSearchCursorError,
  InvalidSearchTermError,
  MAX_SEARCH_CURSOR_LENGTH,
  SEARCH_RATE_LIMIT,
  SEARCH_TERM_MAX_LENGTH,
  SEARCH_TERM_MIN_LENGTH,
  SearchOwnedRecordsUseCase,
  SearchRateLimitedError,
  searchMatchKinds,
  searchRecordLifecycles,
  searchRecordTypes,
  type OwnedRecordSearchPage,
  type OwnedRecordSummary,
  type SearchMatchKind,
  type SearchRecordLifecycle,
  type SearchRecordType,
} from '@seshat/application';
import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

/**
 * The raw term is bounded before normalization; the use case trims,
 * normalizes and checks 2 to 100 characters.
 */
const RAW_TERM_MAX_LENGTH = 400;
const searchBodySchema = z.strictObject({
  term: z.string().max(RAW_TERM_MAX_LENGTH),
  includeTrash: z.boolean().optional(),
  cursor: z
    .string()
    .min(1)
    .max(MAX_SEARCH_CURSOR_LENGTH)
    .regex(/^[0-9a-f.-]+$/u)
    .optional(),
});
type SearchBody = z.infer<typeof searchBodySchema>;

export type SearchResultResponse = Readonly<{
  type: SearchRecordType;
  id: string;
  title: string;
  subtitle: string | null;
  lifecycle: SearchRecordLifecycle;
  matchKind: SearchMatchKind;
  route: string;
}>;

export type SearchPageResponse = Readonly<{
  items: readonly SearchResultResponse[];
  nextCursor: string | null;
}>;

const bodyProperties: Record<string, SchemaObject> = {
  cursor: {
    description: 'nextCursor of the previous page; absent for the first page.',
    maxLength: MAX_SEARCH_CURSOR_LENGTH,
    type: 'string',
  },
  includeTrash: {
    description:
      'Also search the trash. Default false: the trash is searched only when selected. Archived and inactive records are always included and labeled.',
    type: 'boolean',
  },
  term: {
    description: `Literal text (%, _ and \\ have no wildcard meaning), compared without case and diacritics. Trimmed and NFC-normalized, then ${String(SEARCH_TERM_MIN_LENGTH)} to ${String(SEARCH_TERM_MAX_LENGTH)} characters. Sent in the body so it stays out of URLs and logs.`,
    maxLength: RAW_TERM_MAX_LENGTH,
    type: 'string',
  },
};
const itemProperties: Record<string, SchemaObject> = {
  id: { format: 'uuid', type: 'string' },
  lifecycle: {
    description:
      'active, paused (goal), inactive (counterparty), archived, or trashed (only with includeTrash).',
    enum: [...searchRecordLifecycles],
    type: 'string',
  },
  matchKind: {
    description: 'exact > prefix > substring; the first ordering key.',
    enum: [...searchMatchKinds],
    type: 'string',
  },
  route: {
    description:
      'Web route of the record: /contas/{id}, /contas/{accountId}/movimentacoes#{id}, /entidades#{id}, /metas#{id} or /investimentos#{id}. Transactions and counterparties in the trash add ?lifecycle=trashed before the fragment to open the trash view. The destination is authorized again when opened.',
    type: 'string',
  },
  subtitle: {
    description: 'Institution of an account or investment; otherwise null.',
    nullable: true,
    type: 'string',
  },
  title: {
    description:
      'Account, counterparty, goal or investment name, or transaction description.',
    type: 'string',
  },
  type: {
    description:
      'Record type; ties within a match kind follow this order, then id.',
    enum: [...searchRecordTypes],
    type: 'string',
  },
};
const pageProperties: Record<string, SchemaObject> = {
  items: {
    items: {
      properties: itemProperties,
      required: Object.keys(itemProperties),
      type: 'object',
    },
    type: 'array',
  },
  nextCursor: {
    description: 'Opaque cursor of the next page; null on the last page.',
    nullable: true,
    type: 'string',
  },
};

@Controller('search')
@ApiTags('search')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class SearchController {
  public constructor(
    @Inject(SearchOwnedRecordsUseCase)
    private readonly searchUseCase: SearchOwnedRecordsUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Search the holder's own accounts, transactions, counterparties, goals and investments",
    description: `Read-only (RF-070, ADR-048). Every module searches only the holder's records, so records of other holders never affect the items, their order or the cursor. Ordered by match kind, then type, then id; pages of 20 results. At most ${String(SEARCH_RATE_LIMIT)} searches per minute per holder.`,
  })
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: bodyProperties,
      required: ['term'],
      type: 'object',
    },
  })
  @ApiOkResponse({
    schema: {
      properties: pageProperties,
      required: Object.keys(pageProperties),
      type: 'object',
    },
  })
  @ApiBadRequestResponse({
    description:
      'Term shorter than 2 or longer than 100 characters, malformed cursor or unknown field',
  })
  @ApiTooManyRequestsResponse({
    description: 'RATE_LIMITED: too many searches; try again in a minute.',
  })
  public async search(
    @Req() request: FastifyRequest,
    @Body(new ZodValidationPipe(searchBodySchema)) body: SearchBody,
  ): Promise<SearchPageResponse> {
    try {
      return mapPage(
        await this.searchUseCase.execute({
          actorId: this.actorId(request),
          cursor: body.cursor,
          includeTrash: body.includeTrash,
          term: body.term,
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

function mapPage(page: OwnedRecordSearchPage): SearchPageResponse {
  return {
    items: page.items.map((item) => ({
      id: item.id,
      lifecycle: item.lifecycle,
      matchKind: item.matchKind,
      route: routeOf(item),
      subtitle: item.subtitle,
      title: item.title,
      type: item.type,
    })),
    nextCursor: page.nextCursor,
  };
}

function routeOf(item: OwnedRecordSummary): string {
  switch (item.type) {
    case 'account':
      return `/contas/${item.id}`;
    case 'transaction':
      if (item.accountId === null) {
        throw new Error('A transaction result needs its account.');
      }
      return `/contas/${item.accountId}/movimentacoes${trashView(item)}#${item.id}`;
    case 'counterparty':
      return `/entidades${trashView(item)}#${item.id}`;
    case 'goal':
      return `/metas#${item.id}`;
    case 'investment':
      return `/investimentos#${item.id}`;
  }
}

/**
 * The journal and the Entidades list hide their trash by default, so a
 * record in the trash opens that view. The hint names only the view.
 * Account details, goals and investments show every lifecycle.
 */
function trashView(item: OwnedRecordSummary): string {
  return item.inTrash ? '?lifecycle=trashed' : '';
}

function mapError(error: unknown): Error {
  if (
    error instanceof InvalidSearchTermError ||
    error instanceof InvalidSearchCursorError
  ) {
    return new BadRequestException('Invalid search request.');
  }
  if (error instanceof SearchRateLimitedError) {
    return new HttpException(
      'Too many searches.',
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
  return error instanceof Error ? error : new Error('Unknown search error.');
}
