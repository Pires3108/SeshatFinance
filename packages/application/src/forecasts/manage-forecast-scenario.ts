import {
  CivilDate,
  copyScenarioHypotheses,
  projectScenario,
  reviseScenarioHypothesis,
  FinancialAuditEvent,
  type FinancialAuditAction,
  type ForecastWindow,
  type MoneySnapshot,
  type ScenarioHypothesis,
  type ScenarioHypothesisChange,
} from '@seshat/domain';

import {
  normalizeIdempotencyKey,
  type IdempotencyRequest,
} from '../ports/idempotency.js';
import type { Clock } from '../ports/clock.js';
import type { IdentifierGenerator } from '../ports/identifier-generator.js';
import type { ListForecastOccurrencesUseCase } from './list-forecast-occurrences.js';

export type ForecastScenarioSummary = Readonly<{
  id: string;
  name: string;
  version: number;
  baseVersion: string;
  from: string;
  to: string;
}>;

export type ForecastScenario = ForecastScenarioSummary &
  Readonly<{
    hypotheses: readonly ScenarioHypothesis[];
    baseTotals: readonly ScenarioTotalSnapshot[];
  }>;

export type ForecastScenarioView = ForecastScenario &
  Readonly<{ projection: ReturnType<typeof projectScenario> }>;

export type ScenarioTotalSnapshot = Readonly<{
  income: MoneySnapshot;
  expense: MoneySnapshot;
}>;

export interface ForecastScenarioRepository {
  list(ownerId: string): Promise<readonly ForecastScenarioSummary[]>;
  find(ownerId: string, id: string): Promise<ForecastScenario | null>;
  replay(request: IdempotencyRequest): Promise<string | null>;
  create(
    request: IdempotencyRequest,
    scenario: ForecastScenario,
    audit: FinancialAuditEvent,
  ): Promise<string>;
  revise(
    ownerId: string,
    scenario: ForecastScenario,
    previousVersion: number,
    audit: FinancialAuditEvent,
  ): Promise<boolean>;
  delete(
    ownerId: string,
    id: string,
    version: number,
    audit: FinancialAuditEvent,
  ): Promise<boolean>;
}

export class ForecastScenarioNotFoundError extends Error {
  public constructor() {
    super('Forecast scenario or hypothesis not found.');
    this.name = 'ForecastScenarioNotFoundError';
  }
}

export class ForecastScenarioConflictError extends Error {
  public constructor() {
    super('Forecast scenario version has changed.');
    this.name = 'ForecastScenarioConflictError';
  }
}

type CreateScenarioCommand = Readonly<{
  actorId: string;
  key: string;
  name: string;
  from?: string | undefined;
  to?: string | undefined;
}>;

type ReviseScenarioCommand = Readonly<{
  actorId: string;
  id: string;
  occurrenceId: string;
  version: number;
  change: ScenarioHypothesisChange;
}>;

export class ManageForecastScenarioUseCase {
  public constructor(
    private readonly scenarios: ForecastScenarioRepository,
    private readonly base: Pick<ListForecastOccurrencesUseCase, 'execute'>,
    private readonly clock: Clock,
    private readonly identifiers: IdentifierGenerator,
    private readonly fingerprint: (value: string) => string,
  ) {}

