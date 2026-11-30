'use client';

import { useEffect, useState, type ReactNode } from 'react';

import type { paths } from '@seshat/contracts';

type NetWorthView =
  paths['/api/v1/net-worth']['get']['responses'][200]['content']['application/json'];
type Item = NetWorthView['accounts'][number];

function isNetWorth(value: unknown): value is NetWorthView {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).total === 'string' &&
    Array.isArray((value as Record<string, unknown>).investments)
  );
}

function brl(amount: string): string {
  return `BRL ${amount.replace('.', ',')}`;
}

function original(item: Item): string {
  return `${item.currencyCode} ${item.amount.replace('.', ',')}`;
}

/**
 * Net worth in BRL (US-057): account balances plus invested values, each
 * counted once. Items without a manual quote are listed apart.
 */
export function NetWorthSummary({
  revision,
}: Readonly<{ revision: number }>): ReactNode {
  const [view, setView] = useState<NetWorthView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const request = { cancelled: false };
    void (async (): Promise<void> => {
      try {
        const response = await fetch('/api/net-worth', { cache: 'no-store' });
        const data: unknown = response.ok ? await response.json() : null;
        if (request.cancelled) return;
        if (isNetWorth(data)) {
          setView(data);
          setFailed(false);
        } else setFailed(true);
      } catch {
        if (!request.cancelled) setFailed(true);
      }
    })();
    return (): void => {
      request.cancelled = true;
    };
  }, [revision]);

  const unconverted =
    view === null
      ? []
      : [
          ...view.accounts.map((item) => ({ ...item, label: 'Conta' })),
          ...view.investments.map((item) => ({ ...item, label: item.name })),
        ].filter((item) => item.conversionStatus === 'unavailable');

  return (
    <section aria-label="Patrimônio consolidado" className="account-note">
      <h2>Patrimônio em BRL</h2>
      {failed && <p>Patrimônio indisponível no momento.</p>}
      {!failed && view === null && <p>Calculando patrimônio…</p>}
      {view !== null && (
        <>
          <dl aria-label="Totais do patrimônio">
            <dt>Saldo das contas</dt>
            <dd>{brl(view.accountsTotal)}</dd>
            <dt>Saldo investido</dt>
            <dd>{brl(view.investedTotal)}</dd>
            <dt>Patrimônio</dt>
            <dd>{brl(view.total)}</dd>
          </dl>
          <p>
            Um aporte com conta não muda o patrimônio: a conta cai e o
            investimento sobe no mesmo valor. Moedas estrangeiras usam a cotação
            manual vigente.
          </p>
          {unconverted.length > 0 && (
            <>
              <p>
                {unconverted.length === 1
                  ? '1 item sem cotação ficou fora do total:'
                  : `${String(unconverted.length)} itens sem cotação ficaram fora do total:`}
              </p>
              <ul aria-label="Sem conversão">
                {unconverted.map((item) => (
                  <li key={item.id}>
                    {item.label}: {original(item)} (sem conversão)
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
