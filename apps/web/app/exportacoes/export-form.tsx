'use client';

import {
  useCallback,
  useEffect,
  useId,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import { parseCounterparties } from '../entidades/counterparty-contract';
import {
  flatOptions,
  loadAccountAndCategoryOptions,
  readJson,
  type FilterOption,
} from '../movimentacoes/filter-options';
import {
  exportGroups,
  type ExportFormat,
  type ExportGroup,
  type ExportRequest,
} from './export-contract';
import { formatLabels, groupLabels } from './export-messages';
import {
  buildExportRequest,
  idFilters,
  initialDraft,
  type ExportDraft,
  type ExportField,
  type ExportIssue,
  type IdFilter,
} from './export-request';

type Options = Readonly<Record<IdFilter, readonly FilterOption[]>>;
type Lookup<T> =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'failed' }>
  | Readonly<{ status: 'ready'; value: T }>;

const formats: readonly ExportFormat[] = ['csv', 'json'];

const filterLabels: Readonly<
  Record<IdFilter, Readonly<{ title: string; none: string }>>
> = {
  accountIds: { none: 'Você ainda não tem contas.', title: 'Contas' },
  categoryIds: {
    none: 'Você ainda não tem categorias.',
    title: 'Categorias',
  },
  counterpartyIds: {
    none: 'Você ainda não tem entidades.',
    title: 'Entidades',
  },
};

async function loadTimeZone(signal: AbortSignal): Promise<string> {
  const profile = await readJson('/api/users/me/profile', signal);
  if (
    typeof profile !== 'object' ||
    profile === null ||
    !('timeZone' in profile) ||
    typeof profile.timeZone !== 'string'
  )
    throw new Error('profile unavailable');
  return profile.timeZone;
}

async function loadOptions(signal: AbortSignal): Promise<Options> {
  const [{ accountId, categoryId }, list] = await Promise.all([
    loadAccountAndCategoryOptions(signal),
    readJson('/api/counterparties', signal),
  ]);
  const counterparties = parseCounterparties(list);
  if (counterparties === null) throw new Error('lookup unavailable');
  return {
    accountIds: accountId,
    categoryIds: categoryId,
    counterpartyIds: flatOptions(
      counterparties.map(({ id, name }) => ({
        id: id.toLowerCase(),
        name,
        parent: null,
      })),
    ),
  };
}

function useLookup<T>(
  read: (signal: AbortSignal) => Promise<T>,
): readonly [Lookup<T>, () => void] {
  const [lookup, setLookup] = useState<Lookup<T>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    read(abort.signal)
      .then((value) => {
        if (!abort.signal.aborted) setLookup({ status: 'ready', value });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLookup({ status: 'failed' });
      });
    return () => {
      abort.abort();
    };
  }, [attempt, read]);
  const retry = useCallback((): void => {
    setLookup({ status: 'loading' });
    setAttempt((value) => value + 1);
  }, []);
  return [lookup, retry];
}

