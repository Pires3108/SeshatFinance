import type { OpaqueSessionService } from './opaque-session.js';
import type { LoginAttemptRepository } from './authenticate-user.js';
import {
  PasswordRejectedError,
  type PasswordSafetyChecker,
} from './password-rejected.js';

export class InvalidRecoveryTokenError extends Error {
  public constructor() {
    super('Recovery token is invalid or expired.');
    this.name = 'InvalidRecoveryTokenError';
  }
}

/** Both close every session of the user, at the two sides of the change. */
export type RecoverySessionRevocation = Readonly<{
  /** Before the change, which may still be refused: no notice. */
  beforeChange: (userId: string) => Promise<void>;
  /** Only once the provider accepted the new password: notifies the user. */
  afterChange: (userId: string) => Promise<void>;
}>;

export interface PasswordRecoveryCompletionGateway {
  complete(
    tokenHash: string,
    password: string,
    revokeSessions: RecoverySessionRevocation,
    runExclusive: (email: string, action: () => Promise<void>) => Promise<void>,
    checkPassword: () => Promise<void>,
  ): Promise<void>;
}

export class CompletePasswordRecoveryUseCase {
  public constructor(
    private readonly recovery: PasswordRecoveryCompletionGateway,
    private readonly sessions: OpaqueSessionService,
    private readonly attempts: LoginAttemptRepository,
    private readonly passwords: PasswordSafetyChecker,
  ) {}

  public execute(tokenHash: string, password: string): Promise<void> {
    return this.executeReady(tokenHash, password);
  }

  private async executeReady(
    tokenHash: string,
    password: string,
  ): Promise<void> {
    await this.sessions.ready();
    await this.recovery.complete(
      tokenHash,
      password,
      {
        afterChange: (userId) =>
          this.sessions.revokeAllAfterPasswordChange(userId),
        beforeChange: (userId) => this.sessions.revokeAllForUser(userId),
      },
      (email, action) =>
        this.attempts.runExclusive(email.trim().toLowerCase(), () => action()),
      async () => {
        if (await this.passwords.isCompromised(password))
          throw new PasswordRejectedError();
      },
    );
  }
}
