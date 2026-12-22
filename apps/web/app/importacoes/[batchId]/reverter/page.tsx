import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { BatchReversal } from '../../batch-reversal';

export const metadata: Metadata = {
  title: 'Reverter importação | Seshat Finance',
};

/** Impact and reversal of one confirmed import batch (US-080). */
export default async function ImportReversalPage({
  params,
}: {
  params: Promise<{ batchId: string }>;
}): Promise<ReactNode> {
  const { batchId } = await params;
  return <BatchReversal batchId={batchId} key={batchId} />;
}
