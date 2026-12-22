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
import { dayBefore } from '../forecast-presentation';
import {
  errorCodeOf,
  realizationPrefix,
  todayIn,
  undoneText,
} from '../realization-presentation';
import { RealizationForm } from '../realization-form';
import { RealizationUndo } from '../realization-undo';
import {
  formatAmount,
  localToday,
} from '../recorrencias/recurrence-presentation';
import {
  RECORD_ONLY,
  buildCreateEventBody,
  buildRescheduleBody,
  buildUpdateEventBody,
  editEventInputOf,
  eventKindLabels,
  eventConflictText,
  eventLifecycleActions,
  eventStatusText,
  formatDue,
  horizonEnd,
  isForecastEventList,
  isOverdueObligation,
  isRealizedEvent,
  needsReschedule,
  rescheduleInputOf,
  type CreateEventBody,
  type DueMode,
  type EditEventInput,
  type EventField,
  type EventLifecycleAction,
  type EventView,
  type ForecastEvent,
  type RescheduleInput,
} from './event-presentation';

type LoadState = 'loading' | 'ready' | 'unauthorized' | 'unavailable';
/**
 * A message lives next to what caused it: `page` (top of the list), `create`
 * (the form), `event:<id>` (the card), `edit:<id>` or `move:<id>` (the card
 * forms). `field` is the input the error refers to.
 */
type Message = Readonly<{
  kind: 'error' | 'status';
  text: string;
  scope: string;
  field?: string;
}>;
type Option = Readonly<{ id: string; name: string }>;
type CategoryOption = Readonly<{
  id: string;
  name: string;
  parentCategoryId: string | null;
}>;
type Editing = Readonly<{ eventId: string; input: EditEventInput }>;
type Moving = Readonly<{ eventId: string; input: RescheduleInput }>;
type Attempt = Readonly<{ payload: string; key: string }>;

const currencies = ['BRL', 'USD', 'EUR'] as const;
const STALE = 'O evento mudou; recarregue a página e tente novamente.';

const views: readonly (readonly [EventView, string])[] = [
  ['active', 'Ativos'],
  ['realized', 'Realizados'],
  ['archived', 'Arquivados'],
  ['trashed', 'Lixeira'],
];

const emptyTexts: Readonly<Record<EventView, string>> = {
  active: 'Nenhum evento futuro ativo.',
  archived: 'Nenhum evento arquivado.',
  realized: 'Nenhum evento registrado como realizado.',
  trashed: 'Nenhum evento na lixeira.',
};

const createErrors: Readonly<Record<number, string>> = {
  400: 'Confira os dados informados e tente novamente.',
  401: 'Seu acesso expirou. Entre novamente para registrar o evento.',
  409: 'Este evento já foi enviado com outros dados. Revise e envie novamente.',
  422: 'Não foi possível registrar: a data precisa estar entre hoje e os próximos 12 meses (com horário, ele precisa cair nessa data), ou a conta, a categoria ou o centro de custo não está disponível.',
};

const doneMessages: Readonly<Record<EventLifecycleAction, string>> = {
  archive: 'Evento arquivado',
  restore: 'Evento restaurado',
  'restore-from-trash': 'Evento restaurado da lixeira',
  trash: 'Evento movido para a lixeira',
};

const lifecycleErrors: Readonly<Record<EventLifecycleAction, string>> = {
  archive: 'Não foi possível arquivar: só um evento ativo pode ser arquivado.',
  restore:
    'Não foi possível restaurar: o vencimento já passou há mais de 48 horas. Reagende o evento para restaurá-lo.',
  'restore-from-trash':
    'Não foi possível restaurar: o evento não está na lixeira.',
  trash: 'Não foi possível mover para a lixeira: o evento já está nela.',
};

const TRASH_CONFIRM =
  'O evento vai para a lixeira e deixa de aparecer na previsão. Você pode restaurá-lo depois pela lista “Lixeira”.';

