/**
 * ADR-056: ceilings of one digital PDF. The file size (5 MiB) and the row
 * count (10 000) are the shared import limits of the Domain.
 */
export const PDF_MAX_PAGES = 200;
/** Indirect objects, those inside object streams included. */
export const PDF_MAX_OBJECTS = 50_000;
export const PDF_MAX_ITEMS_PER_PAGE = 20_000;
export const PDF_MAX_ITEMS = 200_000;
export const PDF_MAX_CHARACTERS = 4_000_000;
/** Pixels of one image; a larger one is never decoded. */
export const PDF_MAX_IMAGE_PIXELS = 4_000_000;
/** Wall clock of one file, from the start of its thread. */
export const PDF_READ_TIMEOUT_MILLISECONDS = 15_000;
/** V8 heap of the reading thread. */
export const PDF_MAX_HEAP_MEGABYTES = 256;
/** Buffers outside the V8 heap (decompressed streams), polled. */
export const PDF_MAX_BUFFER_BYTES = 192 * 1024 * 1024;
/** What the integrity check may decompress in one file. */
export const PDF_MAX_INFLATED_BYTES = 128 * 1024 * 1024;
export const PDF_MEMORY_POLL_MILLISECONDS = 25;
/**
 * Files read at the same time in one API process (configurable), and
 * waiting. One at a time until the hosting, and its memory, is chosen.
 */
export const PDF_MAX_CONCURRENT_READS = 1;
/** With the time limit, the last in line waits about one minute at most. */
export const PDF_MAX_QUEUED_READS = 4;
/**
 * ADR-052: a page with recognized rows is reported as possibly incomplete
 * when images cover at least this share of it. A logo stays below.
 */
export const PDF_RELEVANT_IMAGE_SHARE = 0.1;