/** What to export. The server decides about limits; here only the form. */
export function ExportForm({
  busy,
  error,
  onRequest,
  privacyNoteId,
}: Readonly<{
  busy: boolean;
  /** Why the last request was refused. */
  error: string | null;
  onRequest: (body: ExportRequest) => void;
  privacyNoteId: string;
}>): ReactNode {
  const id = useId();
  const [draft, setDraft] = useState<ExportDraft>(initialDraft);
  const [issues, setIssues] = useState<readonly ExportIssue[]>([]);
  const [timeZone, retryTimeZone] = useLookup(loadTimeZone);
  const [options, retryOptions] = useLookup(loadOptions);
  const fieldIds: Readonly<Record<ExportField, string>> = {
    accountIds: `${id}-accountIds`,
    categoryIds: `${id}-categoryIds`,
    counterpartyIds: `${id}-counterpartyIds`,
    groups: `${id}-groups`,
    period: `${id}-period`,
  };

  function change(next: Partial<ExportDraft>): void {
    setDraft((current) => ({ ...current, ...next }));
    setIssues([]);
  }

  function issueOf(field: ExportField): string | null {
    return issues.find((issue) => issue.field === field)?.message ?? null;
  }

  function submit(event: SyntheticEvent<HTMLFormElement, SubmitEvent>): void {
    event.preventDefault();
    if (busy || timeZone.status !== 'ready') return;
    const request = buildExportRequest(draft, timeZone.value);
    if (request.ok) {
      setIssues([]);
      onRequest(request.body);
      return;
    }
    setIssues(request.issues);
    const first = request.issues[0];
    if (first !== undefined)
      document.getElementById(fieldIds[first.field])?.focus();
  }

  function toggleGroup(group: ExportGroup): void {
    const groups = new Set(draft.groups);
    if (!groups.delete(group)) groups.add(group);
    change({ groups });
  }

  function toggleOption(filter: IdFilter, option: string): void {
    const chosen = draft[filter];
    const next = chosen.includes(option)
      ? chosen.filter((item) => item !== option)
      : [...chosen, option];
    setDraft((current) => ({ ...current, [filter]: next }));
    setIssues([]);
  }

  if (timeZone.status === 'loading')
    return <p role="status">Carregando opções…</p>;
  if (timeZone.status === 'failed')
    return (
      <p role="alert">
        Não foi possível carregar seu fuso horário, usado nas datas do arquivo.{' '}
        <button onClick={retryTimeZone} type="button">
          Tentar novamente
        </button>
      </p>
    );

  const groupsIssue = issueOf('groups');
  const periodIssue = issueOf('period');
  const allGroups = draft.groups.size === exportGroups.length;
  return (
    <form className="account-form export-form" noValidate onSubmit={submit}>
      <fieldset className="import-radios">
        <legend>Formato</legend>
        {formats.map((format) => (
          <div key={format}>
            <label>
              <input
                aria-describedby={`${id}-${format}`}
                checked={draft.format === format}
                name={`${id}-format`}
                onChange={() => {
                  change({ format });
                }}
                type="radio"
              />
              {formatLabels[format].name}
            </label>
            <p className="field-note" id={`${id}-${format}`}>
              {formatLabels[format].note}
            </p>
          </div>
        ))}
      </fieldset>

      <fieldset
        aria-describedby={
          groupsIssue === null
            ? `${id}-groups-note`
            : `${id}-groups-error ${id}-groups-note`
        }
        className="import-radios"
      >
        <legend>Tipos de dado</legend>
        {exportGroups.map((group, index) => (
          <label key={group}>
            <input
              checked={draft.groups.has(group)}
              id={index === 0 ? fieldIds.groups : undefined}
              onChange={() => {
                toggleGroup(group);
              }}
              type="checkbox"
            />
            {groupLabels[group]}
          </label>
        ))}
        <FieldError id={`${id}-groups-error`} message={groupsIssue} />
        <p>
          <button
            onClick={() => {
              change({ groups: new Set(allGroups ? [] : exportGroups) });
            }}
            type="button"
          >
            {allGroups ? 'Desmarcar todos os tipos' : 'Marcar todos os tipos'}
          </button>
        </p>
        <p className="field-note" id={`${id}-groups-note`}>
          O que for preciso para entender um registro escolhido, como a conta e
          a entidade dele, entra junto e vem identificado como referência.
        </p>
      </fieldset>

      <fieldset
        aria-describedby={`${id}-period-note`}
        className="import-radios"
      >
        <legend>Período (opcional)</legend>
        <label htmlFor={fieldIds.period}>De</label>
        <input
          aria-describedby={
            periodIssue === null ? undefined : `${id}-period-error`
          }
          aria-invalid={periodIssue !== null}
          className="export-date"
          id={fieldIds.period}
          onChange={(event) => {
            change({ from: event.target.value });
          }}
          type="date"
          value={draft.from}
        />
        <label htmlFor={`${id}-to`}>Até (inclusive)</label>
        <input
          aria-describedby={
            periodIssue === null ? undefined : `${id}-period-error`
          }
          aria-invalid={periodIssue !== null}
          className="export-date"
          id={`${id}-to`}
          onChange={(event) => {
            change({ to: event.target.value });
          }}
          type="date"
          value={draft.to}
        />
        <FieldError id={`${id}-period-error`} message={periodIssue} />
        <p className="field-note" id={`${id}-period-note`}>
          Vale para o que tem data, como movimentações e faturas, no fuso{' '}
          {timeZone.value}. Cadastros, como categorias e metas, entram inteiros.
        </p>
      </fieldset>

      <fieldset
        aria-describedby={`${id}-filters-note`}
        className="import-radios"
      >
        <legend>Filtros (opcionais)</legend>
        <p className="field-note" id={`${id}-filters-note`}>
          <strong>Os filtros não reduzem todos os cadastros.</strong> O cadastro
          que não tem o dado filtrado entra inteiro. Ao filtrar só por conta ou
          categoria, por exemplo, todas as suas entidades entram no arquivo, com
          e-mail e telefone completos. Para limitar isso, filtre também por
          entidade ou desmarque o tipo “{groupLabels.registers}”. As entidades
          ligadas a um registro escolhido entram mesmo assim.
        </p>
        {options.status === 'loading' && (
          <p role="status">Carregando contas, categorias e entidades…</p>
        )}
        {options.status === 'failed' && (
          <p role="alert">
            Não foi possível carregar os filtros. Você ainda pode exportar sem
            eles.{' '}
            <button onClick={retryOptions} type="button">
              Tentar novamente
            </button>
          </p>
        )}
        {options.status === 'ready' && (
          <>
            <p className="field-note">
              Sem escolha, entram todos. Movimentos sem o dado filtrado ficam
              fora: um empréstimo, por exemplo, não tem conta.
            </p>
            {idFilters.map((filter) => (
              <OptionList
                chosen={draft[filter]}
                errorId={`${id}-${filter}-error`}
                issue={issueOf(filter)}
                key={filter}
                onToggle={(option) => {
                  toggleOption(filter, option);
                }}
                options={options.value[filter]}
                summaryId={fieldIds[filter]}
                {...filterLabels[filter]}
              />
            ))}
          </>
        )}
      </fieldset>

      <fieldset
        aria-describedby={`${id}-states-note`}
        className="import-radios"
      >
        <legend>Arquivados e lixeira</legend>
        <label>
          <input
            checked={draft.includeArchived}
            onChange={(event) => {
              change({ includeArchived: event.target.checked });
            }}
            type="checkbox"
          />
          Incluir registros arquivados
        </label>
        <label>
          <input
            checked={draft.includeTrash}
            onChange={(event) => {
              change({ includeTrash: event.target.checked });
            }}
            type="checkbox"
          />
          Incluir registros da lixeira
        </label>
        <p className="field-note" id={`${id}-states-note`}>
          Um arquivado entra mesmo desmarcado quando outro registro depende
          dele. O que ficar fora por depender de algo na lixeira é contado no
          manifesto do arquivo.
        </p>
      </fieldset>

      {error !== null && (
        <p className="form-message error" role="alert">
          {error}
        </p>
      )}
      <button
        aria-busy={busy}
        aria-describedby={privacyNoteId}
        aria-disabled={busy}
        className="primary-action"
        type="submit"
      >
        {busy ? 'Pedindo exportação…' : 'Pedir exportação'}
      </button>
    </form>
  );
}