function messageId(scope: string): string {
  return `feedback-${scope.replace(':', '-')}`;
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

async function readJson(url: string): Promise<unknown> {
  try {
    const response = await fetch(url, { cache: 'no-store' });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/**
 * Future events (US-061): one-off income or expense the holder expects. An
 * event is only a projection: it never creates a transaction, never pays or
 * receives anything and never changes a balance.
 */
export function EventManager({
  initialView = 'active',
}: Readonly<{ initialView?: EventView }> = {}): ReactNode {
  const [state, setState] = useState<LoadState>('loading');
  const [events, setEvents] = useState<readonly ForecastEvent[]>([]);
  const [view, setView] = useState<EventView>(initialView);
  const [accounts, setAccounts] = useState<readonly Account[]>([]);
  const [categories, setCategories] = useState<readonly CategoryOption[]>([]);
  const [costCenters, setCostCenters] = useState<readonly Option[]>([]);
  const [timeZone, setTimeZone] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [kind, setKind] = useState<'expense' | 'income'>('expense');
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState<string>('BRL');
  const [mandatory, setMandatory] = useState(true);
  const [dueMode, setDueMode] = useState<DueMode>('date');
  const [dueOn, setDueOn] = useState('');
  const [dueTime, setDueTime] = useState('');
  const [accountId, setAccountId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [subcategoryId, setSubcategoryId] = useState('');
  const [costCenterId, setCostCenterId] = useState('');
  const [counterpartyName, setCounterpartyName] = useState('');
  const [editing, setEditing] = useState<Editing | null>(null);
  const [moving, setMoving] = useState<Moving | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  // Event whose "Registrar que aconteceu" form is open (US-062).
  const [realizing, setRealizing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // Id of the element to focus after the next render.
  const pendingFocus = useRef<string | null>(null);
  // One Idempotency-Key per creation attempt: resending the same data after a
  // failure reuses it, so a retry never registers the event twice.
  const attempt = useRef<Attempt | null>(null);
  // The list on screen belongs to the latest request and to the current view:
  // a slower, older response must never replace it.
  const requestRef = useRef<AbortController | null>(null);
  const viewRef = useRef<EventView>(initialView);
  const today = localToday();
  const maxDate = dayBefore(horizonEnd(today));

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

  function fieldState(
    id: string,
    hint?: string,
  ): Readonly<{
    'aria-describedby'?: string;
    'aria-invalid'?: true;
  }> {
    const errorScope =
      message?.kind === 'error' && message.field === id ? message.scope : null;
    const describedBy = [
      hint,
      errorScope === null ? undefined : messageId(errorScope),
    ]
      .filter((item) => item !== undefined)
      .join(' ');
    return {
      ...(describedBy === '' ? {} : { 'aria-describedby': describedBy }),
      ...(errorScope === null ? {} : { 'aria-invalid': true }),
    };
  }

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
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      const response = await fetch(
        `/api/forecast-events?lifecycle=${viewRef.current}`,
        { cache: 'no-store', signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (response.status === 401) {
        setState('unauthorized');
        return;
      }
      const data: unknown = response.ok ? await response.json() : null;
      if (requestRef.current !== controller) return;
      if (!isForecastEventList(data)) {
        setState('unavailable');
        return;
      }
      setEvents(data);
      setState('ready');
    } catch {
      if (controller.signal.aborted) return;
      setState('unavailable');
    }
  }, []);

  const loadOptions = useCallback(async (): Promise<void> => {
    const [accountData, categoryData, costCenterData, profile] =
      await Promise.all([
        readJson('/api/accounts?lifecycle=active'),
        readJson('/api/categories'),
        readJson('/api/cost-centers'),
        readJson('/api/users/me/profile'),
      ]);
    setAccounts(
      Array.isArray(accountData)
        ? accountData.filter(isAccountWithBalance).map(({ account }) => account)
        : [],
    );
    setCategories(isOptionList(categoryData) ? categoryData : []);
    setCostCenters(isOptionList(costCenterData) ? costCenterData : []);
    const zone =
      typeof profile === 'object' && profile !== null
        ? (profile as Record<string, unknown>).timeZone
        : undefined;
    setTimeZone(typeof zone === 'string' ? zone : null);
  }, []);

  useEffect(() => {
    viewRef.current = view;
    void load();
    return () => requestRef.current?.abort();
  }, [load, view]);

  useEffect(() => {
    if (creating) void loadOptions();
  }, [creating, loadOptions]);

  const parents = categories.filter((item) => item.parentCategoryId === null);
  const children = categories.filter(
    (item) => categoryId !== '' && item.parentCategoryId === categoryId,
  );

  function resetForm(): void {
    setKind('expense');
    setDescription('');
    setAmount('');
    setCurrency('BRL');
    setMandatory(true);
    setDueMode('date');
    setDueOn('');
    setDueTime('');
    setAccountId('');
    setCategoryId('');
    setSubcategoryId('');
    setCostCenterId('');
    setCounterpartyName('');
    attempt.current = null;
  }

  function keyFor(body: CreateEventBody): string {
    const payload = JSON.stringify(body);
    if (attempt.current?.payload !== payload)
      attempt.current = { key: crypto.randomUUID(), payload };
    return attempt.current.key;
  }

  async function create(event: SyntheticEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const built = buildCreateEventBody(
      {
        accountId,
        amount,
        categoryId,
        costCenterId,
        counterpartyName,
        currencyCode: currency,
        description,
        dueMode,
        dueOn,
        dueTime,
        kind,
        mandatory,
        subcategoryId,
      },
      timeZone,
      { max: maxDate, min: today },
    );
    if (!built.ok) {
      say('create', 'error', built.text, `event-${built.field}`);
      return;
    }
    const body = built.body;
    setBusy(true);
    try {
      const response = await fetch('/api/forecast-events', {
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': keyFor(body),
        },
        method: 'POST',
      });
      if (!response.ok) {
        say(
          'create',
          'error',
          createErrors[response.status] ??
            'Não foi possível registrar o evento. Tente novamente.',
          response.status === 422 && body.dueOn !== null
            ? 'event-due-on'
            : undefined,
        );
        return;
      }
      setCreating(false);
      resetForm();
      if (view === 'active') await load();
      else {
        setState('loading');
        setView('active');
      }
      say('page', 'status', `Evento registrado: ${body.description}`);
      focusLater(messageId('page'));
    } catch {
      say(
        'create',
        'error',
        'Não foi possível registrar o evento. Tente novamente.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function changeLifecycle(
    item: ForecastEvent,
    action: EventLifecycleAction,
  ): Promise<void> {
    const scope = `event:${item.id}`;
    setConfirming(null);
    setBusy(true);
    try {
      const response = await fetch(
        `/api/forecast-events/${item.id}/lifecycle`,
        {
          body: JSON.stringify({ action }),
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(item.version),
          },
          method: 'POST',
        },
      );
      if (response.ok) {
        await load();
        // Every lifecycle change moves the card to another list.
        say('page', 'status', `${doneMessages[action]}: ${item.description}`);
        focusLater(messageId('page'));
      } else if (response.status === 409) {
        say(scope, 'error', eventConflictText(await errorCodeOf(response)));
      } else if (response.status === 428) {
        say(scope, 'error', STALE);
      } else if (response.status === 422) {
        say(scope, 'error', lifecycleErrors[action]);
      } else if (response.status === 404) {
        await load();
        say('page', 'error', 'Evento não encontrado.');
      } else {
        say(
          scope,
          'error',
          'Não foi possível alterar o evento. Tente novamente.',
        );
      }
    } catch {
      say(
        scope,
        'error',
        'Não foi possível alterar o evento. Tente novamente.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function saveEdit(
    event: SyntheticEvent<HTMLFormElement>,
    item: ForecastEvent,
    input: EditEventInput,
  ): Promise<void> {
    event.preventDefault();
    const scope = `edit:${item.id}`;
    const built = buildUpdateEventBody(input, item);
    if (!built.ok) {
      say(scope, 'error', built.text, `event-${item.id}-edit-${built.field}`);
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/api/forecast-events/${item.id}`, {
        body: JSON.stringify(built.body),
        headers: {
          'Content-Type': 'application/json',
          'If-Match': String(item.version),
        },
        method: 'PATCH',
      });
      if (response.ok) {
        setEditing(null);
        await load();
        say(
          `event:${item.id}`,
          'status',
          `Evento alterado: ${built.body.description ?? item.description}`,
        );
        focusLater(`event-${item.id}-title`);
        return;
      }
      say(
        scope,
        'error',
        response.status === 409
          ? eventConflictText(await errorCodeOf(response))
          : response.status === 428
            ? STALE
            : response.status === 422
              ? 'Não foi possível alterar: só um evento ativo pode ser editado, a moeda deve ser a mesma da conta vinculada e a conta, a categoria ou o centro de custo precisa estar disponível.'
              : 'Não foi possível alterar o evento. Confira os dados e tente novamente.',
      );
    } catch {
      say(scope, 'error', 'Não foi possível alterar o evento.');
    } finally {
      setBusy(false);
    }
  }

  async function saveMove(
    event: SyntheticEvent<HTMLFormElement>,
    item: ForecastEvent,
    input: RescheduleInput,
  ): Promise<void> {
    event.preventDefault();
    const scope = `move:${item.id}`;
    const built = buildRescheduleBody(input, item.timeZone);
    if (!built.ok) {
      say(scope, 'error', built.text, `event-${item.id}-move-${built.field}`);
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(
        `/api/forecast-events/${item.id}/reschedule`,
        {
          body: JSON.stringify(built.body),
          headers: {
            'Content-Type': 'application/json',
            'If-Match': String(item.version),
          },
          method: 'POST',
        },
      );
      if (response.ok) {
        setMoving(null);
        await load();
        // Rescheduling an archived (or expired) event brings it back to the
        // active list.
        const leaves = view !== 'active';
        say(
          leaves ? 'page' : `event:${item.id}`,
          'status',
          leaves
            ? `Evento reagendado e de volta aos ativos: ${item.description}`
            : `Evento reagendado: ${item.description}`,
        );
        focusLater(leaves ? messageId('page') : `event-${item.id}-title`);
        return;
      }
      if (response.status === 409) {
        say(scope, 'error', eventConflictText(await errorCodeOf(response)));
        return;
      }
      if (response.status === 428) {
        say(scope, 'error', STALE);
        return;
      }
      if (response.status === 422) {
        say(
          scope,
          'error',
          'Não foi possível reagendar: a data precisa estar entre hoje e os próximos 12 meses e o horário precisa cair nessa data.',
          `event-${item.id}-move-due-on`,
        );
        return;
      }
      say(scope, 'error', 'Não foi possível reagendar o evento.');
    } catch {
      say(scope, 'error', 'Não foi possível reagendar o evento.');
    } finally {
      setBusy(false);
    }
  }

  function updateEdit(patch: Partial<EditEventInput>): void {
    setEditing((current) =>
      current === null
        ? null
        : { ...current, input: { ...current.input, ...patch } },
    );
  }

  function updateMove(patch: Partial<RescheduleInput>): void {
    setMoving((current) =>
      current === null
        ? null
        : { ...current, input: { ...current.input, ...patch } },
    );
  }

  function fieldId(field: EventField): string {
    return `event-${field}`;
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
        <Link href="/previsoes/recorrencias">Recorrências</Link>
        <Link href="/preferencias">Preferências</Link>
      </header>
      <main
        className="accounts-page forecast-page"
        id="main-content"
        tabIndex={-1}
      >
        <nav aria-label="Trilha de navegação">
          <span className="section-label">
            <Link href="/previsoes">Previsões</Link> › Eventos futuros
          </span>
        </nav>
        <div className="accounts-heading">
          <div>
            <h1>Eventos futuros</h1>
            <p>
              Registre receitas e despesas únicas que você espera, com ou sem
              data. {RECORD_ONLY} A Seshat apenas registra: nada aqui paga ou
              recebe.
            </p>
          </div>
          {!creating && state === 'ready' && (
            <button
              id="event-new"
              onClick={() => {
                setCreating(true);
                setMessage(null);
                focusLater('event-kind');
              }}
              type="button"
            >
              Novo evento
            </button>
          )}
        </div>
        <div
          aria-label="Filtrar eventos futuros"
          className="account-filters"
          role="group"
        >
          {views.map(([key, label]) => (
            <button
              aria-pressed={view === key}
              className={view === key ? 'selected' : ''}
              key={key}
              onClick={() => {
                if (view === key) return;
                setView(key);
                setRealizing(null);
                setEditing(null);
                setMoving(null);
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
        {creating && (
          <form
            aria-label="Novo evento futuro"
            className="account-form"
            noValidate
            onChange={clearFieldError}
            onSubmit={(event) => void create(event)}
          >
            <label htmlFor="event-kind">Tipo</label>
            <select
              id="event-kind"
              onChange={(event) => {
                setKind(event.target.value as 'expense' | 'income');
              }}
              value={kind}
            >
              <option value="expense">Saída (despesa)</option>
              <option value="income">Entrada (receita)</option>
            </select>
            <label htmlFor={fieldId('description')}>Descrição</label>
            <input
              {...fieldState(fieldId('description'))}
              aria-required="true"
              id={fieldId('description')}
              maxLength={255}
              onChange={(event) => {
                setDescription(event.target.value);
              }}
              value={description}
            />
            {fieldError(fieldId('description'))}
            <label htmlFor={fieldId('amount')}>Valor</label>
            <input
              {...fieldState(fieldId('amount'), 'event-amount-hint')}
              aria-required="true"
              id={fieldId('amount')}
              inputMode="decimal"
              onChange={(event) => {
                setAmount(event.target.value);
              }}
              value={amount}
            />
            {fieldError(fieldId('amount'))}
            <p className="account-note" id="event-amount-hint">
              Use vírgula para os centavos, por exemplo 100,00.
            </p>
            <label htmlFor={fieldId('currency')}>Moeda</label>
            <select
              {...fieldState(fieldId('currency'))}
              id={fieldId('currency')}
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
            {fieldError(fieldId('currency'))}
            <label htmlFor="event-mandatory">Obrigatoriedade</label>
            <select
              aria-describedby="event-mandatory-hint"
              id="event-mandatory"
              onChange={(event) => {
                setMandatory(event.target.value === 'mandatory');
              }}
              value={mandatory ? 'mandatory' : 'optional'}
            >
              <option value="mandatory">Obrigatória</option>
              <option value="optional">Opcional</option>
            </select>
            <p className="account-note" id="event-mandatory-hint">
              Uma obrigação vencida continua pendente até você resolver. Um
              evento opcional sai da lista ativa 48 horas depois de vencer. Sem
              data, nenhum dos dois expira.
            </p>
            <label htmlFor="event-due-mode">Vencimento</label>
            <select
              id="event-due-mode"
              onChange={(event) => {
                setDueMode(event.target.value as DueMode);
              }}
              value={dueMode}
            >
              <option value="date">Em uma data</option>
              <option value="none">Sem data</option>
            </select>
            {dueMode === 'date' && (
              <>
                <label htmlFor={fieldId('due-on')}>Data</label>
                <input
                  {...fieldState(fieldId('due-on'), 'event-due-on-hint')}
                  aria-required="true"
                  id={fieldId('due-on')}
                  max={maxDate}
                  min={today}
                  onChange={(event) => {
                    setDueOn(event.target.value);
                  }}
                  type="date"
                  value={dueOn}
                />
                {fieldError(fieldId('due-on'))}
                <p className="account-note" id="event-due-on-hint">
                  De hoje até 12 meses à frente.
                </p>
                <label htmlFor={fieldId('due-time')}>Horário (opcional)</label>
                <input
                  {...fieldState(fieldId('due-time'), 'event-due-time-hint')}
                  id={fieldId('due-time')}
                  onChange={(event) => {
                    setDueTime(event.target.value);
                  }}
                  type="time"
                  value={dueTime}
                />
                {fieldError(fieldId('due-time'))}
                <p className="account-note" id="event-due-time-hint">
                  {timeZone === null
                    ? 'O horário segue o fuso das suas preferências.'
                    : `O horário segue o fuso das suas preferências (${timeZone}).`}{' '}
                  Sem horário, o evento vence no fim do dia.
                </p>
              </>
            )}
            <label htmlFor="event-account">Conta (opcional)</label>
            <select
              id="event-account"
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
            <label htmlFor="event-category">Categoria (opcional)</label>
            <select
              id="event-category"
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
                <label htmlFor="event-subcategory">
                  Subcategoria (opcional)
                </label>
                <select
                  id="event-subcategory"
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
            <label htmlFor="event-cost-center">
              Centro de custo (opcional)
            </label>
            <select
              id="event-cost-center"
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
            <label htmlFor="event-counterparty">Contraparte (opcional)</label>
            <input
              id="event-counterparty"
              maxLength={120}
              onChange={(event) => {
                setCounterpartyName(event.target.value);
              }}
              value={counterpartyName}
            />
            <p className="form-message warning" role="note">
              {RECORD_ONLY}
            </p>
            {feedback('create')}
            <div className="account-actions">
              <button disabled={busy} type="submit">
                Registrar evento
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  setCreating(false);
                  setMessage(null);
                  resetForm();
                  focusLater('event-new');
                }}
                type="button"
              >
                Cancelar
              </button>
            </div>
          </form>
        )}
        {state === 'loading' && <p>Carregando eventos…</p>}
        {state === 'unauthorized' && (
          <p role="alert">
            Seu acesso expirou. <Link href="/entrar">Entre novamente</Link> para
            consultar seus eventos futuros.
          </p>
        )}
        {state === 'unavailable' && (
          <p role="alert">
            Eventos futuros indisponíveis no momento.{' '}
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
        {state === 'ready' && events.length === 0 && !creating && (
          <p>{emptyTexts[view]}</p>
        )}
        {state === 'ready' && events.length > 0 && (
          <ul aria-label="Eventos futuros" className="recurrence-list">
            {events.map((item) => {
              const overdue = isOverdueObligation(item);
              const edit = editing?.eventId === item.id ? editing.input : null;
              const move = moving?.eventId === item.id ? moving.input : null;
              const asking = confirming === item.id;
              const realized = isRealizedEvent(item);
              // A due or past-due dated event drops out of the overview
              // (which starts today), so it is recorded from here.
              const recordable =
                view === 'active' &&
                !realized &&
                item.lifecycle === 'active' &&
                item.dueOn !== null &&
                item.dueOn <= todayIn(item.timeZone);
              const recordOpen = realizing === item.id;
              const recordPrefix = realizationPrefix(item.occurrenceId);
              const editPrefix = `event-${item.id}-edit`;
              const movePrefix = `event-${item.id}-move`;
              return (
                <li
                  className={
                    overdue
                      ? 'recurrence-card event-overdue'
                      : 'recurrence-card'
                  }
                  key={item.id}
                >
                  <h2 id={`event-${item.id}-title`} tabIndex={-1}>
                    {item.description}
                  </h2>
                  <p>
                    {eventKindLabels[item.kind]} ·{' '}
                    {formatAmount(item.amount, item.currencyCode)} ·{' '}
                    {item.mandatory ? 'Obrigatória' : 'Opcional'}
                  </p>
                  <p>Vencimento: {formatDue(item)}</p>
                  {realized ? (
                    <p>
                      Situação: <strong>Realizado declarado</strong> — já
                      lançado na conta. A Seshat não pagou nem recebeu nada.
                    </p>
                  ) : (
                    <p className={overdue ? 'event-status-alert' : undefined}>
                      Situação:{' '}
                      <strong>
                        {eventStatusText(item.status, item.mandatory)}
                      </strong>
                    </p>
                  )}
                  {item.counterpartyName !== null && (
                    <p>Contraparte: {item.counterpartyName}</p>
                  )}
                  {!realized && needsReschedule(item) && (
                    <p className="account-note">
                      O vencimento passou há mais de 48 horas: reagende o evento
                      para trazê-lo de volta aos ativos.
                    </p>
                  )}
                  {feedback(`event:${item.id}`)}
                  {realized && (
                    <RealizationUndo
                      description={item.description}
                      disabled={busy}
                      idPrefix={`event-${item.id}`}
                      occurrenceId={item.occurrenceId}
                      transactionId={item.realizedTransactionId ?? ''}
                      onReload={() => {
                        setMessage(null);
                        setState('loading');
                        void load();
                      }}
                      onUndone={async () => {
                        await load();
                        say('page', 'status', undoneText(item.description));
                        focusLater(messageId('page'));
                      }}
                    />
                  )}
                  {!realized && (
                    <div className="account-actions">
                      {recordable && (
                        <button
                          aria-controls={
                            recordOpen ? `${recordPrefix}-panel` : undefined
                          }
                          aria-expanded={recordOpen}
                          disabled={busy}
                          id={`${recordPrefix}-open`}
                          onClick={() => {
                            if (recordOpen) {
                              setRealizing(null);
                              return;
                            }
                            setMessage(null);
                            setConfirming(null);
                            setEditing(null);
                            setMoving(null);
                            setRealizing(item.id);
                          }}
                          type="button"
                        >
                          Registrar que aconteceu
                        </button>
                      )}
                      {item.lifecycle === 'active' && edit === null && (
                        <button
                          disabled={busy}
                          id={`${editPrefix}-button`}
                          onClick={() => {
                            setMessage(null);
                            setConfirming(null);
                            setMoving(null);
                            setRealizing(null);
                            setEditing({
                              eventId: item.id,
                              input: editEventInputOf(item),
                            });
                            focusLater(`${editPrefix}-description`);
                          }}
                          type="button"
                        >
                          Editar
                        </button>
                      )}
                      {item.lifecycle !== 'trashed' && move === null && (
                        <button
                          disabled={busy}
                          id={`${movePrefix}-button`}
                          onClick={() => {
                            setMessage(null);
                            setConfirming(null);
                            setEditing(null);
                            setRealizing(null);
                            setMoving({
                              eventId: item.id,
                              input: rescheduleInputOf(item),
                            });
                            focusLater(`${movePrefix}-mode`);
                          }}
                          type="button"
                        >
                          Reagendar
                        </button>
                      )}
                      {eventLifecycleActions(item).map((option) => (
                        <button
                          aria-expanded={
                            option.action === 'trash' ? asking : undefined
                          }
                          disabled={busy}
                          id={`event-${item.id}-${option.action}`}
                          key={option.action}
                          onClick={() => {
                            if (option.action !== 'trash') {
                              void changeLifecycle(item, option.action);
                              return;
                            }
                            setMessage(null);
                            setRealizing(null);
                            setConfirming(item.id);
                            focusLater(`event-${item.id}-confirm`);
                          }}
                          type="button"
                        >
                          {option.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {recordable && recordOpen && (
                    <div id={`${recordPrefix}-panel`}>
                      <RealizationForm
                        label={`Evento: ${item.description}`}
                        occurrenceId={item.occurrenceId}
                        onCancel={() => {
                          setRealizing(null);
                          focusLater(`${recordPrefix}-open`);
                        }}
                        onRecorded={({ text }) => {
                          setRealizing(null);
                          // The event moves to "Realizados".
                          void load().then(() => {
                            say('page', 'status', text);
                            focusLater(messageId('page'));
                          });
                        }}
                        onReload={() => {
                          setRealizing(null);
                          setMessage(null);
                          setState('loading');
                          void load();
                        }}
                      />
                    </div>
                  )}
                  {asking && (
                    <div
                      aria-labelledby={`event-${item.id}-confirm-text`}
                      className="confirm-panel"
                      role="group"
                    >
                      <p id={`event-${item.id}-confirm-text`}>
                        {TRASH_CONFIRM}
                      </p>
                      <div className="account-actions">
                        <button
                          disabled={busy}
                          id={`event-${item.id}-confirm`}
                          onClick={() => void changeLifecycle(item, 'trash')}
                          type="button"
                        >
                          Confirmar e mover para a lixeira
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => {
                            setConfirming(null);
                            focusLater(`event-${item.id}-trash`);
                          }}
                          type="button"
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  )}
                  {move !== null && (
                    <form
                      aria-label={`Reagendar ${item.description}`}
                      className="account-form"
                      noValidate
                      onChange={clearFieldError}
                      onSubmit={(event) => void saveMove(event, item, move)}
                    >
                      <label htmlFor={`${movePrefix}-mode`}>
                        Novo vencimento
                      </label>
                      <select
                        id={`${movePrefix}-mode`}
                        onChange={(event) => {
                          updateMove({ mode: event.target.value as DueMode });
                        }}
                        value={move.mode}
                      >
                        <option value="date">Em uma data</option>
                        <option value="none">Sem data</option>
                      </select>
                      {move.mode === 'date' && (
                        <>
                          <label htmlFor={`${movePrefix}-due-on`}>Data</label>
                          <input
                            {...fieldState(`${movePrefix}-due-on`)}
                            aria-required="true"
                            id={`${movePrefix}-due-on`}
                            max={maxDate}
                            min={today}
                            onChange={(event) => {
                              updateMove({ dueOn: event.target.value });
                            }}
                            type="date"
                            value={move.dueOn}
                          />
                          {fieldError(`${movePrefix}-due-on`)}
                          <label htmlFor={`${movePrefix}-due-time`}>
                            Horário (opcional)
                          </label>
                          <input
                            {...fieldState(
                              `${movePrefix}-due-time`,
                              `${movePrefix}-due-time-hint`,
                            )}
                            id={`${movePrefix}-due-time`}
                            onChange={(event) => {
                              updateMove({ dueTime: event.target.value });
                            }}
                            type="time"
                            value={move.dueTime}
                          />
                          {fieldError(`${movePrefix}-due-time`)}
                          <p
                            className="account-note"
                            id={`${movePrefix}-due-time-hint`}
                          >
                            Horário no fuso do evento ({item.timeZone}).
                          </p>
                        </>
                      )}
                      {view === 'archived' && (
                        <p className="account-note">
                          Reagendar traz o evento de volta para a lista de
                          ativos.
                        </p>
                      )}
                      {feedback(`move:${item.id}`)}
                      <div className="account-actions">
                        <button disabled={busy} type="submit">
                          Salvar novo vencimento
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => {
                            setMoving(null);
                            setMessage(null);
                            focusLater(`${movePrefix}-button`);
                          }}
                          type="button"
                        >
                          Cancelar reagendamento
                        </button>
                      </div>
                    </form>
                  )}
                  {edit !== null && (
                    <form
                      aria-label={`Editar ${item.description}`}
                      className="account-form"
                      noValidate
                      onChange={clearFieldError}
                      onSubmit={(event) => void saveEdit(event, item, edit)}
                    >
                      <p className="account-note">
                        Para mudar o vencimento, use “Reagendar”.
                      </p>
                      <label htmlFor={`${editPrefix}-kind`}>Tipo</label>
                      <select
                        id={`${editPrefix}-kind`}
                        onChange={(event) => {
                          updateEdit({
                            kind: event.target.value as 'expense' | 'income',
                          });
                        }}
                        value={edit.kind}
                      >
                        <option value="expense">Saída (despesa)</option>
                        <option value="income">Entrada (receita)</option>
                      </select>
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
                          item.accountId === null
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
                        ].map((code) => (
                          <option key={code} value={code}>
                            {code}
                          </option>
                        ))}
                      </select>
                      {fieldError(`${editPrefix}-currency`)}
                      {item.accountId !== null && (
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
                      {item.counterpartyId === null && (
                        <>
                          <label htmlFor={`${editPrefix}-counterparty`}>
                            Contraparte (opcional)
                          </label>
                          <input
                            id={`${editPrefix}-counterparty`}
                            maxLength={120}
                            onChange={(event) => {
                              updateEdit({
                                counterpartyName: event.target.value,
                              });
                            }}
                            value={edit.counterpartyName}
                          />
                        </>
                      )}
                      <p className="form-message warning" role="note">
                        {RECORD_ONLY}
                      </p>
                      {feedback(`edit:${item.id}`)}
                      <div className="account-actions">
                        <button disabled={busy} type="submit">
                          Salvar alteração
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => {
                            setEditing(null);
                            setMessage(null);
                            focusLater(`${editPrefix}-button`);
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
