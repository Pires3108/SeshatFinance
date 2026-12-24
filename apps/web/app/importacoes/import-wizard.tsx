'use client';

import Link from 'next/link';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import {
  isAccountWithBalance,
  type Account,
  type AccountWithBalance,
} from '../accounts/account-contract';
import {
  BatchPreview,
  ROWS_PAGE_SIZE,
  type ReviewFeedback,
} from './batch-preview';
import { ConfirmStep } from './confirm-step';
import {
  accountLabel,
  findAccount,
  inactiveAccountWarning,
  readInactiveAccounts,
} from './import-accounts';
import { ImportHistoryList } from './import-history-list';
import {
  isBatch,
  isBatchDetails,
  isConfirmation,
  isInspection,
  isRowReview,
  isTemplate,
  isTemplateList,
  type ImportBatch,
  type ImportBatchDetails,
  type ImportDuplicateDecision,
  type ImportInspection,
  type ImportMappingTemplate,
  type ImportRow,
  type ImportRowReview,
} from './import-contract';
import {
  applyTemplateMapping,
  draftFromMapping,
  validateDraft,
  type MappingDraft,
  type MappingIssue,
} from './import-mapping';
import {
  failureMessage,
  importErrorMessage,
  statusLabel,
} from './import-messages';
import { acceptedExtensions, fileProblem } from './import-presentation';
import {
  canChangeMapping,
  confirmBlocker,
  confirmedImport,
  confirmKeyFor,
  decisionSavedMessage,
  entriesLabel,
  importedMessage,
  leavesFilteredView,
  REMAP_NOTE,
  reloadsAfter,
  reviewControlIds,
  reviewErrorMessage,
  rowsToRecord,
  skippedMessage,
  type ConfirmKey,
  type ConfirmedImport,
  type EditValues,
  type ReviewAction,
  type RowFilter,
} from './import-review';
import { MappingStep, type TemplateFeedback } from './mapping-step';
import { publicErrorCode } from './public-error-code';

type Phase = 'choose' | 'mapping' | 'preview' | 'done';
/** `elsewhere`: a reload found the batch already confirmed. */
type Confirmed = ConfirmedImport & Readonly<{ elsewhere: boolean }>;
type Access = 'ok' | 'unauthorized' | 'forbidden';
type LoadState = 'loading' | 'ready' | 'unavailable';
const PREVIOUS_UPLOAD_NOTE =
  'O envio anterior continua. Se for concluído, aparecerá no histórico.';
const noFilter: RowFilter = { problems: false, undecided: false };

type DecisionValues = Readonly<{
  decision: ImportDuplicateDecision;
  reason: string | null;
}>;

/** Header names (row 1) of the sheet the batch was mapped from, if known. */
function previewColumnNames(
  inspection: ImportInspection | null,
  details: ImportBatchDetails,
): readonly string[] {
  if (inspection === null) return [];
  const sheetName = details.batch.mapping?.sheet;
  const sheet =
    sheetName === undefined
      ? inspection.sheets[0]
      : inspection.sheets.find((item) => item.name === sheetName);
  return sheet?.columns ?? [];
}

/**
 * Import of a statement file (US-073). The browser keeps the File and sends
 * it twice: once to inspect it, once with the mapping to stage a preview.
 * The file is never stored; the preview never changes a balance.
 */
