import {
  GetImportReversalImpactUseCase,
  IMPORT_REVERSAL_DEPENDENCY_LIMIT,
  ImportBatchNotReversibleError,
  ImportReversalBlockedError,
  ImportReversalConfirmationError,
  ReverseImportBatchUseCase,
  transactionDependencyKinds,
} from '@seshat/application';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  UnauthorizedException,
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
  parseIdempotencyKeyHeader,
} from '../platform/idempotency-key.js';
import { PublicErrorException } from '../platform/public-error.exception.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';
import {
  batchSchema,
  mapBatch,
  mapImportError,
  versionSchema,
  type ImportBatchResponse,
} from './import.controller.js';

const idSchema = z.uuid();
const reverseBodySchema = z.strictObject({
  confirmedCount: z.number().int().min(0).max(2_147_483_647),
  version: versionSchema,
});
type ReverseBody = z.infer<typeof reverseBodySchema>;
const countSchema = (description: string): SchemaObject => ({
  description,
  minimum: 0,
  type: 'integer',
});
const entryCountProperties: Record<string, SchemaObject> = {
  active: countSchema('Entries of the batch in use.'),
  archived: countSchema('Archived entries; they still count in the balance.'),
  editedCount: countSchema(
    'Entries to reverse whose amount, kind, date or description was edited after the import; they are withdrawn too.',
  ),
  eliminated: countSchema('Entries already eliminated; left untouched.'),
  totalCount: countSchema('Every entry recorded by the batch.'),
  toReverse: countSchema('Entries the reversal withdraws.'),
  trashed: countSchema('Entries in the trash; they stop being restorable.'),
};
const reverseBodyOpenApi: SchemaObject = {
  additionalProperties: false,
  properties: {
    confirmedCount: countSchema(
      'Reinforced confirmation: the number of entries to reverse, as typed by the owner. Must equal entries.toReverse of reversal-impact.',
    ),
    version: { minimum: 1, type: 'integer' },
  },
  required: ['version', 'confirmedCount'],
  type: 'object',
};
const impactProperties: Record<string, SchemaObject> = {
  batch: batchSchema,
  dependencies: {
    properties: {
      items: {
        items: {
          properties: {
            dependentEntry: {
              description:
                'The entry written by the balance adjustment or refund, to be handled to resolve it; null for the other kinds.',
              nullable: true,
              properties: {
                id: { format: 'uuid', type: 'string' },
                occurredOn: { format: 'date', type: 'string' },
              },
              required: ['id', 'occurredOn'],
              type: 'object',
            },
            entry: {
              description:
                'The entry of the batch it rests on; null when it rests on the account balance.',
              nullable: true,
              properties: {
                description: { nullable: true, type: 'string' },
                id: { format: 'uuid', type: 'string' },
                occurredOn: { format: 'date', type: 'string' },
              },
              required: ['id', 'description', 'occurredOn'],
              type: 'object',
            },
            kind: { enum: [...transactionDependencyKinds], type: 'string' },
            resourceId: {
              description:
                'Id of the dependent record: balance adjustment, transfer, refund link, invoice settlement, goal, investment event or occurrence resolution.',
              format: 'uuid',
              type: 'string',
            },
          },
          required: ['kind', 'resourceId', 'entry', 'dependentEntry'],
          type: 'object',
        },
        maxItems: IMPORT_REVERSAL_DEPENDENCY_LIMIT,
        type: 'array',
      },
      totalCount: countSchema('Every blocking dependency, listed or not.'),
    },
    required: ['totalCount', 'items'],
    type: 'object',
  },
  entries: {
    properties: entryCountProperties,
    required: Object.keys(entryCountProperties),
    type: 'object',
  },
  reversible: {
    description:
      'No blocking dependency at the moment; the command checks again.',
    type: 'boolean',
  },
};
const reversalProperties: Record<string, SchemaObject> = {
  alreadyEliminatedCount: countSchema(
    'Entries eliminated before the reversal and left untouched.',
  ),
  batch: batchSchema,
  reversedCount: countSchema('Entries withdrawn by the reversal.'),
};

export type ImportReversalImpactResponse = Readonly<{
  batch: ImportBatchResponse;
  reversible: boolean;
  entries: Readonly<{
    totalCount: number;
    toReverse: number;
    editedCount: number;
    active: number;
    archived: number;
    trashed: number;
    eliminated: number;
  }>;
  dependencies: Readonly<{
    totalCount: number;
    items: readonly Readonly<{
      kind: string;
      resourceId: string;
      entry: Readonly<{
        id: string;
        description: string | null;
        occurredOn: string;
      }> | null;
      dependentEntry: Readonly<{ id: string; occurredOn: string }> | null;
    }>[];
  }>;
}>;

