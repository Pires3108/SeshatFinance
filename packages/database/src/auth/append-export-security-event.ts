import type { ExportAuditEvent } from '@seshat/application';

import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

/**
 * Adds an export event to the access audit trail (ADR-065, INV-041). Called
 * with the transaction client of a write, both are stored or neither is.
 */
export async function appendExportSecurityEvent(
  client: PrismaClient | Prisma.TransactionClient,
  { ownerId, ...event }: ExportAuditEvent,
): Promise<void> {
  await client.securityEvent.create({ data: { ...event, userId: ownerId } });
}
