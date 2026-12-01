import {
  CivilDate,
  Currency,
  FinancialAuditEvent,
  InvalidRecurrenceRuleError,
  Money,
  nextOccurrencesOf,
  RecurrenceRule,
  type FinancialAuditAction,
  type RecurrenceCustomUnit,
  type RecurrenceFrequency,
  type RecurrenceKind,
  type RecurrenceMissingDayPolicy,
  type RecurrenceRuleLifecycle,
  type RecurrenceRuleSnapshot,
  type RecurrenceTerms,
} from '@seshat/domain';

import type { AccountRepository } from '../accounts/create-account.js';
import type { CategoryRepository } from '../classifications/manage-category.js';
import type { CostCenterRepository } from '../classifications/manage-cost-center.js';
import type { CounterpartyRepository } from '../counterparties/manage-counterparty.js';
import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { ForecastCalendar } from './forecast-calendar.js';

export const CREATE_RECURRENCE_RULE_OPERATION = 'recurrence-rule.create';
/** How many upcoming occurrences explain a rule in the interface. */
export const NEXT_OCCURRENCES_LIMIT = 3;

export type RecurrenceRuleWrite = Readonly<{
  rule: RecurrenceRule;
  auditEvent: FinancialAuditEvent;
}>;

export interface RecurrenceRuleRepository {
  findIdempotentResponse(request: IdempotencyRequest): Promise<string | null>;
  findByIdForOwner(id: string, ownerId: string): Promise<RecurrenceRule | null>;
  /** All lifecycles but trashed when none is given. */
  listForOwner(
    ownerId: string,
    lifecycle?: RecurrenceRuleLifecycle,
  ): Promise<readonly RecurrenceRule[]>;
  /** Claims the key and inserts the rule, version 1, the audit and response. */
  insertAtomically(
    request: IdempotencyRequest,
    write: RecurrenceRuleWrite,
    serialize: (rule: RecurrenceRule) => string,
  ): Promise<string>;
  /**
   * Locks the owned rule, checks the expected version, saves the rule,
   * appends its new versions and the audit atomically. Returns null when the
   * rule is not owned. A broken reference throws
   * InvalidRecurrenceReferenceError.
   */
  saveAtomically(
    id: string,
    ownerId: string,
    expectedVersion: number,
    build: (rule: RecurrenceRule) => RecurrenceRuleWrite,
  ): Promise<RecurrenceRule | null>;
}

/** Accounts and classifications that a rule may reference (owner-scoped). */
export type RecurrenceReferenceSources = Readonly<{
  accounts: Pick<AccountRepository, 'findByIdForOwner'>;
  categories: Pick<CategoryRepository, 'findByIdForOwner'>;
  costCenters: Pick<CostCenterRepository, 'findByIdForOwner'>;
  counterparties: Pick<CounterpartyRepository, 'findByIdForOwner'>;
}>;

export class RecurrenceRuleNotFoundError extends Error {
  public constructor() {
    super('Owned recurrence rule was not found.');
    this.name = 'RecurrenceRuleNotFoundError';
  }
}

export class RecurrenceRuleVersionConflictError extends Error {
  public constructor() {
    super('The recurrence rule was changed by another request.');
    this.name = 'RecurrenceRuleVersionConflictError';
  }
}

/** A referenced account or classification is not usable by the holder. */
export class InvalidRecurrenceReferenceError extends Error {
  public constructor(field: string) {
    super(`The ${field} is not available to the holder.`);
    this.name = 'InvalidRecurrenceReferenceError';
  }
}

export type RecurrenceTermsInput = Readonly<{
  kind: RecurrenceKind;
  amount: string;
  currencyCode: string;
  currencyMinorUnitScale: number;
  description: string;
  accountId?: string | null | undefined;
  categoryId?: string | null | undefined;
  subcategoryId?: string | null | undefined;
  costCenterId?: string | null | undefined;
  counterpartyId?: string | null | undefined;
  counterpartyName?: string | null | undefined;
  mandatory: boolean;
  frequency: RecurrenceFrequency;
  intervalCount?: number | undefined;
  customUnit?: RecurrenceCustomUnit | null | undefined;
  endOn?: string | null | undefined;
  occurrenceCount?: number | null | undefined;
  missingDayPolicy?: RecurrenceMissingDayPolicy | undefined;
}>;

export type CreateRecurrenceRuleCommand = RecurrenceTermsInput &
  Readonly<{ actorId: string; idempotencyKey: string; startOn: string }>;

