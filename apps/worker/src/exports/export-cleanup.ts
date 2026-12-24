import type {
  ExportPurgeReport,
  PurgeExportsUseCase,
} from '@seshat/application';

export const EXPORT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

/** Operational evidence: counts and delay, never owners, ids or names. */
export type ExportCleanupEvent =
  | (ExportPurgeReport & Readonly<{ action: 'export_cleanup' }>)
  | Readonly<{ action: 'export_cleanup_failed' }>;

/**
 * Timer of the 24-hour expiry (the queue has no recurring schedule). It runs
 * once at the start and never overlaps itself. An expired file is refused at
 * read time, so a late run only delays the deletion.
 */
export class ExportCleanup {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | undefined;

  public constructor(
    private readonly purge: Pick<PurgeExportsUseCase, 'execute'>,
    private readonly report: (event: ExportCleanupEvent) => void,
    private readonly intervalMs: number = EXPORT_CLEANUP_INTERVAL_MS,
  ) {}

  public start(): void {
    if (this.timer !== undefined) return;
    void this.run();
    this.timer = setInterval((): void => {
      void this.run();
    }, this.intervalMs);
  }

  /** Does not wait: an interrupted cleanup continues at the next start. */
  public stop(): void {
    clearInterval(this.timer);
  }

  public run(): Promise<void> {
    this.current ??= this.clean().finally((): void => {
      this.current = undefined;
    });
    return this.current;
  }

  private async clean(): Promise<void> {
    try {
      const result = await this.purge.execute();
      if (
        result.expired + result.abandoned + result.partsDeleted > 0 ||
        result.historyDeleted > 0
      )
        this.report({ action: 'export_cleanup', ...result });
    } catch {
      // The error may hold query details: report the fact only.
      this.report({ action: 'export_cleanup_failed' });
    }
  }
}
