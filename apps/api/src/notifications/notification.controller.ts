import {
  CountUnreadNotificationsUseCase,
  DEFAULT_NOTIFICATION_PAGE_SIZE,
  InvalidNotificationCursorError,
  ListNotificationsUseCase,
  MarkNotificationReadUseCase,
  MAX_NOTIFICATION_PAGE_SIZE,
  NotificationNotFoundError,
  OpenNotificationTargetUseCase,
  type NotificationTargetResult,
} from '@seshat/application';
import {
  noticeTypes,
  notificationTriggers,
  type NoticeType,
  type Notification,
  type NotificationTrigger,
} from '@seshat/domain';
import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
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
import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

const idSchema = z.uuid().toLowerCase();
const listQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(100).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_NOTIFICATION_PAGE_SIZE)
    .optional(),
  unread: z.literal('true').optional(),
});
type ListQuery = z.infer<typeof listQuerySchema>;

type NotificationResponse = Readonly<{
  id: string;
  type: NoticeType;
  trigger: NotificationTrigger;
  referenceDate: string;
  createdAt: string;
  readAt: string | null;
}>;
type NotificationPageResponse = Readonly<{
  items: readonly NotificationResponse[];
  nextCursor: string | null;
}>;
type UnreadCountResponse = Readonly<{ unread: number }>;

const notificationSchema: SchemaObject = {
  description:
    'Codes and a date only. The interface builds the text; no amount, description or record name is stored or returned.',
  properties: {
    createdAt: { format: 'date-time', type: 'string' },
    id: { format: 'uuid', type: 'string' },
    readAt: {
      description: 'Null while unread.',
      format: 'date-time',
      nullable: true,
      type: 'string',
    },
    referenceDate: {
      description:
        'Civil date of the event: the closing or due date, the deadline, the day the balance became negative, or the day of the access change in the time zone of the profile.',
      format: 'date',
      type: 'string',
    },
    trigger: { enum: [...notificationTriggers], type: 'string' },
    type: { enum: [...noticeTypes], type: 'string' },
  },
  required: ['id', 'type', 'trigger', 'referenceDate', 'createdAt', 'readAt'],
  type: 'object',
};

const pageSchema: SchemaObject = {
  properties: {
    items: { items: notificationSchema, type: 'array' },
    nextCursor: {
      description: 'Opaque; null on the last page. Send it back as cursor.',
      nullable: true,
      type: 'string',
    },
  },
  required: ['items', 'nextCursor'],
  type: 'object',
};

const uuidDoc: SchemaObject = { format: 'uuid', type: 'string' };
const dateDoc: SchemaObject = { format: 'date', type: 'string' };

function targetDoc(
  kind: string,
  identifiers: Record<string, SchemaObject>,
): SchemaObject {
  return {
    properties: { kind: { enum: [kind], type: 'string' }, ...identifiers },
    required: ['kind', ...Object.keys(identifiers)],
    type: 'object',
  };
}

const targetSchema: SchemaObject = {
  oneOf: [
    {
      properties: {
        status: { enum: ['available'], type: 'string' },
        target: {
          oneOf: [
            targetDoc('account', { accountId: uuidDoc }),
            targetDoc('card_invoice', { cardId: uuidDoc, closesOn: dateDoc }),
            targetDoc('recurrence_occurrence', {
              occurrenceId: {
                description: 'Null when the rule no longer projects the date.',
                nullable: true,
                type: 'string',
              },
              ruleId: uuidDoc,
              scheduledOn: {
                description: 'Original date, also of a rescheduled occurrence.',
                format: 'date',
                type: 'string',
              },
            }),
            targetDoc('forecast_event', {
              eventId: uuidDoc,
              occurrenceId: { type: 'string' },
            }),
            targetDoc('goal', { goalId: uuidDoc }),
            targetDoc('security', {}),
          ],
        },
      },
      required: ['status', 'target'],
      type: 'object',
    },
    {
      description:
        'The user cannot open the record now. Nothing says what it was.',
      properties: { status: { enum: ['unavailable'], type: 'string' } },
      required: ['status'],
      type: 'object',
    },
  ],
};

const idParam = { format: 'uuid', name: 'id', type: 'string' } as const;

