import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { HolidaySettingsForm } from './holiday-settings-form';
import { NotificationPreferencesForm } from './notification-preferences-form';
import { RefundPresentationForm } from './refund-presentation-form';
import { TimeZoneForm } from './time-zone-form';

export const metadata: Metadata = {
  title: 'Preferências | Seshat Finance',
};

export default function PreferencesPage(): ReactNode {
  return (
    <TimeZoneForm>
      <RefundPresentationForm />
      <HolidaySettingsForm />
      <NotificationPreferencesForm />
      <section aria-labelledby="security-title" className="form-panel">
        <h2 id="security-title">Segurança</h2>
        <p>Veja onde sua conta está aberta e encerre sessões.</p>
        <Link href="/seguranca">Ver sessões ativas</Link>
      </section>
    </TimeZoneForm>
  );
}
