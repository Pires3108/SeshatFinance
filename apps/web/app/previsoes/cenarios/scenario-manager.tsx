'use client';

import Link from 'next/link';
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import { dayBefore } from '../forecast-presentation';
import {
  formatAmount,
  formatCivilDate,
} from '../recorrencias/recurrence-presentation';
import { ScenarioComparison } from './scenario-comparison';
import {
  ScenarioHypothesisForm,
  type HypothesisChange,
} from './scenario-hypothesis-form';
import {
  isScenario,
  isScenarioList,
  recurrenceLabels,
  scenarioErrorMessage,
  type Scenario,
  type ScenarioOccurrence,
  type ScenarioSummary,
} from './scenario-presentation';

const endpoint = '/api/forecast/scenarios';

async function fetchData<T>(
  path: string,
  check: (value: unknown) => value is T,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(path, { ...init, cache: 'no-store' });
  if (!response.ok) throw new Error(scenarioErrorMessage(response.status));
  const data: unknown = await response.json().catch(() => null);
  if (!check(data)) throw new Error(scenarioErrorMessage(503));
  return data;
}

function readScenario(id: string): Promise<Scenario> {
  return fetchData(
    `${endpoint}/${id}`,
    (value): value is Scenario => isScenario(value) && value.id === id,
  );
}

function errorText(error: unknown): string {
  return error instanceof Error && error.name !== 'TypeError'
    ? error.message
    : scenarioErrorMessage(503);
}

type ListLoad =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; items: readonly ScenarioSummary[] };

