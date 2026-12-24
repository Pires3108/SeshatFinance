'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';

import { parseUnreadCount } from './notification-contract';

/**
 * Header link to the notification center. The count is read once per page: a
 * failure or an ended session only hides the number.
 */
export function NotificationLink(): ReactNode {
  const [unread, setUnread] = useState<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load(): Promise<void> {
      try {
        const response = await fetch('/api/notifications/unread-count', {
          cache: 'no-store',
          signal: controller.signal,
        });
        const count = response.ok
          ? parseUnreadCount(await response.json())
          : null;
        if (!controller.signal.aborted) setUnread(count);
      } catch {
        // The link works without the number.
      }
    }
    void load();
    return () => {
      controller.abort();
    };
  }, []);

  if (unread === null || unread === 0)
    return <Link href="/notificacoes">Notificações</Link>;
  return (
    <Link
      aria-label={`Notificações, ${String(unread)} ${unread === 1 ? 'não lida' : 'não lidas'}`}
      href="/notificacoes"
    >
      Notificações
      <span className="notification-count">{unread > 99 ? '99+' : unread}</span>
    </Link>
  );
}
