import { Prisma } from '../generated/prisma/client.js';

const ALIAS = /^[a-z_][a-z0-9_]*$/u;

function alias(name: string): Prisma.Sql {
  if (!ALIAS.test(name)) throw new Error(`Invalid SQL alias: ${name}`);
  return Prisma.raw(`"${name}"`);
}

/**
 * The change has no reversal (ADR-042): a reversal undoes a prepayment, and
 * the reversed change no longer acts on its plan.
 */
export function changeNotReversed(change: string): Prisma.Sql {
  const c = alias(change);
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "card_installment_plan_changes" r
    WHERE r."kind" = 'reversal' AND r."reversed_change_id" = ${c}."id"
  )`;
}

/**
 * The installment still composes its cycle (INV-017, ADR-042): no
 * non-reversed prepayment or renegotiation of an earlier cycle removed it.
 * The single rule shared by the card module and the journal (ADR-049).
 */
export function installmentNotRemoved(installment: string): Prisma.Sql {
  const i = alias(installment);
  return Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "card_installment_plan_changes" c
    WHERE c."plan_id" = ${i}."plan_id" AND c."owner_id" = ${i}."owner_id"
      AND c."kind" IN ('prepayment', 'renegotiation')
      AND c."effective_cycle_closes_on" < ${i}."cycle_closes_on"
      AND ${changeNotReversed('c')}
  )`;
}

/**
 * Every charge of each purchase of the card in its invoice cycle (INV-017,
 * ADR-042): a purchase without a plan in its own cycle; for a purchase with
 * plans, each installment not removed, plus each non-reversed prepayment in
 * its own cycle. Columns: purchase_id, cycle_closes_on, currency_code,
 * currency_minor_unit_scale, amount_minor_units.
 */
export function purchaseCharges(cardId: string, ownerId: string): Prisma.Sql {
  return Prisma.sql`(
    SELECT p."id" AS "purchase_id", p."cycle_closes_on", p."currency_code",
           p."currency_minor_unit_scale", p."amount_minor_units"
    FROM "card_purchases" p
    WHERE p."owner_id" = ${ownerId}::uuid AND p."card_id" = ${cardId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM "card_installment_plans" plan
        WHERE plan."purchase_id" = p."id" AND plan."owner_id" = p."owner_id"
      )
    UNION ALL
    SELECT plan."purchase_id", i."cycle_closes_on", i."currency_code",
           i."currency_minor_unit_scale", i."amount_minor_units"
    FROM "card_installments" i
    JOIN "card_installment_plans" plan
      ON plan."id" = i."plan_id" AND plan."owner_id" = i."owner_id"
    WHERE i."owner_id" = ${ownerId}::uuid AND i."card_id" = ${cardId}::uuid
      AND ${installmentNotRemoved('i')}
    UNION ALL
    SELECT plan."purchase_id", c."effective_cycle_closes_on",
           plan."currency_code", plan."currency_minor_unit_scale",
           c."amount_minor_units"
    FROM "card_installment_plan_changes" c
    JOIN "card_installment_plans" plan
      ON plan."id" = c."plan_id" AND plan."owner_id" = c."owner_id"
    WHERE c."owner_id" = ${ownerId}::uuid AND plan."card_id" = ${cardId}::uuid
      AND c."kind" = 'prepayment' AND ${changeNotReversed('c')}
  )`;
}
