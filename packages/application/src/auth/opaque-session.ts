import { JobFactory } from '../jobs/job-factory.js';
import {
  securityNotice,
  type SecurityNoticeBuilder,
} from '../notifications/security-notice.js';
import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import type {
  SecurityEvent,
  SecurityEventAction,
  SecurityEventCorrelation,
} from './security-event.js';
import {
  unidentifiedSessionDevice,
  type SessionDevice,
} from './session-device.js';

export const SESSION_INACTIVITY_LIMIT_MS = 30 * 60 * 1000;
export const SESSION_ABSOLUTE_LIMIT_MS = 12 * 60 * 60 * 1000;
/**
 * How far in the future another API instance may have written an instant
 * before this one refuses it. It never extends the two limits above.
 */
export const SESSION_CLOCK_SKEW_TOLERANCE_MS = 5 * 1000;

export type OpaqueSession = Readonly<{
  id: string;
  userId: string;
  tokenHash: string;
  createdAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
  device: SessionDevice;
}>;

/** What a listing may read: no token hash. */
export type ListedOpaqueSession = Pick<
  OpaqueSession,
  'id' | 'createdAt' | 'lastSeenAt' | 'device'
>;

/**
 * The event's user and instant define whose sessions change and when. The
 * session change and its event are one transaction. Every open row in scope is
 * closed, but the event is written only if one was still within its limits.
 *
 * A closure requested by a session names it as `actingId`. It throws
 * InvalidOpaqueSessionError and changes nothing when that session was closed
 * after it was authenticated.
 */
export interface OpaqueSessionRepository {
  ready(): Promise<void>;
  create(session: OpaqueSession, event: SecurityEvent): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<OpaqueSession | null>;
  /** Never moves the last activity backwards nor reopens a revoked session. */
  touchIfActive(id: string, seenAt: Date): Promise<boolean>;
  listActiveForUser(
    userId: string,
    at: Date,
  ): Promise<readonly ListedOpaqueSession[]>;
  /** Sign-out: does nothing when the session is already closed. */
  revokeCurrent(id: string, event: SecurityEvent): Promise<void>;
  /** False when the event's user owns no session with this id. */
  revokeOwned(
    actingId: string,
    id: string,
    event: SecurityEvent,
  ): Promise<boolean>;
  /** Keeps the acting session open. */
  revokeOthers(actingId: string, event: SecurityEvent): Promise<void>;
  /**
   * No session acts in a password recovery: `actingId` is null. The notice is
   * stored in the same transaction, even when no session was open.
   */
  revokeAll(
    actingId: string | null,
    event: SecurityEvent,
    notice: SecurityNoticeBuilder | null,
  ): Promise<void>;
}

export interface OpaqueSessionTokenService {
  generate(): string;
  hash(token: string): string;
}

export type IssuedOpaqueSession = Readonly<{
  token: string;
  expiresAt: Date;
}>;

export type ActiveSession = ListedOpaqueSession &
  Readonly<{ current: boolean }>;

export class InvalidOpaqueSessionError extends Error {
  public constructor() {
    super('Session is invalid or expired.');
    this.name = 'InvalidOpaqueSessionError';
  }
}

export class OwnedSessionNotFoundError extends Error {
  public constructor() {
    super('Session was not found.');
    this.name = 'OwnedSessionNotFoundError';
  }
}

export class OpaqueSessionService {
  private readonly jobs: JobFactory;

  public constructor(
    private readonly sessions: OpaqueSessionRepository,
    private readonly tokens: OpaqueSessionTokenService,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly correlation: SecurityEventCorrelation,
  ) {
    this.jobs = new JobFactory(clock, identifiers);
  }

  public ready(): Promise<void> {
    return this.sessions.ready();
  }

