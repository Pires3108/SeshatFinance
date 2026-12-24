import { Worker } from 'node:worker_threads';

import {
  StatementReaderBusyError,
  type StatementParseInput,
  type StatementParseResult,
  type StatementParser,
} from '@seshat/application';
import type { ImportFormat } from '@seshat/domain';

import {
  PDF_MAX_BUFFER_BYTES,
  PDF_MAX_CONCURRENT_READS,
  PDF_MAX_HEAP_MEGABYTES,
  PDF_MAX_QUEUED_READS,
  PDF_MEMORY_POLL_MILLISECONDS,
  PDF_READ_TIMEOUT_MILLISECONDS,
} from './pdf-limits.js';
import type {
  PdfWorkerRequest,
  PdfWorkerResponse,
} from './pdf-worker-protocol.js';

export type PdfStatementParserOptions = Readonly<{
  /** The compiled worker; tests that run the sources point at `dist`. */
  workerUrl?: URL;
  timeoutMilliseconds?: number;
  maxBufferBytes?: number;
  maxHeapMegabytes?: number;
  maxConcurrentReads?: number;
  maxQueuedReads?: number;
}>;

/**
 * Digital PDF statements (US-077, ADR-056). Each file is read in its own
 * thread, with a clock and memory ceilings enforced from outside, because
 * the thread itself may be too busy to notice. Nothing is written to disk
 * and the thread's own output is dropped, so no content reaches a log.
 */
export class PdfStatementParser implements StatementParser {
  public readonly format: ImportFormat = 'pdf';
  private readonly options: Required<PdfStatementParserOptions>;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  public constructor(options: PdfStatementParserOptions = {}) {
    this.options = {
      maxBufferBytes: PDF_MAX_BUFFER_BYTES,
      maxConcurrentReads: PDF_MAX_CONCURRENT_READS,
      maxHeapMegabytes: PDF_MAX_HEAP_MEGABYTES,
      maxQueuedReads: PDF_MAX_QUEUED_READS,
      timeoutMilliseconds: PDF_READ_TIMEOUT_MILLISECONDS,
      workerUrl: new URL('./pdf-worker.js', import.meta.url),
      ...options,
    };
  }

  public async parse(
    input: StatementParseInput,
  ): Promise<StatementParseResult> {
    await this.enter();
    try {
      return await this.readInThread({
        bankTemplate: input.bankTemplate ?? 'auto',
        // A copy of its own: the upload buffer stays with the caller.
        bytes: new Uint8Array(input.bytes),
        maxRows: input.maxRows,
      });
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) this.active -= 1;
      else next();
    }
  }

  private async enter(): Promise<void> {
    if (this.active < this.options.maxConcurrentReads) {
      this.active += 1;
      return;
    }
    if (this.waiting.length >= this.options.maxQueuedReads) {
      throw new StatementReaderBusyError();
    }
    // The slot is handed over by the read that finishes.
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private readInThread(request: PdfWorkerRequest): Promise<PdfWorkerResponse> {
    return new Promise((resolve) => {
      const worker = new Worker(this.options.workerUrl, {
        env: {},
        execArgv: [],
        resourceLimits: {
          maxOldGenerationSizeMb: this.options.maxHeapMegabytes,
          maxYoungGenerationSizeMb: 32,
          stackSizeMb: 4,
        },
        stderr: true,
        stdout: true,
        transferList: [request.bytes.buffer as ArrayBuffer],
        workerData: request,
      });
      worker.stdout.resume();
      worker.stderr.resume();
      let settled = false;
      const settle = (response: PdfWorkerResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(clock);
        clearInterval(memory);
        // The slot is freed only once the thread is really gone.
        void worker.terminate().then(
          () => {
            resolve(response);
          },
          () => {
            resolve(response);
          },
        );
      };
      const overLimit = (): void => {
        settle({ ok: false, reason: 'resource_limit_exceeded' });
      };
      const clock = setTimeout(overLimit, this.options.timeoutMilliseconds);
      const memory = setInterval(() => {
        worker.getHeapStatistics().then(
          (heap) => {
            // V8's own limit does not count buffers, where a compression
            // bomb grows.
            if (heap.external_memory > this.options.maxBufferBytes) {
              overLimit();
            }
          },
          () => undefined,
        );
      }, PDF_MEMORY_POLL_MILLISECONDS);
      worker.once('message', (response: PdfWorkerResponse) => {
        settle(response);
      });
      worker.once('error', (error: unknown) => {
        const code = (error as Readonly<{ code?: unknown }> | null)?.code;
        settle({
          ok: false,
          reason:
            code === 'ERR_WORKER_OUT_OF_MEMORY'
              ? 'resource_limit_exceeded'
              : 'unreadable_content',
        });
      });
      worker.once('exit', () => {
        settle({ ok: false, reason: 'unreadable_content' });
      });
    });
  }
}
