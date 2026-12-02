import {
  Account,
  AccountType,
  CivilDate,
  Currency,
  ForecastEvent,
  FutureRealizationDateError,
  Money,
  encodeEventOccurrenceId,
  InvalidOccurrenceIdError,
  resolutionKeyOfOccurrenceId,
  type ForecastOccurrenceResolution,
  type Transaction,
} from '@seshat/domain';
import { describe, expect, it } from 'vitest';

import type { IdempotencyRequest } from '../ports/idempotency.js';
import { ForecastCalendar } from './forecast-calendar.js';
import type { ForecastReferenceSources } from './forecast-references.js';
import {
  EventForecastSource,
  ListForecastOccurrencesUseCase,
} from './list-forecast-occurrences.js';
import { ListForecastEventsUseCase } from './manage-forecast-event.js';
import {
  ConfirmForecastOccurrenceUseCase,
  ForecastOccurrenceAlreadyResolvedError,
  ForecastOccurrenceLocator,
  ForecastOccurrenceNotFoundError,
  ForecastOccurrenceNotRealizedError,
  ForecastRealizationVersionConflictError,
  GetForecastOccurrenceUseCase,
  InvalidForecastRealizationReferenceError,
  UndoForecastOccurrenceRealizationUseCase,
  type ConfirmForecastOccurrenceCommand,
  type ForecastOccurrenceResolutionRepository,
  type ForecastRealizationWrite,
  type ForecastUndoWrite,
} from './realize-forecast-occurrence.js';

const ownerId = 'owner-id';
const otherId = 'other-id';
const eventId = '00000000-0000-4000-8000-0000000000aa';
const occurrenceId = encodeEventOccurrenceId(eventId);
const brl = Currency.create('BRL', 2);
/** 2026-12-01 09:00 in São Paulo. */
const now = new Date('2026-12-01T12:00:00.000Z');

function identifiers(): { generate: () => string } {
  let next = 0;
  return {
    generate: (): string =>
      `00000000-0000-4000-8000-${String((next += 1)).padStart(12, '0')}`,
  };
}

function event(): ForecastEvent {
  return ForecastEvent.create({
    createdAt: now,
    due: { at: null, on: CivilDate.parse('2026-12-05') },
    id: eventId,
    ownerId,
    terms: {
      accountId: 'account-id',
      amount: Money.fromDecimal('250.00', brl),
      categoryId: null,
      costCenterId: null,
      counterpartyId: null,
      counterpartyName: 'Cliente',
      description: 'Freela',
      kind: 'income',
      mandatory: true,
      subcategoryId: null,
    },
    timeZone: 'America/Sao_Paulo',
    today: CivilDate.parse('2026-12-01'),
  });
}

class MemoryResolutions implements ForecastOccurrenceResolutionRepository {
  public readonly confirmed: ForecastRealizationWrite[] = [];
  public readonly undone: ForecastUndoWrite[] = [];
  public readonly responses = new Map<string, string>();
  private readonly active = new Map<string, ForecastOccurrenceResolution>();
  private readonly transactions = new Map<string, Transaction>();

  public findIdempotentResponse(
    request: IdempotencyRequest,
  ): Promise<string | null> {
    return Promise.resolve(this.responses.get(request.key) ?? null);
  }

  public findActiveForOccurrence(
    id: string,
    owner: string,
  ): Promise<ForecastOccurrenceResolution | null> {
    const found = this.active.get(resolutionKeyOfOccurrenceId(id));
    return Promise.resolve(found?.isOwnedBy(owner) === true ? found : null);
  }

  public listActiveOccurrenceIds(): Promise<ReadonlySet<string>> {
    return Promise.resolve(new Set(this.active.keys()));
  }

  public listActiveEventRealizations(): Promise<ReadonlyMap<string, string>> {
    return Promise.resolve(new Map());
  }

  public confirmAtomically(
    request: IdempotencyRequest,
    write: ForecastRealizationWrite,
    response: string,
  ): Promise<string> {
    const replayed = this.responses.get(request.key);
    if (replayed !== undefined) return Promise.resolve(replayed);
    if (
      this.active.has(
        resolutionKeyOfOccurrenceId(write.resolution.occurrenceId),
      )
    ) {
      return Promise.reject(new ForecastOccurrenceAlreadyResolvedError());
    }
    this.confirmed.push(write);
    this.active.set(
      resolutionKeyOfOccurrenceId(write.resolution.occurrenceId),
      write.resolution,
    );
    this.transactions.set(write.transaction.id, write.transaction);
    this.responses.set(request.key, response);
    return Promise.resolve(response);
  }

