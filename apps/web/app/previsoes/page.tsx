import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { ForecastOverview } from './forecast-overview';

export const metadata: Metadata = { title: 'Previsões | Seshat Finance' };

export default function ForecastPage(): ReactNode {
  return <ForecastOverview />;
}
