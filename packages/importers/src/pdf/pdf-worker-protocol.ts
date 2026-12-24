import type { StatementParseResult } from '@seshat/application';

/** What the reading thread receives. */
export type PdfWorkerRequest = Readonly<{
  bytes: Uint8Array;
  maxRows: number;
}>;

/** What it answers, once: rows or a code, never an error message. */
export type PdfWorkerResponse = StatementParseResult;
