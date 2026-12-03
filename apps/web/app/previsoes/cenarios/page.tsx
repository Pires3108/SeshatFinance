import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { ScenarioManager } from './scenario-manager';

export const metadata: Metadata = { title: 'Cenários | Seshat Finance' };

export default function ScenariosPage(): ReactNode {
  return <ScenarioManager />;
}