/** Changed fields only; undefined keeps the current value, null clears it. */
export type RecurrenceTermsChanges = {
  readonly [K in keyof RecurrenceTermsInput]?:
    RecurrenceTermsInput[K] | undefined;
};

export type ReviseRecurrenceRuleCommand = RecurrenceTermsChanges &
  Readonly<{
    actorId: string;
    ruleId: string;
    expectedVersion: number;
    effectiveFrom: string;
  }>;

export type PauseRecurrenceRuleCommand = Readonly<{
  actorId: string;
  ruleId: string;
  from: string;
  expectedVersion: number;
}>;

export type RecurrenceRuleLifecycleAction = 'end' | 'trash' | 'restore';

export type ChangeRecurrenceRuleLifecycleCommand = Readonly<{
  actorId: string;
  ruleId: string;
  action: RecurrenceRuleLifecycleAction;
  expectedVersion: number;
}>;

/** A rule with its next occurrences, to explain it in the interface. */
export type RecurrenceRuleView = Readonly<{
  rule: RecurrenceRule;
  nextOccurrences: readonly CivilDate[];
}>;

/**
 * Registers a recurrence rule (US-059). It stores only the rule: no
 * transaction is created and no balance changes (INV-020).
 */
export class CreateRecurrenceRuleUseCase {
  public constructor(
    private readonly rules: RecurrenceRuleRepository,
    private readonly references: RecurrenceReferenceSources,
    private readonly calendar: ForecastCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: CreateRecurrenceRuleCommand,
  ): Promise<RecurrenceRuleView> {
    const key = normalizeIdempotencyKey(command.idempotencyKey);
    const at = this.clock.now();
    const request: IdempotencyRequest = {
      key,
      operation: CREATE_RECURRENCE_RULE_OPERATION,
      ownerId: command.actorId,
      payload: {
        startOn: command.startOn,
        terms: JSON.stringify(normalizeInput(command)),
      },
      requestedAt: at,
    };
    const replayed = await this.rules.findIdempotentResponse(request);
    if (replayed !== null) {
      return this.view(parseRecurrenceRuleResponse(replayed));
    }
    const terms = toRecurrenceTerms(command);
    await assertReferences(this.references, command.actorId, terms, null);
    const rule = RecurrenceRule.create({
      createdAt: at,
      id: this.identifiers.generate(),
      ownerId: command.actorId,
      startOn: CivilDate.parse(command.startOn),
      terms,
      timeZone: await this.calendar.timeZoneOf(command.actorId),
    });
    const stored = await this.rules.insertAtomically(
      request,
      {
        auditEvent: audit(
          command.actorId,
          at,
          this.identifiers.generate(),
          rule.id,
          'created',
        ),
        rule,
      },
      serializeRecurrenceRuleResponse,
    );
    return this.view(parseRecurrenceRuleResponse(stored));
  }

  private async view(rule: RecurrenceRule): Promise<RecurrenceRuleView> {
    return viewOf(rule, await this.calendar.today(rule.ownerId));
  }
}

export class ListRecurrenceRulesUseCase {
  public constructor(
    private readonly rules: Pick<RecurrenceRuleRepository, 'listForOwner'>,
    private readonly calendar: ForecastCalendar,
  ) {}

  /** Without a lifecycle, lists active and ended rules (not trashed). */
  public async execute(
    actorId: string,
    lifecycle?: RecurrenceRuleLifecycle,
  ): Promise<readonly RecurrenceRuleView[]> {
    const [rules, today] = await Promise.all([
      this.rules.listForOwner(actorId, lifecycle),
      this.calendar.today(actorId),
    ]);
    return rules.map((rule) => viewOf(rule, today));
  }
}

export class GetRecurrenceRuleUseCase {
  public constructor(
    private readonly rules: Pick<RecurrenceRuleRepository, 'findByIdForOwner'>,
    private readonly calendar: ForecastCalendar,
  ) {}

  public async execute(
    query: Readonly<{ actorId: string; ruleId: string }>,
  ): Promise<RecurrenceRuleView> {
    const rule = await this.rules.findByIdForOwner(query.ruleId, query.actorId);
    if (rule === null) throw new RecurrenceRuleNotFoundError();
    return viewOf(rule, await this.calendar.today(query.actorId));
  }
}

