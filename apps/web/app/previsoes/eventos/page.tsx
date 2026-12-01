import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { EventManager } from './event-manager';

export const metadata: Metadata = {
  title: 'Eventos futuros | Seshat Finance',
};

export default function ForecastEventsPage(): ReactNode {
  return <EventManager />;
}
