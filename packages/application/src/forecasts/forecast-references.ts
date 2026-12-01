import type { Money } from '@seshat/domain';

import type { AccountRepository } from '../accounts/create-account.js';
import type { CategoryRepository } from '../classifications/manage-category.js';
import type { CostCenterRepository } from '../classifications/manage-cost-center.js';
import type { CounterpartyRepository } from '../counterparties/manage-counterparty.js';

/** Accounts and classifications a forecast may reference (owner-scoped). */
export type ForecastReferenceSources = Readonly<{
  accounts: Pick<AccountRepository, 'findByIdForOwner'>;
  categories: Pick<CategoryRepository, 'findByIdForOwner'>;
  costCenters: Pick<CostCenterRepository, 'findByIdForOwner'>;
  counterparties: Pick<CounterpartyRepository, 'findByIdForOwner'>;
}>;

export type ReferencedTerms = Readonly<{
  amount: Money;
  accountId: string | null;
  categoryId: string | null;
  subcategoryId: string | null;
  costCenterId: string | null;
  counterpartyId: string | null;
}>;

/**
 * Every referenced account and classification must belong to the holder.
 * Archived ones stay acceptable only when the current terms already use
 * them; the account must be in the amount currency. Shared by recurrence
 * rules (US-059) and future events (US-061).
 */
export async function assertForecastReferences(
  sources: ForecastReferenceSources,
  ownerId: string,
  terms: ReferencedTerms,
  current: ReferencedTerms | null,
  fail: (field: string) => Error,
): Promise<void> {
  if (terms.accountId !== null) {
    const account = await sources.accounts.findByIdForOwner(
      terms.accountId,
      ownerId,
    );
    const kept = current?.accountId === terms.accountId;
    if (
      account === null ||
      account.lifecycle === 'trashed' ||
      (account.lifecycle === 'archived' && !kept) ||
      !account.initialBalance.currency.equals(terms.amount.currency)
    ) {
      throw fail('account');
    }
  }
  if (terms.categoryId !== null) {
    const category = await sources.categories.findByIdForOwner(
      terms.categoryId,
      ownerId,
    );
    if (
      category?.parentCategoryId !== null ||
      (category.isArchived && current?.categoryId !== terms.categoryId)
    ) {
      throw fail('category');
    }
  }
  if (terms.subcategoryId !== null) {
    const subcategory = await sources.categories.findByIdForOwner(
      terms.subcategoryId,
      ownerId,
    );
    if (
      subcategory?.parentCategoryId !== terms.categoryId ||
      (subcategory.isArchived && current?.subcategoryId !== terms.subcategoryId)
    ) {
      throw fail('subcategory');
    }
  }
  if (terms.costCenterId !== null) {
    const costCenter = await sources.costCenters.findByIdForOwner(
      terms.costCenterId,
      ownerId,
    );
    if (
      costCenter === null ||
      (costCenter.isArchived && current?.costCenterId !== terms.costCenterId)
    ) {
      throw fail('cost center');
    }
  }
  if (
    terms.counterpartyId !== null &&
    terms.counterpartyId !== current?.counterpartyId
  ) {
    const counterparty = await sources.counterparties.findByIdForOwner(
      terms.counterpartyId,
      ownerId,
    );
    if (counterparty?.toSnapshot().status !== 'active') {
      throw fail('counterparty');
    }
  }
}
