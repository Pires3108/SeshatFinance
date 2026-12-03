#!/usr/bin/env node
/**
 * Targeted mutation check for the Sprint 7 calculations (US-048, ADR-042)
 * the Sprint 8 goals, reserves and budgets (US-053, ADR-043) and the
 * Sprint 9 investment position and net worth (US-058, ADR-044) and the
 * Sprint 10 recurrences, projection and due status (US-064, ADR-045).
 *
 * Each mutant is a deliberate, named defect in a financial algorithm. The
 * check applies one mutant at a time to the Domain sources, runs the specs
 * that protect it and requires them to fail ("killed"). Any survivor fails
 * the run. Sources are always restored, even on interruption.
 *
 * Usage: node scripts/financial-mutants.mjs [--list] [mutant-id ...]
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vitest = resolve(root, '../../node_modules/vitest/vitest.mjs');

/** @type {readonly {id: string; invariant: string; file: string; find: string; replace: string; specs: string[]}[]} */
export const mutants = [
  {
    file: 'src/money/money.ts',
    find: 'this.minorUnits - regularShare * BigInt(count - 1),',
    id: 'last-cent-dropped',
    invariant: 'INV-005 / RN-018: the last installment loses the residual cent',
    replace: 'regularShare,',
    specs: ['src/money', 'src/installments'],
  },
  {
    file: 'src/interest/rational.ts',
    find: 'remainder * 2n >= this.denominator ? quotient + 1n : quotient;',
    id: 'half-up-to-half-down',
    invariant: 'RII-007: ties rounded down instead of half up',
    replace: 'remainder * 2n > this.denominator ? quotient + 1n : quotient;',
    specs: ['src/interest', 'src/installments'],
  },
  {
    file: 'src/installments/installment-plan.ts',
    find: '  return principal.multiply(Rational.one.add(periodic).pow(count));',
    id: 'early-rounding',
    invariant: 'RII-007: compound total rounded after the first period',
    replace:
      '  return Rational.of(\n    principal.multiply(Rational.one.add(periodic)).roundHalfUp(),\n  ).multiply(Rational.one.add(periodic).pow(count - 1));',
    specs: ['src/installments'],
  },
  {
    file: 'src/installments/installment-plan.ts',
    find: '    return principal.add(\n      principal.multiply(periodic).multiply(Rational.of(BigInt(count))),',
    id: 'simple-interest-operator',
    invariant: 'RN-020: simple interest subtracted instead of added',
    replace:
      '    return principal.subtract(\n      principal.multiply(periodic).multiply(Rational.of(BigInt(count))),',
    specs: ['src/installments'],
  },
  {
    file: 'src/installments/installment-plan.ts',
    find: '  return principal.multiply(Rational.one.add(periodic).pow(count));',
    id: 'period-shifted',
    invariant: 'RN-020: one compounding period lost',
    replace:
      '  return principal.multiply(Rational.one.add(periodic).pow(count - 1));',
    specs: ['src/installments'],
  },
  {
    file: 'src/interest/interest-rate.ts',
    find: '      percent.divide(hundred),',
    id: 'rate-scale',
    invariant: 'US-045: percentage read with the wrong scale',
    replace: '      percent.divide(Rational.of(1000n)),',
    specs: ['src/interest', 'src/installments'],
  },
  {
    file: 'src/installments/installment-plan.ts',
    find: '        : (interestUnits * cumulativeAmount) / totalUnits;',
    id: 'interest-equal-split',
    invariant: 'INV-019: interest split evenly instead of by cumulative share',
    replace: '        : (interestUnits * BigInt(index + 1)) / BigInt(count);',
    specs: ['src/installments', 'src/cards'],
  },
  {
    file: 'src/loans/loan-schedule.ts',
    find: '(denominatorPowers[count - k] ?? 1n)',
    id: 'price-amortization-shifted',
    invariant: 'ADR-042: Price cumulative amortization shifted by one period',
    replace: '(denominatorPowers[count - k + 1] ?? 1n)',
    specs: ['src/loans'],
  },
  {
    file: 'src/loans/loan.ts',
    find: "  'fee',\n  'interest',\n  'principal',\n];",
    id: 'allocation-order-inverted',
    invariant: 'ADR-042: partial payment allocation priority inverted',
    replace: "  'principal',\n  'interest',\n  'fee',\n];",
    specs: ['src/loans'],
  },
  {
    file: 'src/loans/loan-ledger.ts',
    find: '      (item) => item.closedBy === null && item.dueOn.compare(on) <= 0,',
    id: 'future-installments-eligible',
    invariant: 'US-046/047: future installments treated as due obligation',
    replace: '      (item) => item.closedBy === null,',
    specs: ['src/loans'],
  },
  {
    file: 'src/loans/loan-ledger.ts',
    find: '      item.dueOn.compare(on) >= 0 ||',
    id: 'delay-on-due-date',
    invariant: 'RII-019: delay and fee start on the due date itself',
    replace: '      item.dueOn.compare(on) > 0 ||',
    specs: ['src/loans'],
  },
  {
    file: 'src/loans/loan-ledger.ts',
    find: 'amount + discount !== pending',
    id: 'loan-prepayment-discount-ignored',
    invariant: 'INV-048: prepayment discount ignored',
    replace: 'amount !== pending',
    specs: ['src/loans'],
  },
  {
    file: 'src/cards/card-installment-plan-change.ts',
    find: 'amount + discount !== owed',
    id: 'card-prepayment-discount-ignored',
    invariant: 'INV-017: card prepayment discount ignored',
    replace: 'amount !== owed',
    specs: ['src/cards'],
  },
  // Sprint 8 (US-053): reserves, contributions, progress and budgets.
  {
    file: 'src/reserves/account-reserve.ts',
    find: '    available: book.subtract(reserved),',
    id: 'reserve-creates-money',
    invariant: 'INV-012/INV-013: available ignores the reserve',
    replace: '    available: book,',
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/reserves/account-reserve.ts',
    find: '  if (amount.compare(balance) > 0)\n    throw new AccountReserveExceedsBalanceError();',
    id: 'reserve-above-balance-accepted',
    invariant: 'RN-071: a reserve above the balance is accepted',
    replace:
      '  if (amount.compare(balance) > 1)\n    throw new AccountReserveExceedsBalanceError();',
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/goals/goal-contribution.ts',
    find: '  if (total.compare(source) > 0) throw new ContributionExceedsSourceError();',
    id: 'contribution-exceeds-source',
    invariant: 'INV-025: lines may exceed their entry',
    replace:
      '  if (total.compare(source) > 1) throw new ContributionExceedsSourceError();',
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/goals/goal-progress.ts',
    find: "  const excluded = position.sourceLifecycle === 'trashed';",
    id: 'trashed-entry-counts',
    invariant: 'US-050: a trashed entry keeps counting',
    replace: '  const excluded = false;',
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/goals/goal-progress.ts',
    find: '  const coveredByAccount = linkedAccounts.has(position.accountId);',
    id: 'linked-entry-counted-twice',
    invariant: 'INV-025: an entry in a linked account counts twice',
    replace: '  const coveredByAccount = false;',
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/goals/goal-progress.ts',
    find: "    if (line.conversion.status === 'unavailable') accumulated = null;",
    id: 'missing-quote-counts-zero',
    invariant: 'INV-047: a missing quote counts as zero',
    replace: "    if (line.conversion.status === 'unavailable') continue;",
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/budgets/budget.ts',
    find: '      entry.notSpending ||\n',
    id: 'budget-transfer-counted',
    invariant: 'US-052: transfers and adjustments count as spending',
    replace: '',
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/budgets/budget.ts',
    find: '        ? realized.subtract(entry.amount)',
    id: 'budget-refund-ignored',
    invariant: 'US-052: linked refunds do not reduce realized',
    replace: '        ? realized',
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/budgets/budget.ts',
    find: '    if (next.effectiveFrom < input.currentMonth) {',
    id: 'budget-limit-retroactive',
    invariant: 'US-052: a limit change rewrites past months',
    replace: "    if (next.effectiveFrom < '0000-01') {",
    specs: ['src/reserves', 'src/goals', 'src/budgets'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: '              : cost.multiply(held.subtract(sold).divide(held));',
    id: 'investment-cost-rounded-early',
    invariant: 'RN-072: the average cost is rounded at each resgate',
    replace:
      '              : Rational.of(\n                  cost.multiply(held.subtract(sold).divide(held)).roundHalfUp(),\n                );',
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: '              : cost.multiply(held.subtract(sold).divide(held));',
    id: 'investment-redemption-cost-not-proportional',
    invariant:
      'INV-028: a resgate removes its amount, not its share, of the cost',
    replace: '              : cost.subtract(Rational.of(amount));',
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: '            incomeReinvested += amount;',
    id: 'investment-reinvested-income-in-cost',
    invariant: 'INV-028: reinvested income is added to the cost',
    replace:
      '            incomeReinvested += amount;\n            cost = cost.add(Rational.of(amount));',
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: 'const after = cutoff === null || event.occurredOn > cutoff;',
    id: 'investment-flows-on-report-date-counted',
    invariant: 'RN-074: flows on the reference date are added twice',
    replace: 'const after = cutoff === null || event.occurredOn >= cutoff;',
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: '            incomePaidOut += amount;',
    id: 'investment-paid-out-income-in-value',
    invariant: 'INV-028: income paid to an account also raises the value',
    replace:
      '            incomePaidOut += amount;\n            if (after) flowsAfterReport += amount;',
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: "      case 'fee':\n        fees += amount;",
    id: 'investment-fee-in-effective-value',
    invariant: 'ADR-044: a fee after the report lowers the effective value',
    replace:
      "      case 'fee':\n        fees += amount;\n        if (after) flowsAfterReport -= amount;",
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: '    effective + redemptions + incomePaidOut - contributions - fees - taxes;',
    id: 'investment-result-ignores-paid-out-income',
    invariant: 'ADR-044: the nominal result drops income paid to an account',
    replace: '    effective + redemptions - contributions - fees - taxes;',
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/investment-position.ts',
    find: '            Rational.of(nominal * 100n, contributions),',
    id: 'investment-return-over-wrong-base',
    invariant: 'ADR-044: the return is divided by aportes plus costs',
    replace:
      '            Rational.of(nominal * 100n, contributions + fees + taxes),',
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/net-worth.ts',
    find: "      (line) => line.conversion.status === 'unavailable',",
    id: 'net-worth-unquoted-not-flagged',
    invariant: 'INV-049: an item without a quote is not reported apart',
    replace: "      (line) => line.conversion.status !== 'available',",
    specs: ['src/investments'],
  },
  {
    file: 'src/investments/net-worth.ts',
    find: '    total: accountsTotal.add(investedTotal),',
    id: 'net-worth-invested-counted-twice',
    invariant: 'INV-027: the invested total is counted twice in net worth',
    replace: '    total: accountsTotal.add(investedTotal).add(investedTotal),',
    specs: ['src/investments'],
  },
  // Sprint 10 (US-064): recurrences, projection, due status and archive.
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: '    result.push({ date, index, ruleVersion: version.number });\n  }\n  return result;',
    id: 'recurrence-anchor-from-previous',
    invariant:
      'ADR-045: each monthly date follows the previous one (31/03 → 28/03)',
    replace:
      "    result.push({ date, index, ruleVersion: version.number });\n    if (step.unit === 'month') {\n      anchor = CivilDate.of(anchor.year, anchor.month, Math.min(anchor.day, date.day));\n    }\n  }\n  return result;",
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: '        : CivilDate.ofClampedDay(year, month, anchor.day),',
    id: 'recurrence-month-overflow',
    invariant: 'RF-036: 31/02 overflows to 03/03 like the JavaScript Date',
    replace: '        : CivilDate.of(year, month, 1).addDays(anchor.day - 1),',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: "      version.missingDayPolicy === 'skip'",
    id: 'recurrence-omit-policy-ignored',
    invariant: 'RF-036: the skip policy falls back to the last valid day',
    replace: '      false',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: '    result.push({ date, index, ruleVersion: version.number });\n  }\n  return result;',
    id: 'recurrence-leap-day-not-restored',
    invariant: 'ADR-045: a yearly 29/02 stays on 28/02 after a common year',
    replace:
      "    result.push({ date, index, ruleVersion: version.number });\n    if (step.unit === 'month' && step.size === 12) {\n      anchor = CivilDate.of(anchor.year, anchor.month, Math.min(anchor.day, date.day));\n    }\n  }\n  return result;",
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: 'if (endOn !== null && date.compare(endOn) > 0) break;',
    id: 'recurrence-end-date-exclusive',
    invariant: 'ADR-045: the end date does not count even on an occurrence',
    replace: 'if (endOn !== null && date.compare(endOn) >= 0) break;',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: 'if (count !== null && index >= count) break;',
    id: 'recurrence-count-off-by-one',
    invariant: 'US-059: a count N yields N + 1 occurrences',
    replace: 'if (count !== null && index > count) break;',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: '    result.push(...series(startOn, version, segmentFrom, segmentTo));',
    id: 'recurrence-count-skips-paused',
    invariant: 'RF-036: paused dates do not count and the series is extended',
    replace:
      "    const pausedDates = versions\n      .slice(0, position)\n      .reduce(\n        (total, other, at) =>\n          other.status === 'paused'\n            ? total +\n              series(\n                startOn,\n                { ...other, occurrenceCount: null },\n                CivilDate.parse(other.effectiveFrom),\n                CivilDate.parse(versions[at + 1].effectiveFrom),\n              ).length\n            : total,\n        0,\n      );\n    const extended =\n      version.occurrenceCount === null\n        ? version\n        : { ...version, occurrenceCount: version.occurrenceCount + pausedDates };\n    result.push(...series(startOn, extended, segmentFrom, segmentTo));",
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/recurrence-schedule.ts',
    find: '        : earlier(to, CivilDate.parse(next.effectiveFrom));',
    id: 'recurrence-version-overlap',
    invariant: 'RF-036: version v still owns the date D of version v + 1',
    replace:
      '        : earlier(to, CivilDate.parse(next.effectiveFrom).addDays(1));',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/forecast-horizon.ts',
    find: '    toExclusive: today.addMonthsClamped(FORECAST_HORIZON_MONTHS, today.day),',
    id: 'projection-horizon-end-inclusive',
    invariant: 'INV-023: the horizon includes today + 12 months',
    replace:
      '    toExclusive: today\n      .addMonthsClamped(FORECAST_HORIZON_MONTHS, today.day)\n      .addDays(1),',
    specs: ['src/forecasts'],
  },
  {
    // "Today" itself is read by the application (ForecastCalendar); the
    // domain owns the zoned day boundary of an occurrence, so the defect is
    // that boundary taken in UTC instead of the rule zone.
    file: 'src/forecasts/projection.ts',
    find: '    startOfCivilDay(occurrence.scheduledOn.addDays(1), occurrence.timeZone)',
    id: 'projection-today-in-utc',
    invariant:
      'INV-023 / RNF-005: the civil day of an occurrence ends in UTC, not in its zone',
    replace: "    startOfCivilDay(occurrence.scheduledOn.addDays(1), 'UTC')",
    specs: ['src/forecasts'],
  },
  {
    // No weekly grouping exists in the final code; the Sunday week of
    // ADR-045 only drives weekly rules, which repeat the start weekday.
    file: 'src/forecasts/recurrence-schedule.ts',
    find: '    const date = anchor.addDays(offset);',
    id: 'projection-week-starts-monday',
    invariant: 'ADR-045: weekly dates aligned to Monday, not to the start day',
    replace:
      '    const date = anchor.addDays(\n      offset - (step.size % 7 === 0 ? anchor.isoWeekday - 1 : 0),\n    );',
    specs: ['src/forecasts'],
  },
  {
    // No domain summary adds the balance to the projection; the closest
    // defect is a resolved (confirmed) occurrence still projected, counted
    // again on top of its realized transaction.
    file: 'src/forecasts/projection.ts',
    find: '      if (!resolutions.has(resolutionKeyOf(item))) collected.push(item);',
    id: 'projection-occurrence-in-current-balance',
    invariant:
      'INV-020 / INV-021: a confirmed occurrence is projected on top of its entry',
    replace: '      collected.push(item);',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/forecast-event.ts',
    find: '  return due.at ?? startOfCivilDay(due.on.addDays(1), timeZone);',
    id: 'due-date-at-start-of-same-day',
    invariant: 'RF-061: a civil due date falls due at the start of that day',
    replace: '  return due.at ?? startOfCivilDay(due.on, timeZone);',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/overdue.ts',
    find: "  return now >= due + OPTIONAL_EXPIRY_MS ? 'expired' : 'overdue';",
    id: 'due-grace-strict-boundary',
    invariant: 'RF-061 / RNF-057: the 48 h limit uses > instead of >=',
    replace: "  return now > due + OPTIONAL_EXPIRY_MS ? 'expired' : 'overdue';",
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/forecast-event.ts',
    find: '    dueInstant: dueInstant(event),',
    id: 'due-grace-in-civil-days',
    invariant: 'RF-061: the 48 h grace is two civil days, not elapsed time',
    replace:
      '    dueInstant:\n      event.due !== null && event.due.at === null\n        ? new Date(\n            startOfCivilDay(event.due.on.addDays(3), event.timeZone).getTime() -\n              172_800_000,\n          )\n        : dueInstant(event),',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/overdue.ts',
    find: "  if (input.mandatory) return 'overdue';",
    id: 'obligation-archived-like-optional',
    invariant: 'INV-024: an overdue obligation expires like an optional one',
    replace: '',
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/overdue.ts',
    find: "  if (input.dueInstant === null) return 'undated';",
    id: 'undated-event-expires',
    invariant: 'RN-028: an undated event is treated as past due',
    replace:
      "  if (input.dueInstant === null) return input.mandatory ? 'overdue' : 'expired';",
    specs: ['src/forecasts'],
  },
  {
    file: 'src/forecasts/overdue.ts',
    find: '      input.dueInstant.getTime() + OPTIONAL_ARCHIVE_PERSIST_MS',
    id: 'archive-persisted-at-grace',
    invariant: 'RN-028 / RNF-057: the worker persists the archive at 48 h',
    replace: '      input.dueInstant.getTime() + OPTIONAL_EXPIRY_MS',
    specs: ['src/forecasts'],
  },
  {
    // Extra: the worker-side twin of obligation-archived-like-optional.
    file: 'src/forecasts/overdue.ts',
    find: '    !input.mandatory &&\n',
    id: 'obligation-archive-persisted',
    invariant: 'INV-024: the worker persists the archive of an obligation',
    replace: '',
    specs: ['src/forecasts'],
  },
];

