// DOCX preview: mammoth HTML conversion with bounded images and a top-level block truncation.
import {
  PREVIEW_DOCX_MAX_HTML_BYTES,
  PREVIEW_DOCX_MAX_IMAGE_BYTES,
  PREVIEW_DOCX_MAX_IMAGES,
  PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES,
  PREVIEW_ZIP_MAX_ENTRIES,
  type PreviewProblem,
} from '@shared/preview';
import { ZipBudgetError, checkZipBudget } from './zip-budget';

export type DocxParseResult =
  | { ok: true; html: string; truncated: boolean; imagesSkipped: boolean }
  | { ok: false; problem: PreviewProblem };

const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const RASTER_CONTENT_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);

const SAFE_BLOCK_TAGS = new Set([
  'p',
  'table',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'div',
  'section',
  'figure',
  'dl',
]);
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

function mapZipError(err: unknown): PreviewProblem {
  if (!(err instanceof ZipBudgetError)) return { kind: 'corrupt' };
  if (err.code === 'encrypted') return { kind: 'encrypted' };
  if (err.code === 'uncompressed' || err.code === 'ratio')
    return {
      kind: 'outputTooLarge',
      limit: { limit: PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES, unit: 'bytes' },
    };
  return { kind: 'corrupt' };
}

interface HtmlBoundary {
  end: number;
  bytes: number;
}

/** Positions right after a top-level block closes (depth returns to zero). */
function htmlBlockBoundaries(html: string): HtmlBoundary[] {
  const out: HtmlBoundary[] = [];
  const stack: string[] = [];
  let bytes = 0;
  let measuredTo = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      i = close < 0 ? html.length : close + 3;
      continue;
    }
    let end = lt + 1;
    let quote: string | null = null;
    while (end < html.length) {
      const ch = html[end];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      end++;
    }
    if (end >= html.length) break;
    const raw = html.slice(lt + 1, end);
    const closing = raw.startsWith('/');
    const selfClosing = raw.endsWith('/');
    const name = (closing ? raw.slice(1) : raw)
      .trim()
      .split(/[\s/>]/, 1)[0]
      .toLowerCase();
    i = end + 1;
    if (!name || name.startsWith('!') || name.startsWith('?')) continue;
    if (!closing && (selfClosing || VOID_TAGS.has(name))) continue;
    if (!closing) {
      stack.push(name);
      continue;
    }
    const at = stack.lastIndexOf(name);
    if (at >= 0) stack.length = at;
    if (stack.length === 0 && SAFE_BLOCK_TAGS.has(name)) {
      bytes += Buffer.byteLength(html.slice(measuredTo, i), 'utf8');
      measuredTo = i;
      out.push({ end: i, bytes });
    }
  }
  return out;
}

/** Truncate HTML to the last complete top-level block under `maxBytes`; null when unsafe. */
export function truncateDocxHtml(html: string, maxBytes = PREVIEW_DOCX_MAX_HTML_BYTES): string | null {
  if (Buffer.byteLength(html, 'utf8') <= maxBytes) return html;
  let safe: number | null = null;
  for (const boundary of htmlBlockBoundaries(html)) {
    if (boundary.bytes > maxBytes) break;
    safe = boundary.end;
  }
  return safe === null ? null : html.slice(0, safe);
}

export async function parseDocx(buffer: Buffer): Promise<DocxParseResult> {
  if (buffer.length >= CFB_MAGIC.length && buffer.subarray(0, CFB_MAGIC.length).equals(CFB_MAGIC))
    return { ok: false, problem: { kind: 'encrypted' } };
  try {
    checkZipBudget(buffer, {
      maxEntries: PREVIEW_ZIP_MAX_ENTRIES,
      maxUncompressedBytes: PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES,
    });
  } catch (err) {
    return { ok: false, problem: mapZipError(err) };
  }

  let imagesSkipped = false;
  let embeddedCount = 0;
  let imageBytes = 0;
  let imageChain: Promise<{ src: string }> = Promise.resolve({ src: '' });
  const mammoth = await import('mammoth');
  let result: { value: string };
  try {
    result = await mammoth.convertToHtml(
      { buffer },
      {
        convertImage: mammoth.images.imgElement((image: any) => {
          const next = imageChain.then(async () => {
            if (!RASTER_CONTENT_TYPES.has(String(image.contentType).toLowerCase())) {
              imagesSkipped = true;
              return { src: '' };
            }
            if (embeddedCount >= PREVIEW_DOCX_MAX_IMAGES) {
              imagesSkipped = true;
              return { src: '' };
            }
            const base64 = (await image.readAsBase64String()) as string;
            const rawBytes = Buffer.byteLength(base64, 'base64');
            if (imageBytes + rawBytes > PREVIEW_DOCX_MAX_IMAGE_BYTES) {
              imagesSkipped = true;
              return { src: '' };
            }
            embeddedCount++;
            imageBytes += rawBytes;
            return { src: `data:${image.contentType};base64,${base64}` };
          });
          imageChain = next;
          return next.then((attributes) => {
            // Returning an empty src means the image is omitted from the preview.
            if (!attributes.src) return {} as { src: string };
            return attributes;
          });
        }),
      },
    );
  } catch {
    return { ok: false, problem: { kind: 'corrupt' } };
  }
  const full = result.value ?? '';
  const html = truncateDocxHtml(full, PREVIEW_DOCX_MAX_HTML_BYTES);
  if (html === null)
    return {
      ok: false,
      problem: { kind: 'outputTooLarge', limit: { limit: PREVIEW_DOCX_MAX_HTML_BYTES, unit: 'bytes' } },
    };
  return { ok: true, html, truncated: html.length !== full.length, imagesSkipped };
}
