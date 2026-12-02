'use client';

import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import {
  isAccountWithBalance,
  type Account,
} from '../accounts/account-contract';
import {
  CLASSIFICATION_CLEARED,
  RECORD_ONLY_NOTE,
  availableClassification,
  buildRealizationBody,
  eligibleAccounts,
  errorCodeOf,
  isOccurrenceDetail,
  occurrencePath,
  realizationEffectText,
  amountWithScaleOf,
  realizationErrorOf,
  realizationLoadErrorOf,
  realizationInputOf,
  realizationPrefix,
  recordedText,
  todayIn,
  type OccurrenceDetail,
  type RealizationBody,
  type RealizationFailure,
  type RealizationField,
  type RealizationInput,
} from './realization-presentation';

type Option = Readonly<{
  id: string;
  name: string;
  parentCategoryId?: string | null;
}>;
type Loaded = Readonly<{
  detail: OccurrenceDetail;
  accounts: readonly Account[];
  categories: readonly Option[];
  costCenters: readonly Option[];
  today: string;
  /** The projected classification is gone and was cleared. */
  classificationCleared: boolean;
}>;
type Load =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'ready'; data: Loaded }>
  | Readonly<{ status: 'error'; failure: RealizationFailure }>;
type Attempt = Readonly<{ payload: string; key: string }>;
type Review = Readonly<{ body: RealizationBody; effect: string }>;

export type Recorded = Readonly<{
  detail: OccurrenceDetail;
  /** The confirmation to announce ("Registrado que aconteceu: …"). */
  text: string;
}>;

type Props = Readonly<{
  occurrenceId: string;
  /** "Recorrência: Aluguel" — names the occurrence in labels. */
  label: string;
  onCancel: () => void;
  onRecorded: (recorded: Recorded) => void;
  onReload: () => void;
}>;

function isOptionList(value: unknown): value is Option[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).id === 'string' &&
        typeof (item as Record<string, unknown>).name === 'string',
    )
  );
}

async function readJson(
  url: string,
): Promise<Readonly<{ status: number; data: unknown }>> {
  try {
    const response = await fetch(url, { cache: 'no-store' });
    const data: unknown = await response.json().catch(() => null);
    return { data, status: response.ok ? 200 : response.status };
  } catch {
    return { data: null, status: 503 };
  }
}

/**
 * Inline "Registrar que aconteceu" form (US-062), prefilled from the
 * occurrence. Record-only: it declares that the income or expense already
 * happened outside the app and records one ordinary entry.
 */
