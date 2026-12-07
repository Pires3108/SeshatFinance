import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { CounterpartyList } from './counterparty-list';

export const metadata: Metadata = { title: 'Entidades | Seshat Finance' };

export default function CounterpartiesPage(): ReactNode {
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
        <Link href="/movimentacoes">Movimentações</Link>
        <Link href="/pesquisa">Pesquisar</Link>
      </header>
      <main className="accounts-page" id="main-content" tabIndex={-1}>
        <div className="accounts-heading">
          <div>
            <span className="section-label">Seus registros</span>
            <h1>Entidades</h1>
            <p>
              Pessoas, empresas e instituições usadas nas suas movimentações.
            </p>
          </div>
        </div>
        <CounterpartyList />
      </main>
    </div>
  );
}