export type ImportReversalResponse = Readonly<{
  batch: ImportBatchResponse;
  reversedCount: number;
  alreadyEliminatedCount: number;
}>;

/** Reversal of a confirmed batch (US-080, RF-080, ADR-055). */
@Controller('imports')
@ApiTags('imports')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class ImportReversalController {
  public constructor(
    @Inject(GetImportReversalImpactUseCase)
    private readonly getImpact: GetImportReversalImpactUseCase,
    @Inject(ReverseImportBatchUseCase)
    private readonly reverseBatch: ReverseImportBatchUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get(':batchId/reversal-impact')
  @ApiOperation({
    summary:
      'Read what reversing a confirmed batch would withdraw and which later financial links prevent it',
  })
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiOkResponse({
    schema: {
      properties: impactProperties,
      required: Object.keys(impactProperties),
      type: 'object',
    },
  })
  @ApiNotFoundResponse({ description: 'Owned import batch not found' })
  @ApiUnprocessableEntityResponse({
    description: 'IMPORT_BATCH_NOT_REVERSIBLE: the batch is not confirmed',
  })
  public async impact(
    @Req() request: FastifyRequest,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
  ): Promise<ImportReversalImpactResponse> {
    try {
      const impact = await this.getImpact.execute({
        actorId: this.actorId(request),
        batchId,
      });
      return {
        batch: mapBatch(impact.batch),
        dependencies: impact.dependencies,
        entries: impact.entries,
        reversible: impact.reversible,
      };
    } catch (error) {
      throw mapReversalError(error);
    }
  }

  @Post(':batchId/reverse')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Reverse a confirmed batch: withdraws all its entries from the balances, or none (records only; nothing is undone outside Seshat)',
  })
  @ApiHeader(idempotencyKeyHeader)
  @ApiParam({ format: 'uuid', name: 'batchId', type: 'string' })
  @ApiBody({ schema: reverseBodyOpenApi })
  @ApiOkResponse({
    schema: {
      properties: reversalProperties,
      required: Object.keys(reversalProperties),
      type: 'object',
    },
  })
  @ApiBadRequestResponse({ description: 'Invalid payload or idempotency key' })
  @ApiNotFoundResponse({ description: 'Owned import batch not found' })
  @ApiConflictResponse({
    description:
      'IMPORT_BATCH_VERSION_CONFLICT (stale version or a concurrent change), or idempotency key reused or in use',
  })
  @ApiUnprocessableEntityResponse({
    description:
      'IMPORT_BATCH_NOT_REVERSIBLE (not confirmed, or already reversed), IMPORT_BATCH_HAS_DEPENDENCIES (reversal-impact lists them) or IMPORT_BATCH_COUNT_MISMATCH (confirmedCount is not the number of entries to reverse). Nothing was written and the key can be used again',
  })
  public async reverse(
    @Req() request: FastifyRequest,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('batchId', new ZodValidationPipe(idSchema)) batchId: string,
    @Body(new ZodValidationPipe(reverseBodySchema)) body: ReverseBody,
  ): Promise<ImportReversalResponse> {
    const actorId = this.actorId(request);
    const key = parseIdempotencyKeyHeader(idempotencyKey);
    try {
      const result = await this.reverseBatch.execute({
        actorId,
        batchId,
        confirmedCount: body.confirmedCount,
        idempotencyKey: key,
        version: body.version,
      });
      return {
        alreadyEliminatedCount: result.alreadyEliminatedCount,
        batch: mapBatch(result.batch),
        reversedCount: result.reversedCount,
      };
    } catch (error) {
      throw mapReversalError(error);
    }
  }

  private actorId(request: FastifyRequest): string {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    return actor.id;
  }
}

function mapReversalError(error: unknown): Error {
  if (error instanceof ImportBatchNotReversibleError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_BATCH_NOT_REVERSIBLE',
      'Só um lote confirmado e ainda não revertido pode ser revertido.',
    );
  }
  if (error instanceof ImportReversalBlockedError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_BATCH_HAS_DEPENDENCIES',
      'Há vínculos financeiros posteriores que impedem a reversão. Nenhum lançamento foi alterado.',
    );
  }
  if (error instanceof ImportReversalConfirmationError) {
    return new PublicErrorException(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'IMPORT_BATCH_COUNT_MISMATCH',
      'A quantidade informada não confere com os lançamentos a reverter. Nenhum lançamento foi alterado.',
    );
  }
  return mapImportError(error);
}
