import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { ImportWizard } from './import-wizard';

export const metadata: Metadata = {
  title: 'Importar extrato | Seshat Finance',
};

/** Statement import: account and file, column mapping, preview (US-073). */
export default function ImportsPage(): ReactNode {
  return <ImportWizard />;
}
