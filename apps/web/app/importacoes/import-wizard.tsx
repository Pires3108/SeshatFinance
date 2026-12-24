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
  type AccountWithBalance,
} from '../accounts/account-contract';
import {
  BatchPreview,
  ROWS_PAGE_SIZE,
  type ReviewFeedback,
} from './batch-preview';
import { ConfirmStep } from './confirm-step';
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
  bankTemplateMessage,
  directionMessage,
  failureMessage,
  importErrorMessage,
} from './import-messages';
import { acceptedExtensions, fileProblem } from './import-presentation';
import {
  confirmBlocker,
  confirmedImport,
  confirmKeyFor,
  decisionSavedMessage,
  entriesLabel,
  importedMessage,
  leavesFilteredView,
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

type Phase = 'choose' | 'mapping' | 'preview' | 'done';
/** `elsewhere`: a reload found the batch already confirmed. */
type Confirmed = ConfirmedImport & Readonly<{ elsewhere: boolean }>;
type Access = 'ok' | 'unauthorized' | 'forbidden';
type LoadState = 'loading' | 'ready' | 'unavailable';
const noFilter: RowFilter = { problems: false, undecided: false };

type DecisionValues = Readonly<{
  decision: ImportDuplicateDecision;
  reason: string | null;
}>;

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const data: unknown = await response.json();
    const code =
      typeof data === 'object' && data !== null
        ? (data as Record<string, unknown>).code
        : undefined;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Summary shown while the first page of a new batch loads. */
function pendingSummary(batch: ImportBatch): ImportBatchDetails['summary'] {
  return {
    effects: [],
    duplicates: { exact: 0, keptExisting: 0, suspected: 0, undecided: 0 },
    excluded: 0,
    invalid: batch.totals.invalid,
    rows: batch.totals.rows,
    valid: batch.totals.valid,
  };
}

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
  /** Whether the bank template found in the file may read it (US-079). */
  const [useBankTemplate, setUseBankTemplate] = useState(true);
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
  const [sendError, setSendError] = useState<string | null>(null);
  const [details, setDetails] = useState<ImportBatchDetails | null>(null);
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
  /** The batch an "Alterar mapeamento" replaces, discarded after the resend. */
  const replacedBatchRef = useRef<string | null>(null);

  const expire = useCallback((status: number): boolean => {
    if (status !== 401 && status !== 403) return false;
    setAccess(status === 401 ? 'unauthorized' : 'forbidden');
    setAccounts([]);
    setInspection(null);
    setDraft(null);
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

  function chooseFile(next: File | null): void {
    newAttempt();
    setNotice(null);
    setFile(next);
    setChooseError(next === null ? null : fileProblem(next));
    setInspection(null);
    setUseBankTemplate(true);
    setDraft(null);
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
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      const response = await fetch('/api/imports/inspect', {
        body: form,
        cache: 'no-store',
        method: 'POST',
      });
      if (expire(response.status)) return;
      if (!response.ok) {
        setChooseError(
          importErrorMessage(
            'inspect',
            response.status,
            await errorCode(response),
          ),
        );
        return;
      }
      const data: unknown = await response.json();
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
      setUseBankTemplate(true);
      setIssues([]);
      setAppliedTemplate(null);
      setTemplateFeedback(null);
      if (data.mappingApplicable) {
        setDraft(
          draftFromMapping(
            data.suggestedMapping,
            data.format === 'xlsx' ? (data.sheets[0]?.name ?? null) : null,
          ),
        );
        void loadTemplates();
      } else {
        setDraft(null);
      }
      setPhase('mapping');
    } catch {
      setChooseError(importErrorMessage('inspect', 503));
    } finally {
      setInspecting(false);
    }
  }

  function changeDraft(next: MappingDraft): void {
    newAttempt();
    setDraft(next);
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
    setDraft(applied.draft);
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
        setTemplateFeedback({
          kind: 'error',
          text: importErrorMessage(
            'template',
            response.status,
            await errorCode(response),
          ),
        });
        return false;
      }
      const created: unknown = await response.json();
      if (!isTemplate(created)) {
        setTemplateFeedback({
          kind: 'error',
          text: importErrorMessage('template', 503),
        });
        return false;
      }
      setTemplates((items) => [...items, created]);
      setAppliedTemplate(created);
      newAttempt();
      setTemplateFeedback({
        kind: 'success',
        text: `Modelo “${created.name}” salvo.`,
      });
      return true;
    } catch {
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
      if (!quiet) setRowsState('loading');
      try {
        const response = await fetch(
          `/api/imports/${batchId}?offset=${String(nextOffset)}&limit=${String(ROWS_PAGE_SIZE)}`,
          { cache: 'no-store' },
        );
        if (expire(response.status)) return false;
        const data: unknown = response.ok ? await response.json() : null;
        if (!isBatchDetails(data)) {
          if (!quiet) setRowsState('unavailable');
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
        if (!quiet) setRowsState('unavailable');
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

  /** A CSV of a known bank needs no mapping unless the holder refuses. */
  const csvTemplate = inspection?.bankTemplate ?? null;
  const readsWithTemplate =
    useBankTemplate && csvTemplate?.status === 'applied';

  async function send(): Promise<void> {
    if (uploading || file === null || inspection === null) return;
    setSendError(null);
    const form = new FormData();
    form.append('accountId', accountId);
    if (!useBankTemplate) form.append('bankTemplate', 'none');
    if (inspection.mappingApplicable && !readsWithTemplate) {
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
    setUploading(true);
    try {
      const response = await fetch('/api/imports', {
        body: form,
        cache: 'no-store',
        headers: { 'Idempotency-Key': key },
        method: 'POST',
      });
      if (expire(response.status)) return;
      if (!response.ok) {
        setSendError(
          importErrorMessage(
            'upload',
            response.status,
            await errorCode(response),
          ),
        );
        return;
      }
      const batch: unknown = await response.json();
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
      setPreviewError(
        replacedKept
          ? 'A prévia anterior não pôde ser descartada; ela expira sozinha e não altera saldos.'
          : null,
      );
      resetReview();
      setDetails({
        batch,
        rows: { items: [], limit: ROWS_PAGE_SIZE, offset: 0, totalCount: 0 },
        summary: pendingSummary(batch),
      });
      setPhase('preview');
      await loadRows(batch.id, 0);
    } catch {
      setSendError(importErrorMessage('upload', 503));
    } finally {
      setUploading(false);
    }
  }

  /** Back to step 2; the preview is replaced once the file is sent again. */
  function changeReading(withBankTemplate: boolean): void {
    if (details === null) return;
    setUseBankTemplate(withBankTemplate);
    replacedBatchRef.current = details.batch.id;
    newAttempt();
    resetReview();
    setDetails(null);
    setPreviewError(null);
    setPhase('mapping');
  }

  async function discard(): Promise<void> {
    if (details === null || discarding) return;
    if (
      !window.confirm(
        'Descartar esta importação? As linhas da prévia serão apagadas e nada será lançado.',
      )
    )
      return;
    setDiscarding(true);
    setPreviewError(null);
    try {
      const response = await fetch(`/api/imports/${details.batch.id}/discard`, {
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
      if (expire(response.status)) return null;
      if (!response.ok) {
        const message = reviewErrorMessage(
          action,
          response.status,
          await errorCode(response),
        );
        if (reloadsAfter(response.status)) {
          setEditingRowId(null);
          setDecidingRowId(null);
          await loadRows(batch.id, offset);
        }
        setFeedback({ focus: true, kind: 'error', text: message });
        return null;
      }
      const data: unknown = await response.json();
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
   */
  async function refreshSuspicions(
    hadDuplicates: boolean,
    result: ImportRowReview,
  ): Promise<void> {
    if (hadDuplicates || hasSuspicions(result.summary))
      await loadRows(result.batch.id, offset, true);
  }

  async function saveRow(row: ImportRow, values: EditValues): Promise<void> {
    const hadDuplicates = details !== null && hasSuspicions(details.summary);
    const result = await review(row, 'edit', values);
    if (result === null) return;
    await refreshSuspicions(hadDuplicates, result);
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
    await refreshSuspicions(hadDuplicates, result);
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
    await refreshSuspicions(hadDuplicates, result);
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
    setConfirming(true);
    setConfirmError(null);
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
      if (expire(response.status)) return;
      if (!response.ok) {
        const message = reviewErrorMessage(
          'confirm',
          response.status,
          await errorCode(response),
        );
        if (reloadsAfter(response.status)) {
          setConfirmOpen(false);
          await loadRows(batch.id, offset);
          setFeedback({ focus: true, kind: 'error', text: message });
          return;
        }
        setConfirmError(message);
        return;
      }
      const data: unknown = await response.json();
      if (!isConfirmation(data)) {
        setConfirmError(reviewErrorMessage('confirm', 503));
        return;
      }
      confirmKeyRef.current = null;
      replacedBatchRef.current = null;
      setConfirmOpen(false);
      setDetails((current) =>
        current === null ? current : { ...current, batch: data.batch },
      );
      setConfirmed({
        accountId: data.batch.accountId,
        count: data.importedCount,
        elsewhere: false,
        skipped: data.skippedCount,
      });
      setPhase('done');
    } catch {
      setConfirmError(reviewErrorMessage('confirm', 503));
    } finally {
      setConfirming(false);
    }
  }

  function startOver(): void {
    resetReview();
    setDetails(null);
    chooseFile(null);
    if (fileInputRef.current !== null) fileInputRef.current.value = '';
    headingRef.current?.focus();
  }

  function accountName(accountIdToName: string): string {
    return (
      accounts.find((item) => item.account.id === accountIdToName)?.account
        .name ?? 'Conta da importação'
    );
  }

  const blocker =
    details === null ? null : confirmBlocker(details.batch, details.summary);

  const batchTemplate = details?.batch.bankTemplate ?? null;

  const selectedAccount = accounts.find(
    (item) => item.account.id === accountId,
  );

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
                <button onClick={() => void loadAccounts()} type="button">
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
                  disabled={inspecting}
                  type="submit"
                >
                  {inspecting ? 'Analisando arquivo…' : 'Analisar arquivo'}
                </button>
              </form>
            )}
          </section>
        )}

        {access === 'ok' && phase === 'mapping' && inspection !== null && (
          <section aria-labelledby={`${id}-mapping`}>
            <h2 id={`${id}-mapping`} ref={mappingHeadingRef} tabIndex={-1}>
              2.{' '}
              {inspection.mappingApplicable && !readsWithTemplate
                ? 'Mapear colunas'
                : 'Enviar'}
            </h2>
            {(csvTemplate !== null || !useBankTemplate) && (
              // One region for both messages, so that switching is announced.
              <p
                className={
                  csvTemplate?.status === 'layout_changed'
                    ? 'form-message warning'
                    : 'form-message'
                }
                role="status"
              >
                {useBankTemplate && csvTemplate !== null
                  ? bankTemplateMessage(csvTemplate)
                  : 'O arquivo será lido sem o modelo do banco.'}
                {csvTemplate !== null &&
                  !readsWithTemplate &&
                  directionMessage(csvTemplate) !== null &&
                  ` ${directionMessage(csvTemplate) ?? ''}`}
              </p>
            )}
            {(readsWithTemplate || !useBankTemplate) && (
              <button
                disabled={uploading}
                onClick={() => {
                  newAttempt();
                  setUseBankTemplate(!useBankTemplate);
                }}
                type="button"
              >
                {useBankTemplate
                  ? 'Não usar o modelo do banco'
                  : 'Usar o modelo do banco'}
              </button>
            )}
            {readsWithTemplate ? null : inspection.mappingApplicable &&
              draft !== null ? (
              <MappingStep
                appliedTemplateName={appliedTemplate?.name ?? null}
                busy={uploading}
                draft={draft}
                inspection={inspection}
                issues={issues}
                onApplyTemplate={applyTemplate}
                onChange={changeDraft}
                onRetryTemplates={() => void loadTemplates()}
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
              disabled={uploading}
              onClick={() => void send()}
              type="button"
            >
              {uploading ? 'Enviando…' : 'Enviar e ver a prévia'}
            </button>
          </section>
        )}

        {access === 'ok' && phase === 'preview' && details !== null && (
          <section aria-labelledby={`${id}-preview`}>
            <h2 id={`${id}-preview`} ref={previewHeadingRef} tabIndex={-1}>
              3. Prévia da importação
            </h2>
            {selectedAccount !== undefined && (
              <p>Conta: {selectedAccount.account.name}</p>
            )}
            {rowsState === 'loading' && <p role="status">Carregando linhas…</p>}
            {rowsState === 'unavailable' && (
              <p role="alert">
                Não foi possível carregar as linhas da prévia.{' '}
                <button
                  onClick={() => void loadRows(details.batch.id, offset)}
                  type="button"
                >
                  Tentar novamente
                </button>
              </p>
            )}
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
              reviewBusy={reviewBusy || confirming}
              templateName={
                templates.find(
                  (template) => template.id === details.batch.mappingTemplateId,
                )?.name ?? null
              }
            />
            {previewError !== null && (
              <p className="form-message error" role="alert">
                {previewError}
              </p>
            )}
            {details.batch.status === 'preview' &&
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
            {details.batch.status === 'preview' && confirmOpen && (
              <ConfirmStep
                accountName={accountName}
                batch={details.batch}
                blocker={blocker}
                busy={confirming || reviewBusy}
                confirming={confirming}
                error={confirmError}
                ids={reviewIds}
                onBack={closeConfirm}
                onConfirm={() => void confirmImport()}
                summary={details.summary}
              />
            )}
            <div className="account-filters">
              {inspection !== null &&
                details.batch.status !== 'confirmed' &&
                batchTemplate !== null &&
                batchTemplate.status !== 'layout_changed' &&
                // Refusing the template does not make up for the account.
                details.batch.failureCode !== 'card_account_required' && (
                  <button
                    disabled={discarding || confirming}
                    onClick={() => {
                      changeReading(batchTemplate.status === 'refused');
                    }}
                    type="button"
                  >
                    {batchTemplate.status === 'refused'
                      ? 'Usar o modelo do banco'
                      : 'Não usar o modelo do banco'}
                  </button>
                )}
              {inspection?.mappingApplicable === true &&
                batchTemplate?.status !== 'applied' &&
                details.batch.status !== 'confirmed' && (
                  <button
                    disabled={discarding || confirming}
                    onClick={() => {
                      changeReading(useBankTemplate);
                    }}
                    type="button"
                  >
                    Alterar mapeamento
                  </button>
                )}
              {(details.batch.status === 'preview' ||
                details.batch.status === 'failed') && (
                <button
                  aria-busy={discarding}
                  disabled={discarding || confirming}
                  onClick={() => void discard()}
                  type="button"
                >
                  {discarding ? 'Descartando…' : 'Descartar'}
                </button>
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
