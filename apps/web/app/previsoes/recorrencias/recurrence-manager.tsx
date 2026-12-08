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
} from '../../accounts/account-contract';
import {
  buildCreateBody,
  buildReviseBody,
  earliestChange,
  editInputOf,
  errorField,
  customUnitLabels,
  endText,
  formatAmount,
  formatCivilDate,
  frequencyLabels,
  frequencyText,
  isRecurrenceList,
  isCivilDate,
  isSubscription,
  isRecurrencePreview,
  kindLabels,
  localToday,
  missingDayLabels,
  ruleStatus,
  scheduledChanges,
  SUBSCRIPTION_LABEL,
  usesMonths,
  versionInEffect,
  type CreateRecurrenceBody,
  type CustomUnit,
  type EditInput,
  type EndMode,
  type Frequency,
  type MissingDayPolicy,
  type RecurrenceView,
} from './recurrence-presentation';

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'unavailable';
/**
 * A message lives next to what caused it: `page` (top of the list), `create`
 * (the form), `review`, `rule:<id>` (the card) or `edit:<id>` (the edit form).
 * `field` is the input the error refers to.
 */
type Message = Readonly<{
  kind: 'error' | 'status';
  text: string;
  scope: string;
  field?: string;
}>;
type Confirming = Readonly<{ ruleId: string; action: 'end' | 'trash' }>;
type Option = Readonly<{ id: string; name: string }>;
type CategoryOption = Readonly<{
  id: string;
  name: string;
  parentCategoryId: string | null;
}>;
type LifecycleAction = 'end' | 'trash' | 'restore';
type ScheduleAction = 'pause' | 'resume';
type View = 'current' | 'trashed';
type Editing = Readonly<{ ruleId: string; input: EditInput }>;
type PreviewState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'ready'; dates: readonly string[] }>
  | Readonly<{ status: 'error'; text: string }>;

const previewErrors: Readonly<Record<number, string>> = {
  400: 'Não foi possível calcular a prévia: confira os dados informados.',
  401: 'Seu acesso expirou. Entre novamente para ver a prévia.',
  422: 'Não foi possível calcular a prévia: a combinação é impossível (por exemplo, data final antes do início) ou a conta, a categoria ou o centro de custo não está disponível.',
};

const currencies = ['BRL', 'USD', 'EUR'] as const;
const STALE = 'A regra mudou; recarregue a página e tente novamente.';
const RECORD_ONLY =
  'A Seshat apenas registra; nenhuma recorrência executa pagamentos ou recebimentos.';

const createErrors: Readonly<Record<number, string>> = {
  400: 'Confira os dados informados e tente novamente.',
  401: 'Seu acesso expirou. Entre novamente para registrar a recorrência.',
  409: 'Esta recorrência já foi enviada com outros dados. Revise e confirme novamente.',
  422: 'Não foi possível registrar: a combinação é impossível (por exemplo, data final antes do início ou data final junto com quantidade) ou a conta, a categoria ou o centro de custo não está disponível.',
};

const confirmTexts: Readonly<
  Record<Confirming['action'], Readonly<{ text: string; button: string }>>
> = {
  end: {
    button: 'Confirmar encerramento',
    text: 'Encerrar é irreversível: a recorrência deixa de prever ocorrências depois de hoje e não pode ser reaberta (restaurar da lixeira a mantém encerrada).',
  },
  trash: {
    button: 'Confirmar e mover para a lixeira',
    text: 'A recorrência vai para a lixeira e deixa de aparecer na previsão. Você pode restaurá-la depois.',
  },
};

function messageId(scope: string): string {
  return `feedback-${scope.replace(':', '-')}`;
}

const changeErrors: Readonly<Record<ScheduleAction | LifecycleAction, string>> =
  {
    end: 'Não foi possível encerrar: só uma recorrência ativa pode ser encerrada.',
    pause:
      'Não foi possível pausar: a recorrência já está pausada, não está ativa ou a data é anterior à data de início ou à última alteração.',
    restore: 'Não foi possível restaurar: a recorrência não está na lixeira.',
    resume:
      'Não foi possível retomar: a recorrência não está pausada, não está ativa ou a data é anterior à pausa.',
    trash: 'Não foi possível mover para a lixeira.',
  };

const doneMessages: Readonly<Record<ScheduleAction | LifecycleAction, string>> =
  {
    end: 'Recorrência encerrada',
    pause: 'Recorrência pausada',
    restore: 'Recorrência restaurada',
    resume: 'Recorrência retomada',
    trash: 'Recorrência movida para a lixeira',
  };

function lifecycleActions(
  rule: RecurrenceView,
): readonly Readonly<{ action: LifecycleAction; label: string }>[] {
  switch (rule.lifecycle) {
    case 'active':
      return [
        { action: 'end', label: 'Encerrar' },
        { action: 'trash', label: 'Mover para a lixeira' },
      ];
    case 'ended':
      return [{ action: 'trash', label: 'Mover para a lixeira' }];
    case 'trashed':
      return [{ action: 'restore', label: 'Restaurar' }];
  }
}