export function RealizationForm({
  occurrenceId,
  label,
  onCancel,
  onRecorded,
  onReload,
}: Props): ReactNode {
  const prefix = realizationPrefix(occurrenceId);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [input, setInput] = useState<RealizationInput | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<RealizationFailure | null>(null);
  const pendingFocus = useRef<string | null>(null);
  // One Idempotency-Key per form opening and payload: a retry of the same
  // data reuses it, so the API records the occurrence only once.
  const attempt = useRef<Attempt | null>(null);
  // Guards a double click before React re-renders the disabled button.
  const sending = useRef(false);

  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const element = document.getElementById(id);
    if (element !== null) {
      element.focus();
      pendingFocus.current = null;
    }
  });

  const read = useCallback(async (): Promise<void> => {
    setLoad({ status: 'loading' });
    const [detail, accounts, categories, costCenters] = await Promise.all([
      readJson(occurrencePath(occurrenceId)),
      readJson('/api/accounts?lifecycle=active'),
      readJson('/api/categories'),
      readJson('/api/cost-centers'),
    ]);
    if (detail.status !== 200 || !isOccurrenceDetail(detail.data)) {
      const code =
        typeof detail.data === 'object' && detail.data !== null
          ? (detail.data as Record<string, unknown>).code
          : undefined;
      setLoad({
        failure:
          detail.status === 200
            ? realizationLoadErrorOf(503, undefined)
            : realizationLoadErrorOf(detail.status, code),
        status: 'error',
      });
      pendingFocus.current = `${prefix}-load-error`;
      return;
    }
    if (
      detail.data.state === 'confirmed' ||
      detail.data.state === 'discarded'
    ) {
      setLoad({
        failure: realizationErrorOf(
          409,
          'FORECAST_OCCURRENCE_ALREADY_RESOLVED',
        ),
        status: 'error',
      });
      pendingFocus.current = `${prefix}-load-error`;
      return;
    }
    if (accounts.status !== 200 || !Array.isArray(accounts.data)) {
      setLoad({
        failure:
          accounts.status === 401
            ? realizationErrorOf(401, undefined)
            : {
                retry: true,
                text: 'Não foi possível carregar suas contas. Tente novamente.',
              },
        status: 'error',
      });
      pendingFocus.current = `${prefix}-load-error`;
      return;
    }
    const eligible = eligibleAccounts(
      accounts.data.filter(isAccountWithBalance).map(({ account }) => account),
      detail.data.currencyCode,
    );
    const today = todayIn(detail.data.timeZone);
    const categoryOptions = isOptionList(categories.data)
      ? categories.data
      : [];
    const costCenterOptions = isOptionList(costCenters.data)
      ? costCenters.data
      : [];
    const prefill = availableClassification(
      realizationInputOf(
        detail.data,
        today,
        eligible.map((account) => account.id),
      ),
      categoryOptions,
      costCenterOptions,
    );
    setInput(prefill.input);
    setLoad({
      data: {
        accounts: eligible,
        categories: categoryOptions,
        classificationCleared: prefill.cleared,
        costCenters: costCenterOptions,
        detail: detail.data,
        today,
      },
      status: 'ready',
    });
    pendingFocus.current =
      eligible.length === 0 ? `${prefix}-no-account` : `${prefix}-account`;
  }, [occurrenceId, prefix]);

  useEffect(() => {
    void read();
  }, [read]);

  function update(patch: Partial<RealizationInput>): void {
    setInput((current) => (current === null ? null : { ...current, ...patch }));
    setReview(null);
    if (failure?.field !== undefined) setFailure(null);
  }

  function fail(next: RealizationFailure): void {
    setFailure(next);
    pendingFocus.current =
      next.field === undefined ? `${prefix}-error` : `${prefix}-${next.field}`;
  }

  function keyFor(body: RealizationBody): string {
    const payload = JSON.stringify(body);
    if (attempt.current?.payload !== payload)
      attempt.current = { key: crypto.randomUUID(), payload };
    return attempt.current.key;
  }

  function startReview(
    event: SyntheticEvent<HTMLFormElement>,
    data: Loaded,
    current: RealizationInput,
  ): void {
    event.preventDefault();
    const built = buildRealizationBody(current, data.detail, data.today);
    if (!built.ok) {
      fail({ field: built.field, text: built.text });
      return;
    }
    const account = data.accounts.find(
      (item) => item.id === built.body.accountId,
    );
    setFailure(null);
    setReview({
      body: built.body,
      effect: realizationEffectText({
        accountName: account?.name ?? 'a conta escolhida',
        amount: amountWithScaleOf(built.body.amount, data.detail.amount),
        currencyCode: data.detail.currencyCode,
        kind: data.detail.kind,
        occurredOn: built.body.occurredOn,
      }),
    });
    pendingFocus.current = `${prefix}-confirm`;
  }

  async function confirm(data: Loaded, body: RealizationBody): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const response = await fetch(
        `${occurrencePath(occurrenceId)}/realization`,
        {
          body: JSON.stringify(body),
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': keyFor(body),
          },
          method: 'POST',
        },
      );
      if (response.ok) {
        const saved: unknown = await response.json().catch(() => null);
        const account = data.accounts.find(
          (item) => item.id === body.accountId,
        );
        if (isOccurrenceDetail(saved) && saved.state === 'confirmed') {
          onRecorded({
            detail: saved,
            text: recordedText({
              accountName: account?.name ?? 'a conta escolhida',
              amount: amountWithScaleOf(body.amount, data.detail.amount),
              currencyCode: data.detail.currencyCode,
              description: body.description ?? data.detail.description,
              kind: data.detail.kind,
              occurredOn: body.occurredOn,
            }),
          });
          return;
        }
        fail({
          reload: true,
          text: 'O registro foi enviado, mas a resposta veio incompleta. Recarregue a previsão para conferir.',
        });
        return;
      }
      const next = realizationErrorOf(
        response.status,
        await errorCodeOf(response),
      );
      if (next.field !== undefined) setReview(null);
      fail(next);
    } catch {
      fail(realizationErrorOf(503, undefined));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function fieldState(field: RealizationField): Readonly<{
    'aria-describedby'?: string;
    'aria-invalid'?: true;
  }> {
    return failure?.field === field
      ? { 'aria-describedby': `${prefix}-${field}-error`, 'aria-invalid': true }
      : {};
  }

  function fieldError(field: RealizationField): ReactNode {
    if (failure?.field !== field) return null;
    return (
      <p
        className="form-message error"
        id={`${prefix}-${field}-error`}
        role="alert"
      >
        {failure.text}
      </p>
    );
  }

  function failureActions(
    current: RealizationFailure,
    retry: (() => void) | null,
  ): ReactNode {
    return (
      <>
        {current.unauthorized === true && (
          <Link href="/entrar">Entrar novamente</Link>
        )}
        {current.retry === true && retry !== null && (
          <button disabled={busy} onClick={retry} type="button">
            Tentar novamente
          </button>
        )}
        {current.reload === true && (
          <button onClick={onReload} type="button">
            Recarregar a previsão
          </button>
        )}
      </>
    );
  }

  if (load.status === 'loading')
    return <p role="status">Carregando dados da previsão…</p>;

  if (load.status === 'error')
    return (
      <div className="realization-panel">
        <p
          className="form-message error"
          id={`${prefix}-load-error`}
          role="alert"
          tabIndex={-1}
        >
          {load.failure.text} {failureActions(load.failure, () => void read())}
        </p>
        <button onClick={onCancel} type="button">
          Fechar
        </button>
      </div>
    );

  const data = load.data;
  const { detail } = data;
  if (input === null) return null;

  if (data.accounts.length === 0)
    return (
      <div className="realization-panel">
        <p
          className="form-message warning"
          id={`${prefix}-no-account`}
          role="alert"
          tabIndex={-1}
        >
          Para registrar, é preciso uma conta ativa em {detail.currencyCode}.
          Você não tem nenhuma.{' '}
          <Link href="/contas">Cadastrar ou reativar uma conta</Link>
        </p>
        <button onClick={onCancel} type="button">
          Fechar
        </button>
      </div>
    );

  const parents = data.categories.filter(
    (item) => (item.parentCategoryId ?? null) === null,
  );
  const children = data.categories.filter(
    (item) =>
      input.categoryId !== '' && item.parentCategoryId === input.categoryId,
  );
  const generalError =
    failure !== null && failure.field === undefined ? failure : null;

  return (
    <form
      aria-label={`Registrar que aconteceu: ${label}`}
      className="account-form realization-panel"
      noValidate
      onSubmit={(event) => {
        startReview(event, data, input);
      }}
    >
      <p className="form-message warning" role="note">
        {RECORD_ONLY_NOTE}
      </p>
      {data.classificationCleared && (
        <p className="account-note">{CLASSIFICATION_CLEARED}</p>
      )}
      <label htmlFor={`${prefix}-account`}>Conta</label>
      <select
        {...fieldState('account')}
        aria-required="true"
        disabled={busy}
        id={`${prefix}-account`}
        onChange={(event) => {
          update({ accountId: event.target.value });
        }}
        value={input.accountId}
      >
        <option value="">Escolha a conta</option>
        {data.accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {account.name}
          </option>
        ))}
      </select>
      {fieldError('account')}
      <label htmlFor={`${prefix}-amount`}>Valor ({detail.currencyCode})</label>
      <input
        {...fieldState('amount')}
        aria-required="true"
        disabled={busy}
        id={`${prefix}-amount`}
        inputMode="decimal"
        onChange={(event) => {
          update({ amount: event.target.value });
        }}
        value={input.amount}
      />
      {fieldError('amount')}
      <label htmlFor={`${prefix}-occurred-on`}>Data em que aconteceu</label>
      <input
        {...fieldState('occurred-on')}
        aria-required="true"
        disabled={busy}
        id={`${prefix}-occurred-on`}
        max={data.today}
        onChange={(event) => {
          update({ occurredOn: event.target.value });
        }}
        type="date"
        value={input.occurredOn}
      />
      {fieldError('occurred-on')}
      <label htmlFor={`${prefix}-description`}>Descrição (opcional)</label>
      <input
        {...fieldState('description')}
        disabled={busy}
        id={`${prefix}-description`}
        maxLength={255}
        onChange={(event) => {
          update({ description: event.target.value });
        }}
        value={input.description}
      />
      {fieldError('description')}
      {parents.length > 0 && (
        <>
          <label htmlFor={`${prefix}-category`}>Categoria (opcional)</label>
          <select
            disabled={busy}
            id={`${prefix}-category`}
            onChange={(event) => {
              update({ categoryId: event.target.value, subcategoryId: '' });
            }}
            value={input.categoryId}
          >
            <option value="">Sem categoria</option>
            {parents.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </>
      )}
      {children.length > 0 && (
        <>
          <label htmlFor={`${prefix}-subcategory`}>
            Subcategoria (opcional)
          </label>
          <select
            disabled={busy}
            id={`${prefix}-subcategory`}
            onChange={(event) => {
              update({ subcategoryId: event.target.value });
            }}
            value={input.subcategoryId}
          >
            <option value="">Sem subcategoria</option>
            {children.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </>
      )}
      {data.costCenters.length > 0 && (
        <>
          <label htmlFor={`${prefix}-cost-center`}>
            Centro de custo (opcional)
          </label>
          <select
            disabled={busy}
            id={`${prefix}-cost-center`}
            onChange={(event) => {
              update({ costCenterId: event.target.value });
            }}
            value={input.costCenterId}
          >
            <option value="">Sem centro de custo</option>
            {data.costCenters.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </>
      )}
      {detail.counterpartyId === null && (
        <>
          <label htmlFor={`${prefix}-counterparty`}>
            Contraparte (opcional)
          </label>
          <input
            {...fieldState('counterparty')}
            disabled={busy}
            id={`${prefix}-counterparty`}
            maxLength={200}
            onChange={(event) => {
              update({ counterpartyName: event.target.value });
            }}
            value={input.counterpartyName}
          />
          {fieldError('counterparty')}
        </>
      )}
      {review === null ? (
        <div className="account-actions">
          <button disabled={busy} type="submit">
            Revisar registro
          </button>
          <button disabled={busy} onClick={onCancel} type="button">
            Cancelar
          </button>
        </div>
      ) : (
        <div
          aria-labelledby={`${prefix}-effect`}
          className="confirm-panel"
          role="group"
        >
          <p id={`${prefix}-effect`}>{review.effect}</p>
          <div className="account-actions">
            <button
              aria-describedby={`${prefix}-effect`}
              disabled={busy}
              id={`${prefix}-confirm`}
              onClick={() => void confirm(data, review.body)}
              type="button"
            >
              Confirmar registro
            </button>
            <button
              disabled={busy}
              onClick={() => {
                setReview(null);
                pendingFocus.current = `${prefix}-account`;
              }}
              type="button"
            >
              Voltar e editar
            </button>
            <button disabled={busy} onClick={onCancel} type="button">
              Cancelar
            </button>
          </div>
        </div>
      )}
      {busy && <p role="status">Registrando…</p>}
      {generalError !== null && (
        <p
          className="form-message error"
          id={`${prefix}-error`}
          role="alert"
          tabIndex={-1}
        >
          {generalError.text}{' '}
          {failureActions(
            generalError,
            review === null ? null : () => void confirm(data, review.body),
          )}
        </p>
      )}
    </form>
  );
}
