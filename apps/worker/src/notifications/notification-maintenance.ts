import type {
  PurgeExpiredNotificationsUseCase,
  RecoverPendingNotificationsUseCase,
} from '@seshat/application';

/** Counters only: no ids, owners or types leave the process. */
export type NotificationMaintenanceEvent =
  | Readonly<{
      action: 'notification_recovery';
      recovered: number;
      failed: number;
    }>
  | Readonly<{
      action: 'notification_purge';
      deleted: number;
      hasMore: boolean;
    }>;

/**
 * Hourly recovery of undelivered marks, then the 90-day purge (ADR-067). The
 * purge runs even when the recovery fails, which is still reported.
 */
export async function maintainNotifications(
  recovery: Pick<RecoverPendingNotificationsUseCase, 'execute'>,
  purge: Pick<PurgeExpiredNotificationsUseCase, 'execute'>,
  report: (event: NotificationMaintenanceEvent) => void,
  shouldStop?: () => boolean,
): Promise<void> {
  try {
    const { failed, recovered } = await recovery.execute(shouldStop);
    if (failed + recovered > 0)
      report({ action: 'notification_recovery', failed, recovered });
  } finally {
    const { deleted, hasMore } = await purge.execute(shouldStop);
    if (deleted > 0) report({ action: 'notification_purge', deleted, hasMore });
  }
}
