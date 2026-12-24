import type {
  FinancialAuditChainVerification,
  FinancialAuditTrailEntry,
  FinancialAuditTrailQuery,
  FinancialAuditTrailRepository,
} from '@seshat/application';
import type {
  FinancialAuditAction as DomainFinancialAuditAction,
  FinancialAuditEvent,
  FinancialAuditResourceType as DomainFinancialAuditResourceType,
} from '@seshat/domain';

import type { PrismaClient } from '../generated/prisma/client.js';
import type {
  FinancialAuditAction,
  FinancialAuditResourceType,
} from '../generated/prisma/enums.js';

const opaqueIdentifier =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

let correlationSource: () => string | undefined = () => undefined;

/**
 * Registers where audit writes read the current correlation id from (the
 * API request context). Values other than a UUID v4 are recorded as null.
 */
export function configureFinancialAuditCorrelation(
  source: () => string | undefined,
): void {
  correlationSource = source;
}

function currentCorrelationId(): string | null {
  const value = correlationSource();
  return value !== undefined && opaqueIdentifier.test(value) ? value : null;
}

export class PrismaFinancialAuditEventRepository implements FinancialAuditTrailRepository {
  public constructor(private readonly client: PrismaClient) {}

  public async insert(event: FinancialAuditEvent): Promise<void> {
    await insertFinancialAuditEvent(this.client, event);
  }

  public async listForOwner(
    ownerId: string,
    query: FinancialAuditTrailQuery,
  ): Promise<readonly FinancialAuditTrailEntry[]> {
    const rows = await this.client.financialAuditEvent.findMany({
      orderBy: { ownerSequence: 'asc' },
      take: query.limit,
      where: {
        ownerId,
        ...(query.afterSequence === undefined
          ? {}
          : { ownerSequence: { gt: query.afterSequence } }),
        ...(query.resourceType === undefined
          ? {}
          : { resourceType: toPersistedResourceType(query.resourceType) }),
        ...(query.resourceId === undefined
          ? {}
          : { resourceId: query.resourceId }),
      },
    });
    return rows.map((row) => ({
      action: fromPersistedAction(row.action),
      actorId: row.actorId,
      correlationId: row.correlationId,
      errorCode: row.errorCode,
      hash: row.hash,
      id: row.id,
      occurredAt: row.occurredAt,
      previousHash: row.previousHash,
      resourceId: row.resourceId,
      resourceType: fromPersistedResourceType(row.resourceType),
      result: row.result === 'failed' ? 'failed' : 'succeeded',
      sequence: row.ownerSequence,
    }));
  }

  public async verifyChainForOwner(
    ownerId: string,
  ): Promise<FinancialAuditChainVerification> {
    const [row] = await this.client.$queryRaw<
      { checked_events: bigint; first_invalid_sequence: bigint | null }[]
    >`SELECT * FROM verify_financial_audit_chain(${ownerId}::uuid)`;
    return {
      checkedEvents: row?.checked_events ?? 0n,
      firstInvalidSequence: row?.first_invalid_sequence ?? null,
    };
  }
}

type FinancialAuditEventClient = Pick<PrismaClient, 'financialAuditEvent'>;

/**
 * Appends an event inside the caller's transaction. The database trigger
 * links it to the owner's hash chain (sequence, previous hash and hash).
 */
export async function insertFinancialAuditEvent(
  client: FinancialAuditEventClient,
  event: FinancialAuditEvent,
): Promise<void> {
  await client.financialAuditEvent.create({ data: auditColumns(event) });
}

/**
 * Takes the owner's chain head before any event is written. Every financial
 * write appends an event in its own transaction, so holding the head lets no
 * other financial write of the owner commit until the caller finishes, and
 * whatever committed before is visible to the caller's next statement
 * (READ COMMITTED). Lock the financial rows first, as the other writers do.
 */
export async function lockFinancialAuditChain(
  client: Pick<PrismaClient, '$queryRaw'>,
  ownerId: string,
): Promise<void> {
  await client.$queryRaw`
    SELECT "last_sequence" FROM "financial_audit_chain_heads"
    WHERE "owner_id" = ${ownerId}::uuid
    FOR UPDATE`;
}

const AUDIT_INSERT_CHUNK = 1000;

