import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { NotificationLink } from '../notificacoes/notification-link';
import { WealthOverview } from './wealth-overview';
import { parseSeriesFilters } from './wealth-series';
import { WealthSeries } from './wealth-series-section';

export const metadata: Metadata = {
  title: 'Visão geral patrimonial | Seshat Finance',
};

type Props = Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>;

/** Current wealth, then the monthly and yearly evolution (US-067). */
export default async function WealthOverviewPage({
  searchParams,
}: Props): Promise<ReactNode> {
  const query = await searchParams;
  return (
    <div className="site-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header header-wrap">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/contas">Contas</Link>
        <Link href="/previsoes">Previsões</Link>
        <Link href="/importacoes">Importações</Link>
        <Link href="/exportacoes">Exportações</Link>
        <Link href="/entrar">Minha sessão</Link>
        <Link href="/pesquisa">Pesquisar</Link>
        <NotificationLink />
      </header>
      <main className="accounts-page" id="main-content" tabIndex={-1}>
        <div className="accounts-heading">
          <h1>Visão geral patrimonial</h1>
        </div>
        <section aria-labelledby="current-title">
          <h2 id="current-title">Patrimônio atual</h2>
          <WealthOverview />
        </section>
        <section aria-labelledby="series-title" className="series-page-section">
          <h2 id="series-title">Evolução mensal e anual</h2>
          <p>
            Receitas, gastos, saldo e investimentos por mês ou por ano, com o
            gráfico e a tabela equivalente.
          </p>
          <WealthSeries initialFilters={parseSeriesFilters(query)} />
        </section>
      </main>
    </div>
  );
}
