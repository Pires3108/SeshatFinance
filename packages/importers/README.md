# @seshat/importers

Statement readers for structured imports (ADR-051): file type inspection, SHA-256 digest and one parser per format behind the Application `StatementParser` port. Files are read only in memory and never persisted. Cell content is never evaluated.

Digital PDF statements (ADR-056) are read in a worker thread that is ended at its time or memory limit. The thread runs compiled code, so build this package before running `pdf-statement-parser.spec.ts` alone; `turbo run test` does it.
