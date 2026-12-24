import {
  changedNotificationTypes,
  type EnabledNotificationTypes,
  type NotificationPreferences,
  type NotificationType,
} from '@seshat/domain';

import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';

/** Append-only trail of a preference change, one entry per type changed. */
export type NotificationPreferenceChange = Readonly<{
  id: string;
  ownerId: string;
  type: NotificationType;
  enabled: boolean;
  changedAt: Date;
}>;

export interface NotificationPreferencesRepository {
  /** The defaults when the owner never changed anything. */
  findForOwner(ownerId: string): Promise<NotificationPreferences>;
  /**
   * Writes the next version and its trail in one transaction, serialized
   * with the owner's triggers. False when the version is no longer current.
   */
  saveAtomically(
    ownerId: string,
    next: NotificationPreferences,
    changes: readonly NotificationPreferenceChange[],
  ): Promise<boolean>;
}

export class NotificationPreferencesVersionConflictError extends Error {
  public constructor() {
    super('The notification preferences changed; reload them.');
    this.name = 'NotificationPreferencesVersionConflictError';
  }
}

export class GetNotificationPreferencesUseCase {
  public constructor(
    private readonly preferences: Pick<
      NotificationPreferencesRepository,
      'findForOwner'
    >,
  ) {}

  public execute(actorId: string): Promise<NotificationPreferences> {
    return this.preferences.findForOwner(actorId);
  }
}

/** Affects the next triggers only; nothing already recorded changes. */
export class UpdateNotificationPreferencesUseCase {
  public constructor(
    private readonly preferences: NotificationPreferencesRepository,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: Readonly<{
      actorId: string;
      expectedVersion: number;
      enabled: EnabledNotificationTypes;
    }>,
  ): Promise<NotificationPreferences> {
    const current = await this.preferences.findForOwner(command.actorId);
    if (current.version !== command.expectedVersion)
      throw new NotificationPreferencesVersionConflictError();
    const changed = changedNotificationTypes(current.enabled, command.enabled);
    if (changed.length === 0) return current;
    const changedAt = this.clock.now();
    const next = { enabled: command.enabled, version: current.version + 1 };
    const saved = await this.preferences.saveAtomically(
      command.actorId,
      next,
      changed.map((type) => ({
        changedAt,
        enabled: command.enabled[type],
        id: this.identifiers.generate(),
        ownerId: command.actorId,
        type,
      })),
    );
    if (!saved) throw new NotificationPreferencesVersionConflictError();
    return next;
  }
}