function FieldError({
  id,
  message,
}: Readonly<{ id: string; message: string | null }>): ReactNode {
  return message === null ? null : (
    <p className="form-message error" id={id} role="alert">
      {message}
    </p>
  );
}

function OptionList({
  chosen,
  errorId,
  issue,
  none,
  onToggle,
  options,
  summaryId,
  title,
}: Readonly<{
  chosen: readonly string[];
  errorId: string;
  issue: string | null;
  none: string;
  onToggle: (option: string) => void;
  options: readonly FilterOption[];
  summaryId: string;
  title: string;
}>): ReactNode {
  return (
    <>
      <details className="export-filter">
        <summary
          aria-describedby={issue === null ? undefined : errorId}
          id={summaryId}
        >
          {title}:{' '}
          {chosen.length === 0
            ? 'todas'
            : `${String(chosen.length)} ${chosen.length === 1 ? 'escolhida' : 'escolhidas'}`}
        </summary>
        {options.length === 0 ? (
          <p>{none}</p>
        ) : (
          <div aria-label={title} className="export-options" role="group">
            {options.map((option) => (
              <label
                className={option.depth > 0 ? 'export-child' : undefined}
                key={option.id}
              >
                <input
                  checked={chosen.includes(option.id)}
                  onChange={() => {
                    onToggle(option.id);
                  }}
                  type="checkbox"
                />
                {option.name}
              </label>
            ))}
          </div>
        )}
      </details>
      <FieldError id={errorId} message={issue} />
    </>
  );
}
