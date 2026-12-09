# @seshat/importers

Statement readers for structured imports (ADR-051): file type inspection, SHA-256 digest and one parser per format behind the Application `StatementParser` port. Files are read only in memory and never persisted. Cell content is never evaluated.
