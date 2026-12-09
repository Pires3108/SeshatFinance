import type { ReactNode } from 'react';

import type { ImportEffect } from './import-contract';
import { formatSignedAmount } from './import-review';

type Props = Readonly<{
  effects: readonly ImportEffect[];
  captionId: string;
  caption: string;
  accountName: (accountId: string) => string;
}>;

/**
 * Predicted effect of the included valid rows, per account and currency
 * (US-074). Amounts are decimal strings; each keeps its own currency.
 */
export function ImportEffects({
  effects,
  captionId,
  caption,
  accountName,
}: Props): ReactNode {
  if (effects.length === 0)
    return (
      <p className="field-note">
        Nenhuma linha válida incluída: a importação não teria efeito no saldo.
      </p>
    );
  return (
    <div
      aria-labelledby={captionId}
      className="table-scroll"
      role="region"
      tabIndex={0}
    >
      <table className="stack-table import-effects">
        <caption id={captionId}>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Conta</th>
            <th scope="col">Receitas</th>
            <th scope="col">Despesas</th>
            <th scope="col">Efeito no saldo</th>
          </tr>
        </thead>
        <tbody>
          {effects.map((effect) => {
            const money = (amount: string): string =>
              formatSignedAmount(
                amount,
                effect.currencyCode,
                effect.currencyMinorUnitScale,
              );
            return (
              <tr key={`${effect.accountId}-${effect.currencyCode}`}>
                <th data-label="Conta" scope="row">
                  {accountName(effect.accountId)} ({effect.currencyCode})
                </th>
                <td data-label="Receitas">
                  <span className="import-amount">{money(effect.income)}</span>
                </td>
                <td data-label="Despesas">
                  <span className="import-amount">
                    {money(`-${effect.expense}`)}
                  </span>
                </td>
                <td data-label="Efeito no saldo">
                  <span className="import-amount">{money(effect.net)}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
