import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { SessionManager } from './session-manager';

export const metadata: Metadata = { title: 'Segurança | Seshat Finance' };

export default function SecurityPage(): ReactNode {
  return (
    <div className="site-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/visao-geral">Visão geral</Link>
        <Link href="/preferencias">Preferências</Link>
      </header>
      <main className="accounts-page" id="main-content" tabIndex={-1}>
        <div className="accounts-heading">
          <span className="section-label">Sua conta</span>
          <h1>Segurança</h1>
          <p>
            Veja onde sua conta está aberta e encerre as sessões que você não
            reconhece.
          </p>
        </div>
        <SessionManager />
      </main>
    </div>
  );
}
