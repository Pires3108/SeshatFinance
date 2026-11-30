'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import type { paths } from '@seshat/contracts';

type PositionView =
  paths['/api/v1/investments/{investmentId}/position']['get']['responses'][200]['content']['application/json'];
type ReportBody = NonNullable<
  paths['/api/v1/investments/{investmentId}/current-value']['put']['requestBody']
>['content']['application/json'];
type Investment = Readonly<{
  id: string;
  name: string;
  currencyCode: string;
  lifecycle: string;
  quantityScale: number | null;
}>;

const DECIMAL = /^\d+(?:[.,]\d+)?$/u;

function isPosition(value: unknown): value is PositionView {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).effectiveValue === 'string' &&
    typeof (value as Record<string, unknown>).cost === 'string'
  );
}

function localToday(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 10);
}

function formatCivilDate(value: string): string {
  const [year = '', month = '', day = ''] = value.split('-');
  return `${day}/${month}/${year}`;
}

function money(currency: string, amount: string): string {
  return `${currency} ${amount.replace('.', ',')}`;
}

const rejectionMessages: Readonly<Record<number, string>> = {
  400: 'Informe o valor atual e a data de referência.',
  404: 'Investimento não encontrado. Atualize a página.',
  409: 'O valor atual mudou em outra aba. Atualize a página e tente novamente.',
  422: 'Não foi possível: a data deve estar entre o início do investimento e hoje, o valor precisa ser diferente do atual e o investimento precisa estar ativo.',
};

/**
 * Position, cost, value and return of one investment (US-056). The current
 * value is declared by the holder; nothing is fetched from a market.
 */
export function InvestmentPosition({
  investment,
  revision,
}: Readonly<{ investment: Investment; revision: number }>): ReactNode {
  const [position, setPosition] = useState<PositionView | null>(null);
  const [amount, setAmount] = useState('');
  const [referenceDate, setReferenceDate] = useState(localToday);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const keyRef = useRef(crypto.randomUUID());
  const active = investment.lifecycle === 'active';

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(
        `/api/investments/${investment.id}/position`,
        { cache: 'no-store' },
      );
      const data: unknown = response.ok ? await response.json() : null;
      if (isPosition(data)) setPosition(data);
      else setError('Posição indisponível no momento.');
    } catch {
      setError('Posição indisponível no momento.');
    }
  }, [investment.id]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  async function report(event: SyntheticEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || position === null) return;
    if (!DECIMAL.test(amount.trim())) {
      setError('Informe o valor atual.');
      return;
    }
    if (referenceDate === '') {
      setError('Informe a data de referência.');
      return;
    }
    const body: ReportBody = {
      amount: amount.trim().replace(',', '.'),
      expectedVersion: position.currentValueVersion,
      referenceDate,
    };
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/investments/${investment.id}/current-value`,
        {
          body: JSON.stringify(body),
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': keyRef.current,
          },
          method: 'PUT',
        },
      );
      const data: unknown = response.ok ? await response.json() : null;
      if (!response.ok || !isPosition(data)) {
        setError(
          rejectionMessages[response.status] ??
            'Não foi possível informar o valor atual.',
        );
        return;
      }
      keyRef.current = crypto.randomUUID();
      setPosition(data);
      setAmount('');
      setStatus(`Valor atual de ${investment.name} informado`);
    } catch {
      setError('Não foi possível informar o valor atual.');
    } finally {
      setBusy(false);
    }
  }

  const currency = position?.currencyCode ?? investment.currencyCode;
  const prefix = `position-${investment.id}`;
  return (
    <section aria-label={`Posição de ${investment.name}`}>
      <h3>Posição</h3>
      {error !== null && (
        <p className="form-message error" role="alert">
          {error}
        </p>
      )}
      {status !== null && <p role="status">{status}</p>}
      {position === null && error === null && <p>Carregando posição…</p>}
      {position !== null && (
        <dl aria-label={`Indicadores de ${investment.name}`}>
          {position.quantity !== null && (
            <>
              <dt>Quantidade em custódia</dt>
              <dd>{position.quantity.replace('.', ',')}</dd>
            </>
          )}
          <dt>Custo (preço médio)</dt>
          <dd>{money(currency, position.cost)}</dd>
          <dt>Valor atual</dt>
          <dd>
            {money(currency, position.effectiveValue)}
            {' · '}
            {position.currentValue === null
              ? 'valor atual não informado: soma dos aportes, resgates e renda reinvestida'
              : `informado em ${formatCivilDate(position.currentValue.referenceDate)}, mais os fluxos posteriores`}
          </dd>
          <dt>Renda recebida</dt>
          <dd>
            {money(currency, position.incomeReceived)} (na conta{' '}
            {money(currency, position.incomePaidOut)}, reinvestida{' '}
            {money(currency, position.incomeReinvested)})
          </dd>
          <dt>Taxas e impostos pagos</dt>
          <dd>
            {money(currency, position.fees)} e {money(currency, position.taxes)}
          </dd>
          <dt>Resultado nominal</dt>
          <dd>{money(currency, position.nominalResult)}</dd>
          <dt>Rentabilidade</dt>
          <dd>
            {position.returnPercent === null
              ? 'Sem aportes para calcular'
              : `${position.returnPercent.replace('.', ',')}%`}
          </dd>
          <dt>Tempo de aplicação</dt>
          <dd>
            {position.daysInvested === 1
              ? '1 dia'
              : `${String(position.daysInvested)} dias`}
          </dd>
        </dl>
      )}
      {active && position !== null && (
        <form
          aria-label={`Informar valor atual de ${investment.name}`}
          className="account-form"
          noValidate
          onSubmit={(submitted) => void report(submitted)}
        >
          <label htmlFor={`${prefix}-amount`}>Valor atual ({currency})</label>
          <input
            id={`${prefix}-amount`}
            inputMode="decimal"
            onChange={(changed) => {
              setAmount(changed.target.value);
            }}
            value={amount}
          />
          <label htmlFor={`${prefix}-date`}>Data de referência</label>
          <input
            id={`${prefix}-date`}
            onChange={(changed) => {
              setReferenceDate(changed.target.value);
            }}
            type="date"
            value={referenceDate}
          />
          <p className="account-note">
            O valor atual é o que você consultou na instituição. Aportes e
            resgates posteriores a essa data somam ou subtraem dele até o
            próximo valor informado.
          </p>
          <div className="account-actions">
            <button disabled={busy} type="submit">
              Informar valor atual
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
