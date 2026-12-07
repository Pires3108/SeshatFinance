import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { TransactionJournal } from './transaction-journal';

export const metadata: Metadata = { title: 'Movimentações | Seshat Finance' };

/** `?lifecycle=trashed` opens the trash (linked from the global search). */
export default async function TransactionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ accountId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactNode> {
  const { accountId } = await params;
  const { lifecycle } = await searchParams;
  return (
    <TransactionJournal
      accountId={accountId}
      initialView={lifecycle === 'trashed' ? 'trashed' : 'ordinary'}
    />
  );
}