/** Edits the terms from `effectiveFrom` on as version v+1 (If-Match). */
export class ReviseRecurrenceRuleUseCase {
  public constructor(
    private readonly rules: RecurrenceRuleRepository,
    private readonly references: RecurrenceReferenceSources,
    private readonly calendar: ForecastCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: ReviseRecurrenceRuleCommand,
  ): Promise<RecurrenceRuleView> {
    const current = await this.rules.findByIdForOwner(
      command.ruleId,
      command.actorId,
    );
    if (current === null) throw new RecurrenceRuleNotFoundError();
    if (current.version !== command.expectedVersion) {
      throw new RecurrenceRuleVersionConflictError();
    }
    const terms = mergeTerms(current.latestTerms(), command);
    await assertReferences(
      this.references,
      command.actorId,
      terms,
      current.latestTerms(),
    );
    const from = CivilDate.parse(command.effectiveFrom);
    const at = this.clock.now();
    const auditId = this.identifiers.generate();
    const saved = await this.rules.saveAtomically(
      command.ruleId,
      command.actorId,
      command.expectedVersion,
      (rule) => {
        assertNotBeforeToday(from, this.calendar.todayIn(rule.timeZone));
        rule.revise(from, terms, at);
        return {
          auditEvent: audit(command.actorId, at, auditId, rule.id, 'updated'),
          rule,
        };
      },
    );
    if (saved === null) throw new RecurrenceRuleNotFoundError();
    return viewOf(saved, await this.calendar.today(command.actorId));
  }
}

/** Pauses from a date on; paused dates are not projected (ADR-045). */
export class PauseRecurrenceRuleUseCase {
  public constructor(
    private readonly rules: RecurrenceRuleRepository,
    private readonly calendar: ForecastCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public execute(
    command: PauseRecurrenceRuleCommand,
  ): Promise<RecurrenceRuleView> {
    return changeVersion(
      this.rules,
      this.calendar,
      this.clock,
      this.identifiers,
      command,
      (rule, from, at) => {
        rule.pause(from, at);
      },
    );
  }
}

export class ResumeRecurrenceRuleUseCase {
  public constructor(
    private readonly rules: RecurrenceRuleRepository,
    private readonly calendar: ForecastCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public execute(
    command: PauseRecurrenceRuleCommand,
  ): Promise<RecurrenceRuleView> {
    return changeVersion(
      this.rules,
      this.calendar,
      this.clock,
      this.identifiers,
      command,
      (rule, from, at) => {
        rule.resume(from, at);
      },
    );
  }
}

/**
 * Ends, trashes or restores a rule. Ending keeps today's occurrence and
 * stops the later ones; confirmations already recorded remain.
 */
export class ChangeRecurrenceRuleLifecycleUseCase {
  public constructor(
    private readonly rules: RecurrenceRuleRepository,
    private readonly calendar: ForecastCalendar,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
  ) {}