export function ScenarioManager(): ReactNode {
  const [list, setList] = useState<ListLoad>({ status: 'loading' });
  const [listAttempt, setListAttempt] = useState(0);
  const [scenarioId, setScenarioId] = useState('');
  const [comparisonId, setComparisonId] = useState('');
  const [scenario, setScenario] = useState<Scenario | null>(null);
  const [comparison, setComparison] = useState<Scenario | null>(null);
  const [editing, setEditing] = useState<ScenarioOccurrence | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [name, setName] = useState('');
  const createKey = useRef<{ name: string; key: string } | null>(null);
  const hypothesisTitle = useRef<HTMLHeadingElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const pendingFocus = useRef<'delete' | 'cancel' | 'name' | null>(null);

  useEffect(() => {
    if (busy || pendingFocus.current === null) return;
    const controls = {
      delete: deleteTrigger,
      cancel: cancelDelete,
      name: nameInput,
    };
    controls[pendingFocus.current].current?.focus();
    pendingFocus.current = null;
  }, [busy, confirmDelete]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchData(endpoint, isScenarioList, { signal: controller.signal })
      .then(({ items }) => {
        if (!controller.signal.aborted) setList({ status: 'ready', items });
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted)
          setList({ status: 'error', message: errorText(reason) });
      });
    return () => {
      controller.abort();
    };
  }, [listAttempt]);

  function remember(updated: Scenario): void {
    setScenario(updated);
    setList((current) => {
      if (current.status !== 'ready') return current;
      const items = current.items.some((item) => item.id === updated.id)
        ? current.items.map((item) => (item.id === updated.id ? updated : item))
        : [updated, ...current.items];
      return { status: 'ready', items };
    });
  }

  async function run(operation: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }

  function resetSelection(): void {
    setScenario(null);
    setComparison(null);
    setComparisonId('');
    setEditing(null);
    setConfirmDelete(false);
  }

  function chooseScenario(id: string): void {
    setScenarioId(id);
    resetSelection();
    void run(async () => {
      if (id !== '') remember(await readScenario(id));
    });
  }

  function chooseComparison(id: string): void {
    setComparisonId(id);
    setComparison(null);
    void run(async () => {
      if (id !== '') setComparison(await readScenario(id));
    });
  }

  function create(event: SyntheticEvent<HTMLFormElement, SubmitEvent>): void {
    event.preventDefault();
    const scenarioName = name.trim();
    if (scenarioName.length === 0 || scenarioName.length > 120) {
      setError('Informe um nome com até 120 caracteres.');
      return;
    }
    if (createKey.current?.name !== scenarioName)
      createKey.current = { name: scenarioName, key: crypto.randomUUID() };
    const { key } = createKey.current;
    void run(async () => {
      const created = await fetchData(endpoint, isScenario, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ name: scenarioName }),
      });
      resetSelection();
      remember(created);
      setScenarioId(created.id);
      setName('');
      createKey.current = null;
      setNotice('Cenário criado.');
    });
  }

  async function saveHypothesis(change: HypothesisChange): Promise<void> {
    if (scenario === null || editing === null) return;
    await run(async () => {
      const updated = await fetchData(
        `${endpoint}/${scenario.id}/occurrences/${encodeURIComponent(editing.id)}`,
        (value): value is Scenario =>
          isScenario(value) && value.id === scenario.id,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...change, version: scenario.version }),
        },
      );
      remember(updated);
      closeEditor();
      setNotice('Hipótese atualizada.');
    });
  }

  function closeEditor(): void {
    setEditing(null);
    hypothesisTitle.current?.focus();
  }

  function deleteScenario(): void {
    if (scenario === null) return;
    void run(async () => {
      const response = await fetch(
        `${endpoint}/${scenario.id}?version=${String(scenario.version)}`,
        { method: 'DELETE' },
      );
      if (!response.ok) throw new Error(scenarioErrorMessage(response.status));
      setList((current) =>
        current.status === 'ready'
          ? {
              status: 'ready',
              items: current.items.filter((item) => item.id !== scenario.id),
            }
          : current,
      );
      setScenarioId('');
      resetSelection();
      pendingFocus.current = 'name';
      setNotice('Cenário excluído.');
    });
  }

  const comparable =
    list.status === 'ready' && scenario !== null
      ? list.items.filter((item) => item.id !== scenario.id)
      : [];

  return (
    <div className="site-shell forecast-shell">
      <a className="skip-link" href="#main-content">
        Pular para o conteúdo
      </a>
      <header className="site-header">
        <Link className="brand" href="/">
          Seshat Finance
        </Link>
        <Link href="/previsoes">Previsões</Link>
      </header>
      <main
        className="accounts-page forecast-page scenario-page"
        id="main-content"
        tabIndex={-1}
      >
        <div className="accounts-heading">
          <div>
            <h1>Cenários de previsão</h1>
            <p>
              Crie uma cópia da previsão para os próximos 12 meses e compare
              hipóteses.
            </p>
          </div>
        </div>
        <p className="form-message warning" role="note">
          <strong>Simulação</strong> · Alterações afetam apenas o cenário
          aberto.
        </p>
        {list.status === 'loading' && <p role="status">Carregando cenários…</p>}
        {list.status === 'error' && (
          <div className="account-actions">
            <p className="form-message error" role="alert">
              {list.message}
            </p>
            <button
              type="button"
              onClick={() => {
                setList({ status: 'loading' });
                setListAttempt((attempt) => attempt + 1);
              }}
            >
              Tentar novamente
            </button>
          </div>
        )}
        {list.status === 'ready' && (
          <>
            <form
              aria-label="Criar cenário"
              className="account-form"
              onSubmit={create}
            >
              <label>
                Nome do cenário
                <input
                  disabled={busy}
                  maxLength={120}
                  name="name"
                  ref={nameInput}
                  onChange={(event) => {
                    setName(event.target.value);
                  }}
                  required
                  value={name}
                />
              </label>
              <div className="account-actions">
                <button disabled={busy} type="submit">
                  Criar cenário
                </button>
              </div>
            </form>
            {list.items.length === 0 ? (
              <p>Você ainda não tem cenários.</p>
            ) : (
              <div className="account-form">
                <label>
                  Cenário aberto
                  <select
                    disabled={busy}
                    onChange={(event) => {
                      chooseScenario(event.target.value);
                    }}
                    value={scenarioId}
                  >
                    <option value="">Selecione um cenário</option>
                    {list.items.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} · {formatCivilDate(item.from)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </>
        )}
        {busy && <p role="status">Aguarde…</p>}
        {notice !== '' && <p role="status">{notice}</p>}
        {error !== '' && (
          <div className="account-actions">
            <p className="form-message error" role="alert">
              {error}
            </p>
            {scenarioId !== '' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  chooseScenario(scenarioId);
                }}
              >
                Recarregar cenário
              </button>
            )}
          </div>
        )}
        {scenario !== null && (
          <>
            <section
              aria-labelledby="scenario-comparison-title"
              className="account-card"
            >
              <h2 id="scenario-comparison-title">
                Comparação de {scenario.name}
              </h2>
              <p>Os totais são exibidos por moeda.</p>
              {comparable.length > 0 && (
                <div className="account-form">
                  <label>
                    Comparar também com
                    <select
                      disabled={busy}
                      onChange={(event) => {
                        chooseComparison(event.target.value);
                      }}
                      value={comparisonId}
                    >
                      <option value="">Somente com a projeção-base</option>
                      {comparable.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
              <ScenarioComparison scenario={scenario} other={comparison} />
            </section>
            <section
              aria-labelledby="scenario-hypotheses-title"
              className="account-card"
            >
              <h2
                id="scenario-hypotheses-title"
                ref={hypothesisTitle}
                tabIndex={-1}
              >
                Hipóteses de {scenario.name}
              </h2>
              {editing !== null && (
                <ScenarioHypothesisForm
                  key={editing.id}
                  occurrence={editing}
                  scenario={scenario}
                  busy={busy}
                  onSave={saveHypothesis}
                  onCancel={closeEditor}
                />
              )}
              {scenario.hypotheses.length === 0 ? (
                <p>Nenhuma ocorrência para editar neste período.</p>
              ) : (
                <div
                  aria-label="Hipóteses da simulação"
                  className="table-scroll"
                  role="region"
                  tabIndex={0}
                >
                  <table>
                    <caption>Hipóteses da simulação</caption>
                    <thead>
                      <tr>
                        <th scope="col">Ocorrência</th>
                        <th scope="col">Data</th>
                        <th scope="col">Valor</th>
                        <th scope="col">Recorrência</th>
                        <th scope="col">Presença</th>
                        <th scope="col">Ações</th>
                      </tr>
                    </thead>
                    <tbody>
                      {scenario.hypotheses.map((item) => (
                        <tr key={item.id}>
                          <th scope="row">{item.description}</th>
                          <td>{formatCivilDate(item.scheduledOn)}</td>
                          <td>
                            {formatAmount(item.amount, item.currencyCode)}
                          </td>
                          <td>{recurrenceLabels[item.recurrence]}</td>
                          <td>{item.present ? 'Incluída' : 'Removida'}</td>
                          <td>
                            <button
                              aria-label={`Editar ${item.description} de ${formatCivilDate(item.scheduledOn)}`}
                              disabled={busy || editing?.id === item.id}
                              type="button"
                              onClick={() => {
                                setEditing(item);
                              }}
                            >
                              Editar
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
            <details className="account-card">
              <summary>
                Ocorrências simuladas ({scenario.occurrences.length})
              </summary>
              {scenario.occurrences.length === 0 ? (
                <p>Nenhuma ocorrência incluída neste cenário.</p>
              ) : (
                <div
                  aria-label="Ocorrências da simulação"
                  className="table-scroll"
                  role="region"
                  tabIndex={0}
                >
                  <table>
                    <caption>
                      Ocorrências de {formatCivilDate(scenario.from)} a{' '}
                      {formatCivilDate(dayBefore(scenario.to))}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Ocorrência</th>
                        <th scope="col">Data</th>
                        <th scope="col">Valor</th>
                      </tr>
                    </thead>
                    <tbody>
                      {scenario.occurrences.map((item) => (
                        <tr key={item.id}>
                          <th scope="row">{item.description}</th>
                          <td>{formatCivilDate(item.scheduledOn)}</td>
                          <td>
                            {formatAmount(item.amount, item.currencyCode)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </details>
            <div className="account-actions">
              {confirmDelete ? (
                <>
                  <p>Excluir o cenário “{scenario.name}” e suas hipóteses?</p>
                  <button
                    disabled={busy}
                    type="button"
                    ref={cancelDelete}
                    onClick={() => {
                      pendingFocus.current = 'delete';
                      setConfirmDelete(false);
                    }}
                  >
                    Cancelar
                  </button>
                  <button
                    disabled={busy}
                    type="button"
                    onClick={deleteScenario}
                  >
                    Confirmar exclusão do cenário
                  </button>
                </>
              ) : (
                <button
                  disabled={busy}
                  type="button"
                  ref={deleteTrigger}
                  onClick={() => {
                    pendingFocus.current = 'cancel';
                    setConfirmDelete(true);
                  }}
                >
                  Excluir cenário
                </button>
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
