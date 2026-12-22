import {
  AuthenticationRejectedError,
  AuthenticateUserUseCase,
  InvalidOpaqueSessionError,
  OpaqueSessionService,
  OwnedSessionNotFoundError,
  identifySessionDevice,
  sessionBrowsers,
  sessionOperatingSystems,
  type ActiveSession,
  type SessionDevice,
} from '@seshat/application';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  type HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { isIP } from 'node:net';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  type SchemaObject,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ZodValidationPipe } from '../platform/zod-validation.pipe.js';

const credentialsSchema = z.object({
  email: z.email().max(320),
  password: z.string().min(1).max(1024),
});

type Credentials = z.infer<typeof credentialsSchema>;

const COOKIE_NAME = '__Host-seshat_session';
const EXPIRED_COOKIE = `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

type ActiveSessionResponse = Readonly<{
  id: string;
  device: SessionDevice;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}>;

type ActiveSessionListResponse = Readonly<{
  items: readonly ActiveSessionResponse[];
}>;

const activeSessionListSchema: SchemaObject = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          device: {
            type: 'object',
            properties: {
              browser: {
                type: 'string',
                enum: [...sessionBrowsers],
                nullable: true,
              },
              operatingSystem: {
                type: 'string',
                enum: [...sessionOperatingSystems],
                nullable: true,
              },
            },
            required: ['browser', 'operatingSystem'],
          },
          createdAt: { type: 'string', format: 'date-time' },
          lastSeenAt: { type: 'string', format: 'date-time' },
          current: { type: 'boolean' },
        },
        required: ['id', 'device', 'createdAt', 'lastSeenAt', 'current'],
      },
    },
  },
  required: ['items'],
};

@Controller('auth/sessions')
@ApiTags('auth')
export class SessionController {
  public constructor(
    @Inject(AuthenticateUserUseCase)
    private readonly authenticate: AuthenticateUserUseCase,
    @Inject(OpaqueSessionService)
    private readonly sessions: OpaqueSessionService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Create an opaque browser session' })
  @ApiBody({
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        email: { type: 'string', format: 'email' },
        password: { type: 'string' },
      },
      required: ['email', 'password'],
    },
  })
  public async login(
    @Body(new ZodValidationPipe(credentialsSchema)) credentials: Credentials,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    if (typeof request.ip !== 'string' || isIP(request.ip) === 0)
      throw new ServiceUnavailableException();
    let session: Awaited<ReturnType<OpaqueSessionService['issue']>>;
    try {
      session = await this.authenticate.executeWith(
        { ...credentials, origin: request.ip },
        (identity) =>
          this.sessions.issue(
            identity.userId,
            identifySessionDevice(request.headers['user-agent']),
          ),
      );
    } catch (error) {
      if (error instanceof AuthenticationRejectedError)
        throw new UnauthorizedException();
      throw new ServiceUnavailableException();
    }
    reply.header(
      'Set-Cookie',
      `${COOKIE_NAME}=${session.token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`,
    );
  }

  @Get()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Check the current browser session' })
  public async check(@Req() request: FastifyRequest): Promise<void> {
    const token = readSessionCookie(request.headers.cookie);
    if (token === undefined) throw new UnauthorizedException();
    try {
      await this.sessions.resolve(token);
    } catch {
      throw new UnauthorizedException();
    }
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke the current browser session' })
  public async logout(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const token = readSessionCookie(request.headers.cookie);
    if (token !== undefined) await this.sessions.revoke(token);
    reply.header('Set-Cookie', EXPIRED_COOKIE);
  }

  @Delete('others')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Close all other browser sessions' })
  @ApiNoContentResponse({ description: 'Other sessions closed' })
  @ApiUnauthorizedResponse({ description: 'Session missing or ended' })
  @ApiServiceUnavailableResponse({ description: 'Session storage unavailable' })
  public async closeOtherSessions(
    @Req() request: FastifyRequest,
  ): Promise<void> {
    const token = requireSessionToken(request);
    try {
      await this.sessions.revokeOtherSessions(token);
    } catch (error) {
      throw mapSessionError(error);
    }
  }

  @Get('active')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'List the active browser sessions of the user' })
  @ApiOkResponse({ schema: activeSessionListSchema })
  @ApiUnauthorizedResponse({ description: 'Session missing or ended' })
  @ApiServiceUnavailableResponse({ description: 'Session storage unavailable' })
  public async listActiveSessions(
    @Req() request: FastifyRequest,
  ): Promise<ActiveSessionListResponse> {
    const token = requireSessionToken(request);
    try {
      const sessions = await this.sessions.listActive(token);
      return { items: sessions.map(mapActiveSession) };
    } catch (error) {
      throw mapSessionError(error);
    }
  }

  @Delete('all')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Close every browser session, including the current one',
  })
  @ApiNoContentResponse({ description: 'Sessions closed and cookie expired' })
  @ApiUnauthorizedResponse({ description: 'Session missing or ended' })
  @ApiServiceUnavailableResponse({ description: 'Session storage unavailable' })
  public async closeAllSessions(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const token = requireSessionToken(request);
    try {
      await this.sessions.revokeAllSessions(token);
    } catch (error) {
      throw mapSessionError(error);
    }
    reply.header('Set-Cookie', EXPIRED_COOKIE);
  }

  // Keep this after the static DELETE routes.
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Close one browser session of the user' })
  @ApiParam({ name: 'id', schema: { type: 'string', format: 'uuid' } })
  @ApiNoContentResponse({
    description:
      'Session closed or already ended; the cookie expires if it was current',
  })
  @ApiBadRequestResponse({ description: 'Session id is not a UUID' })
  @ApiUnauthorizedResponse({ description: 'Session missing or ended' })
  @ApiNotFoundResponse({ description: 'Owned session was not found' })
  @ApiServiceUnavailableResponse({ description: 'Session storage unavailable' })
  public async closeSession(
    // Lower case, as PostgreSQL returns it, to recognize the current session.
    @Param('id', new ZodValidationPipe(z.uuid().toLowerCase())) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const token = requireSessionToken(request);
    let current: boolean;
    try {
      ({ current } = await this.sessions.revokeOwnedSession(token, id));
    } catch (error) {
      throw mapSessionError(error);
    }
    if (current) reply.header('Set-Cookie', EXPIRED_COOKIE);
  }
}

function requireSessionToken(request: FastifyRequest): string {
  const token = readSessionCookie(request.headers.cookie);
  if (token === undefined) throw new UnauthorizedException();
  return token;
}

/** A storage failure is a 503: the browser must not treat it as signed out. */
function mapSessionError(error: unknown): HttpException {
  if (error instanceof InvalidOpaqueSessionError)
    return new UnauthorizedException();
  if (error instanceof OwnedSessionNotFoundError)
    return new NotFoundException();
  return new ServiceUnavailableException();
}

function mapActiveSession(session: ActiveSession): ActiveSessionResponse {
  return {
    id: session.id,
    device: session.device,
    createdAt: session.createdAt.toISOString(),
    lastSeenAt: session.lastSeenAt.toISOString(),
    current: session.current,
  };
}

export function readSessionCookie(
  header: string | undefined,
): string | undefined {
  const value = header
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))
    ?.slice(COOKIE_NAME.length + 1);
  return value !== undefined && /^[A-Za-z0-9_-]{43}$/u.test(value)
    ? value
    : undefined;
}