  public async issue(
    userId: string,
    device: SessionDevice = unidentifiedSessionDevice,
  ): Promise<IssuedOpaqueSession> {
    const now = this.clock.now();
    const token = this.tokens.generate();
    const id = this.identifiers.generate();
    await this.sessions.create(
      {
        id,
        userId,
        tokenHash: this.tokens.hash(token),
        createdAt: now,
        lastSeenAt: now,
        revokedAt: null,
        device,
      },
      this.event('login', userId, id, now),
    );
    return {
      token,
      expiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_LIMIT_MS),
    };
  }

  public async resolve(token: string): Promise<string> {
    return (await this.authenticate(token)).session.userId;
  }

  /** The current session first, then the most recently used ones. */
  public async listActive(token: string): Promise<readonly ActiveSession[]> {
    const { session, now } = await this.authenticate(token);
    const active = await this.sessions.listActiveForUser(session.userId, now);
    return active
      .map((item) => ({
        id: item.id,
        device: item.device,
        createdAt: item.createdAt,
        lastSeenAt: item.lastSeenAt,
        current: item.id === session.id,
      }))
      .sort(
        (left, right) =>
          Number(right.current) - Number(left.current) ||
          right.lastSeenAt.getTime() - left.lastSeenAt.getTime() ||
          left.id.localeCompare(right.id),
      );
  }

  public async revoke(token: string): Promise<void> {
    const session = await this.sessions.findByTokenHash(
      this.tokens.hash(token),
    );
    if (session !== null) {
      await this.sessions.revokeCurrent(
        session.id,
        this.event('logout', session.userId, session.id, this.clock.now()),
      );
    }
  }

  /** Repeating the call on an own session that already ended is harmless. */
  public async revokeOwnedSession(
    token: string,
    sessionId: string,
  ): Promise<Readonly<{ current: boolean }>> {
    const { session, now } = await this.authenticate(token);
    const found = await this.sessions.revokeOwned(
      session.id,
      sessionId,
      this.event('session_revoked', session.userId, sessionId, now),
    );
    if (!found) throw new OwnedSessionNotFoundError();
    return { current: sessionId === session.id };
  }

  public async revokeOtherSessions(token: string): Promise<void> {
    const { session, now } = await this.authenticate(token);
    await this.sessions.revokeOthers(
      session.id,
      this.event('other_sessions_revoked', session.userId, null, now),
    );
  }

  /** Includes the requesting session, and notifies the user (ADR-054). */
  public async revokeAllSessions(token: string): Promise<void> {
    const { session, now } = await this.authenticate(token);
    const event = this.event('all_sessions_revoked', session.userId, null, now);
    await this.sessions.revokeAll(
      session.id,
      event,
      securityNotice(
        'all_sessions_revoked',
        event,
        this.jobs,
        this.identifiers,
      ),
    );
  }

  /**
   * For password recovery, where the user proves identity without a session.
   * The password has not changed yet, so there is nothing to notify.
   */
  public revokeAllForUser(userId: string): Promise<void> {
    return this.sessions.revokeAll(null, this.recoveryEvent(userId), null);
  }

  /** Once the password has really changed: closes all again and notifies. */
  public revokeAllAfterPasswordChange(userId: string): Promise<void> {
    const event = this.recoveryEvent(userId);
    return this.sessions.revokeAll(
      null,
      event,
      securityNotice('password_changed', event, this.jobs, this.identifiers),
    );
  }

  private recoveryEvent(userId: string): SecurityEvent {
    return this.event(
      'recovery_sessions_revoked',
      userId,
      null,
      this.clock.now(),
    );
  }

  private async authenticate(
    token: string,
  ): Promise<Readonly<{ session: OpaqueSession; now: Date }>> {
    const session = await this.sessions.findByTokenHash(
      this.tokens.hash(token),
    );
    const now = this.clock.now();
    if (
      session === null ||
      !isSessionActive(session, now) ||
      !(await this.sessions.touchIfActive(session.id, now))
    ) {
      throw new InvalidOpaqueSessionError();
    }
    return { session, now };
  }

  private event(
    action: SecurityEventAction,
    userId: string,
    sessionId: string | null,
    occurredAt: Date,
  ): SecurityEvent {
    return {
      id: this.identifiers.generate(),
      userId,
      action,
      sessionId,
      result: 'succeeded',
      occurredAt,
      correlationId: this.correlation.currentCorrelationId(),
    };
  }
}

/** The 30-minute and 12-hour limits (RNF-026); each one ends the session. */
export function isWithinSessionLimits(
  session: Pick<OpaqueSession, 'createdAt' | 'lastSeenAt'>,
  now: Date,
): boolean {
  return (
    now.getTime() - session.lastSeenAt.getTime() <
      SESSION_INACTIVITY_LIMIT_MS &&
    now.getTime() - session.createdAt.getTime() < SESSION_ABSOLUTE_LIMIT_MS
  );
}

export function isSessionActive(
  session: Pick<OpaqueSession, 'createdAt' | 'lastSeenAt' | 'revokedAt'>,
  now: Date,
): boolean {
  const latestAccepted = now.getTime() + SESSION_CLOCK_SKEW_TOLERANCE_MS;
  return (
    session.revokedAt === null &&
    session.lastSeenAt.getTime() <= latestAccepted &&
    session.createdAt.getTime() <= latestAccepted &&
    isWithinSessionLimits(session, now)
  );
}
