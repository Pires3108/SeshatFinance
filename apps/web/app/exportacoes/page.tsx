import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { ExportManager } from './export-manager';

export const metadata: Metadata = {
  title: 'Exportar dados | Seshat Finance',
};

/** Export of the holder's data: request, follow, download, delete (US-085). */
export default function ExportsPage(): ReactNode {
  return (
    <div className="site-shell forecast-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/visao-geral">Visão geral</Link>
        <Link href="/contas">Contas</Link>
        <Link href="/importacoes">Importações</Link>
        <Link aria-current="page" href="/exportacoes">
          Exportações
        </Link>
        <Link href="/entrar">Minha sessão</Link>
        <Link href="/pesquisa">Pesquisar</Link>
      </header>
      <main
        className="accounts-page forecast-page import-page"
        id="main-content"
        tabIndex={-1}
      >
        <div className="accounts-heading">
          <span className="section-label">Seus registros</span>
          <h1>Exportar dados</h1>
          <p>
            Peça uma cópia dos seus registros. Ela é gerada em segundo plano e
            fica disponível por 24 horas. Exportar não altera nenhum registro.
          </p>
        </div>
        <ExportManager />
      </main>
    </div>
  );
}
