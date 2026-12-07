import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { WealthOverview } from './wealth-overview';

export const metadata: Metadata = {
  title: 'Visão geral patrimonial | Seshat Finance',
};

export default function WealthOverviewPage(): ReactNode {
  return (
    <div className="site-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/contas">Contas</Link>
        <Link href="/previsoes">Previsões</Link>
        <Link href="/entrar">Minha sessão</Link>
        <Link href="/pesquisa">Pesquisar</Link>
      </header>
      <main className="accounts-page" id="main-content" tabIndex={-1}>
        <div className="accounts-heading">
          <h1>Visão geral patrimonial</h1>
        </div>
        <section aria-labelledby="current-title">
          <h2 id="current-title">Patrimônio atual</h2>
          <WealthOverview />
        </section>
      </main>
    </div>
  );
}
