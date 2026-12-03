import type { ReactNode } from 'react';

import { dayBefore } from '../forecast-presentation';
import {
  formatAmount,
  formatCivilDate,
} from '../recorrencias/recurrence-presentation';
import type { Scenario } from './scenario-presentation';

function periodLabel({ from, to }: Pick<Scenario, 'from' | 'to'>): string {
  return `${formatCivilDate(from)} a ${formatCivilDate(dayBefore(to))}`;
}

export function ScenarioComparison({
  scenario,
  other,
}: Readonly<{ scenario: Scenario; other: Scenario | null }>): ReactNode {
  const samePeriod =
    other === null ||
    (scenario.from === other.from && scenario.to === other.to);
  const columns = [
    {
      id: 'base',
      title: 'Projeção-base copiada',
      period: scenario,
      totals: scenario.baseTotals,
    },
    {
      id: scenario.id,
      title: scenario.name,
      period: scenario,
      totals: scenario.totals,
    },
    ...(other === null
      ? []
      : [
          {
            id: other.id,
            title: other.name,
            period: other,
            totals: other.totals,
          },
        ]),
  ];
  const currencies = new Map<string, { code: string; scale: number }>();
  for (const column of columns) {
    for (const {
      currencyCode: code,
      currencyMinorUnitScale: scale,
    } of column.totals) {
      currencies.set(`${code}:${String(scale)}`, { code, scale });
    }
  }
  const orderedCurrencies = [...currencies].sort(([left], [right]) =>
    left.localeCompare(right),
  );

  if (currencies.size === 0)
    return <p>Nenhum valor previsto nos períodos selecionados.</p>;

  return (
    <div
      aria-label="Comparação de totais por moeda"
      className="table-scroll"
      role="region"
      tabIndex={0}
    >
      <table>
        <caption>
          {samePeriod
            ? `Totais de ${periodLabel(scenario)}`
            : 'Totais de períodos diferentes'}
        </caption>
        <thead>
          <tr>
            <th scope="col">Moeda</th>
            <th scope="col">Tipo</th>
            {columns.map((column) => (
              <th key={column.id} scope="col">
                {column.title}
                {!samePeriod && (
                  <>
                    <br />
                    {periodLabel(column.period)}
                  </>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {orderedCurrencies.flatMap(([key, { code, scale }]) =>
            (['income', 'expense'] as const).map((kind) => (
              <tr key={`${key}-${kind}`}>
                <th scope="row">
                  {code}
                  {orderedCurrencies.some(
                    ([, currency]) =>
                      currency.code === code && currency.scale !== scale,
                  ) && ` (${String(scale)} casas decimais)`}
                </th>
                <td>{kind === 'income' ? 'Entradas' : 'Saídas'}</td>
                {columns.map((column) => (
                  <td key={column.id}>
                    {formatAmount(
                      column.totals.find(
                        (total) =>
                          total.currencyCode === code &&
                          total.currencyMinorUnitScale === scale,
                      )?.[kind] ??
                        (scale === 0 ? '0' : `0.${'0'.repeat(scale)}`),
                      code,
                    )}
                  </td>
                ))}
              </tr>
            )),
          )}
        </tbody>
      </table>
    </div>
  );
}