  public undoAtomically(
    id: string,
    owner: string,
    expectedVersion: number,
    build: (
      resolution: ForecastOccurrenceResolution,
      transaction: Transaction,
    ) => ForecastUndoWrite,
  ): Promise<ForecastOccurrenceResolution | null> {
    const resolution = this.active.get(resolutionKeyOfOccurrenceId(id));
    if (resolution?.isOwnedBy(owner) !== true) return Promise.resolve(null);
    if (resolution.version !== expectedVersion) {
      return Promise.reject(new ForecastRealizationVersionConflictError());
    }
    const transaction = this.transactions.get(resolution.transactionId ?? '');
    if (transaction === undefined) return Promise.resolve(null);
    const write = build(resolution, transaction);
    this.undone.push(write);
    this.active.delete(resolutionKeyOfOccurrenceId(id));
    return Promise.resolve(write.resolution);
  }
}

function references(): ForecastReferenceSources {
  const account = Account.create({
    color: null,
    createdAt: new Date('2026-01-01T12:00:00.000Z'),
    description: null,
    icon: null,
    id: 'account-id',
    initialBalance: Money.fromDecimal('0', brl),
    institution: null,
    name: 'Conta',
    ownerId,
    type: AccountType.create('checking'),
  });
  return {
    accounts: {
      findByIdForOwner: (id: string, owner: string) =>
        Promise.resolve(
          id === 'account-id' && owner === ownerId ? account : null,
        ),
    },
    categories: { findByIdForOwner: () => Promise.resolve(null) },
    costCenters: { findByIdForOwner: () => Promise.resolve(null) },
    counterparties: { findByIdForOwner: () => Promise.resolve(null) },
  };
}

function setup(): {
  confirm: ConfirmForecastOccurrenceUseCase;
  get: GetForecastOccurrenceUseCase;
  undo: UndoForecastOccurrenceRealizationUseCase;
  resolutions: MemoryResolutions;
} {
  const stored = event();
  const locator = new ForecastOccurrenceLocator(
    { findByIdForOwner: () => Promise.resolve(null) },
    {
      findByIdForOwner: (id: string, owner: string) =>
        Promise.resolve(id === eventId && owner === ownerId ? stored : null),
    },
  );
  const clock = { now: (): Date => new Date(now.getTime()) };
  const ids = identifiers();
  const resolutions = new MemoryResolutions();
  const calendar = new ForecastCalendar(
    { findById: () => Promise.resolve(null) },
    clock,
  );
  return {
    confirm: new ConfirmForecastOccurrenceUseCase(
      locator,
      resolutions,
      references(),
      calendar,
      clock,
      ids,
    ),
    get: new GetForecastOccurrenceUseCase(locator, resolutions),
    resolutions,
    undo: new UndoForecastOccurrenceRealizationUseCase(
      resolutions,
      clock,
      ids,
      locator,
    ),
  };
}

const command = (
  overrides: Partial<ConfirmForecastOccurrenceCommand> = {},
): ConfirmForecastOccurrenceCommand => ({
  accountId: 'account-id',
  actorId: ownerId,
  amount: '260.50',
  idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b01',
  occurredOn: '2026-12-01',
  occurrenceId,
  ...overrides,
});

