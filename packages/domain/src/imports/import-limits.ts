/** ADR-051: one file per upload, read only in memory. */
export const IMPORT_MAX_FILES = 1;
/** ADR-051: 5 MiB per file (deviation from RNF-010 until Sprint 13). */
export const IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** ADR-051: data rows per batch, header excluded. */
export const IMPORT_MAX_ROWS = 10_000;
/** Unconfirmed staging is purged after this many days without change. */
export const IMPORT_STAGING_RETENTION_DAYS = 7;
export const IMPORT_FILE_NAME_MAX_LENGTH = 120;
export const IMPORT_DESCRIPTION_MAX_LENGTH = 500;
export const IMPORT_EXTERNAL_ID_MAX_LENGTH = 200;
export const IMPORT_COUNTERPARTY_NAME_MAX_LENGTH = 200;