  public async execute(
    command: ChangeRecurrenceRuleLifecycleCommand,
  ): Promise<RecurrenceRuleView> {
    const at = this.clock.now();
    const auditId = this.identifiers.generate();
    const saved = await this.rules.saveAtomically(
      command.ruleId,
      command.actorId,
      command.expectedVersion,
      (rule) => {
        const action = applyLifecycle(
          rule,
          command.action,
          this.calendar.todayIn(rule.timeZone),
          at,
        );
        return {
          auditEvent: audit(command.actorId, at, auditId, rule.id, action),
          rule,
        };
      },
    );
    if (saved === null) throw new RecurrenceRuleNotFoundError();
    return viewOf(saved, await this.calendar.today(command.actorId));
  }
}

async function changeVersion(
  rules: RecurrenceRuleRepository,
  calendar: ForecastCalendar,
  clock: Clock,
  identifiers: IdentifierGenerator,
  command: PauseRecurrenceRuleCommand,
  apply: (rule: RecurrenceRule, from: CivilDate, at: Date) => void,
): Promise<RecurrenceRuleView> {
  const from = CivilDate.parse(command.from);
  const at = clock.now();
  const auditId = identifiers.generate();
  const saved = await rules.saveAtomically(
    command.ruleId,
    command.actorId,
    command.expectedVersion,
    (rule) => {
      assertNotBeforeToday(from, calendar.todayIn(rule.timeZone));
      apply(rule, from, at);
      return {
        auditEvent: audit(command.actorId, at, auditId, rule.id, 'updated'),
        rule,
      };
    },
  );
  if (saved === null) throw new RecurrenceRuleNotFoundError();
  return viewOf(saved, await calendar.today(command.actorId));
}

/** A change applies from today on in the rule zone; the past keeps its version. */
function assertNotBeforeToday(from: CivilDate, today: CivilDate): void {
  if (from.compare(today) < 0) {
    throw new InvalidRecurrenceRuleError(
      'A change cannot apply before today in the rule time zone.',
    );
  }
}

function applyLifecycle(
  rule: RecurrenceRule,
  action: RecurrenceRuleLifecycleAction,
  today: CivilDate,
  at: Date,
): FinancialAuditAction {
  switch (action) {
    case 'end':
      rule.end(today, at);
      return 'closed';
    case 'trash':
      rule.trash(at);
      return 'moved-to-trash';
    case 'restore':
      rule.restoreFromTrash(at);
      return 'restored-from-trash';
  }
}

function viewOf(rule: RecurrenceRule, today: CivilDate): RecurrenceRuleView {
  return {
    nextOccurrences: nextOccurrencesOf(rule, today, NEXT_OCCURRENCES_LIMIT),
    rule,
  };
}

/**
 * Every referenced account and classification must belong to the holder.
 * Archived ones stay acceptable only when the current version already uses
 * them; the account must be in the rule currency.
 */
async function assertReferences(
  sources: RecurrenceReferenceSources,
  ownerId: string,
  terms: RecurrenceTerms,
  current: RecurrenceTerms | null,
): Promise<void> {
  if (terms.accountId !== null) {
    const account = await sources.accounts.findByIdForOwner(
      terms.accountId,
      ownerId,
    );
    const kept = current?.accountId === terms.accountId;
    if (
      account === null ||
      account.lifecycle === 'trashed' ||
      (account.lifecycle === 'archived' && !kept) ||
      !account.initialBalance.currency.equals(terms.amount.currency)
    ) {
      throw new InvalidRecurrenceReferenceError('account');
    }
  }
  if (terms.categoryId !== null) {
    const category = await sources.categories.findByIdForOwner(
      terms.categoryId,
      ownerId,
    );
    if (
      category?.parentCategoryId !== null ||
      (category.isArchived && current?.categoryId !== terms.categoryId)
    ) {
      throw new InvalidRecurrenceReferenceError('category');
    }
  }
  if (terms.subcategoryId !== null) {
    const subcategory = await sources.categories.findByIdForOwner(
      terms.subcategoryId,
      ownerId,
    );
    if (
      subcategory?.parentCategoryId !== terms.categoryId ||
      (subcategory.isArchived && current?.subcategoryId !== terms.subcategoryId)
    ) {
      throw new InvalidRecurrenceReferenceError('subcategory');
    }
  }
  if (terms.costCenterId !== null) {
    const costCenter = await sources.costCenters.findByIdForOwner(
      terms.costCenterId,
      ownerId,
    );
    if (
      costCenter === null ||
      (costCenter.isArchived && current?.costCenterId !== terms.costCenterId)
    ) {
      throw new InvalidRecurrenceReferenceError('cost center');
    }
  }
  if (
    terms.counterpartyId !== null &&
    terms.counterpartyId !== current?.counterpartyId
  ) {
    const counterparty = await sources.counterparties.findByIdForOwner(
      terms.counterpartyId,
      ownerId,
    );
    if (counterparty?.toSnapshot().status !== 'active') {
      throw new InvalidRecurrenceReferenceError('counterparty');
    }
  }
}

/** Builds domain terms from the request fields; the domain validates them. */
export function toRecurrenceTerms(
  input: RecurrenceTermsInput,
): RecurrenceTerms {
  const currency = Currency.create(
    input.currencyCode,
    input.currencyMinorUnitScale,
  );
  return {
    accountId: input.accountId ?? null,
    amount: Money.fromDecimal(input.amount, currency),
    categoryId: input.categoryId ?? null,
    costCenterId: input.costCenterId ?? null,
    counterpartyId: input.counterpartyId ?? null,
    counterpartyName: input.counterpartyName ?? null,
    customUnit: input.customUnit ?? null,
    description: input.description,
    endOn:
      input.endOn === null || input.endOn === undefined
        ? null
        : CivilDate.parse(input.endOn),
    frequency: input.frequency,
    intervalCount: input.intervalCount ?? 1,
    kind: input.kind,
    mandatory: input.mandatory,
    missingDayPolicy: input.missingDayPolicy ?? 'last-valid-day',
    occurrenceCount: input.occurrenceCount ?? null,
    subcategoryId: input.subcategoryId ?? null,
  };
}

/**
 * Applies the changed fields over the current terms. A new currency needs a
 * new amount; the schedule shape is checked by the domain (immutable).
 */
function mergeTerms(
  current: RecurrenceTerms,
  changes: RecurrenceTermsChanges,
): RecurrenceTerms {
  const currency = Currency.create(
    changes.currencyCode ?? current.amount.currency.code,
    changes.currencyMinorUnitScale ?? current.amount.currency.minorUnitScale,
  );
  if (
    !currency.equals(current.amount.currency) &&
    changes.amount === undefined
  ) {
    throw new InvalidRecurrenceRuleError(
      'A new currency needs the amount in that currency.',
    );
  }
  return {
    accountId: pick(changes.accountId, current.accountId),
    amount: Money.fromDecimal(
      changes.amount ?? current.amount.toDecimal(),
      currency,
    ),
    categoryId: pick(changes.categoryId, current.categoryId),
    costCenterId: pick(changes.costCenterId, current.costCenterId),
    counterpartyId: pick(changes.counterpartyId, current.counterpartyId),
    counterpartyName: pick(changes.counterpartyName, current.counterpartyName),
    customUnit: pick(changes.customUnit, current.customUnit),
    description: changes.description ?? current.description,
    endOn:
      changes.endOn === undefined
        ? current.endOn
        : changes.endOn === null
          ? null
          : CivilDate.parse(changes.endOn),
    frequency: changes.frequency ?? current.frequency,
    intervalCount: changes.intervalCount ?? current.intervalCount,
    kind: changes.kind ?? current.kind,
    mandatory: changes.mandatory ?? current.mandatory,
    missingDayPolicy: changes.missingDayPolicy ?? current.missingDayPolicy,
    occurrenceCount: pick(changes.occurrenceCount, current.occurrenceCount),
    subcategoryId: pick(changes.subcategoryId, current.subcategoryId),
  };
}

function pick<T>(change: T | null | undefined, current: T | null): T | null {
  return change === undefined ? current : change;
}

function normalizeInput(input: RecurrenceTermsInput): Record<string, unknown> {
  return {
    accountId: input.accountId?.toLowerCase() ?? null,
    amount: input.amount,
    categoryId: input.categoryId?.toLowerCase() ?? null,
    costCenterId: input.costCenterId?.toLowerCase() ?? null,
    counterpartyId: input.counterpartyId?.toLowerCase() ?? null,
    counterpartyName: input.counterpartyName?.trim() ?? null,
    currency: `${input.currencyCode}:${String(input.currencyMinorUnitScale)}`,
    customUnit: input.customUnit ?? null,
    description: input.description.trim(),
    endOn: input.endOn ?? null,
    frequency: input.frequency,
    intervalCount: input.intervalCount ?? 1,
    kind: input.kind,
    mandatory: input.mandatory,
    missingDayPolicy: input.missingDayPolicy ?? 'last-valid-day',
    occurrenceCount: input.occurrenceCount ?? null,
    subcategoryId: input.subcategoryId?.toLowerCase() ?? null,
  };
}

function audit(
  actorId: string,
  at: Date,
  id: string,
  ruleId: string,
  action: FinancialAuditAction,
): FinancialAuditEvent {
  return FinancialAuditEvent.create({
    action,
    actorId,
    id,
    occurredAt: at,
    ownerId: actorId,
    resourceId: ruleId,
    resourceType: 'recurrence-rule',
  });
}

type SerializedRule = Omit<
  RecurrenceRuleSnapshot,
  'createdAt' | 'updatedAt' | 'versions'
> & {
  createdAt: string;
  updatedAt: string;
  versions: (Omit<RecurrenceRuleSnapshot['versions'][number], 'createdAt'> & {
    createdAt: string;
  })[];
};

export function serializeRecurrenceRuleResponse(rule: RecurrenceRule): string {
  const snapshot = rule.toSnapshot();
  const serialized: SerializedRule = {
    ...snapshot,
    createdAt: snapshot.createdAt.toISOString(),
    updatedAt: snapshot.updatedAt.toISOString(),
    versions: snapshot.versions.map((item) => ({
      ...item,
      createdAt: item.createdAt.toISOString(),
    })),
  };
  return JSON.stringify(serialized);
}

export function parseRecurrenceRuleResponse(response: string): RecurrenceRule {
  const raw = JSON.parse(response) as SerializedRule;
  return RecurrenceRule.restore({
    ...raw,
    createdAt: new Date(raw.createdAt),
    updatedAt: new Date(raw.updatedAt),
    versions: raw.versions.map((item) => ({
      ...item,
      createdAt: new Date(item.createdAt),
    })),
  });
}
