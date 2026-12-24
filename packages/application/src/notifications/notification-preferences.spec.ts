import {
  defaultNotificationPreferences,
  type NotificationPreferences,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import {
  NotificationPreferencesVersionConflictError,
  UpdateNotificationPreferencesUseCase,
  type NotificationPreferenceChange,
} from './notification-preferences.js';

const actorId = 'actor';
const now = new Date('2026-12-22T12:00:00.000Z');
const { enabled } = defaultNotificationPreferences;

function scenario(saved = true): {
  changes: NotificationPreferenceChange[];
  versions: number[];
  useCase: UpdateNotificationPreferencesUseCase;
} {
  const changes: NotificationPreferenceChange[] = [];
  const versions: number[] = [];
  let next = 0;
  return {
    changes,
    useCase: new UpdateNotificationPreferencesUseCase(
      {
        findForOwner: (): Promise<NotificationPreferences> =>
          Promise.resolve(defaultNotificationPreferences),
        saveAtomically: (_owner, preferences, trail) => {
          versions.push(preferences.version);
          changes.push(...trail);
          return Promise.resolve(saved);
        },
      },
      { now: () => now },
      { generate: () => `change-${String((next += 1))}` },
    ),
    versions,
  };
}

describe('UpdateNotificationPreferencesUseCase', () => {
  it('saves the next version with one trail entry per changed type', async () => {
    const { changes, useCase, versions } = scenario();
    await expect(
      useCase.execute({
        actorId,
        enabled: { ...enabled, goal: false },
        expectedVersion: 1,
      }),
    ).resolves.toEqual({ enabled: { ...enabled, goal: false }, version: 2 });
    expect(versions).toEqual([2]);
    expect(changes).toEqual([
      {
        changedAt: now,
        enabled: false,
        id: 'change-1',
        ownerId: actorId,
        type: 'goal',
      },
    ]);
  });

  it('writes nothing when no value changes', async () => {
    const { useCase, versions } = scenario();
    await expect(
      useCase.execute({ actorId, enabled, expectedVersion: 1 }),
    ).resolves.toEqual(defaultNotificationPreferences);
    expect(versions).toEqual([]);
  });

  it('refuses a stale version, read now or found when saving', async () => {
    const stale = scenario();
    await expect(
      stale.useCase.execute({ actorId, enabled, expectedVersion: 2 }),
    ).rejects.toBeInstanceOf(NotificationPreferencesVersionConflictError);
    await expect(
      scenario(false).useCase.execute({
        actorId,
        enabled: { ...enabled, goal: false },
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(NotificationPreferencesVersionConflictError);
  });
});
