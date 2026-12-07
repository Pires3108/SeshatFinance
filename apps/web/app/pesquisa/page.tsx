import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { GlobalSearch } from './global-search';

export const metadata: Metadata = { title: 'Pesquisar | Seshat Finance' };

export default function SearchPage(): ReactNode {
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
        <Link href="/contas">Contas</Link>
        <Link href="/preferencias">Preferências</Link>
      </header>
      <main className="accounts-page" id="main-content" tabIndex={-1}>
        <div className="accounts-heading">
          <div>
            <span className="section-label">Seus registros</span>
            <h1>Pesquisar</h1>
            <p>
              Encontre páginas e seus próprios registros. O termo não fica no
              endereço da página.
            </p>
          </div>
        </div>
        <GlobalSearch />
      </main>
    </div>
  );
}
