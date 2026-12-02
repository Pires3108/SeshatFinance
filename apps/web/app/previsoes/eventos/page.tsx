import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { EventManager } from './event-manager';

export const metadata: Metadata = {
  title: 'Eventos futuros | Seshat Finance',
};

type Props = Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>;

/** `?visao=arquivados` opens the archived events (linked from Arquivados). */
export default async function ForecastEventsPage({
  searchParams,
}: Props): Promise<ReactNode> {
  const { visao } = await searchParams;
  return (
    <EventManager
      initialView={visao === 'arquivados' ? 'archived' : 'active'}
    />
  );
}
