import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { NotificationLink } from '../notificacoes/notification-link';
import { FilteredJournal } from './filtered-journal';
import { parseFilters, VIEW_KEY, VIEW_VALUE } from './journal-filters';
import { TemporalJournal } from './temporal-journal';

export const metadata: Metadata = {
  title: 'Visões temporais | Seshat Finance',
};

type Props = Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>;

/**
 * Day, week and month views by default; `?visao=filtros` opens the
 * combinable journal (US-069) with its filters read from the URL.
 */
export default async function TemporalPage({
  searchParams,
}: Props): Promise<ReactNode> {
  const query = await searchParams;
  if (query[VIEW_KEY] !== VIEW_VALUE) return <TemporalJournal />;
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
        <Link href="/pesquisa">Pesquisar</Link>
        <NotificationLink />
      </header>
      <main
        className="accounts-page temporal-page"
        id="main-content"
        tabIndex={-1}
      >
        <div className="accounts-heading">
          <span className="section-label">Seus registros</span>
          <h1>Movimentações</h1>
          <p>Filtre, ordene e totalize suas movimentações.</p>
        </div>
        <FilteredJournal initialFilters={parseFilters(query)} />
      </main>
    </div>
  );
}
