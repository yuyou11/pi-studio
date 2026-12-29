// PreviewService (agent host side): resolves files, enforces caps, keeps document handles
// and cached PDF pages, and dispatches heavy parsing to the bounded worker.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import {
  PREVIEW_DOC_MAX_HANDLES,
  PREVIEW_DOC_TTL_MS,
  PREVIEW_DOCX_MAX_BYTES,
  PREVIEW_DOCX_MAX_HTML_BYTES,
  PREVIEW_IMAGE_EXTENSIONS,
  PREVIEW_IMAGE_HEADER_MAX_BYTES,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_IMAGE_MAX_PIXELS,
  PREVIEW_INLINE_MAX_BYTES,
  PREVIEW_MEDIA_MAX_BYTES,
  PREVIEW_MEDIA_TYPES,
  PREVIEW_PDF_MAX_BYTES,
  PREVIEW_RESPONSE_MAX_BYTES,
  PREVIEW_TEXT_MAX_BYTES,
  PREVIEW_XLSX_CHUNK_MAX_BYTES,
  PREVIEW_XLSX_MAX_BYTES,
  imageDimensions,
  looksLikeMedia,
  previewExtension,
  previewKindOf,
  sniffImageMime,
  stripPreviewProblem,
  type PdfPageResult,
  type PreviewFileIdentity,
  type PreviewKind,
  type PreviewLimit,
  type PreviewLocalInfo,
  type PreviewOpenOptions,
  type PreviewOpenResult,
  type PreviewProblem,
  type PreviewStreamInfo,
  type PreviewUnchanged,
  type XlsxChunk,
  type XlsxSheetMeta,
} from '@shared/preview';
import { openSessionFile, readOpenedFile } from '../files';
import { PREVIEW_PDF_PAGE_CACHE_MAX_BYTES } from './constants';
import type { DocxParseResult } from './docx';
import { PREVIEW_OPEN_FLAGS } from './identity';
import type { XlsxOpenResult, XlsxSheetResult } from './xlsx';
import { createPreviewWorker, type PreviewWorker } from './worker-client';

export interface PreviewServiceOptions {
  worker?: PreviewWorker;
  now?: () => number;
  docMaxHandles?: number;
  docTtlMs?: number;
  pageCacheMaxBytes?: number;
}

interface BaseDoc {
  docId: string;
  sessionId?: string;
  createdAt: number;
  lastUsed: number;
  path: string;
  identity: PreviewFileIdentity;
  revision: string;
}

interface PdfDoc extends BaseDoc {
  kind: 'pdf';
  pageCount: number;
  truncated: boolean;
}

interface XlsxDoc extends BaseDoc {
  kind: 'xlsx';
  sheets: XlsxSheetMeta[];
  sheetsTruncated: boolean;
  chunkMaxBytes: number;
  truncated: boolean;
  cellsTruncated: boolean;
}

type DocHandle = PdfDoc | XlsxDoc;

interface CachedPage {
  docId: string;
  result: Extract<PdfPageResult, { ok: true }>;
  bytes: number;
}

const EMPTY_CHUNK: XlsxChunk = { sheet: 0, startRow: 0, nextRow: 0, rows: [], done: true };

function revisionOf(stat: fs.Stats): string {
  const big = stat as fs.Stats & { mtimeNs?: bigint };
  const mtime = big.mtimeNs !== undefined ? String(big.mtimeNs) : String(Math.round(stat.mtimeMs * 1_000_000));
  return createHash('sha256').update(`${stat.dev}:${stat.ino}:${stat.size}:${mtime}`).digest('hex').slice(0, 32);
}

function tooLarge(limit: number, actual?: number, unit: PreviewLimit['unit'] = 'bytes'): PreviewProblem {
  return { kind: 'tooLarge', limit: { limit, unit, ...(actual === undefined ? {} : { actual }) } };
}

function tooManyPixels(limit: number, actual?: number): PreviewProblem {
  return { kind: 'tooManyPixels', limit: { limit, unit: 'pixels', ...(actual === undefined ? {} : { actual }) } };
}

function outputTooLarge(limit: number, unit: PreviewLimit['unit'] = 'bytes'): PreviewProblem {
  return { kind: 'outputTooLarge', limit: { limit, unit } };
}

