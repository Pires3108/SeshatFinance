import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { ArchivedOccurrences } from './archived-occurrences';

export const metadata: Metadata = { title: 'Arquivados | Seshat Finance' };

export default function ArchivedPage(): ReactNode {
  return <ArchivedOccurrences />;
}
