import { Currency, type CurrencySnapshot } from '../money/currency.js';
import {
  canonicalImportMappingJson,
  parseImportMapping,
  type ImportMapping,
} from './import-mapping.js';
import {
  IMPORT_FILE_NAME_MAX_LENGTH,
  IMPORT_MAX_ROWS,
} from './import-limits.js';
import {
  validImportDocument,
  type ImportDocumentReading,
} from './import-document.js';

export const importFormats = ['ofx', 'csv', 'json', 'xlsx', 'pdf'] as const;
export type ImportFormat = (typeof importFormats)[number];

export const importBatchStatuses = [
  'received',
  'validating',
  'preview',
  'confirmed',
  'reversed',
  'failed',
  'discarded',
] as const;
export type ImportBatchStatus = (typeof importBatchStatuses)[number];

/** Why a readable-type file could not be turned into staged rows. */
export const importFailureCodes = [
  'unreadable_content',
  'unrecognized_layout',
  'unknown_columns',
  'unsupported_version',
  'unsafe_content',
  'no_rows',
  // US-077 (ADR-056): refusals of a PDF file.
  'password_protected',
  'no_extractable_text',
  'resource_limit_exceeded',
] as const;
export type ImportFailureCode = (typeof importFailureCodes)[number];

export type ImportBatchTotals = Readonly<{
  rows: number;
  valid: number;
  invalid: number;
}>;

export type ImportBatchSnapshot = Readonly<{
  id: string;
  ownerId: string;
  accountId: string;
  fileName: string;
  format: ImportFormat;
  status: ImportBatchStatus;
  failureCode: ImportFailureCode | null;
  currency: CurrencySnapshot;
  contentSha256: string;
  totals: ImportBatchTotals;
  /** Column mapping applied to a tabular file (US-073); null otherwise. */
  mapping: ImportMapping | null;
  /** Saved template the mapping came from, kept for traceability. */
  mappingTemplateId: string | null;
  /** Pages read from a PDF (US-077); absent or null for other formats. */
  document?: ImportDocumentReading | null;
  createdAt: Date;
  updatedAt: Date;
  discardedAt: Date | null;
  /** When the owner confirmed the batch (US-074); null otherwise. */
  confirmedAt: Date | null;
  /** When the owner reversed the confirmed batch (US-080); null otherwise. */
  reversedAt: Date | null;
  version: number;
}>;

export class InvalidImportBatchError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'InvalidImportBatchError';
  }
}

export class ImportBatchStateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ImportBatchStateError';
  }
}

const transitions: Readonly<
  Record<ImportBatchStatus, readonly ImportBatchStatus[]>
> = {
  received: ['validating', 'discarded'],
  validating: ['preview', 'failed', 'discarded'],
  preview: ['confirmed', 'discarded'],
  failed: ['discarded'],
  confirmed: ['reversed'],
  reversed: [],
  discarded: [],
};

const sha256Hex = /^[0-9a-f]{64}$/u;
// eslint-disable-next-line no-control-regex -- strips control characters on purpose
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/gu;

/**
 * Keeps only the base name of an uploaded file (RF-079 minimization): no
 * directories, no control characters, at most 120 characters.
 */
export function minimizeImportFileName(name: string): string {
  const base = name.split(/[\\/]/u).pop() ?? '';
  const cleaned = base.replace(controlCharacters, '').trim();
  if (cleaned.length === 0) return 'arquivo';
  const characters = Array.from(cleaned);
  if (characters.length <= IMPORT_FILE_NAME_MAX_LENGTH) return cleaned;
  const dot = cleaned.lastIndexOf('.');
  const extension =
    dot > 0 && cleaned.length - dot <= 6 ? cleaned.slice(dot) : '';
  return (
    characters
      .slice(0, IMPORT_FILE_NAME_MAX_LENGTH - extension.length)
      .join('') + extension
  );
}

export function isImportFormat(value: string): value is ImportFormat {
  return (importFormats as readonly string[]).includes(value);
}

/** One structured import of a statement into an owned account (RF-079). */
export class ImportBatch {
  private constructor(private state: ImportBatchSnapshot) {}

