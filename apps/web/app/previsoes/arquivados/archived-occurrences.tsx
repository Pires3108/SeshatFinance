'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { ChangeNotice, type Changed } from '../occurrence-decision';
import { OccurrencePageList } from '../occurrence-page-list';
import type { Acting, Panel } from '../occurrence-rows';

/**
 * Arquivados (US-063): optional recurrence occurrences 48 hours or more past
 * due. They can still be recorded, rescheduled or discarded; archived future
 * events are managed in Eventos futuros. Nothing here changes a balance.
 */
export function ArchivedOccurrences(): ReactNode {
  const [panel, setPanel] = useState<Panel>(null);
  const [notice, setNotice] = useState<Changed | null>(null);
  const [revision, setRevision] = useState(0);
  const pendingFocus = useRef<string | null>(null);

  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const element = document.getElementById(id);
    if (element !== null) {
      element.focus();
      pendingFocus.current = null;
    }
  });

  function announce(changed: Changed): void {
    setNotice(changed);
    setPanel(null);
    setRevision((value) => value + 1);
    pendingFocus.current = 'archived-notice';
  }

  const acting: Acting = {
    changed: announce,
    panel,
    reload: () => {
      setNotice(null);
      setPanel(null);
      setRevision((value) => value + 1);
    },
    setPanel: (next) => {
      if (next !== null) setNotice(null);
      setPanel(next);
    },
  };

  return (
    <div className="site-shell forecast-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/contas">Contas</Link>
        <Link href="/previsoes">Previsões</Link>
        <Link href="/previsoes/recorrencias">Recorrências</Link>
        <Link href="/previsoes/eventos">Eventos futuros</Link>
        <Link href="/preferencias">Preferências</Link>
      </header>
      <main
        className="accounts-page forecast-page"
        id="main-content"
        tabIndex={-1}
      >
        <nav aria-label="Trilha de navegação">
          <Link href="/previsoes">Previsões</Link> ›{' '}
          <span className="section-label">Arquivados</span>
        </nav>
        <div className="accounts-heading">
          <div>
            <h1>Arquivados</h1>
            <p>
              Ocorrências opcionais que passaram mais de 48 horas do vencimento
              saem da previsão e ficam aqui. Obrigações nunca são arquivadas:
              elas continuam em Pendências até você resolver. Arquivar,
              reagendar ou descartar não lança nada na conta: a Seshat apenas
              registra.
            </p>
          </div>
        </div>
        {notice !== null && (
          <ChangeNotice
            id="archived-notice"
            notice={notice}
            onReload={acting.reload}
            onUndone={announce}
          />
        )}
        <section aria-labelledby="archived-occurrences-title">
          <h2 id="archived-occurrences-title">Ocorrências de recorrências</h2>
          <p>
            Reagende para trazer uma ocorrência de volta à previsão, descarte se
            ela não é mais esperada, ou registre que aconteceu.
          </p>
          <OccurrencePageList
            acting={acting}
            list="archived"
            revision={revision}
          />
        </section>
        <section aria-labelledby="archived-events-title">
          <h2 id="archived-events-title">Eventos futuros arquivados</h2>
          <p>
            Eventos futuros arquivados são restaurados ou reagendados na página
            de eventos.{' '}
            <Link href="/previsoes/eventos?visao=arquivados">
              Ver eventos futuros arquivados
            </Link>
          </p>
        </section>
      </main>
    </div>
  );
}
