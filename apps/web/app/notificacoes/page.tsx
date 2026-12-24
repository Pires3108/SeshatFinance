import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { NotificationCenter } from './notification-center';

export const metadata: Metadata = { title: 'Notificações | Seshat Finance' };

export default function NotificationsPage(): ReactNode {
  return (
    <div className="site-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header header-wrap">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/visao-geral">Visão geral</Link>
        <Link href="/preferencias">Preferências</Link>
      </header>
      <main className="accounts-page" id="main-content" tabIndex={-1}>
        <div className="accounts-heading">
          <span className="section-label">Sua conta</span>
          <h1>Notificações</h1>
          <p>
            Uma notificação registra e informa: ela nunca paga, agenda ou altera
            nada por você.
          </p>
          <p className="account-note">
            Cada notificação fica aqui por 90 dias. Escolha quais tipos receber
            em <Link href="/preferencias">Preferências</Link>.
          </p>
        </div>
        <NotificationCenter />
      </main>
    </div>
  );
}
