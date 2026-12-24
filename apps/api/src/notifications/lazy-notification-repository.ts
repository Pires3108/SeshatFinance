import type {
  NotificationCenterRepository,
  NotificationPreferenceChange,
  NotificationPreferencesRepository,
} from '@seshat/application';
import {
  PrismaNotificationPreferencesRepository,
  PrismaNotificationRepository,
} from '@seshat/database';
import type { Notification, NotificationPreferences } from '@seshat/domain';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyNotificationRepository implements NotificationCenterRepository {
  private repository: PrismaNotificationRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public listForOwner(
    query: Parameters<NotificationCenterRepository['listForOwner']>[0],
  ): Promise<readonly Notification[]> {
    return this.getRepository().listForOwner(query);
  }

  public countUnreadForOwner(ownerId: string): Promise<number> {
    return this.getRepository().countUnreadForOwner(ownerId);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<Notification | null> {
    return this.getRepository().findByIdForOwner(id, ownerId);
  }

  public markReadForOwner(
    id: string,
    ownerId: string,
    readAt: Date,
  ): Promise<Notification | null> {
    return this.getRepository().markReadForOwner(id, ownerId, readAt);
  }

  private getRepository(): PrismaNotificationRepository {
    this.repository ??= new PrismaNotificationRepository(this.prisma.get());
    return this.repository;
  }
}

@Injectable()
export class LazyNotificationPreferencesRepository implements NotificationPreferencesRepository {
  private repository: PrismaNotificationPreferencesRepository | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public findForOwner(ownerId: string): Promise<NotificationPreferences> {
    return this.getRepository().findForOwner(ownerId);
  }

  public saveAtomically(
    ownerId: string,
    next: NotificationPreferences,
    changes: readonly NotificationPreferenceChange[],
  ): Promise<boolean> {
    return this.getRepository().saveAtomically(ownerId, next, changes);
  }

  private getRepository(): PrismaNotificationPreferencesRepository {
    this.repository ??= new PrismaNotificationPreferencesRepository(
      this.prisma.get(),
    );
    return this.repository;
  }
}