export function ImportWizard(): ReactNode {
  const id = useId();
  const [access, setAccess] = useState<Access>('ok');
  const [accountsState, setAccountsState] = useState<LoadState>('loading');
  const [accounts, setAccounts] = useState<readonly AccountWithBalance[]>([]);
  const [accountId, setAccountId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [chooseError, setChooseError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('choose');
  const [inspecting, setInspecting] = useState(false);
  const [inspection, setInspection] = useState<ImportInspection | null>(null);
  const [draft, setDraft] = useState<MappingDraft | null>(null);
  const [issues, setIssues] = useState<readonly MappingIssue[]>([]);
  const [templates, setTemplates] = useState<readonly ImportMappingTemplate[]>(
    [],
  );
  const [templatesState, setTemplatesState] = useState<LoadState>('loading');
  const [appliedTemplate, setAppliedTemplate] =
    useState<ImportMappingTemplate | null>(null);
  const [templateFeedback, setTemplateFeedback] =
    useState<TemplateFeedback | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [uploading, setUploading] = useState(false);
  /** Uploads still running for a file the owner has already replaced. */
  const [replacedUploads, setReplacedUploads] = useState(0);
  const [sendError, setSendError] = useState<string | null>(null);
  /** The batch in the preview step, known before its rows and summary. */
  const [openBatch, setOpenBatch] = useState<ImportBatch | null>(null);
  /** What the API returned for that batch; null until it has loaded. */
  const [details, setDetails] = useState<ImportBatchDetails | null>(null);
  const [inactive, setInactive] = useState<ReadonlyMap<string, Account>>(
    new Map(),
  );
  const [inactiveState, setInactiveState] = useState<LoadState>('loading');
  /** Reads the history again when a batch was created out of its sight. */
  const [historyRevision, setHistoryRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [rowsState, setRowsState] = useState<LoadState>('ready');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [feedback, setFeedback] = useState<ReviewFeedback | null>(null);
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [editRevision, setEditRevision] = useState(0);
  const [filter, setFilter] = useState<RowFilter>(noFilter);
  const [decidingRowId, setDecidingRowId] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<Confirmed | null>(null);
  const reviewIds = reviewControlIds(`${id}-review`);
  const feedbackRef = useRef<HTMLParagraphElement>(null);
  const doneHeadingRef = useRef<HTMLHeadingElement>(null);
  const openConfirmRef = useRef<HTMLButtonElement>(null);
  /** One confirmation key per batch version, reused by its retries. */
  const confirmKeyRef = useRef<ConfirmKey | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const mappingHeadingRef = useRef<HTMLHeadingElement>(null);
  const previewHeadingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  /** One key per send attempt; kept for a retry of that same attempt. */
  const uploadKeyRef = useRef<string | null>(null);
  /** The upload in flight; `replaced` once another file was chosen. */
  const uploadRef = useRef({ replaced: false });
  /** The batch an "Alterar mapeamento" replaces, discarded after the resend. */
  const replacedBatchRef = useRef<string | null>(null);
  /**
   * Counts what the owner has opened: a file, a mapping or a batch. A
   * response asked for in an earlier visit must not touch the screen.
   */
  const visitRef = useRef(0);
  /** Counts mapping changes and sends: a template saved before one is late. */
  const draftRevisionRef = useRef(0);
  /** Only the latest rows request of a visit may change the preview. */
  const rowsRequestRef = useRef(0);
  /** Offset of the latest rows request: what a retry asks for again. */
  const rowsOffsetRef = useRef(0);
  const inactiveRef = useRef<ReadonlyMap<string, Account>>(new Map());
  const inactiveBusyRef = useRef(false);

  const expire = useCallback((status: number): boolean => {
    if (status !== 401 && status !== 403) return false;
    setAccess(status === 401 ? 'unauthorized' : 'forbidden');
    setAccounts([]);
    setInspection(null);
    setDraft(null);
    setOpenBatch(null);
    setDetails(null);
    setTemplates([]);
    return true;
  }, []);

  const loadAccounts = useCallback(async (): Promise<void> => {
    setAccountsState('loading');
    try {
      const response = await fetch('/api/accounts?lifecycle=active', {
        cache: 'no-store',
      });
      if (expire(response.status)) return;
      const data: unknown = response.ok ? await response.json() : null;
      if (!Array.isArray(data) || !data.every(isAccountWithBalance)) {
        setAccountsState('unavailable');
        return;
      }
      setAccounts(data);
      setAccountsState('ready');
      if (data.length === 1 && data[0] !== undefined)
        setAccountId(data[0].account.id);
    } catch {
      setAccountsState('unavailable');
    }
  }, [expire]);

  /** Archived and trashed accounts, read only when an import needs them. */
  const loadInactive = useCallback(async (): Promise<void> => {
    if (inactiveBusyRef.current) return;
    inactiveBusyRef.current = true;
    setInactiveState('loading');
    const { accounts: found, complete } = await readInactiveAccounts();
    inactiveBusyRef.current = false;
    inactiveRef.current = new Map([...inactiveRef.current, ...found]);
    setInactive(inactiveRef.current);
    setInactiveState(complete ? 'ready' : 'unavailable');
  }, []);

  const needAccounts = useCallback(
    (accountIds: readonly string[]): void => {
      if (accountIds.some((item) => !inactiveRef.current.has(item)))
        void loadInactive();
    },
    [loadInactive],
  );

  const loadTemplates = useCallback(async (): Promise<void> => {
    setTemplatesState('loading');
    try {
      const response = await fetch('/api/import-mapping-templates', {
        cache: 'no-store',
      });
      if (expire(response.status)) return;
      const data: unknown = response.ok ? await response.json() : null;
      if (!isTemplateList(data)) {
        setTemplatesState('unavailable');
        return;
      }
      setTemplates(data.items);
      setTemplatesState('ready');
    } catch {
      setTemplatesState('unavailable');
    }
  }, [expire]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  // A resumed preview may belong to an account that is no longer active.
  const openAccountId = openBatch?.accountId;
  useEffect(() => {
    if (openAccountId === undefined || accountsState !== 'ready') return;
    if (accounts.some(({ account }) => account.id === openAccountId)) return;
    void loadInactive();
  }, [accounts, accountsState, loadInactive, openAccountId]);

  useEffect(() => {
    const target =
      phase === 'preview'
        ? previewHeadingRef.current
        : phase === 'mapping'
          ? mappingHeadingRef.current
          : phase === 'done'
            ? doneHeadingRef.current
            : null;
    target?.focus();
  }, [phase]);

  useEffect(() => {
    if (feedback?.focus === true) feedbackRef.current?.focus();
  }, [feedback]);

  useEffect(() => {
    if (access !== 'ok') alertRef.current?.focus();
  }, [access]);

  /** A new or replaced batch starts its review from scratch. */
  function resetReview(): void {
    setFeedback(null);
    setEditingRowId(null);
    setDecidingRowId(null);
    setFilter(noFilter);
    setConfirmOpen(false);
    setConfirmError(null);
    setConfirmed(null);
    confirmKeyRef.current = null;
  }

  /** Any change to what would be sent starts a new send attempt. */
  function newAttempt(): void {
    uploadKeyRef.current = null;
    setSendError(null);
  }

  /** Whatever was still loading belongs to what the owner just left. */
  function beginVisit(): void {
    visitRef.current += 1;
    setInspecting(false);
    setUploading(false);
  }

  function replaceDraft(next: MappingDraft | null): void {
    draftRevisionRef.current += 1;
    setDraft(next);
  }

  function chooseFile(next: File | null): void {
    // Another statement does not replace the batch whose mapping was reopened.
    replacedBatchRef.current = null;
    beginVisit();
    newAttempt();
    setNotice(null);
    if (uploading) {
      uploadRef.current.replaced = true;
      setReplacedUploads((count) => count + 1);
    }
    setFile(next);
    setChooseError(next === null ? null : fileProblem(next));
    setInspection(null);
    replaceDraft(null);
    setIssues([]);
    setAppliedTemplate(null);
    setTemplateFeedback(null);
    setPhase('choose');
  }

  async function inspect(
    event: SyntheticEvent<HTMLFormElement, SubmitEvent>,
  ): Promise<void> {
    event.preventDefault();
    if (inspecting) return;
    setNotice(null);
    if (accountId === '') {
      setChooseError('Escolha a conta que receberá a importação.');
      return;
    }
    if (file === null) {
      setChooseError('Escolha o arquivo do extrato.');
      return;
    }
    const problem = fileProblem(file);
    if (problem !== null) {
      setChooseError(problem);
      return;
    }
    setChooseError(null);
    setInspecting(true);
    const visit = visitRef.current;
    const left = (): boolean => visit !== visitRef.current;
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      const response = await fetch('/api/imports/inspect', {
        body: form,
        cache: 'no-store',
        method: 'POST',
      });
      if (left() || expire(response.status)) return;
      if (!response.ok) {
        const code = await publicErrorCode(response);
        if (!left())
          setChooseError(importErrorMessage('inspect', response.status, code));
        return;
      }
      const data: unknown = await response.json();
      if (left()) return;
      if (!isInspection(data)) {
        setChooseError(importErrorMessage('inspect', 503));
        return;
      }
      if (data.failureCode !== null) {
        setChooseError(failureMessage(data.failureCode));
        return;
      }
      newAttempt();
      setInspection(data);
      setIssues([]);
      setAppliedTemplate(null);
      setTemplateFeedback(null);
      if (data.mappingApplicable) {
        replaceDraft(
          draftFromMapping(
            data.suggestedMapping,
            data.format === 'xlsx' ? (data.sheets[0]?.name ?? null) : null,
          ),
        );
        void loadTemplates();
      } else {
        replaceDraft(null);
      }
      setPhase('mapping');
    } catch {
      if (!left()) setChooseError(importErrorMessage('inspect', 503));
    } finally {
      if (!left()) setInspecting(false);
    }
  }

  function changeDraft(next: MappingDraft): void {
    newAttempt();
    replaceDraft(next);
    setIssues([]);
    setAppliedTemplate(null);
    setTemplateFeedback(null);
  }

  function applyTemplate(templateId: string): void {
    const template = templates.find((item) => item.id === templateId);
    if (template === undefined || inspection === null) return;
    const applied = applyTemplateMapping(
      template.mapping,
      inspection.format,
      inspection.sheets.map((sheet) => sheet.name),
    );
    if (!applied.ok) {
      setTemplateFeedback({ kind: 'error', text: applied.message });
      return;
    }
    newAttempt();
    replaceDraft(applied.draft);
    setIssues([]);
    setAppliedTemplate(template);
    setTemplateFeedback({
      kind: 'success',
      text: `Modelo “${template.name}” aplicado.`,
    });
  }

  async function saveTemplate(name: string): Promise<boolean> {
    if (savingTemplate || draft === null || inspection === null) return false;
    const checked = validateDraft(draft);
    if (!checked.ok) {
      setIssues(checked.issues);
      setTemplateFeedback({
        kind: 'error',
        text: 'Revise o mapeamento antes de salvá-lo como modelo.',
      });
      return false;
    }
    setSavingTemplate(true);
    setTemplateFeedback(null);
    const visit = visitRef.current;
    const revision = draftRevisionRef.current;
    const left = (): boolean => visit !== visitRef.current;
    try {
      const response = await fetch('/api/import-mapping-templates', {
        body: JSON.stringify({
          format: inspection.format,
          mapping: checked.mapping,
          name,
        }),
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
      if (expire(response.status)) return false;
      if (!response.ok) {
        const code = await publicErrorCode(response);
        if (!left())
          setTemplateFeedback({
            kind: 'error',
            text: importErrorMessage('template', response.status, code),
          });
        return false;
      }
      const created: unknown = await response.json();
      if (!isTemplate(created)) {
        if (left()) return false;
        setTemplateFeedback({
          kind: 'error',
          text: importErrorMessage('template', 503),
        });
        return false;
      }
      // The list may have been read again meanwhile, with the new template.
      setTemplates((items) => [
        ...items.filter((item) => item.id !== created.id),
        created,
      ]);
      if (left()) return true;
      // The template holds the mapping as it was when the save started.
      if (revision === draftRevisionRef.current) {
        setAppliedTemplate(created);
        newAttempt();
      }
      setTemplateFeedback({
        kind: 'success',
        text: `Modelo “${created.name}” salvo.`,
      });
      return true;
    } catch {
      if (!left())
        setTemplateFeedback({
          kind: 'error',
          text: importErrorMessage('template', 503),
        });
      return false;
    } finally {
      setSavingTemplate(false);
    }
  }

  const loadRows = useCallback(
    async (
      batchId: string,
      nextOffset: number,
      quiet = false,
    ): Promise<boolean> => {
      rowsRequestRef.current += 1;
      const request = rowsRequestRef.current;
      rowsOffsetRef.current = nextOffset;
      const visit = visitRef.current;
      const stale = (): boolean =>
        visit !== visitRef.current || request !== rowsRequestRef.current;
      // A quiet read may have replaced a visible one: that one ends too.
      const fail = (): void => {
        setRowsState((current) =>
          quiet && current !== 'loading' ? current : 'unavailable',
        );
      };
      if (!quiet) setRowsState('loading');
      try {
        const response = await fetch(
          `/api/imports/${batchId}?offset=${String(nextOffset)}&limit=${String(ROWS_PAGE_SIZE)}`,
          { cache: 'no-store' },
        );
        if (stale() || expire(response.status)) return false;
        const data: unknown = response.ok ? await response.json() : null;
        if (stale()) return false;
        if (!isBatchDetails(data) || data.batch.id !== batchId) {
          fail();
          return false;
        }
        setDetails(data);
        setOffset(nextOffset);
        setRowsState('ready');
        const outcome = confirmedImport(data);
        if (outcome !== null) {
          setEditingRowId(null);
          setDecidingRowId(null);
          setConfirmOpen(false);
          setConfirmError(null);
          confirmKeyRef.current = null;
          replacedBatchRef.current = null;
          setConfirmed({ ...outcome, elsewhere: true });
          setPhase('done');
        }
        return true;
      } catch {
        if (!stale()) fail();
        return false;
      }
    },
    [expire],
  );

  async function discardQuietly(batchId: string): Promise<boolean> {
    try {
      const response = await fetch(`/api/imports/${batchId}/discard`, {
        body: '{}',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
      if (expire(response.status)) return false;
      // 422: already discarded or confirmed; nothing left to discard.
      return response.ok || response.status === 422;
    } catch {
      return false;
    }
  }

  /** Shows a batch in the preview step and loads its rows and summary. */
  async function openPreview(batch: ImportBatch): Promise<void> {
    beginVisit();
    resetReview();
    setDetails(null);
    setOffset(0);
    setOpenBatch(batch);
    setPhase('preview');
    await loadRows(batch.id, 0);
  }

  async function send(): Promise<void> {
    if (uploading || inspecting || file === null || inspection === null) return;
    setSendError(null);
    const form = new FormData();
    form.append('accountId', accountId);
    if (inspection.mappingApplicable) {
      if (draft === null) return;
      const checked = validateDraft(draft);
      if (!checked.ok) {
        setIssues(checked.issues);
        setSendError(
          'Revise o mapeamento: há campos obrigatórios sem coluna ou colunas repetidas.',
        );
        return;
      }
      if (appliedTemplate === null)
        form.append('mapping', JSON.stringify(checked.mapping));
      else form.append('templateId', appliedTemplate.id);
    }
    form.append('file', file, file.name);
    const key = uploadKeyRef.current ?? crypto.randomUUID();
    uploadKeyRef.current = key;
    draftRevisionRef.current += 1;
    const upload = { replaced: false };
    uploadRef.current = upload;
    setUploading(true);
    const visit = visitRef.current;
    const left = (): boolean => visit !== visitRef.current;
    /** The batch exists, but the owner moved on: only the list shows it. */
    const leftBehind = (): boolean => {
      if (!left()) return false;
      setHistoryRevision((value) => value + 1);
      return true;
    };
    try {
      const response = await fetch('/api/imports', {
        body: form,
        cache: 'no-store',
        headers: { 'Idempotency-Key': key },
        method: 'POST',
      });
      if (response.ok ? leftBehind() : left()) return;
      if (expire(response.status)) return;
      if (!response.ok) {
        const code = await publicErrorCode(response);
        if (!left())
          setSendError(importErrorMessage('upload', response.status, code));
        return;
      }
      const batch: unknown = await response.json();
      if (leftBehind()) return;
      if (!isBatch(batch)) {
        setSendError(importErrorMessage('upload', 503));
        return;
      }
      uploadKeyRef.current = null;
      const replaced = replacedBatchRef.current;
      replacedBatchRef.current = null;
      let replacedKept = false;
      if (replaced !== null && replaced !== batch.id)
        replacedKept = !(await discardQuietly(replaced));
      if (leftBehind()) return;
      setPreviewError(
        replacedKept
          ? 'A prévia anterior não pôde ser descartada; ela expira sozinha e não altera saldos.'
          : null,
      );
      await openPreview(batch);
    } catch {
      if (!left()) setSendError(importErrorMessage('upload', 503));
    } finally {
      if (!left()) setUploading(false);
      if (upload.replaced) setReplacedUploads((count) => count - 1);
    }
  }

  function changeMapping(): void {
    if (openBatch === null) return;
    replacedBatchRef.current = openBatch.id;
    beginVisit();
    newAttempt();
    resetReview();
    setOpenBatch(null);
    setDetails(null);
    setPreviewError(null);
    setPhase('mapping');
  }

  async function discard(): Promise<void> {
    if (openBatch === null || discarding) return;
    if (
      !window.confirm(
        'Descartar esta importação? As linhas da prévia serão apagadas e nada será lançado.',
      )
    )
      return;
    setDiscarding(true);
    setPreviewError(null);
    try {
      const response = await fetch(`/api/imports/${openBatch.id}/discard`, {
        body: '{}',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
      if (expire(response.status)) return;
      if (!response.ok && response.status !== 422) {
        setPreviewError(
          'Não foi possível descartar a importação. Tente novamente.',
        );
        return;
      }
      replacedBatchRef.current = null;
      resetReview();
      setOpenBatch(null);
      setDetails(null);
      chooseFile(null);
      if (fileInputRef.current !== null) fileInputRef.current.value = '';
      setNotice(
        response.ok
          ? 'Importação descartada. Nada foi lançado.'
          : 'Esta importação já não estava em prévia.',
      );
      headingRef.current?.focus();
    } catch {
      setPreviewError(
        'Não foi possível descartar a importação. Tente novamente.',
      );
    } finally {
      setDiscarding(false);
    }
  }

  function applyReview(review: ImportRowReview): void {
    setDetails((current) =>
      current?.batch.id !== review.batch.id
        ? current
        : {
            batch: review.batch,
            rows: {
              ...current.rows,
              items: current.rows.items.map((row) =>
                row.id === review.row.id ? review.row : row,
              ),
            },
            summary: review.summary,
          },
    );
  }

  /** One edit, exclude, include or decision; reloads the batch when stale. */
  async function review(
    row: ImportRow,
    action: Exclude<ReviewAction, 'confirm'>,
    values?: EditValues | DecisionValues,
  ): Promise<ImportRowReview | null> {
    if (details === null || reviewBusy) return null;
    const { batch } = details;
    const base = `/api/imports/${batch.id}/rows/${row.id}`;
    const visit = visitRef.current;
    const left = (): boolean => visit !== visitRef.current;
    setReviewBusy(true);
    setFeedback(null);
    try {
      const response = await fetch(
        action === 'edit'
          ? base
          : `${base}/${action === 'decide' ? 'duplicate-decision' : action}`,
        {
          body: JSON.stringify({ ...values, version: batch.version }),
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          method: action === 'edit' ? 'PUT' : 'POST',
        },
      );
      if (left() || expire(response.status)) return null;
      if (!response.ok) {
        const message = reviewErrorMessage(
          action,
          response.status,
          await publicErrorCode(response),
        );
        if (left()) return null;
        if (reloadsAfter(response.status)) {
          setEditingRowId(null);
          setDecidingRowId(null);
          await loadRows(batch.id, offset);
          if (left()) return null;
        }
        setFeedback({ focus: true, kind: 'error', text: message });
        return null;
      }
      const data: unknown = await response.json();
      if (left()) return null;
      if (!isRowReview(data)) {
        setFeedback({
          focus: true,
          kind: 'error',
          text: reviewErrorMessage(action, 503),
        });
        return null;
      }
      applyReview(data);
      return data;
    } catch {
      if (left()) return null;
      setFeedback({
        focus: true,
        kind: 'error',
        text: reviewErrorMessage(action, 503),
      });
      return null;
    } finally {
      setReviewBusy(false);
    }
  }

  /** Duplicate suspicions in the batch, before or after a review call. */
  function hasSuspicions(summary: ImportRowReview['summary']): boolean {
    return summary.duplicates.exact + summary.duplicates.suspected > 0;
  }

  /**
   * Any row change re-runs duplicate detection on the whole batch: other
   * rows of this page may have gained or lost a suspicion (or a decision),
   * so the page is re-read quietly when the batch has or had duplicates
   * (focus stays where the caller puts it; rows keep their keys).
   * False when the owner left the batch meanwhile.
   */
  async function refreshSuspicions(
    hadDuplicates: boolean,
    result: ImportRowReview,
  ): Promise<boolean> {
    const visit = visitRef.current;
    if (hadDuplicates || hasSuspicions(result.summary))
      await loadRows(result.batch.id, offset, true);
    return visit === visitRef.current;
  }

  async function saveRow(row: ImportRow, values: EditValues): Promise<void> {
    const hadDuplicates = details !== null && hasSuspicions(details.summary);
    const result = await review(row, 'edit', values);
    if (result === null) return;
    if (!(await refreshSuspicions(hadDuplicates, result))) return;
    const label = `Linha ${String(result.row.rowNumber)}`;
    if (result.row.errors.length === 0) {
      setEditingRowId(null);
      setFeedback({
        focus: true,
        kind: 'success',
        text: `${label} salva e sem problemas. Nada foi lançado ainda.`,
      });
    } else {
      setEditRevision((value) => value + 1);
      setFeedback({
        focus: false,
        kind: 'error',
        text: `${label} salva, mas ainda tem problemas. Confira os campos.`,
      });
    }
  }

  async function toggleExclusion(row: ImportRow): Promise<void> {
    // The final summary would be stale: any row change closes it.
    setConfirmOpen(false);
    setConfirmError(null);
    const hadDuplicates = details !== null && hasSuspicions(details.summary);
    const result = await review(row, row.excluded ? 'include' : 'exclude');
    if (result === null) return;
    if (result.row.excluded && editingRowId === row.id) setEditingRowId(null);
    if (result.row.excluded && decidingRowId === row.id) setDecidingRowId(null);
    // The toggled button keeps focus while the page is re-read.
    if (!(await refreshSuspicions(hadDuplicates, result))) return;
    setFeedback({
      // The toggled button stays unless the filter hides the row (R-02).
      focus: leavesFilteredView(result.row, filter),
      kind: 'success',
      text: result.row.excluded
        ? `Linha ${String(result.row.rowNumber)} excluída: não será lançada.`
        : `Linha ${String(result.row.rowNumber)} incluída de novo.`,
    });
  }

  async function decideDuplicate(
    row: ImportRow,
    decision: ImportDuplicateDecision,
    reason: string | null,
  ): Promise<void> {
    setConfirmOpen(false);
    setConfirmError(null);
    const hadDuplicates = details !== null && hasSuspicions(details.summary);
    const result = await review(row, 'decide', { decision, reason });
    if (result === null) return;
    setDecidingRowId(null);
    if (!(await refreshSuspicions(hadDuplicates, result))) return;
    setFeedback({
      focus: true,
      kind: 'success',
      text: decisionSavedMessage(result.row.rowNumber, decision),
    });
  }

  function openConfirm(): void {
    setEditingRowId(null);
    setDecidingRowId(null);
    setConfirmError(null);
    setConfirmOpen(true);
  }

  function closeConfirm(): void {
    setConfirmOpen(false);
    setConfirmError(null);
    requestAnimationFrame(() => openConfirmRef.current?.focus());
  }

  async function confirmImport(): Promise<void> {
    if (details === null || confirming) return;
    const { batch, summary } = details;
    if (confirmBlocker(batch, summary) !== null) return;
    const key = confirmKeyFor(
      confirmKeyRef.current,
      batch.id,
      batch.version,
      () => crypto.randomUUID(),
    );
    confirmKeyRef.current = key;
    // A quiet read still on the way would report the batch as it was.
    rowsRequestRef.current += 1;
    setConfirming(true);
    setConfirmError(null);
    const visit = visitRef.current;
    const left = (): boolean => visit !== visitRef.current;
    try {
      const response = await fetch(`/api/imports/${batch.id}/confirm`, {
        body: JSON.stringify({ version: key.version }),
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': key.key,
        },
        method: 'POST',
      });
      if (left() || expire(response.status)) return;
      if (!response.ok) {
        const message = reviewErrorMessage(
          'confirm',
          response.status,
          await publicErrorCode(response),
        );
        if (left()) return;
        if (reloadsAfter(response.status)) {
          setConfirmOpen(false);
          await loadRows(batch.id, offset);
          if (left()) return;
          setFeedback({ focus: true, kind: 'error', text: message });
          return;
        }
        setConfirmError(message);
        return;
      }
      const data: unknown = await response.json();
      if (left()) return;
      if (!isConfirmation(data) || data.batch.id !== batch.id) {
        setConfirmError(reviewErrorMessage('confirm', 503));
        return;
      }
      confirmKeyRef.current = null;
      replacedBatchRef.current = null;
      setConfirmOpen(false);
      setDetails((current) =>
        current?.batch.id === batch.id
          ? { ...current, batch: data.batch }
          : current,
      );
      setConfirmed({
        accountId: data.batch.accountId,
        count: data.importedCount,
        elsewhere: false,
        skipped: data.skippedCount,
      });
      setPhase('done');
    } catch {
      if (!left()) setConfirmError(reviewErrorMessage('confirm', 503));
    } finally {
      setConfirming(false);
    }
  }

  function startOver(): void {
    resetReview();
    setOpenBatch(null);
    setDetails(null);
    chooseFile(null);
    if (fileInputRef.current !== null) fileInputRef.current.value = '';
    headingRef.current?.focus();
  }

  /**
   * Back to a preview left open; its file is gone, so no remapping. The
   * account chosen for the next upload stays as the owner left it.
   */
  function resume(batch: ImportBatch): void {
    chooseFile(null);
    if (fileInputRef.current !== null) fileInputRef.current.value = '';
    replacedBatchRef.current = null;
    setPreviewError(null);
    void openPreview(batch);
  }

  function accountName(accountIdToName: string): string {
    return (
      findAccount(accountIdToName, accounts, inactive)?.name ??
      'Conta da importação'
    );
  }

  const blocker =
    details === null ? null : confirmBlocker(details.batch, details.summary);

  const shownBatch = details?.batch ?? openBatch;
  const shownAccount =
    shownBatch === null
      ? null
      : findAccount(shownBatch.accountId, accounts, inactive);
  const accountWarning = inactiveAccountWarning(shownAccount);
  const namesState = accountsState === 'ready' ? inactiveState : accountsState;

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
        <Link href="/movimentacoes">Movimentações</Link>
        <Link aria-current="page" href="/importacoes">
          Importações
        </Link>
        <Link href="/entrar">Minha sessão</Link>
        <Link href="/pesquisa">Pesquisar</Link>
      </header>
      <main
        className="accounts-page forecast-page import-page"
        id="main-content"
        tabIndex={-1}
      >
        <div className="accounts-heading">
          <span className="section-label">Seus registros</span>
          <h1 ref={headingRef} tabIndex={-1}>
            Importar extrato
          </h1>
          <p>
            Traga lançamentos de um arquivo OFX, CSV, JSON, XLSX ou PDF digital.
            Você revisa uma prévia antes de qualquer lançamento; o arquivo não é
            guardado.
          </p>
        </div>

        {access === 'unauthorized' && (
          <p ref={alertRef} role="alert" tabIndex={-1}>
            Seu acesso expirou. <Link href="/entrar">Entre novamente</Link> para
            importar extratos.
          </p>
        )}
        {access === 'forbidden' && (
          <p ref={alertRef} role="alert" tabIndex={-1}>
            Você não tem acesso a esta importação.
          </p>
        )}
        {replacedUploads > 0 && access === 'ok' && (
          <p className="form-message" role="status">
            {PREVIOUS_UPLOAD_NOTE}
          </p>
        )}
        {notice !== null && access === 'ok' && (
          <p className="form-message" role="status">
            {notice}
          </p>
        )}

        {access === 'ok' && phase === 'done' && confirmed !== null && (
          <section aria-labelledby={`${id}-done`}>
            <h2 id={`${id}-done`} ref={doneHeadingRef} tabIndex={-1}>
              4. Importação confirmada
            </h2>
            <p className="form-message" role="status">
              {importedMessage(confirmed.count)}
              {confirmed.skipped > 0 &&
                ` ${skippedMessage(confirmed.skipped, true)}`}
            </p>
            {confirmed.elsewhere && (
              <p>
                Esta importação já estava confirmada. Nada foi lançado de novo.
              </p>
            )}
            <p>
              Os lançamentos ficam ligados a esta importação e já contam no
              saldo de {accountName(confirmed.accountId)}.
            </p>
            <div className="account-filters">
              <Link href={`/contas/${confirmed.accountId}/movimentacoes`}>
                Ver o extrato da conta
              </Link>
              {details !== null && (
                <Link href={`/importacoes/${details.batch.id}/reverter`}>
                  Ver impacto e reverter a importação
                </Link>
              )}
              <button onClick={startOver} type="button">
                Importar outro arquivo
              </button>
            </div>
          </section>
        )}

        {access === 'ok' && phase !== 'preview' && phase !== 'done' && (
          <section aria-labelledby={`${id}-choose`}>
            <h2 id={`${id}-choose`}>1. Conta e arquivo</h2>
            {accountsState === 'loading' && (
              <p role="status">Carregando contas…</p>
            )}
            {accountsState === 'unavailable' && (
              <p role="alert">
                Não foi possível carregar as contas.{' '}
                <button
                  onClick={() => {
                    // The button goes away while the accounts load.
                    headingRef.current?.focus();
                    void loadAccounts();
                  }}
                  type="button"
                >
                  Tentar novamente
                </button>
              </p>
            )}
            {accountsState === 'ready' && accounts.length === 0 && (
              <p role="status">
                Você ainda não tem contas ativas.{' '}
                <Link href="/contas">Crie ou reative uma conta</Link> para
                importar um extrato.
              </p>
            )}
            {accountsState === 'ready' && accounts.length > 0 && (
              <form
                className="account-form"
                noValidate
                onSubmit={(event) => void inspect(event)}
              >
                <label htmlFor={`${id}-account`}>Conta</label>
                <select
                  disabled={uploading}
                  id={`${id}-account`}
                  onChange={(event) => {
                    newAttempt();
                    setAccountId(event.target.value);
                  }}
                  required
                  value={accountId}
                >
                  <option value="">Escolha a conta</option>
                  {accounts.map(({ account }) => (
                    <option key={account.id} value={account.id}>
                      {account.name} ({account.currencyCode})
                    </option>
                  ))}
                </select>
                <label htmlFor={`${id}-file`}>Arquivo do extrato</label>
                <input
                  accept={acceptedExtensions.join(',')}
                  aria-describedby={`${id}-file-note`}
                  id={`${id}-file`}
                  onChange={(event) => {
                    chooseFile(event.target.files?.[0] ?? null);
                  }}
                  ref={fileInputRef}
                  required
                  type="file"
                />
                <p className="field-note" id={`${id}-file-note`}>
                  Arquivos .ofx, .csv, .json, .xlsx ou .pdf de até 5 MB. O PDF
                  precisa ser digital, não escaneado.
                </p>
                {chooseError !== null && (
                  <p className="form-message error" role="alert">
                    {chooseError}
                  </p>
                )}
                <button
                  aria-busy={inspecting}
                  className="primary-action"
                  disabled={inspecting || uploading}
                  type="submit"
                >
                  {inspecting ? 'Analisando arquivo…' : 'Analisar arquivo'}
                </button>
              </form>
            )}
          </section>
        )}

        {access === 'ok' && phase === 'choose' && (
          <ImportHistoryList
            accounts={accounts}
            accountsReady={accountsState === 'ready'}
            inactive={inactive}
            namesState={namesState}
            onAccountsNeeded={needAccounts}
            onExpire={expire}
            onResume={resume}
            revision={historyRevision}
          />
        )}

        {access === 'ok' && phase === 'mapping' && inspection !== null && (
          <section aria-labelledby={`${id}-mapping`}>
            <h2 id={`${id}-mapping`} ref={mappingHeadingRef} tabIndex={-1}>
              2. {inspection.mappingApplicable ? 'Mapear colunas' : 'Enviar'}
            </h2>
            {inspection.mappingApplicable && draft !== null ? (
              <MappingStep
                appliedTemplateName={appliedTemplate?.name ?? null}
                busy={uploading}
                draft={draft}
                inspection={inspection}
                issues={issues}
                onApplyTemplate={applyTemplate}
                onChange={changeDraft}
                onRetryTemplates={() => {
                  mappingHeadingRef.current?.focus();
                  void loadTemplates();
                }}
                onSaveTemplate={saveTemplate}
                savingTemplate={savingTemplate}
                templateFeedback={templateFeedback}
                templates={templates}
                templatesState={templatesState}
              />
            ) : (
              <p>
                {inspection.format === 'pdf'
                  ? 'O texto do PDF é lido agora e o arquivo não é guardado. Confira a prévia com o extrato: o que não estiver claro fica para você corrigir.'
                  : `Arquivos ${inspection.format.toUpperCase()} já trazem os campos de cada lançamento: não é preciso mapear colunas.`}
              </p>
            )}
            {sendError !== null && (
              <p className="form-message error" role="alert">
                {sendError}
              </p>
            )}
            <button
              aria-busy={uploading}
              className="primary-action"
              disabled={uploading || inspecting}
              onClick={() => void send()}
              type="button"
            >
              {uploading ? 'Enviando…' : 'Enviar e ver a prévia'}
            </button>
          </section>
        )}

        {access === 'ok' && phase === 'preview' && shownBatch !== null && (
          <section aria-labelledby={`${id}-preview`}>
            <h2 id={`${id}-preview`} ref={previewHeadingRef} tabIndex={-1}>
              3. Prévia da importação
            </h2>
            <p>
              Conta: {accountLabel(shownAccount, namesState)}
              {shownAccount === null &&
                accountsState === 'ready' &&
                inactiveState === 'unavailable' && (
                  <>
                    {' '}
                    <button
                      onClick={() => {
                        previewHeadingRef.current?.focus();
                        void loadInactive();
                      }}
                      type="button"
                    >
                      Carregar o nome de novo
                    </button>
                  </>
                )}
            </p>
            {accountWarning !== null && shownBatch.status === 'preview' && (
              <p className="form-message warning">
                {accountWarning} <Link href="/contas">Abrir Contas</Link>
              </p>
            )}
            {inspection === null &&
              shownBatch.mapping !== null &&
              canChangeMapping(shownBatch.status) && (
                <p className="field-note">{REMAP_NOTE}</p>
              )}
            {rowsState === 'loading' && <p role="status">Carregando linhas…</p>}
            {rowsState === 'unavailable' && (
              <p role="alert">
                Não foi possível carregar as linhas da prévia.{' '}
                <button
                  disabled={reviewBusy || confirming}
                  onClick={() => {
                    previewHeadingRef.current?.focus();
                    void loadRows(shownBatch.id, rowsOffsetRef.current);
                  }}
                  type="button"
                >
                  Tentar novamente
                </button>
              </p>
            )}
            {details === null && (
              <dl className="import-summary">
                <div>
                  <dt>Arquivo</dt>
                  <dd>{shownBatch.fileName}</dd>
                </div>
                <div>
                  <dt>Situação</dt>
                  <dd>{statusLabel(shownBatch.status)}</dd>
                </div>
              </dl>
            )}
            {details !== null && (
              <BatchPreview
                accountName={accountName}
                columnNames={previewColumnNames(inspection, details)}
                details={details}
                editRevision={editRevision}
                editingRowId={editingRowId}
                feedback={feedback}
                feedbackRef={feedbackRef}
                ids={reviewIds}
                loadingRows={rowsState === 'loading'}
                offset={offset}
                decidingRowId={decidingRowId}
                filter={filter}
                onCancelDecide={() => {
                  setDecidingRowId(null);
                }}
                onCancelEdit={() => {
                  setEditingRowId(null);
                }}
                onDecide={decideDuplicate}
                onFilterChange={setFilter}
                onPage={(next) => {
                  setEditingRowId(null);
                  setDecidingRowId(null);
                  void loadRows(details.batch.id, next);
                }}
                onSaveRow={saveRow}
                onStartEdit={(rowId) => {
                  setFeedback(null);
                  setConfirmOpen(false);
                  setDecidingRowId(null);
                  setEditingRowId(rowId);
                }}
                onStartDecide={(rowId) => {
                  setFeedback(null);
                  setConfirmOpen(false);
                  setEditingRowId(null);
                  setDecidingRowId(rowId);
                }}
                onToggleExclusion={toggleExclusion}
                reviewBusy={reviewBusy || confirming || rowsState === 'loading'}
                templateName={
                  templates.find(
                    (template) =>
                      template.id === details.batch.mappingTemplateId,
                  )?.name ?? null
                }
              />
            )}
            {previewError !== null && (
              <p className="form-message error" role="alert">
                {previewError}
              </p>
            )}
            {details?.batch.status === 'preview' &&
              rowsState !== 'loading' &&
              !confirmOpen && (
                <div className="import-confirm-open">
                  {blocker !== null && (
                    <p
                      className="form-message error"
                      id={reviewIds.confirmBlocker}
                    >
                      {blocker}
                    </p>
                  )}
                  {blocker === null && (
                    <p className="field-note" id={reviewIds.confirmBlocker}>
                      Pronto para confirmar:{' '}
                      {entriesLabel(rowsToRecord(details.summary))}.
                    </p>
                  )}
                  <button
                    aria-describedby={reviewIds.confirmBlocker}
                    className="primary-action"
                    disabled={blocker !== null || reviewBusy || confirming}
                    onClick={openConfirm}
                    ref={openConfirmRef}
                    type="button"
                  >
                    Revisar e confirmar
                  </button>
                </div>
              )}
            {details?.batch.status === 'preview' && confirmOpen && (
              <ConfirmStep
                accountName={accountName}
                batch={details.batch}
                blocker={blocker}
                busy={confirming || reviewBusy || rowsState === 'loading'}
                confirming={confirming}
                error={confirmError}
                ids={reviewIds}
                onBack={closeConfirm}
                onConfirm={() => void confirmImport()}
                summary={details.summary}
              />
            )}
            <div className="account-filters">
              {inspection?.mappingApplicable === true &&
                canChangeMapping(shownBatch.status) && (
                  <button
                    disabled={discarding || confirming}
                    onClick={changeMapping}
                    type="button"
                  >
                    Alterar mapeamento
                  </button>
                )}
              {(shownBatch.status === 'preview' ||
                shownBatch.status === 'failed') && (
                <button
                  aria-busy={discarding}
                  disabled={discarding || confirming}
                  onClick={() => void discard()}
                  type="button"
                >
                  {discarding ? 'Descartando…' : 'Descartar'}
                </button>
              )}
              {inspection === null && shownBatch.status !== 'reversed' && (
                <button
                  disabled={discarding || confirming || reviewBusy}
                  onClick={startOver}
                  type="button"
                >
                  Voltar às importações
                </button>
              )}
              {shownBatch.status === 'reversed' && (
                <button onClick={startOver} type="button">
                  Importar outro arquivo
                </button>
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
