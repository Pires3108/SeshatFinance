import type { paths } from '@seshat/contracts';

import {
  isForecastOccurrence,
  isForecastTotal,
} from '../forecast-presentation';

type ScenarioList =
  paths['/api/v1/forecast/scenarios']['get']['responses'][200]['content']['application/json'];
export type ScenarioSummary = ScenarioList['items'][number];
export type Scenario =
  paths['/api/v1/forecast/scenarios/{scenarioId}']['get']['responses'][200]['content']['application/json'];
export type ScenarioOccurrence = Scenario['hypotheses'][number];
export type ScenarioRecurrence = ScenarioOccurrence['recurrence'];
export type ScenarioRevision =
  paths['/api/v1/forecast/scenarios/{scenarioId}/occurrences/{occurrenceId}']['patch']['requestBody']['content']['application/json'];

export const recurrenceLabels = {
  none: 'Sem repetição',
  weekly: 'Semanal',
  monthly: 'Mensal',
  yearly: 'Anual',
} as const satisfies Readonly<Record<ScenarioRecurrence, string>>;

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SCENARIO_ID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const SCENARIO_OCCURRENCE_ID = /^sim\.[a-z0-9._~-]{1,156}$/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCivilDate(value: unknown): value is string {
  if (typeof value !== 'string' || !CIVIL_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
  );
}

export function isScenarioRecurrence(
  value: unknown,
): value is ScenarioRecurrence {
  return typeof value === 'string' && Object.hasOwn(recurrenceLabels, value);
}

function isSummary(value: unknown): value is ScenarioSummary {
  return (
    isRecord(value) &&
    value.simulation === true &&
    typeof value.id === 'string' &&
    SCENARIO_ID.test(value.id) &&
    typeof value.name === 'string' &&
    typeof value.version === 'number' &&
    Number.isSafeInteger(value.version) &&
    value.version >= 1 &&
    typeof value.baseVersion === 'string' &&
    isCivilDate(value.from) &&
    isCivilDate(value.to) &&
    value.from < value.to
  );
}

function hasCurrencyScale(value: Record<string, unknown>): boolean {
  const scale = value.currencyMinorUnitScale;
  return (
    typeof scale === 'number' &&
    Number.isInteger(scale) &&
    scale >= 0 &&
    scale <= 18
  );
}

function isScenarioTotal(value: unknown): value is Scenario['totals'][number] {
  return isRecord(value) && hasCurrencyScale(value) && isForecastTotal(value);
}

function isScenarioOccurrence(value: unknown): value is ScenarioOccurrence {
  return (
    isRecord(value) &&
    typeof value.present === 'boolean' &&
    typeof value.id === 'string' &&
    SCENARIO_OCCURRENCE_ID.test(value.id) &&
    isCivilDate(value.scheduledOn) &&
    isScenarioRecurrence(value.recurrence) &&
    hasCurrencyScale(value) &&
    isForecastOccurrence(value)
  );
}

export function isScenarioList(value: unknown): value is ScenarioList {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(isSummary)
  );
}

export function isScenario(value: unknown): value is Scenario {
  return (
    isRecord(value) &&
    Array.isArray(value.hypotheses) &&
    value.hypotheses.every(isScenarioOccurrence) &&
    Array.isArray(value.occurrences) &&
    value.occurrences.every(isScenarioOccurrence) &&
    Array.isArray(value.totals) &&
    value.totals.every(isScenarioTotal) &&
    Array.isArray(value.baseTotals) &&
    value.baseTotals.every(isScenarioTotal) &&
    isSummary(value)
  );
}

export function scenarioErrorMessage(status: number): string {
  switch (status) {
    case 401:
      return 'Seu acesso expirou. Entre novamente para acessar os cenários.';
    case 403:
    case 404:
      return 'Cenário ou ocorrência indisponível.';
    case 409:
      return 'O cenário mudou desde que você o abriu. Recarregue antes de tentar novamente.';
    case 400:
    case 422:
      return 'Revise os dados e as datas informadas.';
    default:
      return 'Não foi possível acessar os cenários. Tente novamente.';
  }
}