describe('ConfirmForecastOccurrenceUseCase', () => {
  it('prefills from the occurrence while it is projected', async () => {
    const { get } = setup();
    const view = await get.execute({ actorId: ownerId, occurrenceId });
    expect(view.state).toBe('projected');
    expect(view.resolution).toBeNull();
    expect(view.occurrence.amount.toDecimal()).toBe('250.00');
    expect(view.occurrence.accountId).toBe('account-id');
  });

  it('records one ordinary income linked to the occurrence, with the edited amount and date', async () => {
    const { confirm, get, resolutions } = setup();
    const view = await confirm.execute(command());
    expect(view.state).toBe('confirmed');
    const [write] = resolutions.confirmed;
    const transaction = write?.transaction.toSnapshot();
    expect(transaction).toMatchObject({
      accountId: 'account-id',
      counterpartyName: 'Cliente',
      description: 'Freela',
      kind: 'income',
      lifecycle: 'active',
    });
    expect(transaction?.amount.amount).toBe('260.50');
    // Start of 2026-12-01 in São Paulo (UTC-3).
    expect(transaction?.occurredAt.toISOString()).toBe(
      '2026-12-01T03:00:00.000Z',
    );
    expect(write?.timeZone).toBe('America/Sao_Paulo');
    expect(view.resolution?.transactionId).toBe(transaction?.id);
    // The resolution keeps the projected amount for audit.
    expect(view.occurrence.amount.toDecimal()).toBe('250.00');
    expect(write?.auditEvents.map((item) => item.toSnapshot())).toEqual([
      expect.objectContaining({
        action: 'created',
        resourceType: 'transaction',
      }),
      expect.objectContaining({
        action: 'created',
        resourceType: 'forecast-occurrence',
      }),
    ]);
    expect((await get.execute({ actorId: ownerId, occurrenceId })).state).toBe(
      'confirmed',
    );
  });

  it('replays the original response for the same key and refuses another key', async () => {
    const { confirm, resolutions } = setup();
    const first = await confirm.execute(command());
    const replay = await confirm.execute(command());
    expect(replay.resolution?.id).toBe(first.resolution?.id);
    expect(resolutions.confirmed).toHaveLength(1);
    await expect(
      confirm.execute(
        command({ idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b02' }),
      ),
    ).rejects.toThrow(ForecastOccurrenceAlreadyResolvedError);
    expect(resolutions.confirmed).toHaveLength(1);
  });

  it('refuses a future date, another holder, an unusable account and a malformed id', async () => {
    const { confirm, resolutions } = setup();
    await expect(
      confirm.execute(command({ occurredOn: '2026-12-02' })),
    ).rejects.toThrow(FutureRealizationDateError);
    await expect(
      confirm.execute(command({ actorId: otherId })),
    ).rejects.toThrow(ForecastOccurrenceNotFoundError);
    await expect(
      confirm.execute(command({ accountId: 'missing' })),
    ).rejects.toThrow(InvalidForecastRealizationReferenceError);
    await expect(
      confirm.execute(command({ occurrenceId: 'x.1' })),
    ).rejects.toThrow(InvalidOccurrenceIdError);
    expect(resolutions.confirmed).toHaveLength(0);
  });

  it('undoes: the transaction goes to the trash and the occurrence is projected again', async () => {
    const { confirm, get, undo, resolutions } = setup();
    const confirmed = await confirm.execute(command());
    await expect(
      undo.execute({ actorId: ownerId, expectedVersion: 2, occurrenceId }),
    ).rejects.toThrow(ForecastRealizationVersionConflictError);
    const view = await undo.execute({
      actorId: ownerId,
      expectedVersion: confirmed.resolution?.version ?? 0,
      occurrenceId,
    });
    expect(view.state).toBe('projected');
    const [write] = resolutions.undone;
    expect(write?.transaction.toSnapshot().lifecycle).toBe('trashed');
    expect(write?.resolution.isActive).toBe(false);
    expect((await get.execute({ actorId: ownerId, occurrenceId })).state).toBe(
      'projected',
    );
    await expect(
      undo.execute({ actorId: ownerId, expectedVersion: 2, occurrenceId }),
    ).rejects.toThrow(ForecastOccurrenceNotRealizedError);
    // A new confirmation is accepted after the undo.
    await confirm.execute(
      command({ idempotencyKey: '7f9c2ba4-e88f-4e2b-9b0c-7c3d1c2a1b03' }),
    );
    expect(resolutions.confirmed).toHaveLength(2);
  });
});

describe('projection and event lists after a confirmation', () => {
  it('leaves a confirmed occurrence out of the projection and the active list, and lists it as realized', async () => {
    const stored = event();
    const { confirm, resolutions } = setup();
    const clock = { now: (): Date => new Date(now.getTime()) };
    const projection = new ListForecastOccurrencesUseCase(
      [
        new EventForecastSource({
          listForProjection: () => Promise.resolve([stored]),
        }),
      ],
      new ForecastCalendar({ findById: () => Promise.resolve(null) }, clock),
      resolutions,
    );
    const realized = new Map<string, string>();
    const lists = new ListForecastEventsUseCase(
      {
        listForOwner: (_owner, lifecycle) =>
          Promise.resolve(lifecycle === 'active' ? [stored] : []),
      },
      clock,
      { listActiveEventRealizations: () => Promise.resolve(realized) },
    );
    expect(
      (await projection.execute({ actorId: ownerId })).occurrences,
    ).toHaveLength(1);
    const view = await confirm.execute(command());
    realized.set(eventId, view.resolution?.transactionId ?? '');
    const after = await projection.execute({ actorId: ownerId });
    expect(after.occurrences).toHaveLength(0);
    expect(after.totals).toEqual([]);
    expect(await lists.execute(ownerId, 'active')).toHaveLength(0);
    const [listed] = await lists.execute(ownerId, 'realized');
    expect(listed?.realizedTransactionId).toBe(view.resolution?.transactionId);
  });
});
