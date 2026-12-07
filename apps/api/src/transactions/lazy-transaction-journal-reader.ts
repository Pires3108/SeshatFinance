import type {
  TransactionJournalQuery,
  TransactionJournalRead,
  TransactionJournalRepository,
} from '@seshat/application';
import { PrismaTransactionJournalReader } from '@seshat/database';
import { Injectable } from '@nestjs/common';

import { LazyPrismaClient } from '../platform/lazy-prisma-client.js';

@Injectable()
export class LazyTransactionJournalReader implements TransactionJournalRepository {
  private reader: PrismaTransactionJournalReader | undefined;

  public constructor(private readonly prisma: LazyPrismaClient) {}

  public readJournal(
    query: TransactionJournalQuery,
  ): Promise<TransactionJournalRead> {
    this.reader ??= new PrismaTransactionJournalReader(this.prisma.get());
    return this.reader.readJournal(query);
  }
}
