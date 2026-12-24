/** The same answer for an unknown id and for an id of another holder. */
export class ExportFilterNotFoundError extends Error {
  public constructor() {
    super('A selected account, category or counterparty was not found.');
    this.name = 'ExportFilterNotFoundError';
  }
}

/** The export is refused whole; it is never truncated (ADR-060). */
export class ExportTooLargeError extends Error {
  public constructor(public readonly limit: number) {
    super(`The export has more than ${String(limit)} records; narrow it.`);
    this.name = 'ExportTooLargeError';
  }
}

/** A reader broke the contract. The message never holds a value (RN-056). */
export class ExportContractViolationError extends Error {
  public constructor(set: string, detail: string) {
    super(`Export set ${set}: ${detail}.`);
    this.name = 'ExportContractViolationError';
  }
}
