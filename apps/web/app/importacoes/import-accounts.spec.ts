import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Account, AccountWithBalance } from '../accounts/account-contract';
import {
  accountLabel,
  findAccount,
  inactiveAccountWarning,
  readInactiveAccounts,
} from './import-accounts';

const account = (lifecycle: Account['lifecycle'], digit: string): Account => ({
  currencyCode: 'BRL',
  currencyMinorUnitScale: 2,
  id: `c15a5404-7f4e-4f4b-a2d8-cb00f406d63${digit}`,
  lifecycle,
  name: 'Conta sintética',
  typeKey: 'checking-account',
});
const listed = (item: Account): AccountWithBalance => ({
  account: item,
  balance: { amount: '0.00', currencyCode: 'BRL', currencyMinorUnitScale: 2 },
});
const active = account('active', 'a');
const archived = account('archived', 'b');
const trashed = account('trashed', 'c');

afterEach(() => vi.unstubAllGlobals());

describe('accounts of an import', () => {
  it('reads the archived and trashed accounts', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json([listed(archived)]))
      .mockResolvedValueOnce(Response.json([listed(trashed)]));
    vi.stubGlobal('fetch', fetch);
    const result = await readInactiveAccounts();
    expect(result.complete).toBe(true);
    expect([...result.accounts.keys()]).toEqual([archived.id, trashed.id]);
  });

  it('keeps what it could read and says it is incomplete', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce(Response.json([listed(trashed)])),
    );
    const result = await readInactiveAccounts();
    expect(result.complete).toBe(false);
    expect([...result.accounts.keys()]).toEqual([trashed.id]);
  });

  it('finds an account among the active ones and the others', () => {
    const inactive = new Map([[archived.id, archived]]);
    expect(findAccount(active.id, [listed(active)], inactive)).toBe(active);
    expect(findAccount(archived.id, [listed(active)], inactive)).toBe(archived);
    expect(findAccount(trashed.id, [listed(active)], inactive)).toBeNull();
  });

  it('labels an account by its state, or says why it has no name', () => {
    expect(accountLabel(active, 'loading')).toBe('Conta sintética');
    expect(accountLabel(archived, 'ready')).toBe('Conta sintética (arquivada)');
    expect(accountLabel(trashed, 'ready')).toBe('Conta sintética (na lixeira)');
    expect(accountLabel(null, 'loading')).toBe('Carregando conta…');
    expect(accountLabel(null, 'unavailable')).toBe(
      'Nome da conta indisponível',
    );
    expect(accountLabel(null, 'ready')).toBe('Conta não encontrada');
  });

  it('warns only about an account that is not active', () => {
    expect(inactiveAccountWarning(null)).toBeNull();
    expect(inactiveAccountWarning(active)).toBeNull();
    expect(inactiveAccountWarning(archived)).toContain('arquivada');
    expect(inactiveAccountWarning(trashed)).toContain('na lixeira');
  });
});
