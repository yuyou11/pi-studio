// Shared preview contract: byte/pixel caps, extension classification, raster image header
// sniffing, and the result shapes both the host and the renderer use.

export const PREVIEW_SCHEME = 'pidesk-preview';

/** Hard cap for the data part of a non-streaming preview response (main process JSON IPC). */
export const PREVIEW_RESPONSE_MAX_BYTES = 24 * 1024 * 1024;
/** Inline data cap for a remote renderer (base64 16 MiB < 24 MiB response, < 32 MiB P2P ciphertext). */
export const PREVIEW_INLINE_MAX_BYTES = 12 * 1024 * 1024;
/** Text/code preview cap; also the default limit for session file search. */
export const PREVIEW_TEXT_MAX_BYTES = 20 * 1024 * 1024;
export const PREVIEW_IMAGE_MAX_BYTES = 100 * 1024 * 1024;
/** Bytes read from an image header to sniff its type and dimensions. */
export const PREVIEW_IMAGE_HEADER_MAX_BYTES = 1024 * 1024;
/** Decoded pixel cap (decimal, not binary). */
export const PREVIEW_IMAGE_MAX_PIXELS = 40_000_000;
/** Audio/video stream cap (2 GiB). */
export const PREVIEW_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const PREVIEW_PDF_MAX_BYTES = 200 * 1024 * 1024;
export const PREVIEW_PDF_MAX_PAGES = 500;
export const PREVIEW_PDF_PAGE_MAX_EDGE = 2048;
export const PREVIEW_PDF_PAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Above this PNG page image is re-encoded as JPEG. */
export const PREVIEW_PDF_PAGE_PNG_MAX_BYTES = 2 * 1024 * 1024;
export const PREVIEW_PDF_PAGE_JPEG_QUALITY = 85;
export const PREVIEW_PDF_PAGE_JPEG_FALLBACK_QUALITY = 75;
export const PREVIEW_DOCX_MAX_BYTES = 50 * 1024 * 1024;
export const PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
export const PREVIEW_DOCX_MAX_HTML_BYTES = 8 * 1024 * 1024;
export const PREVIEW_DOCX_MAX_IMAGES = 100;
export const PREVIEW_DOCX_MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const PREVIEW_XLSX_MAX_BYTES = 20 * 1024 * 1024;
export const PREVIEW_XLSX_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const PREVIEW_XLSX_MAX_SHEETS = 20;
export const PREVIEW_XLSX_MAX_SHEET_NAME_CHARS = 255;
export const PREVIEW_XLSX_MAX_ROWS = 2000;
export const PREVIEW_XLSX_MAX_COLS = 200;
/** Workbook-wide cap on actual non-empty cells. */
export const PREVIEW_XLSX_MAX_CELLS = 200_000;
/** One chunk response cap; rows are split with startRow/nextRow instead of truncating. */
export const PREVIEW_XLSX_CHUNK_MAX_BYTES = 6 * 1024 * 1024;
/**
 * Longest cell text kept, in characters. Sized so one 200-column row stays far under
 * `PREVIEW_XLSX_CHUNK_MAX_BYTES` even at 4 UTF-8 bytes per character: 200 × 2048 × 4 ≈ 1.6 MiB,
 * so a single row never has to be split across chunks.
 */
export const PREVIEW_XLSX_MAX_CELL_CHARS = 2048;
/** Open PDF/XLSX document handles and the worker's parsed workbooks are bounded and expire after inactivity. */
export const PREVIEW_DOC_MAX_HANDLES = 8;
export const PREVIEW_DOC_TTL_MS = 5 * 60 * 1000;
/** Locally confirmed files: skipping the confirmation dialog is bounded by LRU size and a fixed TTL. */
export const PREVIEW_LOCAL_CONFIRM_MAX = 32;
export const PREVIEW_LOCAL_CONFIRM_TTL_MS = 30 * 60 * 1000;

/** Central-directory preflight limits for OOXML archives. */
export const PREVIEW_ZIP_MAX_ENTRIES = 20_000;
/** An entry expanding more than this multiple of its stored size is treated as hostile. */
export const PREVIEW_ZIP_MAX_COMPRESSION_RATIO = 1000;

/** Opaque preview stream tokens are short-lived and bounded. */
export const PREVIEW_STREAM_TOKEN_MAX = 128;
export const PREVIEW_STREAM_TOKEN_TTL_MS = 30 * 60 * 1000;
export const PREVIEW_STREAM_TOKEN_BYTES = 16;

export type PreviewLimit = {
  limit: number;
  unit: 'bytes' | 'pixels' | 'pages' | 'cells' | 'rows' | 'cols' | 'sheets';
  /** Internal/test diagnostics only; stripped before a result reaches the renderer. */
  actual?: number;
};

export type PreviewProblem =
  | { kind: 'unsupported'; ext?: string }
  | { kind: 'tooLarge'; limit: PreviewLimit }
  | { kind: 'tooManyPixels'; limit: PreviewLimit }
  | { kind: 'outputTooLarge'; limit: PreviewLimit }
  | { kind: 'encrypted' }
  | { kind: 'corrupt' };

