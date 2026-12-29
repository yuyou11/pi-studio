import type { MessageKey, MessageParams } from '@shared/i18n';
import { activeLocale } from '@shared/i18n/runtime';
import type { PreviewLimit, PreviewProblem } from '@shared/preview';

const KIB = 1024;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/**
 * Host preview responses are untrusted at the renderer boundary: only raster data URLs the
 * backend can emit are rendered. SVG is deliberately absent.
 */
export const PREVIEW_IMAGE_INLINE_SRC = /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i;
export const PREVIEW_MEDIA_INLINE_SRC = /^data:(?:audio|video)\/[a-z0-9][a-z0-9.+-]*;base64,/i;
/** `previewStreamUrl(token)` mints `pidesk-preview://stream/<token>` with 32 lowercase hex chars. */
export const PREVIEW_STREAM_URL = /^pidesk-preview:\/\/stream\/[0-9a-f]{32}$/;

export function validPreviewInlineSrc(kind: 'image' | 'media', src: string | null | undefined): string | null {
  if (!src) return null;
  const pattern = kind === 'image' ? PREVIEW_IMAGE_INLINE_SRC : PREVIEW_MEDIA_INLINE_SRC;
  return pattern.test(src) ? src : null;
}

export function validPreviewStreamUrl(url: string | null | undefined): string | null {
  return url && PREVIEW_STREAM_URL.test(url) ? url : null;
}

/** Human-readable upper limit from a preview problem or truncation hint. Never includes `actual`. */
export function formatPreviewLimit(limit: PreviewLimit): string {
  if (limit.unit === 'bytes') {
    if (limit.limit >= GIB && limit.limit % GIB === 0) return `${limit.limit / GIB} GiB`;
    if (limit.limit >= MIB && limit.limit % MIB === 0) return `${limit.limit / MIB} MiB`;
    if (limit.limit >= KIB && limit.limit % KIB === 0) return `${limit.limit / KIB} KiB`;
    return `${limit.limit} B`;
  }
  return new Intl.NumberFormat(activeLocale()).format(limit.limit);
}

/** Message key and parameters for a preview problem; remote windows have their own too-large wording. */
export function previewProblemMessage(
  problem: PreviewProblem,
  remote: boolean,
): { key: MessageKey; params?: MessageParams } {
  switch (problem.kind) {
    case 'unsupported':
      return problem.ext
        ? { key: 'preview.unsupportedExt', params: { ext: problem.ext } }
        : { key: 'preview.unsupported' };
    case 'tooLarge':
      return {
        key: remote ? 'preview.tooLargeRemote' : 'preview.tooLarge',
        params: { limit: formatPreviewLimit(problem.limit) },
      };
    case 'tooManyPixels':
      return { key: 'preview.tooManyPixels', params: { limit: formatPreviewLimit(problem.limit) } };
    case 'outputTooLarge':
      return { key: 'preview.outputTooLarge', params: { limit: formatPreviewLimit(problem.limit) } };
    case 'encrypted':
      return { key: 'preview.encrypted' };
    case 'corrupt':
      return { key: 'preview.corrupt' };
  }
}