function isOptionList(value: unknown): value is CategoryOption[] {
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

function OccurrenceList({
  dates,
  label,
}: Readonly<{ dates: readonly string[]; label: string }>): ReactNode {
  if (dates.length === 0)
    return <p>Nenhuma ocorrência prevista nos próximos 12 meses.</p>;
  return (
    <ol aria-label={label}>
      {dates.map((date) => (
        <li key={date}>{formatCivilDate(date)}</li>
      ))}
    </ol>
  );
}

/**
 * Recurrence rules (US-059). A rule only projects expected events: Seshat
 * Finance never pays, transfers or receives anything because of it.
 */
export function RecurrenceManager(): ReactNode {
  const [state, setState] = useState<LoadState>('loading');
  const [rules, setRules] = useState<readonly RecurrenceView[]>([]);
  const [accounts, setAccounts] = useState<readonly Account[]>([]);
  const [categories, setCategories] = useState<readonly CategoryOption[]>([]);
  const [costCenters, setCostCenters] = useState<readonly Option[]>([]);
  const [creating, setCreating] = useState(false);
  const [review, setReview] = useState<CreateRecurrenceBody | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ status: 'loading' });
  const [kind, setKind] = useState<'expense' | 'income'>('expense');
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState<string>('BRL');
  const [mandatory, setMandatory] = useState(true);
  const [subscription, setSubscription] = useState(false);
  const [frequency, setFrequency] = useState<Frequency>('monthly');
  const [intervalCount, setIntervalCount] = useState('1');
  const [customUnit, setCustomUnit] = useState<CustomUnit>('day');
  const [startOn, setStartOn] = useState('');
  const [endMode, setEndMode] = useState<EndMode>('none');
  const [endOn, setEndOn] = useState('');
  const [occurrenceCount, setOccurrenceCount] = useState('');
  const [missingDayPolicy, setMissingDayPolicy] =
    useState<MissingDayPolicy>('last-valid-day');
  const [accountId, setAccountId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [subcategoryId, setSubcategoryId] = useState('');
  const [costCenterId, setCostCenterId] = useState('');
  const [counterpartyName, setCounterpartyName] = useState('');
  const [changeDates, setChangeDates] = useState<
    Readonly<Record<string, string>>
  >({});
  const [view, setView] = useState<View>('current');
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  // Id of the element to focus after the next render (R-08, B-01).
  const pendingFocus = useRef<string | null>(null);
  const keyRef = useRef<string>(crypto.randomUUID());
  const today = localToday();

  useEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    const element = document.getElementById(id);
    if (element !== null) {
      element.focus();
      pendingFocus.current = null;
    }
  });

  function focusLater(id: string): void {
    pendingFocus.current = id;
  }

  function say(
    scope: string,
    kind: Message['kind'],
    text: string,
    field?: string,
  ): void {
    setMessage(
      field === undefined
        ? { kind, scope, text }
        : { field, kind, scope, text },
    );
    if (field !== undefined) focusLater(field);
    else if (kind === 'error') focusLater(messageId(scope));
  }

  /** aria-invalid and the error description on the field an error names. */
  function fieldState(
    id: string,
    hint?: string,
  ): Readonly<{
    'aria-describedby'?: string;
    'aria-invalid'?: true;
  }> {
    const errorScope =
      message?.kind === 'error' && message.field === id ? message.scope : null;
    const invalid = errorScope !== null;
    const describedBy = [
      hint,
      errorScope === null ? undefined : messageId(errorScope),
    ]
      .filter((item) => item !== undefined)
      .join(' ');
    return {
      ...(describedBy === '' ? {} : { 'aria-describedby': describedBy }),
      ...(invalid ? { 'aria-invalid': true } : {}),
    };
  }

  /** An error about one field is shown right below that field. */
  function fieldError(id: string): ReactNode {
    if (message?.kind !== 'error' || message.field !== id) return null;
    return (
      <p
        className="form-message error"
        id={messageId(message.scope)}
        role="alert"
      >
        {message.text}
      </p>
    );
  }

  /** Correcting the value clears the error that pointed at the field. */
  function clearFieldError(): void {
    if (message?.kind === 'error' && message.field !== undefined)
      setMessage(null);
  }

  function feedback(scope: string): ReactNode {
    if (message?.scope !== scope) return null;
    if (message.kind === 'error' && message.field !== undefined) return null;
    return (
      <p
        className={
          message.kind === 'error' ? 'form-message error' : 'form-message'
        }
        id={messageId(scope)}
        role={message.kind === 'error' ? 'alert' : 'status'}
        tabIndex={-1}
      >
        {message.text}
      </p>
    );
  }

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(
        view === 'trashed'
          ? '/api/recurrences?lifecycle=trashed'
          : '/api/recurrences',
        { cache: 'no-store' },
      );
      if (response.status === 401) {
        setState('unauthorized');
        return;
      }
      const data: unknown = response.ok ? await response.json() : null;
      if (!isRecurrenceList(data)) {
        setState('unavailable');
        return;
      }
      setRules(data);
      setState('ready');
    } catch {
      setState('unavailable');
    }
  }, [view]);

  const loadOptions = useCallback(async (): Promise<void> => {
    const read = async (url: string): Promise<unknown> => {
      try {
        const response = await fetch(url, { cache: 'no-store' });
        return response.ok ? await response.json() : null;
      } catch {
        return null;
      }
    };
    const [accountData, categoryData, costCenterData] = await Promise.all([
      read('/api/accounts?lifecycle=active'),
      read('/api/categories'),
      read('/api/cost-centers'),
    ]);
    setAccounts(
      Array.isArray(accountData)
        ? accountData.filter(isAccountWithBalance).map(({ account }) => account)
        : [],
    );
    setCategories(isOptionList(categoryData) ? categoryData : []);
    setCostCenters(isOptionList(costCenterData) ? costCenterData : []);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (creating) void loadOptions();
  }, [creating, loadOptions]);

  // The API computes the dates once per review step (never on keystrokes).
  useEffect(() => {
    if (review === null) return undefined;
    const controller = new AbortController();
    setPreview({ status: 'loading' });
    void (async (): Promise<void> => {
      try {
        const response = await fetch('/api/recurrences/preview', {
          body: JSON.stringify(review),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST',
          signal: controller.signal,
        });
        const data: unknown = response.ok ? await response.json() : null;
        if (controller.signal.aborted) return;
        if (!response.ok || !isRecurrencePreview(data)) {
          setPreview({
            status: 'error',
            text:
              previewErrors[response.status] ??
              'Prévia indisponível no momento. Você ainda pode confirmar a recorrência.',
          });
          return;
        }
        setPreview({ dates: data.occurrences, status: 'ready' });
      } catch {
        if (!controller.signal.aborted)
          setPreview({
            status: 'error',
            text: 'Prévia indisponível no momento. Você ainda pode confirmar a recorrência.',
          });
      }
    })();
    return () => {
      controller.abort();
    };
  }, [review]);

  const parents = categories.filter((item) => item.parentCategoryId === null);
  const children = categories.filter(
    (item) => categoryId !== '' && item.parentCategoryId === categoryId,
  );
  const monthBased = usesMonths(
    frequency,
    frequency === 'custom' ? customUnit : null,
  );

  function resetForm(): void {
    setKind('expense');
    setDescription('');
    setAmount('');
    setCurrency('BRL');
    setMandatory(true);
    setSubscription(false);
    setFrequency('monthly');
    setIntervalCount('1');
    setCustomUnit('day');
    setStartOn('');
    setEndMode('none');
    setEndOn('');
    setOccurrenceCount('');
    setMissingDayPolicy('last-valid-day');
    setAccountId('');
    setCategoryId('');
    setSubcategoryId('');
    setCostCenterId('');
    setCounterpartyName('');
    setReview(null);
  }

  function startReview(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    const body = buildCreateBody({
      accountId,
      amount,
      categoryId,
      costCenterId,
      counterpartyName,
      currencyCode: currency,
      customUnit,
      description,
      endMode,
      endOn,
      frequency,
      intervalCount,
      kind,
      mandatory,
      missingDayPolicy,
      occurrenceCount,
      startOn,
      subcategoryId,
      subscription,
    });
    if (typeof body === 'string') {
      const field = errorField(body);
      say(
        'create',
        'error',
        body,
        field === null ? undefined : `recurrence-${field}`,
      );
      return;
    }
    // One key per confirmation attempt: a retry of the same review reuses it.
    keyRef.current = crypto.randomUUID();
    setMessage(null);
    setReview(body);
    focusLater('recurrence-review-title');
  }

  async function confirm(body: CreateRecurrenceBody): Promise<void> {
    setBusy(true);
    try {
      const response = await fetch('/api/recurrences', {
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': keyRef.current,
        },
        method: 'POST',
      });
      if (!response.ok) {
        say(
          'review',
          'error',
          createErrors[response.status] ??
            'Não foi possível registrar a recorrência. Tente novamente.',
        );
        return;
      }
      setCreating(false);
      resetForm();
      await load();
      say('page', 'status', `Recorrência registrada: ${body.description}`);
      focusLater(messageId('page'));
    } catch {
      say(
        'review',
        'error',
        'Não foi possível registrar a recorrência. Tente novamente.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function send(
    rule: RecurrenceView,
    action: ScheduleAction | LifecycleAction,
  ): Promise<void> {
    const schedule = action === 'pause' || action === 'resume';
    const from = changeDates[rule.id] ?? earliestChange(rule, today);
    const scope = `rule:${rule.id}`;
    if (schedule && !isCivilDate(from)) {
      say(
        scope,
        'error',
        action === 'pause'
          ? 'Informe a data a partir da qual a recorrência fica pausada.'
          : 'Informe a data a partir da qual a recorrência é retomada.',
        `recurrence-${rule.id}-from`,
      );
      return;
    }
    setConfirming(null);
    setBusy(true);
    try {
      const response = await fetch(
        schedule
          ? `/api/recurrences/${rule.id}/${action}`
          : `/api/recurrences/${rule.id}/lifecycle`,
        {
          body: JSON.stringify(schedule ? { from } : { action }),
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(rule.version),
          },
          method: 'POST',
        },
      );
      await load();
      if (response.ok) {
        setChangeDates((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([id]) => id !== rule.id),
          ),
        );
        // Trash and restore move the card to the other list.
        const leaves = action === 'trash' || action === 'restore';
        say(
          leaves ? 'page' : scope,
          'status',
          `${doneMessages[action]}: ${rule.current.description}`,
        );
        focusLater(leaves ? messageId('page') : `recurrence-${rule.id}-title`);
      } else if (response.status === 409 || response.status === 428) {
        say(scope, 'error', STALE);
      } else if (response.status === 422) {
        say(scope, 'error', changeErrors[action]);
      } else {
        say(
          scope,
          'error',
          'Não foi possível alterar a recorrência. Confira a data e tente novamente.',
        );
      }
    } catch {
      say(scope, 'error', 'Não foi possível alterar a recorrência.');
    } finally {
      setBusy(false);
    }
  }

  function updateEdit(patch: Partial<EditInput>): void {
    setEditing((current) =>
      current === null
        ? null
        : { ...current, input: { ...current.input, ...patch } },
    );
  }

  async function saveEdit(
    event: SyntheticEvent<HTMLFormElement>,
    rule: RecurrenceView,
    input: EditInput,
  ): Promise<void> {
    event.preventDefault();
    const body = buildReviseBody(input, rule, earliestChange(rule, today));
    const scope = `edit:${rule.id}`;
    if (typeof body === 'string') {
      const field = errorField(body);
      say(
        scope,
        'error',
        body,
        field === null ? undefined : `recurrence-${rule.id}-edit-${field}`,
      );
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/api/recurrences/${rule.id}`, {
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(rule.version),
        },
        method: 'PATCH',
      });
      if (response.ok) {
        setEditing(null);
        await load();
        say(
          `rule:${rule.id}`,
          'status',
          `Recorrência alterada a partir de ${formatCivilDate(input.effectiveFrom)}: ${body.description ?? rule.current.description}`,
        );
        focusLater(`recurrence-${rule.id}-title`);
        return;
      }
      say(
        scope,
        'error',
        response.status === 409 || response.status === 428
          ? STALE
          : response.status === 422
            ? 'Não foi possível alterar: a data precisa ser hoje ou depois da última alteração, o término precisa ser possível e a moeda deve ser a mesma da conta vinculada.'
            : 'Não foi possível alterar a recorrência. Confira os dados e tente novamente.',
      );
    } catch {
      say(scope, 'error', 'Não foi possível alterar a recorrência.');
    } finally {
      setBusy(false);
    }
  }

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
        <Link href="/investimentos">Investimentos</Link>
        <Link href="/previsoes">Previsões</Link>
        <Link href="/previsoes/eventos">Eventos futuros</Link>
        <Link href="/preferencias">Preferências</Link>
      </header>
      <main
        className="accounts-page forecast-page"
        id="main-content"
        tabIndex={-1}
      >
        <nav aria-label="Trilha de navegação">
          <span className="section-label">
            <Link href="/previsoes">Previsões</Link> › Recorrências
          </span>
        </nav>
        <div className="accounts-heading">
          <div>
            <h1>Recorrências</h1>
            <p>
              Cadastre receitas e despesas que se repetem para prever as
              próximas ocorrências. {RECORD_ONLY} Ocorrências previstas não
              entram no saldo.
            </p>
          </div>
          {!creating && state === 'ready' && (
            <button
              id="recurrence-new"
              onClick={() => {
                setCreating(true);
                setMessage(null);
                focusLater('recurrence-kind');
              }}
              type="button"
            >
              Nova recorrência
            </button>
          )}
        </div>
        <div
          aria-label="Filtrar recorrências"
          className="account-filters"
          role="group"
        >
          {(
            [
              ['current', 'Ativas e encerradas'],
              ['trashed', 'Lixeira'],
            ] as const
          ).map(([key, label]) => (
            <button
              aria-pressed={view === key}
              className={view === key ? 'selected' : ''}
              key={key}
              onClick={() => {
                setView(key);
                setEditing(null);
                setConfirming(null);
                setMessage(null);
                setState('loading');
              }}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>
        {feedback('page')}
        {creating && review === null && (
          <form
            aria-label="Nova recorrência"
            className="account-form"
            noValidate
            onChange={clearFieldError}
            onSubmit={startReview}
          >
            <label htmlFor="recurrence-kind">Tipo</label>
            <select
              id="recurrence-kind"
              onChange={(event) => {
                setKind(event.target.value as 'expense' | 'income');
              }}
              value={kind}
            >
              <option value="expense">Despesa</option>
              <option value="income">Receita</option>
            </select>
            <label htmlFor="recurrence-description">Descrição</label>
            <input
              {...fieldState('recurrence-description')}
              aria-required="true"
              id="recurrence-description"
              maxLength={255}
              onChange={(event) => {
                setDescription(event.target.value);
              }}
              value={description}
            />
            {fieldError('recurrence-description')}
            <label htmlFor="recurrence-amount">Valor</label>
            <input
              {...fieldState('recurrence-amount', 'recurrence-amount-hint')}
              aria-required="true"
              id="recurrence-amount"
              inputMode="decimal"
              onChange={(event) => {
                setAmount(event.target.value);
              }}
              value={amount}
            />
            {fieldError('recurrence-amount')}
            <p className="account-note" id="recurrence-amount-hint">
              Use vírgula para os centavos, por exemplo 1.500,00.
            </p>
            <label htmlFor="recurrence-currency">Moeda</label>
            <select
              {...fieldState('recurrence-currency')}
              id="recurrence-currency"
              onChange={(event) => {
                setCurrency(event.target.value);
              }}
              value={currency}
            >
              {currencies.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
            {fieldError('recurrence-currency')}
            <label htmlFor="recurrence-mandatory">Obrigatoriedade</label>
            <select
              id="recurrence-mandatory"
              onChange={(event) => {
                setMandatory(event.target.value === 'mandatory');
              }}
              value={mandatory ? 'mandatory' : 'optional'}
            >
              <option value="mandatory">Obrigatória</option>
              <option value="optional">Opcional</option>
            </select>
            <label className="scenario-checkbox">
              <input
                checked={subscription}
                id="recurrence-subscription"
                onChange={(event) => {
                  setSubscription(event.target.checked);
                }}
                type="checkbox"
              />{' '}
              {SUBSCRIPTION_LABEL}
            </label>
            <label htmlFor="recurrence-frequency">Frequência</label>
            <select
              id="recurrence-frequency"
              onChange={(event) => {
                setFrequency(event.target.value as Frequency);
              }}
              value={frequency}
            >
              {Object.entries(frequencyLabels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            {frequency === 'custom' && (
              <>
                <label htmlFor="recurrence-interval">Repetir a cada</label>
                <input
                  {...fieldState('recurrence-interval')}
                  id="recurrence-interval"
                  inputMode="numeric"
                  onChange={(event) => {
                    setIntervalCount(event.target.value);
                  }}
                  value={intervalCount}
                />
                {fieldError('recurrence-interval')}
                <label htmlFor="recurrence-unit">Unidade</label>
                <select
                  id="recurrence-unit"
                  onChange={(event) => {
                    setCustomUnit(event.target.value as CustomUnit);
                  }}
                  value={customUnit}
                >
                  {Object.entries(customUnitLabels).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label.many}
                    </option>
                  ))}
                </select>
              </>
            )}
            <label htmlFor="recurrence-start">Data de início</label>
            <input
              {...fieldState('recurrence-start', 'recurrence-start-hint')}
              aria-required="true"
              id="recurrence-start"
              onChange={(event) => {
                setStartOn(event.target.value);
              }}
              type="date"
              value={startOn}
            />
            {fieldError('recurrence-start')}
            <p className="account-note" id="recurrence-start-hint">
              A data de início é a primeira ocorrência e não muda depois do
              cadastro.
            </p>
            <label htmlFor="recurrence-end-mode">Término</label>
            <select
              id="recurrence-end-mode"
              onChange={(event) => {
                setEndMode(event.target.value as EndMode);
              }}
              value={endMode}
            >
              <option value="none">Sem data final</option>
              <option value="date">Até uma data final</option>
              <option value="count">
                Depois de uma quantidade de ocorrências
              </option>
            </select>
            {endMode === 'date' && (
              <>
                <label htmlFor="recurrence-end-on">Data final</label>
                <input
                  {...fieldState('recurrence-end-on')}
                  id="recurrence-end-on"
                  onChange={(event) => {
                    setEndOn(event.target.value);
                  }}
                  type="date"
                  value={endOn}
                />
                {fieldError('recurrence-end-on')}
              </>
            )}
            {endMode === 'count' && (
              <>
                <label htmlFor="recurrence-count">
                  Quantidade de ocorrências
                </label>
                <input
                  {...fieldState('recurrence-count')}
                  id="recurrence-count"
                  inputMode="numeric"
                  onChange={(event) => {
                    setOccurrenceCount(event.target.value);
                  }}
                  value={occurrenceCount}
                />
                {fieldError('recurrence-count')}
              </>
            )}
            <p className="account-note">
              Os limites são inclusivos: a data final conta se cair numa
              ocorrência, e a quantidade inclui as datas pausadas ou puladas.
            </p>
            {monthBased && (
              <>
                <label htmlFor="recurrence-missing-day">
                  Dia inexistente no mês
                </label>
                <select
                  aria-describedby="recurrence-missing-day-hint"
                  id="recurrence-missing-day"
                  onChange={(event) => {
                    setMissingDayPolicy(event.target.value as MissingDayPolicy);
                  }}
                  value={missingDayPolicy}
                >
                  {Object.entries(missingDayLabels).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
                <p className="account-note" id="recurrence-missing-day-hint">
                  Quando o dia de início não existe no mês (por exemplo, 31 em
                  fevereiro), use o último dia válido (28 ou 29) ou pule aquele
                  mês. A série sempre volta ao dia de início nos meses
                  seguintes.
                </p>
              </>
            )}
            <label htmlFor="recurrence-account">Conta (opcional)</label>
            <select
              id="recurrence-account"
              onChange={(event) => {
                const id = event.target.value;
                setAccountId(id);
                const account = accounts.find((item) => item.id === id);
                if (
                  account !== undefined &&
                  (currencies as readonly string[]).includes(
                    account.currencyCode,
                  )
                )
                  setCurrency(account.currencyCode);
              }}
              value={accountId}
            >
              <option value="">Sem conta</option>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name} ({account.currencyCode})
                </option>
              ))}
            </select>
            <label htmlFor="recurrence-category">Categoria (opcional)</label>
            <select
              id="recurrence-category"
              onChange={(event) => {
                setCategoryId(event.target.value);
                setSubcategoryId('');
              }}
              value={categoryId}
            >
              <option value="">Sem categoria</option>
              {parents.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
            {children.length > 0 && (
              <>
                <label htmlFor="recurrence-subcategory">
                  Subcategoria (opcional)
                </label>
                <select
                  id="recurrence-subcategory"
                  onChange={(event) => {
                    setSubcategoryId(event.target.value);
                  }}
                  value={subcategoryId}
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
            <label htmlFor="recurrence-cost-center">
              Centro de custo (opcional)
            </label>
            <select
              id="recurrence-cost-center"
              onChange={(event) => {
                setCostCenterId(event.target.value);
              }}
              value={costCenterId}
            >
              <option value="">Sem centro de custo</option>
              {costCenters.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
            <label htmlFor="recurrence-counterparty">
              Contraparte (opcional)
            </label>
            <input
              id="recurrence-counterparty"
              maxLength={120}
              onChange={(event) => {
                setCounterpartyName(event.target.value);
              }}
              value={counterpartyName}
            />
            {feedback('create')}
            <div className="account-actions">
              <button disabled={busy} type="submit">
                Revisar recorrência
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  setCreating(false);
                  setMessage(null);
                  resetForm();
                  focusLater('recurrence-new');
                }}
                type="button"
              >
                Cancelar
              </button>
            </div>
          </form>
        )}
        {creating && review !== null && (
          <section
            aria-labelledby="recurrence-review-title"
            className="account-form"
          >
            <h2 id="recurrence-review-title" tabIndex={-1}>
              Confira antes de confirmar
            </h2>
            <dl>
              <dt>Recorrência</dt>
              <dd>
                {review.description} · {kindLabels[review.kind]} ·{' '}
                {review.mandatory ? 'Obrigatória' : 'Opcional'}
                {review.subscription === true && ` · ${SUBSCRIPTION_LABEL}`}
              </dd>
              <dt>Valor</dt>
              <dd>{formatAmount(review.amount, review.currencyCode)}</dd>
              <dt>Frequência</dt>
              <dd>
                {frequencyText({
                  customUnit: review.customUnit ?? null,
                  frequency: review.frequency,
                  intervalCount: review.intervalCount ?? 1,
                })}
                , a partir de {formatCivilDate(review.startOn)}
              </dd>
              <dt>Limite</dt>
              <dd>
                {endText({
                  endOn: review.endOn ?? null,
                  occurrenceCount: review.occurrenceCount ?? null,
                })}
              </dd>
              {usesMonths(review.frequency, review.customUnit ?? null) && (
                <>
                  <dt>Dia inexistente no mês</dt>
                  <dd>
                    {
                      missingDayLabels[
                        review.missingDayPolicy ?? 'last-valid-day'
                      ]
                    }
                  </dd>
                </>
              )}
              <dt>Próxima ocorrência</dt>
              <dd>
                {preview.status === 'ready'
                  ? preview.dates[0] === undefined
                    ? 'Nenhuma nos próximos 12 meses'
                    : formatCivilDate(preview.dates[0])
                  : preview.status === 'loading'
                    ? 'Calculando…'
                    : 'Indisponível'}
              </dd>
            </dl>
            <h3>Próximas ocorrências previstas</h3>
            {preview.status === 'loading' && (
              <p role="status">Calculando as próximas ocorrências…</p>
            )}
            {preview.status === 'error' && (
              <p className="form-message error" role="alert">
                {preview.text}
              </p>
            )}
            {preview.status === 'ready' && (
              <OccurrenceList
                dates={preview.dates}
                label="Próximas ocorrências previstas"
              />
            )}
            <p className="account-note">
              Os limites são inclusivos: a data de início é a primeira
              ocorrência e a quantidade conta todas as datas da série. Depois de
              registrar, você pode pausar a partir de uma data: as datas
              pausadas deixam de aparecer na previsão, mas continuam contando na
              quantidade.
            </p>
            <p className="form-message warning" role="note">
              {RECORD_ONLY}
            </p>
            {feedback('review')}
            <div className="account-actions">
              <button
                disabled={busy}
                onClick={() => void confirm(review)}
                type="button"
              >
                Confirmar recorrência
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  setReview(null);
                  setMessage(null);
                  focusLater('recurrence-kind');
                }}
                type="button"
              >
                Voltar e editar
              </button>
            </div>
          </section>
        )}
        {state === 'loading' && <p>Carregando recorrências…</p>}
        {state === 'unauthorized' && (
          <p role="alert">
            Seu acesso expirou. <Link href="/entrar">Entre novamente</Link> para
            consultar suas recorrências.
          </p>
        )}
        {state === 'unavailable' && (
          <p role="alert">
            Recorrências indisponíveis no momento.{' '}
            <button
              onClick={() => {
                setState('loading');
                void load();
              }}
              type="button"
            >
              Tentar novamente
            </button>
          </p>
        )}
        {state === 'ready' && rules.length === 0 && !creating && (
          <p>
            {view === 'trashed'
              ? 'Nenhuma recorrência na lixeira.'
              : 'Nenhuma recorrência registrada.'}
          </p>
        )}
        {state === 'ready' && rules.length > 0 && (
          <ul aria-label="Recorrências" className="recurrence-list">
            {rules.map((rule) => {
              const status = ruleStatus(rule, today);
              const terms = versionInEffect(rule, today);
              const changes = scheduledChanges(rule, today);
              const paused = rule.current.status === 'paused';
              const asking =
                confirming?.ruleId === rule.id ? confirming.action : null;
              const dateId = `recurrence-${rule.id}-from`;
              const defaultFrom = earliestChange(rule, today);
              const edit = editing?.ruleId === rule.id ? editing.input : null;
              const editPrefix = `recurrence-${rule.id}-edit`;
              return (
                <li className="recurrence-card" key={rule.id}>
                  <h2 id={`recurrence-${rule.id}-title`} tabIndex={-1}>
                    {terms.description}
                  </h2>
                  <p>
                    {kindLabels[terms.kind]} ·{' '}
                    {formatAmount(terms.amount, terms.currencyCode)} ·{' '}
                    {frequencyText(terms)} ·{' '}
                    {terms.mandatory ? 'Obrigatória' : 'Opcional'}
                    {isSubscription(terms) && (
                      <span className="forecast-entry-badge">
                        {SUBSCRIPTION_LABEL}
                      </span>
                    )}
                  </p>
                  <p>
                    Situação: <strong>{status.label}</strong>
                    {status.detail !== null && ` (${status.detail})`}
                  </p>
                  <p>
                    Início em {formatCivilDate(rule.startOn)} · {endText(terms)}
                  </p>
                  {changes.length > 0 && (
                    <>
                      <h3>Alterações agendadas</h3>
                      <ul
                        aria-label={`Alterações agendadas de ${terms.description}`}
                      >
                        {changes.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  {rule.lifecycle === 'active' && (
                    <>
                      <h3>Próximas ocorrências</h3>
                      <OccurrenceList
                        dates={rule.nextOccurrences}
                        label={`Próximas ocorrências de ${terms.description}`}
                      />
                      <label htmlFor={dateId}>
                        {paused ? 'Retomar a partir de' : 'Pausar a partir de'}
                      </label>
                      <input
                        {...fieldState(dateId)}
                        id={dateId}
                        min={defaultFrom}
                        onChange={(event) => {
                          setChangeDates((current) => ({
                            ...current,
                            [rule.id]: event.target.value,
                          }));
                        }}
                        type="date"
                        value={changeDates[rule.id] ?? defaultFrom}
                      />
                      {fieldError(dateId)}
                    </>
                  )}
                  {feedback(`rule:${rule.id}`)}
                  <div className="account-actions">
                    {rule.lifecycle === 'active' && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void send(rule, paused ? 'resume' : 'pause')
                        }
                        type="button"
                      >
                        {paused ? 'Retomar' : 'Pausar'}
                      </button>
                    )}
                    {rule.lifecycle === 'active' && edit === null && (
                      <button
                        disabled={busy}
                        id={`recurrence-${rule.id}-edit-button`}
                        onClick={() => {
                          setMessage(null);
                          setConfirming(null);
                          setEditing({
                            input: editInputOf(rule, defaultFrom),
                            ruleId: rule.id,
                          });
                          focusLater(`${editPrefix}-from`);
                        }}
                        type="button"
                      >
                        Editar
                      </button>
                    )}
                    {lifecycleActions(rule).map((item) => (
                      <button
                        aria-expanded={
                          item.action === 'restore'
                            ? undefined
                            : asking === item.action
                        }
                        disabled={busy}
                        id={`recurrence-${rule.id}-${item.action}`}
                        key={item.action}
                        onClick={() => {
                          const action = item.action;
                          if (action === 'restore') {
                            void send(rule, action);
                            return;
                          }
                          setMessage(null);
                          setConfirming({ action, ruleId: rule.id });
                          focusLater(`recurrence-${rule.id}-confirm`);
                        }}
                        type="button"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  {asking !== null && (
                    <div
                      aria-labelledby={`recurrence-${rule.id}-confirm-text`}
                      className="confirm-panel"
                      role="group"
                    >
                      <p id={`recurrence-${rule.id}-confirm-text`}>
                        {confirmTexts[asking].text}
                      </p>
                      <div className="account-actions">
                        <button
                          disabled={busy}
                          id={`recurrence-${rule.id}-confirm`}
                          onClick={() => void send(rule, asking)}
                          type="button"
                        >
                          {confirmTexts[asking].button}
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => {
                            setConfirming(null);
                            focusLater(`recurrence-${rule.id}-${asking}`);
                          }}
                          type="button"
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  )}
                  {edit !== null && (
                    <form
                      aria-label={`Editar ${terms.description}`}
                      className="account-form"
                      noValidate
                      onChange={clearFieldError}
                      onSubmit={(event) => void saveEdit(event, rule, edit)}
                    >
                      <p>
                        Frequência: {frequencyText(rule.current)}
                        {usesMonths(
                          rule.current.frequency,
                          rule.current.customUnit,
                        ) &&
                          ` · Dia inexistente no mês: ${missingDayLabels[rule.current.missingDayPolicy]}`}
                      </p>
                      <p className="account-note">
                        Para mudar a frequência, encerre a regra e crie outra
                      </p>
                      <label htmlFor={`${editPrefix}-from`}>
                        Vale a partir de
                      </label>
                      <input
                        {...fieldState(
                          `${editPrefix}-from`,
                          `${editPrefix}-from-hint`,
                        )}
                        aria-required="true"
                        id={`${editPrefix}-from`}
                        min={defaultFrom}
                        onChange={(event) => {
                          updateEdit({ effectiveFrom: event.target.value });
                        }}
                        type="date"
                        value={edit.effectiveFrom}
                      />
                      {fieldError(`${editPrefix}-from`)}
                      <p
                        className="account-note"
                        id={`${editPrefix}-from-hint`}
                      >
                        As datas anteriores mantêm os dados atuais, e
                        lançamentos já confirmados não mudam.
                      </p>
                      <label htmlFor={`${editPrefix}-description`}>
                        Descrição
                      </label>
                      <input
                        {...fieldState(`${editPrefix}-description`)}
                        aria-required="true"
                        id={`${editPrefix}-description`}
                        maxLength={255}
                        onChange={(event) => {
                          updateEdit({ description: event.target.value });
                        }}
                        value={edit.description}
                      />
                      {fieldError(`${editPrefix}-description`)}
                      <label htmlFor={`${editPrefix}-amount`}>Valor</label>
                      <input
                        {...fieldState(`${editPrefix}-amount`)}
                        aria-required="true"
                        id={`${editPrefix}-amount`}
                        inputMode="decimal"
                        onChange={(event) => {
                          updateEdit({ amount: event.target.value });
                        }}
                        value={edit.amount}
                      />
                      {fieldError(`${editPrefix}-amount`)}
                      <label htmlFor={`${editPrefix}-currency`}>Moeda</label>
                      <select
                        {...fieldState(
                          `${editPrefix}-currency`,
                          rule.current.accountId === null
                            ? undefined
                            : `${editPrefix}-currency-hint`,
                        )}
                        id={`${editPrefix}-currency`}
                        onChange={(event) => {
                          updateEdit({ currencyCode: event.target.value });
                        }}
                        value={edit.currencyCode}
                      >
                        {[
                          ...new Set<string>([
                            ...currencies,
                            edit.currencyCode,
                          ]),
                        ].map((item) => (
                          <option key={item} value={item}>
                            {item}
                          </option>
                        ))}
                      </select>
                      {fieldError(`${editPrefix}-currency`)}
                      {rule.current.accountId !== null && (
                        <p
                          className="account-note"
                          id={`${editPrefix}-currency-hint`}
                        >
                          A moeda deve ser a mesma da conta vinculada.
                        </p>
                      )}
                      <label htmlFor={`${editPrefix}-mandatory`}>
                        Obrigatoriedade
                      </label>
                      <select
                        id={`${editPrefix}-mandatory`}
                        onChange={(event) => {
                          updateEdit({
                            mandatory: event.target.value === 'mandatory',
                          });
                        }}
                        value={edit.mandatory ? 'mandatory' : 'optional'}
                      >
                        <option value="mandatory">Obrigatória</option>
                        <option value="optional">Opcional</option>
                      </select>
                      <label className="scenario-checkbox">
                        <input
                          checked={edit.subscription}
                          id={`${editPrefix}-subscription`}
                          onChange={(event) => {
                            updateEdit({
                              subscription: event.target.checked,
                            });
                          }}
                          type="checkbox"
                        />{' '}
                        {SUBSCRIPTION_LABEL}
                      </label>
                      <label htmlFor={`${editPrefix}-end-mode`}>Término</label>
                      <select
                        id={`${editPrefix}-end-mode`}
                        onChange={(event) => {
                          updateEdit({
                            endMode: event.target.value as EndMode,
                          });
                        }}
                        value={edit.endMode}
                      >
                        <option value="none">Sem data final</option>
                        <option value="date">Até uma data final</option>
                        <option value="count">
                          Depois de uma quantidade de ocorrências
                        </option>
                      </select>
                      {edit.endMode === 'date' && (
                        <>
                          <label htmlFor={`${editPrefix}-end-on`}>
                            Data final
                          </label>
                          <input
                            {...fieldState(`${editPrefix}-end-on`)}
                            id={`${editPrefix}-end-on`}
                            onChange={(event) => {
                              updateEdit({ endOn: event.target.value });
                            }}
                            type="date"
                            value={edit.endOn}
                          />
                          {fieldError(`${editPrefix}-end-on`)}
                        </>
                      )}
                      {edit.endMode === 'count' && (
                        <>
                          <label htmlFor={`${editPrefix}-count`}>
                            Quantidade de ocorrências
                          </label>
                          <input
                            {...fieldState(`${editPrefix}-count`)}
                            id={`${editPrefix}-count`}
                            inputMode="numeric"
                            onChange={(event) => {
                              updateEdit({
                                occurrenceCount: event.target.value,
                              });
                            }}
                            value={edit.occurrenceCount}
                          />
                          {fieldError(`${editPrefix}-count`)}
                        </>
                      )}
                      <label htmlFor={`${editPrefix}-counterparty`}>
                        Contraparte (opcional)
                      </label>
                      <input
                        id={`${editPrefix}-counterparty`}
                        maxLength={120}
                        onChange={(event) => {
                          updateEdit({ counterpartyName: event.target.value });
                        }}
                        value={edit.counterpartyName}
                      />
                      <p className="form-message warning" role="note">
                        {RECORD_ONLY}
                      </p>
                      {feedback(`edit:${rule.id}`)}
                      <div className="account-actions">
                        <button disabled={busy} type="submit">
                          Salvar alteração
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => {
                            setEditing(null);
                            setMessage(null);
                            focusLater(`recurrence-${rule.id}-edit-button`);
                          }}
                          type="button"
                        >
                          Cancelar edição
                        </button>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </main>
    </div>
  );
}