@Controller('notifications')
@ApiTags('notifications')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Bearer token missing or invalid' })
@UseGuards(BearerAuthGuard)
export class NotificationController {
  public constructor(
    @Inject(ListNotificationsUseCase)
    private readonly listNotifications: ListNotificationsUseCase,
    @Inject(CountUnreadNotificationsUseCase)
    private readonly countUnread: CountUnreadNotificationsUseCase,
    @Inject(MarkNotificationReadUseCase)
    private readonly markRead: MarkNotificationReadUseCase,
    @Inject(OpenNotificationTargetUseCase)
    private readonly openTarget: OpenNotificationTargetUseCase,
    @Inject(AuthenticatedActorContext)
    private readonly actors: AuthenticatedActorContext,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List own notifications, newest first; listing marks nothing read',
  })
  @ApiQuery({
    description: 'Only unread notifications when true.',
    enum: ['true'],
    name: 'unread',
    required: false,
  })
  @ApiQuery({
    description: 'nextCursor of the previous page, with the same filter.',
    name: 'cursor',
    required: false,
    type: 'string',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: {
      default: DEFAULT_NOTIFICATION_PAGE_SIZE,
      maximum: MAX_NOTIFICATION_PAGE_SIZE,
      minimum: 1,
      type: 'integer',
    },
  })
  @ApiOkResponse({ schema: pageSchema })
  @ApiBadRequestResponse({ description: 'Invalid filter, cursor or limit' })
  public async list(
    @Req() request: FastifyRequest,
    @Query(new ZodValidationPipe(listQuerySchema)) query: ListQuery,
  ): Promise<NotificationPageResponse> {
    try {
      const page = await this.listNotifications.execute({
        actorId: this.actorId(request),
        cursor: query.cursor,
        limit: query.limit,
        unreadOnly: query.unread === 'true',
      });
      return {
        items: page.items.map(mapNotification),
        nextCursor: page.nextCursor,
      };
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Count own unread notifications' })
  @ApiOkResponse({
    schema: {
      properties: { unread: { minimum: 0, type: 'integer' } },
      required: ['unread'],
      type: 'object',
    },
  })
  public async unreadCount(
    @Req() request: FastifyRequest,
  ): Promise<UnreadCountResponse> {
    return { unread: await this.countUnread.execute(this.actorId(request)) };
  }

  @Post(':id/read')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Mark an own notification as read; it never changes the linked record',
  })
  @ApiParam(idParam)
  @ApiOkResponse({
    description: 'Repeating it keeps the first readAt.',
    schema: notificationSchema,
  })
  @ApiBadRequestResponse({ description: 'The id is not a UUID' })
  @ApiNotFoundResponse({ description: 'Owned notification not found' })
  public async read(
    @Req() request: FastifyRequest,
    @Param('id', new ZodValidationPipe(idSchema)) notificationId: string,
  ): Promise<NotificationResponse> {
    try {
      return mapNotification(
        await this.markRead.execute({
          actorId: this.actorId(request),
          notificationId,
        }),
      );
    } catch (error) {
      throw mapError(error);
    }
  }

  @Get(':id/target')
  @ApiOperation({
    summary:
      'Authorize the linked record again and return the ids that build its link',
  })
  @ApiParam(idParam)
  @ApiOkResponse({ schema: targetSchema })
  @ApiBadRequestResponse({ description: 'The id is not a UUID' })
  @ApiNotFoundResponse({ description: 'Owned notification not found' })
  public async target(
    @Req() request: FastifyRequest,
    @Param('id', new ZodValidationPipe(idSchema)) notificationId: string,
  ): Promise<NotificationTargetResult> {
    try {
      return await this.openTarget.execute({
        actorId: this.actorId(request),
        notificationId,
      });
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

function mapNotification(notification: Notification): NotificationResponse {
  return {
    createdAt: notification.createdAt.toISOString(),
    id: notification.id,
    readAt: notification.readAt?.toISOString() ?? null,
    referenceDate: notification.referenceDate.toString(),
    trigger: notification.trigger,
    type: notification.type,
  };
}

function mapError(error: unknown): unknown {
  if (error instanceof NotificationNotFoundError)
    return new NotFoundException('Notification not found.');
  if (error instanceof InvalidNotificationCursorError)
    return new BadRequestException('Invalid cursor.');
  return error;
}