function clean<T extends object>(result: T): T {
  const withProblem = result as T & { problem?: PreviewProblem };
  if (!('problem' in withProblem)) return result;
  if (!withProblem.problem) {
    const copy = { ...withProblem };
    delete copy.problem;
    return copy;
  }
  return { ...withProblem, problem: stripPreviewProblem(withProblem.problem) };
}

function effectiveInlineLimit(options?: PreviewOpenOptions): number | undefined {
  const raw = options?.maxInlineBytes;
  if (raw === undefined || raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), PREVIEW_INLINE_MAX_BYTES);
}

function problemResultFor(
  kind: PreviewKind,
  displayPath: string,
  revision: string,
  problem: PreviewProblem,
): PreviewOpenResult {
  switch (kind) {
    case 'image':
      return clean({
        kind: 'image' as const,
        revision,
        mimeType: null,
        inlineSrc: null,
        problem,
      });
    case 'media': {
      const media = PREVIEW_MEDIA_TYPES[previewExtension(displayPath)] ?? {
        mimeType: 'application/octet-stream',
        kind: 'audio' as const,
      };
      return clean({
        kind: 'media' as const,
        revision,
        mediaKind: media.kind,
        mimeType: media.mimeType,
        inlineSrc: null,
        problem,
      });
    }
    case 'pdf':
      return clean({
        kind: 'pdf' as const,
        revision,
        docId: '',
        pageCount: 0,
        truncated: false,
        problem,
      });
    case 'docx':
      return clean({
        kind: 'docx' as const,
        revision,
        html: '',
        truncated: false,
        imagesSkipped: false,
        problem,
      });
    case 'xlsx':
      return clean({
        kind: 'xlsx' as const,
        revision,
        docId: '',
        sheets: [],
        sheetsTruncated: false,
        chunk: EMPTY_CHUNK,
        truncated: false,
        cellsTruncated: false,
        problem,
      });
    default:
      return clean({ kind: 'text' as const, revision, text: null, problem });
  }
}

