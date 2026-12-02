import type { CivilDate } from '@seshat/domain';
import {
  decodeOccurrenceId,
  resolutionKeyOfOccurrenceId,
  type ForecastOccurrenceResolution,
  type ForecastWindow,
  type ResolvedOccurrenceIds,
  type Transaction,
} from '@seshat/domain';

import type { IdempotencyRequest } from '../ports/idempotency.js';
import { IdempotencyConflictError } from '../ports/idempotency.js';
import type {
  ForecastDecisionWrite,
  ForecastOccurrenceDecision,
  ForecastOccurrenceDecisionRepository,
  ForecastReopenWrite,
  RescheduledOccurrenceRef,
} from './decide-forecast-occurrence.js';
import {
  ForecastOccurrenceAlreadyResolvedError,
  ForecastRealizationVersionConflictError,
  type ForecastOccurrenceResolutionRepository,
  type ForecastRealizationWrite,
  type ForecastUndoWrite,
} from './realize-forecast-occurrence.js';

/**
 * Test double with the contract of the PostgreSQL resolution adapter: one
 * active resolution per resolution key, idempotent responses, and a
 * reschedule replaced only by the request that read it.
 */
export class MemoryOccurrenceStore
  implements
    ForecastOccurrenceResolutionRepository,
    ForecastOccurrenceDecisionRepository
{
  public readonly transactions: Transaction[] = [];
  public readonly decisions: ForecastDecisionWrite[] = [];
  public readonly reopened: ForecastReopenWrite[] = [];
  private readonly responses = new Map<
    string,
    { payload: string; response: string }
  >();
  private readonly active = new Map<string, ForecastOccurrenceResolution>();
  /** Replacement id → the reschedule it replaced. */
  private readonly replaced = new Map<string, ForecastOccurrenceResolution>();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    const stored = this.responses.get(`${request.ownerId}:${request.key}`);
    if (stored === undefined) return Promise.resolve(null);
    if (stored.payload !== JSON.stringify(request.payload)) {
      return Promise.reject(new IdempotencyConflictError());
    }
    return Promise.resolve(stored.response);
  }

  public findActiveForOccurrence(
    id: string,
    owner: string,
  ): Promise<ForecastOccurrenceResolution | null> {
    const found = this.active.get(resolutionKeyOfOccurrenceId(id));
    return Promise.resolve(found?.isOwnedBy(owner) === true ? found : null);
  }

  public listActiveOccurrenceIds(
    owner: string,
    window: ForecastWindow,
  ): Promise<ResolvedOccurrenceIds> {
    const keys = new Set<string>();
    for (const [key, resolution] of this.active) {
      if (!resolution.isOwnedBy(owner)) continue;
      const parts = decodeOccurrenceId(resolution.occurrenceId);
      if (parts.source === 'event' || inWindow(parts.scheduledOn, window)) {
        keys.add(key);
      }
    }
    return Promise.resolve(keys);
  }

  public listActiveEventRealizations(): Promise<ReadonlyMap<string, string>> {
    return Promise.resolve(new Map());
  }

  public listActiveReschedules(
    owner: string,
    window: ForecastWindow,
    limit: number,
  ): Promise<readonly RescheduledOccurrenceRef[]> {
    const refs: RescheduledOccurrenceRef[] = [];
    for (const resolution of this.active.values()) {
      const on = resolution.rescheduledOn;
      if (!resolution.isOwnedBy(owner) || on === null) continue;
      if (!inWindow(on, window)) continue;
      const parts = decodeOccurrenceId(resolution.occurrenceId);
      if (parts.source !== 'recurrence') continue;
      refs.push({
        rescheduledOn: on,
        ruleId: parts.ruleId,
        scheduledOn: parts.scheduledOn,
      });
    }
    return Promise.resolve(
      refs
        .sort((left, right) => left.rescheduledOn.compare(right.rescheduledOn))
        .slice(0, limit + 1),
    );
  }

  public confirmAtomically(
    request: IdempotencyRequest,
    write: ForecastRealizationWrite,
    response: string,
  ): Promise<string> {
    return this.write(
      request,
      write.resolution,
      write.supersedes ?? null,
      () => {
        this.transactions.push(write.transaction);
      },
      response,
    );
  }

  public decideAtomically(
    request: IdempotencyRequest,
    write: ForecastDecisionWrite,
    response: string,
  ): Promise<string> {
    return this.write(
      request,
      write.resolution,
      write.supersedes,
      () => {
        this.decisions.push(write);
      },
      response,
    );
  }

  public undoAtomically(
    id: string,
    owner: string,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      transaction: Transaction,
      replaced?: ForecastOccurrenceResolution | null,
    ) => ForecastUndoWrite,
  ): Promise<ForecastOccurrenceResolution | null> {
    const key = resolutionKeyOfOccurrenceId(id);
    const resolution = this.active.get(key);
    if (
      resolution?.isOwnedBy(owner) !== true ||
      resolution.resolutionState !== 'confirmed'
    ) {
      return Promise.resolve(null);
    }
    if (resolution.version !== expectedVersion) {
      return Promise.reject(new ForecastRealizationVersionConflictError());
    }
    const entry = this.transactions.find(
      (item) => item.id === resolution.transactionId,
    );
    if (entry === undefined) return Promise.resolve(null);
    const write = build(resolution, entry, this.replaced.get(resolution.id));
    this.restoreReplaced(key, write.reactivated ?? null);
    return Promise.resolve(write.resolution);
  }

  public reopenAtomically(
    id: string,
    owner: string,
    state: ForecastOccurrenceDecision,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      replaced: ForecastOccurrenceResolution | null,
    ) => ForecastReopenWrite,
  ): Promise<ForecastOccurrenceResolution | null> {
    const key = resolutionKeyOfOccurrenceId(id);
    const resolution = this.active.get(key);
    if (
      resolution?.isOwnedBy(owner) !== true ||
      resolution.resolutionState !== state
    ) {
      return Promise.resolve(null);
    }
    if (resolution.version !== expectedVersion) {
      return Promise.reject(new ForecastRealizationVersionConflictError());
    }
    const write = build(resolution, this.replaced.get(resolution.id) ?? null);
    this.restoreReplaced(key, write.reactivated);
    this.reopened.push(write);
    return Promise.resolve(write.resolution);
  }

  private restoreReplaced(
    key: string,
    reactivated: ForecastOccurrenceResolution | null,
  ): void {
    if (reactivated === null) this.active.delete(key);
    else this.active.set(key, reactivated);
  }

  private write(
    request: IdempotencyRequest,
    resolution: ForecastOccurrenceResolution,
    supersedes: ForecastOccurrenceResolution | null,
    apply: () => void,
    response: string,
  ): Promise<string> {
    const idempotency = `${request.ownerId}:${request.key}`;
    const replayed = this.responses.get(idempotency);
    if (replayed !== undefined) return Promise.resolve(replayed.response);
    const key = resolutionKeyOfOccurrenceId(resolution.occurrenceId);
    const current = this.active.get(key);
    if (current !== undefined && current.id !== supersedes?.id) {
      return Promise.reject(new ForecastOccurrenceAlreadyResolvedError());
    }
    if (current === undefined && supersedes !== null) {
      return Promise.reject(new ForecastRealizationVersionConflictError());
    }
    if (supersedes !== null) this.replaced.set(resolution.id, supersedes);
    this.active.set(key, resolution);
    apply();
    this.responses.set(idempotency, {
      payload: JSON.stringify(request.payload),
      response,
    });
    return Promise.resolve(response);
  }
}

function inWindow(date: CivilDate, window: ForecastWindow): boolean {
  return date.compare(window.from) >= 0 && date.compare(window.toExclusive) < 0;
}
