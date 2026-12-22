export const securityEventActions = [
  'login',
  'logout',
  'session_revoked',
  'other_sessions_revoked',
  'all_sessions_revoked',
  'recovery_sessions_revoked',
] as const;
export type SecurityEventAction = (typeof securityEventActions)[number];

/**
 * Append-only record of an access change (INV-041). It has no field for a
 * token, an IP address or a device, so none can be stored (INV-042).
 */
export type SecurityEvent = Readonly<{
  id: string;
  userId: string;
  action: SecurityEventAction;
  /** Null when one action covers several sessions. */
  sessionId: string | null;
  result: 'succeeded';
  occurredAt: Date;
  correlationId: string | null;
}>;

export interface SecurityEventCorrelation {
  currentCorrelationId(): string | null;
}