export type PreviewKind = 'text' | 'image' | 'media' | 'pdf' | 'docx' | 'xlsx' | 'unsupported';

/** Filesystem identity captured when the agent validates an opened file; the worker rechecks it. */
export interface PreviewFileIdentity {
  realPath: string;
  dev: number;
  ino: number;
  size: number;
}

/** Identity and MIME of an image/media file already validated by the agent for streaming. */
export interface PreviewStreamInfo extends PreviewFileIdentity {
  kind: 'image' | 'media';
  mimeType: string;
}

/** Identity and classification of a confirmed local file. `streamable` means it passed image/media checks. */
export interface PreviewLocalInfo extends PreviewFileIdentity {
  kind: PreviewKind;
  mimeType: string;
  streamable: boolean;
}

export const PREVIEW_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

export const PREVIEW_MEDIA_TYPES: Readonly<Record<string, { mimeType: string; kind: 'audio' | 'video' }>> = {
  mp3: { mimeType: 'audio/mpeg', kind: 'audio' },
  wav: { mimeType: 'audio/wav', kind: 'audio' },
  m4a: { mimeType: 'audio/mp4', kind: 'audio' },
  aac: { mimeType: 'audio/aac', kind: 'audio' },
  ogg: { mimeType: 'audio/ogg', kind: 'audio' },
  opus: { mimeType: 'audio/ogg', kind: 'audio' },
  flac: { mimeType: 'audio/flac', kind: 'audio' },
  mp4: { mimeType: 'video/mp4', kind: 'video' },
  m4v: { mimeType: 'video/mp4', kind: 'video' },
  webm: { mimeType: 'video/webm', kind: 'video' },
  mov: { mimeType: 'video/quicktime', kind: 'video' },
};

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

/** MIME types the local `pidesk-preview:` stream protocol may serve, keyed by extension. */
export const PREVIEW_STREAM_MIME: Readonly<Record<string, string>> = {
  ...IMAGE_MIME_BY_EXT,
  ...Object.fromEntries(Object.entries(PREVIEW_MEDIA_TYPES).map(([ext, value]) => [ext, value.mimeType])),
};

const UNSUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set([
  'doc',
  'xls',
  'ppt',
  'pptx',
  'docm',
  'xlsb',
  'pptm',
  'potx',
  'odt',
  'ods',
  'odp',
]);

/** Lower-case extension without the dot. */
export function previewExtension(path: string): string {
  const base = path.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export function previewKindOf(path: string): PreviewKind {
  const ext = previewExtension(path);
  if (PREVIEW_IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (PREVIEW_MEDIA_TYPES[ext]) return 'media';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'docx') return 'docx';
  if (ext === 'xlsx' || ext === 'xlsm') return 'xlsx';
  if (UNSUPPORTED_EXTENSIONS.has(ext)) return 'unsupported';
  return 'text';
}

function startsWith(bytes: Uint8Array, offset: number, expected: readonly number[] | Uint8Array): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i++) if (bytes[offset + i] !== expected[i]) return false;
  return true;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.length) return '';
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

/** The raster image MIME type recognized from its magic bytes; SVG and anything else is null. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (startsWith(bytes, 0, PNG_MAGIC)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const gif = ascii(bytes, 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u32le = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const i32le = (b: Uint8Array, i: number) => u32le(b, i) | 0;

function positive(width: number, height: number): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width: Math.trunc(width), height: Math.trunc(height) };
}

const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2;
  while (at + 1 < b.length) {
    if (b[at] !== 0xff) return null;
    while (at < b.length && b[at] === 0xff) at++;
    if (at >= b.length) return null;
    const marker = b[at++];
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (at + 2 > b.length) return null;
    const length = u16be(b, at);
    if (length < 2) return null;
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (at + 7 > b.length) return null;
      const height = u16be(b, at + 3);
      const width = u16be(b, at + 5);
      return positive(width, height);
    }
    at += length;
  }
  return null;
}

function pngDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 24 || !startsWith(b, 0, PNG_MAGIC)) return null;
  if (ascii(b, 12, 4) !== 'IHDR') return null;
  return positive(u32be(b, 16), u32be(b, 20));
}

function gifDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 10) return null;
  const signature = ascii(b, 0, 6);
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return null;
  return positive(u16le(b, 6), u16le(b, 8));
}

function bmpDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 26 || b[0] !== 0x42 || b[1] !== 0x4d) return null;
  const dibSize = u32le(b, 14);
  if (dibSize === 12) return positive(u16le(b, 18), u16le(b, 20));
  if (dibSize < 40) return null;
  return positive(i32le(b, 18), Math.abs(i32le(b, 22)));
}

function webpDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 16 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null;
  let at = 12;
  while (at + 8 <= b.length) {
    const fourcc = ascii(b, at, 4);
    const size = u32le(b, at + 4);
    const data = at + 8;
    if (fourcc === 'VP8 ' && data + 10 <= b.length) {
      if (b[data + 3] !== 0x9d || b[data + 4] !== 0x01 || b[data + 5] !== 0x2a) return null;
      return positive(u16le(b, data + 6) & 0x3fff, u16le(b, data + 8) & 0x3fff);
    }
    if (fourcc === 'VP8L' && data + 5 <= b.length) {
      if (b[data] !== 0x2f) return null;
      const bits = u32le(b, data + 1);
      return positive((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (fourcc === 'VP8X' && data + 10 <= b.length) {
      const width = 1 + (b[data + 4] | (b[data + 5] << 8) | (b[data + 6] << 16));
      const height = 1 + (b[data + 7] | (b[data + 8] << 8) | (b[data + 9] << 16));
      return positive(width, height);
    }
    const next = data + size + (size & 1);
    if (next <= at || next > b.length) return null;
    at = next;
  }
  return null;
}

/** Width and height from the image header alone; null when truncated, invalid or unsupported. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const mime = sniffImageMime(bytes);
  switch (mime) {
    case 'image/png':
      return pngDimensions(bytes);
    case 'image/jpeg':
      return jpegDimensions(bytes);
    case 'image/gif':
      return gifDimensions(bytes);
    case 'image/webp':
      return webpDimensions(bytes);
    case 'image/bmp':
      return bmpDimensions(bytes);
    default:
      return null;
  }
}

/**
 * Light magic check so a renamed text file is not streamed as media. Uses the extension to pick
 * the container signature; an empty header never matches.
 */