  public static receive(
    input: Readonly<{
      id: string;
      ownerId: string;
      accountId: string;
      fileName: string;
      format: ImportFormat;
      currency: Currency;
      contentSha256: string;
      receivedAt: Date;
      mapping?: ImportMapping | null | undefined;
      mappingTemplateId?: string | null | undefined;
    }>,
  ): ImportBatch {
    return new ImportBatch(
      validated({
        accountId: input.accountId,
        confirmedAt: null,
        contentSha256: input.contentSha256,
        createdAt: input.receivedAt,
        currency: input.currency.toSnapshot(),
        discardedAt: null,
        failureCode: null,
        fileName: minimizeImportFileName(input.fileName),
        format: input.format,
        id: input.id,
        mapping: input.mapping ?? null,
        mappingTemplateId: input.mappingTemplateId ?? null,
        ownerId: input.ownerId,
        reversedAt: null,
        status: 'received',
        totals: { invalid: 0, rows: 0, valid: 0 },
        updatedAt: input.receivedAt,
        version: 1,
      }),
    );
  }

  public static restore(snapshot: ImportBatchSnapshot): ImportBatch {
    return new ImportBatch(validated(snapshot));
  }

  public get id(): string {
    return this.state.id;
  }

  public get ownerId(): string {
    return this.state.ownerId;
  }

  public get status(): ImportBatchStatus {
    return this.state.status;
  }

  public get version(): number {
    return this.state.version;
  }

  public get currency(): Currency {
    return Currency.restore(this.state.currency);
  }

  public startValidation(at: Date): void {
    this.move('validating', at, {});
  }

  /** Rows were staged; counters describe them, `document` their pages. */
  public presentPreview(
    totals: ImportBatchTotals,
    at: Date,
    document: ImportDocumentReading | null = null,
  ): void {
    this.move('preview', at, { document, totals });
  }

  public fail(code: ImportFailureCode, at: Date): void {
    this.move('failed', at, {
      failureCode: code,
      totals: { invalid: 0, rows: 0, valid: 0 },
    });
  }

  /**
   * A staged row was edited, excluded or included (US-074). The staging
   * version moves so concurrent reviews and confirmations see the change;
   * totals count valid and invalid rows, excluded ones included.
   */
  public reviseStaging(totals: ImportBatchTotals, at: Date): void {
    if (this.state.status !== 'preview') {
      throw new ImportBatchStateError(
        `Import batch in ${this.state.status} cannot be reviewed.`,
      );
    }
    this.change(at, { totals });
  }

  /**
   * Records the user's confirmation (US-074). The transactions are recorded
   * by the confirmation command; nothing is executed outside Seshat.
   */
  public confirm(at: Date): void {
    this.move('confirmed', at, { confirmedAt: at });
  }

  /**
   * Withdraws a confirmed batch (US-080, RN-041). Terminal: the batch, its
   * confirmation instant and the link of every entry are kept (INV-032). It
   * only reorganizes records; nothing is undone outside Seshat.
   */
  public reverse(at: Date): void {
    this.move('reversed', at, { reversedAt: at });
  }

  /** The owner abandons the batch, or retention purges its staging. */
  public discard(at: Date): void {
    this.move('discarded', at, { discardedAt: at });
  }

  public toSnapshot(): ImportBatchSnapshot {
    return {
      ...this.state,
      currency: { ...this.state.currency },
      totals: { ...this.state.totals },
    };
  }

  private move(
    next: ImportBatchStatus,
    at: Date,
    changes: Partial<ImportBatchSnapshot>,
  ): void {
    if (!transitions[this.state.status].includes(next)) {
      throw new ImportBatchStateError(
        `Import batch cannot move from ${this.state.status} to ${next}.`,
      );
    }
    this.change(at, { ...changes, status: next });
  }

  private change(at: Date, changes: Partial<ImportBatchSnapshot>): void {
    if (at.getTime() < this.state.createdAt.getTime()) {
      throw new InvalidImportBatchError(
        'Import batch change cannot precede its creation.',
      );
    }
    this.state = validated({
      ...this.state,
      ...changes,
      updatedAt: at,
      version: this.state.version + 1,
    });
  }
}