function run(specs) {
  const result = spawnSync(
    process.execPath,
    [vitest, 'run', '--reporter=dot', ...specs],
    { cwd: root, encoding: 'utf8', stdio: 'pipe' },
  );
  return result.status ?? 1;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    for (const mutant of mutants) {
      console.log(`${mutant.id}\t${mutant.invariant}`);
    }
    return 0;
  }
  const selected =
    args.length === 0 ? mutants : mutants.filter((m) => args.includes(m.id));
  const originals = new Map();
  const restore = () => {
    for (const [path, content] of originals) writeFileSync(path, content);
  };
  process.on('SIGINT', () => {
    restore();
    process.exit(130);
  });
  if (run([...new Set(selected.flatMap((m) => m.specs))]) !== 0) {
    console.error('Baseline specs fail; fix them before checking mutants.');
    return 1;
  }
  const survivors = [];
  try {
    for (const mutant of selected) {
      const path = resolve(root, mutant.file);
      const original = originals.get(path) ?? readFileSync(path, 'utf8');
      originals.set(path, original);
      // Checkouts may use CRLF; anchors are written with LF.
      const eol = original.includes('\r\n') ? '\r\n' : '\n';
      const find = mutant.find.replaceAll('\n', eol);
      const replace = mutant.replace.replaceAll('\n', eol);
      if (!original.includes(find)) {
        console.error(
          `Mutant ${mutant.id}: anchor not found in ${mutant.file}`,
        );
        survivors.push(mutant.id);
        continue;
      }
      writeFileSync(path, original.replace(find, replace));
      const killed = run(mutant.specs) !== 0;
      writeFileSync(path, original);
      console.log(
        `${killed ? 'killed  ' : 'SURVIVED'} ${mutant.id} — ${mutant.invariant}`,
      );
      if (!killed) survivors.push(mutant.id);
    }
  } finally {
    restore();
  }
  console.log(
    `${String(selected.length - survivors.length)}/${String(selected.length)} mutants killed.`,
  );
  return survivors.length === 0 ? 0 : 1;
}

process.exitCode = main();
