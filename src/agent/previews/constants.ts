// Agent-private preview constants: worker lifecycle, document handle cache and page cache.

/** A hung PDF/DOCX/XLSX parse kills the worker and rejects pending calls. */
export const PREVIEW_WORKER_TIMEOUT_MS = 30_000;
export const PREVIEW_WORKER_CANCEL_GRACE_MS = 2_000;
export const PREVIEW_WORKER_IDLE_MS = 60_000;
export const PREVIEW_WORKER_HEAP_MB = 512;

/** Open PDF/XLSX handles are bounded and expire after inactivity. */
export const PREVIEW_DOC_MAX_HANDLES = 8;
export const PREVIEW_DOC_TTL_MS = 5 * 60 * 1000;
/** Rendered PDF page data-URL cache. */
export const PREVIEW_PDF_PAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** Read at most this much of an image before sizing it from the header. */
export const PREVIEW_IMAGE_HEADER_MAX_BYTES = 1024 * 1024;
/** Reserve a little room for chunk metadata under the 6 MiB response cap. */
export const PREVIEW_XLSX_CHUNK_META_HEADROOM_BYTES = 4096;