function validDocument(
  snapshot: ImportBatchSnapshot,
): ImportDocumentReading | null {
  const document = snapshot.document ?? null;
  if (document === null) return null;
  if (snapshot.format !== 'pdf') {
    throw new InvalidImportBatchError('Only a PDF batch describes its pages.');
  }
  const valid = validImportDocument(document);
  if (valid === null) {
    throw new InvalidImportBatchError('Invalid import document pages.');
  }
  return valid;
}

function validated(snapshot: ImportBatchSnapshot): ImportBatchSnapshot {
  for (const [field, value] of [
    ['id', snapshot.id],
    ['ownerId', snapshot.ownerId],
    ['accountId', snapshot.accountId],
    ['fileName', snapshot.fileName],
  ] as const) {
    if (value.trim().length === 0) {
      throw new InvalidImportBatchError(`Import batch ${field} is required.`);
    }
  }
  if (Array.from(snapshot.fileName).length > IMPORT_FILE_NAME_MAX_LENGTH) {
    throw new InvalidImportBatchError('Import file name is too long.');
  }
  if (!isImportFormat(snapshot.format)) {
    throw new InvalidImportBatchError('Unsupported import format.');
  }
  if (!importBatchStatuses.includes(snapshot.status)) {
    throw new InvalidImportBatchError('Unknown import batch status.');
  }
  if (!sha256Hex.test(snapshot.contentSha256)) {
    throw new InvalidImportBatchError('Content digest must be SHA-256 hex.');
  }
  Currency.restore(snapshot.currency);
  const { rows, valid, invalid } = snapshot.totals;
  for (const count of [rows, valid, invalid]) {
    if (!Number.isSafeInteger(count) || count < 0 || count > IMPORT_MAX_ROWS) {
      throw new InvalidImportBatchError('Invalid import batch totals.');
    }
  }
  if (valid + invalid !== rows) {
    throw new InvalidImportBatchError('Valid and invalid rows must add up.');
  }
  if ((snapshot.status === 'failed') !== (snapshot.failureCode !== null)) {
    throw new InvalidImportBatchError(
      'Only a failed import batch carries a failure code.',
    );
  }
  if (
    snapshot.failureCode !== null &&
    !importFailureCodes.includes(snapshot.failureCode)
  ) {
    throw new InvalidImportBatchError('Unknown import failure code.');
  }
  if ((snapshot.status === 'discarded') !== (snapshot.discardedAt !== null)) {
    throw new InvalidImportBatchError(
      'Only a discarded import batch carries a discard instant.',
    );
  }
  const wasConfirmed =
    snapshot.status === 'confirmed' || snapshot.status === 'reversed';
  if (wasConfirmed !== (snapshot.confirmedAt !== null)) {
    throw new InvalidImportBatchError(
      'Only a confirmed import batch carries a confirmation instant.',
    );
  }
  if ((snapshot.status === 'reversed') !== (snapshot.reversedAt !== null)) {
    throw new InvalidImportBatchError(
      'Only a reversed import batch carries a reversal instant.',
    );
  }
  if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 1) {
    throw new InvalidImportBatchError('Invalid import batch version.');
  }
  for (const value of [
    snapshot.createdAt,
    snapshot.updatedAt,
    ...(snapshot.confirmedAt === null ? [] : [snapshot.confirmedAt]),
    ...(snapshot.reversedAt === null ? [] : [snapshot.reversedAt]),
  ]) {
    if (Number.isNaN(value.getTime())) {
      throw new InvalidImportBatchError('Invalid import batch instant.');
    }
  }
  if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
    throw new InvalidImportBatchError('Update cannot precede creation.');
  }
  if (snapshot.mappingTemplateId !== null && snapshot.mapping === null) {
    throw new InvalidImportBatchError('A template id needs its mapping.');
  }
  return {
    ...snapshot,
    currency: { ...snapshot.currency },
    document: validDocument(snapshot),
    mapping:
      snapshot.mapping === null
        ? null
        : parseImportMapping(
            JSON.parse(canonicalImportMappingJson(snapshot.mapping)),
          ),
    totals: { ...snapshot.totals },
  };
}