export function looksLikeMedia(header: Uint8Array, ext: string): boolean {
  if (!header.length) return false;
  const a = (offset: number, length: number) => ascii(header, offset, length);
  if (ext === 'wav') return a(0, 4) === 'RIFF' && a(8, 4) === 'WAVE';
  if (ext === 'ogg' || ext === 'opus') return a(0, 4) === 'OggS';
  if (ext === 'flac') return a(0, 4) === 'fLaC';
  if (ext === 'mp4' || ext === 'm4a' || ext === 'm4v' || ext === 'mov') return a(4, 4) === 'ftyp';
  if (ext === 'webm')
    return header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
  if (ext === 'mp3') {
    if (a(0, 3) === 'ID3') return true;
    return header.length >= 2 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0;
  }
  if (ext === 'aac') {
    return header.length >= 2 && header[0] === 0xff && (header[1] & 0xf6) === 0xf0;
  }
  return false;
}

export function previewStreamUrl(token: string): string {
  return `${PREVIEW_SCHEME}://stream/${encodeURIComponent(token)}`;
}

export type XlsxCell =
  | { t: 's'; v: string }
  | { t: 'n'; v: number }
  | { t: 'b'; v: boolean }
  | { t: 'd'; v: string }
  | null;

export interface XlsxSheetMeta {
  name: string;
  rows: number;
  cols: number;
  rowsTruncated: boolean;
  colsTruncated: boolean;
  /** Workbook-level flag: the workbook has more than PREVIEW_XLSX_MAX_SHEETS sheets. */
  sheetsTruncated: boolean;
}

export interface XlsxChunk {
  sheet: number;
  startRow: number;
  nextRow: number;
  rows: XlsxCell[][];
  done: boolean;
}

export type PreviewOpenResult =
  | { kind: 'text'; revision: string; text: string | null; problem?: PreviewProblem }
  | {
      kind: 'image';
      revision: string;
      mimeType: string | null;
      inlineSrc: string | null;
      problem?: PreviewProblem;
    }
  | {
      kind: 'media';
      revision: string;
      mediaKind: 'audio' | 'video';
      mimeType: string;
      inlineSrc: string | null;
      problem?: PreviewProblem;
    }
  | { kind: 'pdf'; revision: string; docId: string; pageCount: number; truncated: boolean; problem?: PreviewProblem }
  | {
      kind: 'docx';
      revision: string;
      html: string;
      truncated: boolean;
      imagesSkipped: boolean;
      problem?: PreviewProblem;
    }
  | {
      kind: 'xlsx';
      revision: string;
      docId: string;
      sheets: XlsxSheetMeta[];
      sheetsTruncated: boolean;
      chunk: XlsxChunk;
      truncated: boolean;
      cellsTruncated: boolean;
      problem?: PreviewProblem;
    };

/** A preview request whose `ifRevision` still matches the file's opaque revision. */
export type PreviewUnchanged = { kind: 'unchanged'; revision: string };

export type PdfPageResult =
  | { ok: true; page: number; width: number; height: number; image: string }
  | { ok: false; problem: PreviewProblem };

export type PreviewOpenOptions = { maxInlineBytes?: number; sessionId?: string; ifRevision?: string };
export type PreviewLocalFileOptions = { ifRevision?: string };

/** Keep only the fixed limit and unit for renderer-facing problems. */
export function stripPreviewProblem(problem: PreviewProblem | undefined): PreviewProblem | undefined {
  if (!problem) return undefined;
  if ('limit' in problem) {
    const { kind } = problem;
    return { kind, limit: { limit: problem.limit.limit, unit: problem.limit.unit } };
  }
  return problem;
}

export function isEmptyXlsxCell(cell: XlsxCell | undefined): boolean {
  return cell === null || cell === undefined || (cell.t === 's' && cell.v.length === 0);
}
