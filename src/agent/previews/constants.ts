// Agent-private preview constants: worker lifecycle, page cache and chunk metadata.
// Shared preview caps/limits live in `src/shared/preview.ts`.

/** A hung PDF/DOCX/XLSX parse kills the worker and rejects pending calls. */
export const PREVIEW_WORKER_TIMEOUT_MS = 30_000;
export const PREVIEW_WORKER_CANCEL_GRACE_MS = 2_000;
export const PREVIEW_WORKER_IDLE_MS = 60_000;
/**
 * Worker V8 heap cap. A PDF may be up to 200 MiB; the worker reads it once into a Uint8Array view
 * (no Buffer copy), then pdf.js keeps its own parsed structures, CMap/font data and page canvas.
 * 768 MiB leaves headroom for that without letting a runaway parse take down the host.
 */
export const PREVIEW_WORKER_HEAP_MB = 768;

/** Rendered PDF page data-URL cache. */
export const PREVIEW_PDF_PAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
