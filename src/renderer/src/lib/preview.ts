import type { MessageKey, MessageParams } from '@shared/i18n';
import type { PreviewLimit, PreviewProblem } from '@shared/preview';

const KIB = 1024;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Human-readable upper limit from a preview problem or truncation hint. Never includes `actual`. */
export function formatPreviewLimit(limit: PreviewLimit): string {
  if (limit.unit === 'bytes') {
    if (limit.limit >= GIB && limit.limit % GIB === 0) return `${limit.limit / GIB} GiB`;
    if (limit.limit >= MIB && limit.limit % MIB === 0) return `${limit.limit / MIB} MiB`;
    if (limit.limit >= KIB && limit.limit % KIB === 0) return `${limit.limit / KIB} KiB`;
    return `${limit.limit} B`;
  }
  if (limit.unit === 'cells' || limit.unit === 'pixels') return limit.limit.toLocaleString('en-US');
  return String(limit.limit);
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
