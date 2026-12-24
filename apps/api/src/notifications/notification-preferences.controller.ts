import {
  GetNotificationPreferencesUseCase,
  NotificationPreferencesVersionConflictError,
  UpdateNotificationPreferencesUseCase,
} from '@seshat/application';
import {
  notificationTypes,
  type EnabledNotificationTypes,
  type NotificationPreferences,
} from '@seshat/domain';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Inject,
  Put,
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
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AuthenticatedActorContext } from '../auth/authenticated-actor-context.js';
import { BearerAuthGuard } from '../auth/bearer-auth.guard.js';
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

const IF_MATCH = /^(?:W\/)?"?(\d{1,9})"?$/u;

/** Strict: a request that names `security` is refused, not ignored. */
const updateSchema = z.strictObject({
  types: z.strictObject({
    card_invoice: z.boolean(),
    goal: z.boolean(),
    negative_balance: z.boolean(),
    obligation: z.boolean(),
  }),
});
type UpdateRequest = z.infer<typeof updateSchema>;

type NotificationPreferencesResponse = Readonly<{
  types: EnabledNotificationTypes;
  security: true;
  version: number;
}>;

const typesSchema: SchemaObject = {
  additionalProperties: false,
  properties: Object.fromEntries(
    notificationTypes.map((type): [string, SchemaObject] => [
      type,
      { type: 'boolean' },
    ]),
  ),
  required: [...notificationTypes],
  type: 'object',
};

const preferencesSchema: SchemaObject = {
  properties: {
    security: {
      description: 'Always on; it cannot be changed.',
      enum: [true],
      type: 'boolean',
    },
    types: typesSchema,
    version: {
      description: 'Concurrency version to send in If-Match.',
      minimum: 1,
      type: 'integer',
    },
  },
  required: ['types', 'security', 'version'],
  type: 'object',
};

@Controller('notification-preferences')
@ApiTags('notifications')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class NotificationPreferencesController {
  public constructor(
    @Inject(GetNotificationPreferencesUseCase)
    private readonly getPreferences: GetNotificationPreferencesUseCase,
    @Inject(UpdateNotificationPreferencesUseCase)
    private readonly updatePreferences: UpdateNotificationPreferencesUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Read own notification preferences' })
  @ApiOkResponse({ schema: preferencesSchema })
  public async get(
    @Req() request: FastifyRequest,
  ): Promise<NotificationPreferencesResponse> {
    return mapPreferences(
      await this.getPreferences.execute(this.actorId(request)),
    );
  }

  @Put()
  @ApiOperation({
    summary: 'Switch organizational types on or off for future notifications',
  })
  @ApiHeader({
    description: 'Current preferences version. Missing: 428. Stale: 409.',
    name: 'If-Match',
    required: true,
    schema: { type: 'string' },
  })
  @ApiBody({
    schema: {
      additionalProperties: false,
      properties: { types: typesSchema },
      required: ['types'],
      type: 'object',
    },
  })
  @ApiOkResponse({
    description: 'Values equal to the current ones keep the version.',
    schema: preferencesSchema,
  })
  @ApiBadRequestResponse({
    description: 'Malformed If-Match, or a type missing or unknown',
  })
  @ApiConflictResponse({ description: 'Stale If-Match version' })
  @ApiResponse({ description: 'If-Match missing', status: 428 })
  public async update(
    @Req() request: FastifyRequest,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(updateSchema)) body: UpdateRequest,
  ): Promise<NotificationPreferencesResponse> {
    const expectedVersion = parseIfMatch(ifMatch);
    try {
      return mapPreferences(
        await this.updatePreferences.execute({
          actorId: this.actorId(request),
          enabled: body.types,
          expectedVersion,
        }),
      );
    } catch (error) {
      if (error instanceof NotificationPreferencesVersionConflictError)
        throw new ConflictException(error.message);
      throw error;
    }
  }

  private actorId(request: FastifyRequest): string {
    const actor = this.actors.get(request);
    if (actor === undefined) throw new UnauthorizedException();
    return actor.id;
  }
}

function mapPreferences(
  preferences: NotificationPreferences,
): NotificationPreferencesResponse {
  return {
    security: true,
    types: preferences.enabled,
    version: preferences.version,
  };
}

/** `If-Match: 3`, `"3"` or `W/"3"`; 428 when missing (ADR-045). */
function parseIfMatch(value: string | undefined): number {
  if (value === undefined || value.trim() === '') {
    throw new HttpException(
      'If-Match with the preferences version is required.',
      HttpStatus.PRECONDITION_REQUIRED,
    );
  }
  const version = Number(IF_MATCH.exec(value.trim())?.[1]);
  if (!Number.isSafeInteger(version) || version < 1)
    throw new BadRequestException('Invalid If-Match version.');
  return version;
}
