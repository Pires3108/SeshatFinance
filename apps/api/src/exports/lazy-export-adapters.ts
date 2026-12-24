import { ExportAuditEvents, type ExportAuditEvent } from '@seshat/application';
import type {
  ExportAccessReader,
  ExportDownloadSigner,
  ExportFileReference,
  ExportFileStore,
  ExportRequestRepository,
  ExportSelection,
  StoredExport,
} from '@seshat/application';
import {
  HmacExportDownloadSigner,
  PrismaExportAccessReader,
  PrismaExportFileStore,
  PrismaExportRequestRepository,
  readExportConfiguration,
  type ExportConfiguration,
} from '@seshat/database';
import { Inject, Injectable } from '@nestjs/common';

import { CorrelationContext } from '../platform/correlation-context.js';
import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';
import { SystemIdentifierGenerator } from '../platform/system-identifier-generator.js';

/** Audit events with the correlation id of the current request. */
@Injectable()
export class RequestExportAuditEvents extends ExportAuditEvents {
  public constructor(
    @Inject(CorrelationContext) correlation: CorrelationContext,
  ) {
    super(new SystemIdentifierGenerator(), {
      currentCorrelationId: (): string | null =>
        correlation.getCorrelationId() ?? null,
    });
  }
}

@Injectable()
export class LazyExportRequestRepository implements ExportRequestRepository {
  public constructor(private readonly prisma: LazyPrismaClient) {}

  public findIdempotentResponse(
    ...input: Parameters<ExportRequestRepository['findIdempotentResponse']>
  ): Promise<string | null> {
    return this.repository().findIdempotentResponse(...input);
  }

  public createAtomically(
    ...input: Parameters<ExportRequestRepository['createAtomically']>
  ): Promise<string> {
    return this.repository().createAtomically(...input);
  }

  public findByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<StoredExport | null> {
    return this.repository().findByIdForOwner(id, ownerId);
  }

  public listForOwner(
    ownerId: string,
    limit: number,
  ): Promise<readonly StoredExport[]> {
    return this.repository().listForOwner(ownerId, limit);
  }

  public recordAccess(event: ExportAuditEvent): Promise<void> {
    return this.repository().recordAccess(event);
  }

  private repository(): PrismaExportRequestRepository {
    return new PrismaExportRequestRepository(this.prisma.get());
  }
}

@Injectable()
export class LazyExportAccessReader implements ExportAccessReader {
  public constructor(private readonly prisma: LazyPrismaClient) {}

  public isAvailable(
    ownerId: string,
    selection: ExportSelection,
  ): Promise<boolean> {
    return new PrismaExportAccessReader(this.prisma.get()).isAvailable(
      ownerId,
      selection,
    );
  }
}

/** The API only reads files; the worker writes and deletes them. */
@Injectable()
export class LazyExportFileReader implements Pick<
  ExportFileStore,
  'existing' | 'open'
> {
  public constructor(private readonly prisma: LazyPrismaClient) {}

  public existing(fileIds: readonly string[]): Promise<ReadonlySet<string>> {
    return this.store().existing(fileIds);
  }

  public open(
    file: ExportFileReference,
  ): Promise<AsyncIterable<Uint8Array> | null> {
    return this.store().open(file);
  }

  private store(): PrismaExportFileStore {
    return new PrismaExportFileStore(this.prisma.get(), currentKeys());
  }
}

@Injectable()
export class LazyExportDownloadSigner implements ExportDownloadSigner {
  public sign(file: ExportFileReference, expiresAt: Date): string {
    return new HmacExportDownloadSigner(currentKeys()).sign(file, expiresAt);
  }

  public verify(...input: Parameters<ExportDownloadSigner['verify']>): boolean {
    return new HmacExportDownloadSigner(currentKeys()).verify(...input);
  }
}

function currentKeys(): Extract<
  ExportConfiguration,
  { status: 'enabled' }
>['keys'] {
  const configuration = readExportConfiguration(process.env);
  return configuration.status === 'enabled' ? configuration.keys : [];
}
