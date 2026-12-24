import {
  isAccountWithBalance,
  type Account,
  type AccountWithBalance,
} from '../accounts/account-contract';

/** Accounts an import may belong to, active or not (US-080). */

export type AccountsState = 'loading' | 'ready' | 'unavailable';

const READ_TIME_LIMIT_MS = 10_000;

/** Archived and trashed accounts; incomplete when a list could not be read. */
export async function readInactiveAccounts(): Promise<
  Readonly<{ accounts: ReadonlyMap<string, Account>; complete: boolean }>
> {
  const accounts = new Map<string, Account>();
  let complete = true;
  for (const lifecycle of ['archived', 'trashed']) {
    try {
      const response = await fetch(`/api/accounts?lifecycle=${lifecycle}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(READ_TIME_LIMIT_MS),
      });
      const data: unknown = response.ok ? await response.json() : null;
      if (Array.isArray(data) && data.every(isAccountWithBalance))
        for (const { account } of data) accounts.set(account.id, account);
      else complete = false;
    } catch {
      complete = false;
    }
  }
  return { accounts, complete };
}

export function findAccount(
  accountId: string,
  active: readonly AccountWithBalance[],
  inactive: ReadonlyMap<string, Account>,
): Account | null {
  return (
    active.find(({ account }) => account.id === accountId)?.account ??
    inactive.get(accountId) ??
    null
  );
}

/** The account in words; says when its name is still on the way. */
export function accountLabel(
  account: Account | null,
  state: AccountsState,
): string {
  if (account !== null) {
    if (account.lifecycle === 'archived') return `${account.name} (arquivada)`;
    if (account.lifecycle === 'trashed') return `${account.name} (na lixeira)`;
    return account.name;
  }
  if (state === 'loading') return 'Carregando conta…';
  return state === 'unavailable'
    ? 'Nome da conta indisponível'
    : 'Conta não encontrada';
}

/** Why a preview of this account cannot be confirmed; null when it can. */
export function inactiveAccountWarning(account: Account | null): string | null {
  if (account?.lifecycle === 'archived')
    return 'Esta conta está arquivada. Desarquive-a em Contas para poder confirmar a importação.';
  if (account?.lifecycle === 'trashed')
    return 'Esta conta está na lixeira. Restaure-a em Contas para poder confirmar a importação.';
  return null;
}
