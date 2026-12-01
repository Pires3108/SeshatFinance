import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { RecurrenceManager } from './recurrence-manager';

export const metadata: Metadata = { title: 'Recorrências | Seshat Finance' };

export default function RecurrencesPage(): ReactNode {
  return <RecurrenceManager />;
}