function defaultMime(kind: PreviewKind, ext: string): string {
  switch (kind) {
    case 'image':
      return ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
    case 'media':
      return PREVIEW_MEDIA_TYPES[ext]?.mimeType ?? 'application/octet-stream';
    case 'pdf':
      return 'application/pdf';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'text':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

export class PreviewService {
  private readonly worker: PreviewWorker;
  private readonly now: () => number;
  private readonly docMaxHandles: number;
  private readonly docTtlMs: number;
  private readonly pageCacheMaxBytes: number;
  private readonly docs = new Map<string, DocHandle>();
  private readonly pageCache = new Map<string, CachedPage>();
  private pageCacheBytes = 0;
  private disposed = false;
  private readonly lifecycle = new AbortController();

  constructor(options: PreviewServiceOptions = {}) {
    this.worker = options.worker ?? createPreviewWorker();
    this.now = options.now ?? (() => Date.now());
    this.docMaxHandles = options.docMaxHandles ?? PREVIEW_DOC_MAX_HANDLES;
    this.docTtlMs = options.docTtlMs ?? PREVIEW_DOC_TTL_MS;
    this.pageCacheMaxBytes = options.pageCacheMaxBytes ?? PREVIEW_PDF_PAGE_CACHE_MAX_BYTES;
  }

  async openSessionFile(
    root: string,
    rel: string,
    allowedFiles: readonly string[] = [],
    options: PreviewOpenOptions = {},
  ): Promise<PreviewOpenResult | PreviewUnchanged> {
    let opened;
    try {
      opened = openSessionFile(root, rel, allowedFiles);
    } catch {
      // Keep raw fs/containment messages (and absolute paths) out of remote renderer errors.
      return problemResultFor(previewKindOf(rel), rel, '', { kind: 'corrupt' });
    }
    try {
      if (opened.fd === null) return problemResultFor(previewKindOf(rel), rel, '', { kind: 'corrupt' });
      return await this.openOpened(opened.fd, opened.stat, opened.realFile, rel, options);
    } finally {
      if (opened.fd !== null) {
        try {
          fs.closeSync(opened.fd);
        } catch {
          /* already closed */
        }
      }
    }
  }

  async openLocalFile(
    filePath: string,
    options: PreviewOpenOptions = {},
  ): Promise<PreviewOpenResult | PreviewUnchanged | null> {
    if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) return null;
    let real: string;
    let fd: number;
    try {
      real = fs.realpathSync(filePath);
      fd = fs.openSync(real, PREVIEW_OPEN_FLAGS);
    } catch {
      return null;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (fs.realpathSync(filePath) !== real) return null;
      return await this.openOpened(fd, stat, real, real, options);
    } catch {
      return null;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }

  /** Generic problem result for a path that failed before it could be opened (no path leak). */
  problemForPath(rel: string, problem: PreviewProblem = { kind: 'corrupt' }): PreviewOpenResult {
    return problemResultFor(previewKindOf(rel), rel, '', problem);
  }

  /** Validate and identify a confirmed local file for main's LRU and stream authorisation. */
  localFileInfo(filePath: string): PreviewLocalInfo | null {
    if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) return null;
    let real: string;
    let fd: number;
    try {
      real = fs.realpathSync(filePath);
      fd = fs.openSync(real, PREVIEW_OPEN_FLAGS);
    } catch {
      return null;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return null;
      if (fs.realpathSync(filePath) !== real) return null;
      const kind = previewKindOf(real);
      const ext = previewExtension(real);
      const stream = this.probeStreamable(fd, stat, real, real);
      return {
        realPath: real,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        kind,
        mimeType: stream?.mimeType ?? defaultMime(kind, ext),
        streamable: stream !== null,
      };
    } catch {
      return null;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }

  /** Validate a session image/media file and capture the identity main will re-check. */
  sessionStreamInfo(root: string, rel: string, allowedFiles: readonly string[] = []): PreviewStreamInfo {
    let opened;
    try {
      opened = openSessionFile(root, rel, allowedFiles);
    } catch {
      throw new Error('Not a streamable preview file');
    }
    if (opened.fd === null) throw new Error('Not a streamable preview file');
    try {
      const info = this.probeStreamable(opened.fd, opened.stat, opened.realFile, opened.realFile);
      if (!info) throw new Error('Not a streamable preview file');
      return info;
    } finally {
      try {
        fs.closeSync(opened.fd);
      } catch {
        /* already closed */
      }
    }
  }

  private probeStreamable(fd: number, stat: fs.Stats, realPath: string, displayPath: string): PreviewStreamInfo | null {
    if (!stat.isFile()) return null;
    const ext = previewExtension(displayPath);
    if (PREVIEW_IMAGE_EXTENSIONS.has(ext)) {
      if (stat.size > PREVIEW_IMAGE_MAX_BYTES) return null;
      const prefix = this.readPrefix(fd, stat.size, PREVIEW_IMAGE_HEADER_MAX_BYTES);
      const mimeType = sniffImageMime(prefix);
      if (!mimeType) return null;
      const dimensions = imageDimensions(prefix);
      if (!dimensions || dimensions.width * dimensions.height > PREVIEW_IMAGE_MAX_PIXELS) return null;
      return { realPath, dev: stat.dev, ino: stat.ino, size: stat.size, kind: 'image', mimeType };
    }
    const media = PREVIEW_MEDIA_TYPES[ext];
    if (media) {
      if (stat.size > PREVIEW_MEDIA_MAX_BYTES) return null;
      const prefix = this.readPrefix(fd, stat.size, 64);
      if (!looksLikeMedia(prefix, ext)) return null;
      return { realPath, dev: stat.dev, ino: stat.ino, size: stat.size, kind: 'media', mimeType: media.mimeType };
    }
    return null;
  }

  private readPrefix(fd: number, size: number, maxLength: number): Buffer {
    const length = Math.max(0, Math.min(size, maxLength));
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const count = fs.readSync(fd, buffer, read, length - read, read);
      if (!count) break;
      read += count;
    }
    return buffer.subarray(0, read);
  }

  private async openOpened(
    fd: number,
    stat: fs.Stats,
    realPath: string,
    displayPath: string,
    options: PreviewOpenOptions,
  ): Promise<PreviewOpenResult | PreviewUnchanged> {
    const revision = revisionOf(stat);
    const kind = previewKindOf(displayPath);
    const sessionId = options.sessionId;
    const problemResult = (problem: PreviewProblem): PreviewOpenResult =>
      problemResultFor(kind, displayPath, revision, problem);

    if (!stat.isFile()) return problemResult({ kind: 'corrupt' });
    // A matching revision skips all parsing and document-handle creation.
    if (options.ifRevision !== undefined && options.ifRevision === revision) return { kind: 'unchanged', revision };
    if (kind === 'unsupported') return problemResult({ kind: 'unsupported', ext: previewExtension(displayPath) });

    const identity: PreviewFileIdentity = { realPath, dev: stat.dev, ino: stat.ino, size: stat.size };
    const inlineCap = effectiveInlineLimit(options);
    switch (kind) {
      case 'text':
        return this.openText(fd, stat, revision, inlineCap, problemResult);
      case 'image':
        return this.openImage(fd, stat, revision, displayPath, inlineCap, problemResult);
      case 'media':
        return this.openMedia(fd, stat, revision, displayPath, inlineCap, problemResult);
      case 'pdf':
        return this.openPdf(stat, revision, identity, sessionId, problemResult);
      case 'docx':
        return this.openDocx(stat, revision, identity, inlineCap, problemResult);
      case 'xlsx':
        return this.openXlsx(stat, revision, identity, sessionId, inlineCap, problemResult);
      default:
        return problemResult({ kind: 'unsupported', ext: previewExtension(displayPath) });
    }
  }

  private openText(
    fd: number,
    stat: fs.Stats,
    revision: string,
    inlineCap: number | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): PreviewOpenResult {
    if (stat.size > PREVIEW_TEXT_MAX_BYTES) return problemResult(tooLarge(PREVIEW_TEXT_MAX_BYTES, stat.size));
    const content = readOpenedFile(fd, stat, PREVIEW_TEXT_MAX_BYTES);
    if (!content || content.includes(0)) return problemResult({ kind: 'corrupt' });
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
    } catch {
      return problemResult({ kind: 'corrupt' });
    }
    const jsonBytes = Buffer.byteLength(JSON.stringify(text), 'utf8');
    if (jsonBytes > PREVIEW_RESPONSE_MAX_BYTES) return problemResult(outputTooLarge(PREVIEW_RESPONSE_MAX_BYTES));
    if (inlineCap !== undefined && jsonBytes > inlineCap) return problemResult(outputTooLarge(inlineCap));
    return clean({ kind: 'text' as const, revision, text });
  }

  private openImage(
    fd: number,
    stat: fs.Stats,
    revision: string,
    displayPath: string,
    inlineCap: number | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): PreviewOpenResult {
    if (stat.size > PREVIEW_IMAGE_MAX_BYTES) return problemResult(tooLarge(PREVIEW_IMAGE_MAX_BYTES, stat.size));
    const prefix = this.readPrefix(fd, stat.size, PREVIEW_IMAGE_HEADER_MAX_BYTES);
    const mimeType = sniffImageMime(prefix);
    if (!mimeType) return problemResult({ kind: 'unsupported', ext: previewExtension(displayPath) });
    const dimensions = imageDimensions(prefix);
    if (!dimensions) return problemResult({ kind: 'corrupt' });
    const pixels = dimensions.width * dimensions.height;
    if (pixels > PREVIEW_IMAGE_MAX_PIXELS) return problemResult(tooManyPixels(PREVIEW_IMAGE_MAX_PIXELS, pixels));

    if (inlineCap !== undefined) {
      if (stat.size > inlineCap) return problemResult(tooLarge(inlineCap, stat.size));
      const content = readOpenedFile(fd, stat, inlineCap);
      if (!content) return problemResult({ kind: 'corrupt' });
      return clean({
        kind: 'image' as const,
        revision,
        mimeType,
        inlineSrc: `data:${mimeType};base64,${content.toString('base64')}`,
      });
    }
    // Local mode: inline only what comfortably fits under the 24 MiB response cap;
    // larger images are served through the `pidesk-preview:` stream protocol.
    if (stat.size <= PREVIEW_INLINE_MAX_BYTES) {
      const content = readOpenedFile(fd, stat, PREVIEW_INLINE_MAX_BYTES);
      if (!content) return problemResult({ kind: 'corrupt' });
      return clean({
        kind: 'image' as const,
        revision,
        mimeType,
        inlineSrc: `data:${mimeType};base64,${content.toString('base64')}`,
      });
    }
    return clean({
      kind: 'image' as const,
      revision,
      mimeType,
      inlineSrc: null,
    });
  }

  private openMedia(
    fd: number,
    stat: fs.Stats,
    revision: string,
    displayPath: string,
    inlineCap: number | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): PreviewOpenResult {
    const ext = previewExtension(displayPath);
    const type = PREVIEW_MEDIA_TYPES[ext];
    if (!type) return problemResult({ kind: 'unsupported', ext });
    if (stat.size > PREVIEW_MEDIA_MAX_BYTES) return problemResult(tooLarge(PREVIEW_MEDIA_MAX_BYTES, stat.size));
    const prefix = this.readPrefix(fd, stat.size, 64);
    if (!looksLikeMedia(prefix, ext)) return problemResult({ kind: 'unsupported', ext });
    if (inlineCap !== undefined) {
      if (stat.size > inlineCap) return problemResult(tooLarge(inlineCap, stat.size));
      const content = readOpenedFile(fd, stat, inlineCap);
      if (!content) return problemResult({ kind: 'corrupt' });
      return clean({
        kind: 'media' as const,
        revision,
        mediaKind: type.kind,
        mimeType: type.mimeType,
        inlineSrc: `data:${type.mimeType};base64,${content.toString('base64')}`,
      });
    }
    return clean({
      kind: 'media' as const,
      revision,
      mediaKind: type.kind,
      mimeType: type.mimeType,
      inlineSrc: null,
    });
  }

  private async openPdf(
    stat: fs.Stats,
    revision: string,
    identity: PreviewFileIdentity,
    sessionId: string | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): Promise<PreviewOpenResult> {
    if (stat.size > PREVIEW_PDF_MAX_BYTES) return problemResult(tooLarge(PREVIEW_PDF_MAX_BYTES, stat.size));
    const docId = randomBytes(16).toString('hex');
    let opened: { pageCount: number; truncated: boolean };
    try {
      opened = await this.worker.request<{ pageCount: number; truncated: boolean }>('pdfOpen', [docId, identity], {
        signal: this.lifecycle.signal,
      });
    } catch (err) {
      return problemResult(this.mapWorkerOpenError(err, 'pdf'));
    }
    const now = this.now();
    this.addDoc({
      docId,
      kind: 'pdf',
      sessionId,
      createdAt: now,
      lastUsed: now,
      path: identity.realPath,
      identity,
      revision,
      pageCount: opened.pageCount,
      truncated: opened.truncated,
    });
    return clean({
      kind: 'pdf' as const,
      revision,
      docId,
      pageCount: opened.pageCount,
      truncated: opened.truncated,
    });
  }

  private async openDocx(
    stat: fs.Stats,
    revision: string,
    identity: PreviewFileIdentity,
    inlineCap: number | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): Promise<PreviewOpenResult> {
    if (stat.size > PREVIEW_DOCX_MAX_BYTES) return problemResult(tooLarge(PREVIEW_DOCX_MAX_BYTES, stat.size));
    const maxHtmlBytes =
      inlineCap === undefined ? PREVIEW_DOCX_MAX_HTML_BYTES : Math.min(PREVIEW_DOCX_MAX_HTML_BYTES, inlineCap);
    let parsed: DocxParseResult;
    try {
      parsed = await this.worker.request<DocxParseResult>('docxOpen', [identity, maxHtmlBytes], {
        signal: this.lifecycle.signal,
      });
    } catch (err) {
      return problemResult(this.mapWorkerOpenError(err, 'docx'));
    }
    if (!parsed.ok) return problemResult(parsed.problem);
    return clean({
      kind: 'docx' as const,
      revision,
      html: parsed.html,
      truncated: parsed.truncated,
      imagesSkipped: parsed.imagesSkipped,
    });
  }

  private async openXlsx(
    stat: fs.Stats,
    revision: string,
    identity: PreviewFileIdentity,
    sessionId: string | undefined,
    inlineCap: number | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): Promise<PreviewOpenResult> {
    if (stat.size > PREVIEW_XLSX_MAX_BYTES) return problemResult(tooLarge(PREVIEW_XLSX_MAX_BYTES, stat.size));
    const chunkMaxBytes =
      inlineCap === undefined ? PREVIEW_XLSX_CHUNK_MAX_BYTES : Math.min(PREVIEW_XLSX_CHUNK_MAX_BYTES, inlineCap);
    const docId = randomBytes(16).toString('hex');
    let parsed: XlsxOpenResult;
    try {
      parsed = await this.worker.request<XlsxOpenResult>('xlsxOpen', [docId, identity, chunkMaxBytes], {
        signal: this.lifecycle.signal,
      });
    } catch (err) {
      return problemResult(this.mapWorkerOpenError(err, 'xlsx'));
    }
    if (!parsed.ok) return problemResult(parsed.problem);
    const now = this.now();
    this.addDoc({
      docId,
      kind: 'xlsx',
      sessionId,
      createdAt: now,
      lastUsed: now,
      path: identity.realPath,
      identity,
      revision,
      sheets: parsed.sheets,
      sheetsTruncated: parsed.sheetsTruncated,
      chunkMaxBytes,
      truncated: parsed.truncated,
      cellsTruncated: parsed.cellsTruncated,
    });
    return clean({
      kind: 'xlsx' as const,
      revision,
      docId,
      sheets: parsed.sheets,
      sheetsTruncated: parsed.sheetsTruncated,
      chunk: parsed.chunk,
      truncated: parsed.truncated,
      cellsTruncated: parsed.cellsTruncated,
    });
  }

  private mapWorkerOpenError(err: unknown, kind: 'pdf' | 'docx' | 'xlsx'): PreviewProblem {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'encrypted') return { kind: 'encrypted' };
    if (code === 'tooLarge') {
      const cap =
        kind === 'pdf' ? PREVIEW_PDF_MAX_BYTES : kind === 'docx' ? PREVIEW_DOCX_MAX_BYTES : PREVIEW_XLSX_MAX_BYTES;
      return tooLarge(cap);
    }
    const message = (err as Error | null)?.message ?? '';
    // Worker timeouts / OOM exits are resource failures, not corrupt files; surface as an output
    // limit instead of misleadingly telling the user the document is corrupt.
    if (/preview\/worker-timeout|Preview worker exited|preview\/worker-disposed/.test(message)) {
      const cap =
        kind === 'pdf' ? PREVIEW_PDF_MAX_BYTES : kind === 'docx' ? PREVIEW_DOCX_MAX_BYTES : PREVIEW_XLSX_MAX_BYTES;
      return outputTooLarge(cap);
    }
    return { kind: 'corrupt' };
  }

  private verifyHostHandle(handle: DocHandle): boolean {
    try {
      const stat = fs.statSync(handle.path);
      return (
        stat.isFile() &&
        stat.dev === handle.identity.dev &&
        stat.ino === handle.identity.ino &&
        stat.size === handle.identity.size &&
        revisionOf(stat) === handle.revision
      );
    } catch {
      return false;
    }
  }

  async previewPage(sessionId: string, docId: string, page: number): Promise<PdfPageResult> {
    this.pruneDocs();
    const handle = this.docs.get(docId);
    if (!handle || handle.kind !== 'pdf' || (handle.sessionId !== undefined && handle.sessionId !== sessionId))
      throw new Error('preview/expired');
    if (!Number.isInteger(page) || page < 1 || page > handle.pageCount) throw new Error('preview/invalid-page');
    if (!this.verifyHostHandle(handle)) {
      this.removeDoc(docId);
      throw new Error('preview/expired');
    }
    this.touchDoc(handle);
    const key = `${docId}:${page}`;
    const cached = this.pageCache.get(key);
    if (cached) {
      this.pageCache.delete(key);
      this.pageCache.set(key, cached);
      return cached.result;
    }
    let rendered: { page: number; width: number; height: number; image: string };
    try {
      rendered = await this.worker.request<{ page: number; width: number; height: number; image: string }>(
        'pdfPage',
        [docId, handle.identity, page],
        { signal: this.lifecycle.signal },
      );
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'invalid-page') throw new Error('preview/invalid-page');
      if (code === 'encrypted') return { ok: false, problem: { kind: 'encrypted' } };
      if (code === 'expired') {
        this.removeDoc(docId);
        throw new Error('preview/expired');
      }
      return { ok: false, problem: this.mapWorkerOpenError(err, 'pdf') };
    }
    const result: PdfPageResult = {
      ok: true,
      page: rendered.page,
      width: rendered.width,
      height: rendered.height,
      image: rendered.image,
    };
    this.cachePage(docId, result);
    return result;
  }

  async previewSheet(
    sessionId: string,
    docId: string,
    sheet: number,
    startRow: number,
  ): Promise<{ ok: true; chunk: XlsxChunk } | { ok: false; problem: PreviewProblem }> {
    this.pruneDocs();
    const handle = this.docs.get(docId);
    if (!handle || handle.kind !== 'xlsx' || (handle.sessionId !== undefined && handle.sessionId !== sessionId))
      throw new Error('preview/expired');
    if (!Number.isInteger(sheet) || sheet < 0 || sheet >= handle.sheets.length)
      throw new Error('preview/invalid-sheet');
    if (!Number.isInteger(startRow) || startRow < 0) throw new Error('preview/invalid-row');
    if (!this.verifyHostHandle(handle)) {
      this.removeDoc(docId);
      throw new Error('preview/expired');
    }
    this.touchDoc(handle);
    let result: XlsxSheetResult;
    try {
      result = await this.worker.request<XlsxSheetResult>('xlsxSheet', [docId, sheet, startRow, handle.chunkMaxBytes], {
        signal: this.lifecycle.signal,
      });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'expired') {
        this.removeDoc(docId);
        throw new Error('preview/expired');
      }
      if (code === 'invalid-sheet') throw new Error('preview/invalid-sheet');
      if (code === 'invalid-row') throw new Error('preview/invalid-row');
      return { ok: false, problem: this.mapWorkerOpenError(err, 'xlsx') };
    }
    if (!result.ok) return { ok: false, problem: stripPreviewProblem(result.problem) ?? { kind: 'corrupt' } };
    return { ok: true, chunk: result.chunk };
  }

  previewClose(sessionId: string, docId: string): void {
    const handle = this.docs.get(docId);
    if (!handle) return;
    if (handle.sessionId !== undefined && handle.sessionId !== sessionId) return;
    this.removeDoc(docId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifecycle.abort();
    this.pageCache.clear();
    this.pageCacheBytes = 0;
    this.docs.clear();
    this.worker.dispose();
  }

  private addDoc(handle: DocHandle) {
    this.pruneDocs();
    while (this.docs.size >= this.docMaxHandles) {
      const oldest = this.docs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.removeDoc(oldest);
    }
    this.docs.set(handle.docId, handle);
  }

  private touchDoc(handle: DocHandle) {
    handle.lastUsed = this.now();
    this.docs.delete(handle.docId);
    this.docs.set(handle.docId, handle);
  }

  private pruneDocs() {
    const now = this.now();
    const expired: string[] = [];
    for (const [id, handle] of this.docs) {
      if (now - handle.lastUsed > this.docTtlMs) expired.push(id);
    }
    for (const id of expired) this.removeDoc(id);
    while (this.docs.size > this.docMaxHandles) {
      const oldest = this.docs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.removeDoc(oldest);
    }
  }

  private removeDoc(docId: string) {
    const handle = this.docs.get(docId);
    if (!handle) return;
    this.docs.delete(docId);
    const prefix = `${docId}:`;
    for (const [key, cached] of this.pageCache) {
      if (key.startsWith(prefix)) {
        this.pageCache.delete(key);
        this.pageCacheBytes -= cached.bytes;
      }
    }
    if (this.pageCacheBytes < 0) this.pageCacheBytes = 0;
    if (handle.kind === 'pdf') {
      void this.worker.request('pdfClose', [docId], { signal: this.lifecycle.signal }).catch(() => undefined);
    } else if (handle.kind === 'xlsx') {
      void this.worker.request('xlsxClose', [docId], { signal: this.lifecycle.signal }).catch(() => undefined);
    }
  }

  private cachePage(docId: string, result: Extract<PdfPageResult, { ok: true }>) {
    const key = `${docId}:${result.page}`;
    const existing = this.pageCache.get(key);
    if (existing) {
      this.pageCache.delete(key);
      this.pageCacheBytes -= existing.bytes;
    }
    const bytes = Buffer.byteLength(result.image, 'utf8');
    this.pageCache.set(key, { docId, result, bytes });
    this.pageCacheBytes += bytes;
    while (this.pageCacheBytes > this.pageCacheMaxBytes) {
      const oldestKey = this.pageCache.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.pageCache.get(oldestKey)!;
      this.pageCache.delete(oldestKey);
      this.pageCacheBytes -= oldest.bytes;
    }
  }
}