  public async create(
    command: CreateScenarioCommand,
  ): Promise<ForecastScenarioView> {
    const request: IdempotencyRequest = {
      ownerId: command.actorId,
      key: normalizeIdempotencyKey(command.key),
      operation: 'create_forecast_scenario',
      requestedAt: this.clock.now(),
      payload: {
        name: command.name,
        from: command.from ?? null,
        to: command.to ?? null,
      },
    };
    const replay = await this.scenarios.replay(request);
    if (replay !== null) return this.get(command.actorId, replay);

    const base = await this.base.execute(command);
    const from = base.window.from.toString();
    const to = base.window.toExclusive.toString();
    const hypotheses = copyScenarioHypotheses(base.occurrences);
    const snapshot: ForecastScenario = {
      id: this.identifiers.generate(),
      name: command.name,
      baseVersion: this.fingerprint(JSON.stringify({ from, to, hypotheses })),
      version: 1,
      hypotheses,
      baseTotals: base.totals.map(({ income, expense }) => ({
        income: income.toSnapshot(),
        expense: expense.toSnapshot(),
      })),
      from,
      to,
    };
    const id = await this.scenarios.create(
      request,
      snapshot,
      this.audit(command.actorId, snapshot.id, 'created'),
    );
    return id === snapshot.id
      ? {
          ...snapshot,
          projection: { occurrences: hypotheses, totals: base.totals },
        }
      : this.get(command.actorId, id);
  }

  public list(actorId: string): Promise<readonly ForecastScenarioSummary[]> {
    return this.scenarios.list(actorId);
  }

  public async get(actorId: string, id: string): Promise<ForecastScenarioView> {
    const scenario = await this.find(actorId, id);
    return {
      ...scenario,
      projection: projectScenario(
        scenario.hypotheses,
        windowOfScenario(scenario),
      ),
    };
  }

  public async revise(
    command: ReviseScenarioCommand,
  ): Promise<ForecastScenarioView> {
    const scenario = await this.find(command.actorId, command.id);
    if (scenario.version !== command.version)
      throw new ForecastScenarioConflictError();
    const scenarioWindow = windowOfScenario(scenario);
    const index = scenario.hypotheses.findIndex(
      (hypothesis) =>
        scenarioOccurrenceId(scenario.id, hypothesis) === command.occurrenceId,
    );
    const existing = scenario.hypotheses[index];
    if (existing === undefined) throw new ForecastScenarioNotFoundError();
    const revised = reviseScenarioHypothesis(
      existing,
      command.change,
      scenarioWindow,
    );
    const hypotheses = scenario.hypotheses.map((hypothesis, position) =>
      position === index ? revised : hypothesis,
    );
    const projection = projectScenario(hypotheses, scenarioWindow);
    const next = { ...scenario, version: scenario.version + 1, hypotheses };
    if (
      !(await this.scenarios.revise(
        command.actorId,
        next,
        command.version,
        this.audit(command.actorId, command.id, 'updated'),
      ))
    ) {
      throw new ForecastScenarioConflictError();
    }
    return { ...next, projection };
  }

  public async delete(
    actorId: string,
    id: string,
    version: number,
  ): Promise<void> {
    const scenario = await this.find(actorId, id);
    if (
      scenario.version !== version ||
      !(await this.scenarios.delete(
        actorId,
        id,
        version,
        this.audit(actorId, id, 'eliminated'),
      ))
    ) {
      throw new ForecastScenarioConflictError();
    }
  }

  private async find(actorId: string, id: string): Promise<ForecastScenario> {
    const scenario = await this.scenarios.find(actorId, id);
    if (scenario === null) throw new ForecastScenarioNotFoundError();
    return scenario;
  }

  private audit(
    ownerId: string,
    resourceId: string,
    action: FinancialAuditAction,
  ): FinancialAuditEvent {
    return FinancialAuditEvent.create({
      id: this.identifiers.generate(),
      actorId: ownerId,
      ownerId,
      action,
      occurredAt: this.clock.now(),
      resourceId,
      resourceType: 'forecast-scenario',
    });
  }
}

export function windowOfScenario(
  scenario: ForecastScenarioSummary,
): ForecastWindow {
  return {
    from: CivilDate.parse(scenario.from),
    toExclusive: CivilDate.parse(scenario.to),
  };
}

export function scenarioOccurrenceId(
  scenarioId: string,
  hypothesis: ScenarioHypothesis,
): string {
  return `sim.${scenarioId}.${hypothesis.id}`;
}