/**
 * Appends many events in the given order inside the caller's transaction,
 * a chunk per statement. The trigger links each row to the chain in
 * insertion order, as one insert per event would.
 */
export async function insertFinancialAuditEvents(
  client: FinancialAuditEventClient,
  events: readonly FinancialAuditEvent[],
): Promise<void> {
  for (let start = 0; start < events.length; start += AUDIT_INSERT_CHUNK) {
    await client.financialAuditEvent.createMany({
      data: events.slice(start, start + AUDIT_INSERT_CHUNK).map(auditColumns),
    });
  }
}

function auditColumns(event: FinancialAuditEvent): {
  action: FinancialAuditAction;
  actorId: string;
  correlationId: string | null;
  id: string;
  occurredAt: Date;
  ownerId: string;
  resourceId: string;
  resourceType: FinancialAuditResourceType;
  result: string;
} {
  const snapshot = event.toSnapshot();
  return {
    action: toPersistedAction(snapshot.action),
    actorId: snapshot.actorId,
    correlationId: currentCorrelationId(),
    id: snapshot.id,
    occurredAt: snapshot.occurredAt,
    ownerId: snapshot.ownerId,
    resourceId: snapshot.resourceId,
    resourceType: toPersistedResourceType(snapshot.resourceType),
    result: 'succeeded',
  };
}

function toPersistedAction(
  action: DomainFinancialAuditAction,
): FinancialAuditAction {
  switch (action) {
    case 'moved-to-trash':
      return 'moved_to_trash';
    case 'restored-from-trash':
      return 'restored_from_trash';
    default:
      return action;
  }
}

function fromPersistedAction(
  action: FinancialAuditAction,
): DomainFinancialAuditAction {
  switch (action) {
    case 'moved_to_trash':
      return 'moved-to-trash';
    case 'restored_from_trash':
      return 'restored-from-trash';
    default:
      return action;
  }
}

function toPersistedResourceType(
  resourceType: DomainFinancialAuditResourceType,
): FinancialAuditResourceType {
  switch (resourceType) {
    case 'balance-adjustment':
      return 'balance_adjustment';
    case 'credit-card':
      return 'credit_card';
    case 'card-purchase':
      return 'card_purchase';
    case 'card-installment-plan':
      return 'card_installment_plan';
    case 'card-invoice':
      return 'card_invoice';
    case 'invoice-settlement':
      return 'invoice_settlement';
    case 'manual-exchange-quote':
      return 'manual_exchange_quote';
    case 'account-reserve':
      return 'account_reserve';
    case 'goal-contribution':
      return 'goal_contribution';
    case 'investment-event':
      return 'investment_event';
    case 'investment-current-value':
      return 'investment_current_value';
    case 'recurrence-rule':
      return 'recurrence_rule';
    case 'forecast-event':
      return 'forecast_event';
    case 'forecast-occurrence':
      return 'forecast_occurrence';
    case 'forecast-scenario':
      return 'forecast_scenario';
    case 'import-batch':
      return 'import_batch';
    default:
      return resourceType;
  }
}

function fromPersistedResourceType(
  resourceType: FinancialAuditResourceType,
): DomainFinancialAuditResourceType {
  switch (resourceType) {
    case 'balance_adjustment':
      return 'balance-adjustment';
    case 'credit_card':
      return 'credit-card';
    case 'card_purchase':
      return 'card-purchase';
    case 'card_installment_plan':
      return 'card-installment-plan';
    case 'card_invoice':
      return 'card-invoice';
    case 'invoice_settlement':
      return 'invoice-settlement';
    case 'manual_exchange_quote':
      return 'manual-exchange-quote';
    case 'account_reserve':
      return 'account-reserve';
    case 'goal_contribution':
      return 'goal-contribution';
    case 'investment_event':
      return 'investment-event';
    case 'investment_current_value':
      return 'investment-current-value';
    case 'recurrence_rule':
      return 'recurrence-rule';
    case 'forecast_event':
      return 'forecast-event';
    case 'forecast_occurrence':
      return 'forecast-occurrence';
    case 'forecast_scenario':
      return 'forecast-scenario';
    case 'import_batch':
      return 'import-batch';
    default:
      return resourceType;
  }
}
