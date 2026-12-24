export type NotificationLoopOptions = Readonly<{
  intervalMs: number;
  /** Longest wait of stop() for the run in progress. */
  stopLimitMs: number;
}>;

/**
 * Runs the hourly notification work apart from the retention work: each has
 * its own running flag, so neither one stops the other when it is slow.
 */
export class NotificationLoop {
  private current: Promise<void> | null = null;
  private stopping = false;
  private timer: NodeJS.Timeout | undefined;

  /** `run` must not reject, and should end soon once `shouldStop` is true. */
  public constructor(
    private readonly run: (shouldStop: () => boolean) => Promise<void>,
    private readonly options: NotificationLoopOptions,
  ) {}

  /** Runs now, and then at every interval in which nothing is running. */
  public start(): void {
    this.tick();
    this.timer = setInterval((): void => {
      this.tick();
    }, this.options.intervalMs);
  }

  /** True when nothing is running any more; false at the limit. */
  public async stop(): Promise<boolean> {
    this.stopping = true;
    clearInterval(this.timer);
    if (this.current === null) return true;
    let limit: NodeJS.Timeout | undefined;
    const limited = new Promise<boolean>((resolve): void => {
      limit = setTimeout((): void => {
        resolve(false);
      }, this.options.stopLimitMs);
    });
    try {
      return await Promise.race([
        this.current.then((): boolean => true),
        limited,
      ]);
    } finally {
      clearTimeout(limit);
    }
  }

  private tick(): void {
    if (this.stopping || this.current !== null) return;
    this.current = this.run((): boolean => this.stopping).finally((): void => {
      this.current = null;
    });
  }
}
