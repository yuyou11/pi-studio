// PreviewService (agent host side): resolves files, enforces caps, keeps document handles
// and cached PDF pages, and dispatches heavy parsing to the bounded worker.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import {
  PREVIEW_DOCX_MAX_BYTES,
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
  previewExtension,
  previewKindOf,
  sniffImageMime,
  stripPreviewProblem,
  type PdfPageResult,
  type PreviewOpenOptions,
  type PreviewOpenResult,
  type PreviewProblem,
  type PreviewLimit,
  type XlsxCell,
  type XlsxChunk,
  type XlsxSheetMeta,
} from '@shared/preview';
import { openSessionFile, readOpenedFile } from '../files';
import {
  PREVIEW_DOC_MAX_HANDLES,
  PREVIEW_DOC_TTL_MS,
  PREVIEW_IMAGE_HEADER_MAX_BYTES,
  PREVIEW_PDF_PAGE_CACHE_MAX_BYTES,
  PREVIEW_XLSX_CHUNK_META_HEADROOM_BYTES,
} from './constants';
import type { DocxParseResult } from './docx';
import type { XlsxParseResult } from './xlsx';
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
  rowsBySheet: XlsxCell[][][];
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
  return `${stat.size}:${stat.mtimeMs}:${stat.ino}`;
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
  ): Promise<PreviewOpenResult> {
    const opened = openSessionFile(root, rel, allowedFiles);
    try {
      return await this.openOpened(opened.fd, opened.stat, opened.realFile, rel, options);
    } finally {
      try {
        fs.closeSync(opened.fd);
      } catch {
        /* already closed */
      }
    }
  }

  async openLocalFile(filePath: string, options: PreviewOpenOptions = {}): Promise<PreviewOpenResult | null> {
    if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) return null;
    let real: string;
    let fd: number;
    try {
      real = fs.realpathSync(filePath);
      fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0));
    } catch {
      return null;
    }
    try {
      const stat = fs.fstatSync(fd);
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

  private async openOpened(
    fd: number,
    stat: fs.Stats,
    realPath: string,
    displayPath: string,
    options: PreviewOpenOptions,
  ): Promise<PreviewOpenResult> {
    const revision = revisionOf(stat);
    const kind = previewKindOf(displayPath);
    const sessionId = options.sessionId;
    const problemResult = (problem: PreviewProblem): PreviewOpenResult => {
      switch (kind) {
        case 'image':
          return clean({
            kind: 'image' as const,
            revision,
            sizeBytes: stat.size,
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
            sizeBytes: stat.size,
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
            chunk: EMPTY_CHUNK,
            truncated: false,
            cellsTruncated: false,
            problem,
          });
        default:
          return clean({ kind: 'text' as const, revision, text: null, problem });
      }
    };

    if (!stat.isFile()) return problemResult({ kind: 'corrupt' });
    if (kind === 'unsupported') return problemResult({ kind: 'unsupported', ext: previewExtension(displayPath) });

    switch (kind) {
      case 'text':
        return this.openText(fd, stat, revision, problemResult);
      case 'image':
        return this.openImage(fd, stat, revision, displayPath, options, problemResult);
      case 'media':
        return this.openMedia(fd, stat, revision, displayPath, options, problemResult);
      case 'pdf':
        return this.openPdf(stat, revision, realPath, sessionId, problemResult);
      case 'docx':
        return this.openDocx(stat, revision, realPath, problemResult);
      case 'xlsx':
        return this.openXlsx(stat, revision, realPath, sessionId, problemResult);
      default:
        return problemResult({ kind: 'unsupported', ext: previewExtension(displayPath) });
    }
  }

  private openText(
    fd: number,
    stat: fs.Stats,
    revision: string,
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
    if (Buffer.byteLength(JSON.stringify(text), 'utf8') > PREVIEW_RESPONSE_MAX_BYTES)
      return problemResult(outputTooLarge(PREVIEW_RESPONSE_MAX_BYTES));
    return clean({ kind: 'text' as const, revision, text });
  }

  private openImage(
    fd: number,
    stat: fs.Stats,
    revision: string,
    displayPath: string,
    options: PreviewOpenOptions,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): PreviewOpenResult {
    if (stat.size > PREVIEW_IMAGE_MAX_BYTES) return problemResult(tooLarge(PREVIEW_IMAGE_MAX_BYTES, stat.size));
    const headerLength = Math.min(stat.size, PREVIEW_IMAGE_HEADER_MAX_BYTES);
    const header = Buffer.alloc(headerLength);
    let read = 0;
    while (read < headerLength) {
      const count = fs.readSync(fd, header, read, headerLength - read, read);
      if (!count) break;
      read += count;
    }
    const prefix = header.subarray(0, read);
    const mimeType = sniffImageMime(prefix);
    if (!mimeType) return problemResult({ kind: 'unsupported', ext: previewExtension(displayPath) });
    const dimensions = imageDimensions(prefix);
    if (!dimensions) return problemResult({ kind: 'corrupt' });
    const pixels = dimensions.width * dimensions.height;
    if (pixels > PREVIEW_IMAGE_MAX_PIXELS) return problemResult(tooManyPixels(PREVIEW_IMAGE_MAX_PIXELS, pixels));

    const inlineCap = effectiveInlineLimit(options);
    if (inlineCap !== undefined) {
      if (stat.size > inlineCap) return problemResult(tooLarge(inlineCap, stat.size));
      const content = readOpenedFile(fd, stat, inlineCap);
      if (!content) return problemResult({ kind: 'corrupt' });
      return clean({
        kind: 'image' as const,
        revision,
        sizeBytes: stat.size,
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
        sizeBytes: stat.size,
        mimeType,
        inlineSrc: `data:${mimeType};base64,${content.toString('base64')}`,
      });
    }
    return clean({
      kind: 'image' as const,
      revision,
      sizeBytes: stat.size,
      mimeType,
      inlineSrc: null,
    });
  }

  private openMedia(
    fd: number,
    stat: fs.Stats,
    revision: string,
    displayPath: string,
    options: PreviewOpenOptions,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): PreviewOpenResult {
    const ext = previewExtension(displayPath);
    const type = PREVIEW_MEDIA_TYPES[ext];
    if (!type) return problemResult({ kind: 'unsupported', ext });
    if (stat.size > PREVIEW_MEDIA_MAX_BYTES) return problemResult(tooLarge(PREVIEW_MEDIA_MAX_BYTES, stat.size));
    const inlineCap = effectiveInlineLimit(options);
    if (inlineCap !== undefined) {
      if (stat.size > inlineCap) return problemResult(tooLarge(inlineCap, stat.size));
      const content = readOpenedFile(fd, stat, inlineCap);
      if (!content) return problemResult({ kind: 'corrupt' });
      return clean({
        kind: 'media' as const,
        revision,
        sizeBytes: stat.size,
        mediaKind: type.kind,
        mimeType: type.mimeType,
        inlineSrc: `data:${type.mimeType};base64,${content.toString('base64')}`,
      });
    }
    return clean({
      kind: 'media' as const,
      revision,
      sizeBytes: stat.size,
      mediaKind: type.kind,
      mimeType: type.mimeType,
      inlineSrc: null,
    });
  }

  private async openPdf(
    stat: fs.Stats,
    revision: string,
    realPath: string,
    sessionId: string | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): Promise<PreviewOpenResult> {
    if (stat.size > PREVIEW_PDF_MAX_BYTES) return problemResult(tooLarge(PREVIEW_PDF_MAX_BYTES, stat.size));
    const docId = randomBytes(16).toString('hex');
    let opened: { pageCount: number; truncated: boolean };
    try {
      opened = await this.worker.request<{ pageCount: number; truncated: boolean }>('pdfOpen', [docId, realPath], {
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
      path: realPath,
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
    realPath: string,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): Promise<PreviewOpenResult> {
    if (stat.size > PREVIEW_DOCX_MAX_BYTES) return problemResult(tooLarge(PREVIEW_DOCX_MAX_BYTES, stat.size));
    let parsed: DocxParseResult;
    try {
      parsed = await this.worker.request<DocxParseResult>('docxOpen', [realPath], {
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
    realPath: string,
    sessionId: string | undefined,
    problemResult: (problem: PreviewProblem) => PreviewOpenResult,
  ): Promise<PreviewOpenResult> {
    if (stat.size > PREVIEW_XLSX_MAX_BYTES) return problemResult(tooLarge(PREVIEW_XLSX_MAX_BYTES, stat.size));
    let parsed: XlsxParseResult;
    try {
      parsed = await this.worker.request<XlsxParseResult>('xlsxOpen', [realPath], {
        signal: this.lifecycle.signal,
      });
    } catch (err) {
      return problemResult(this.mapWorkerOpenError(err, 'xlsx'));
    }
    if (!parsed.ok) return problemResult(parsed.problem);
    const docId = randomBytes(16).toString('hex');
    const now = this.now();
    this.addDoc({
      docId,
      kind: 'xlsx',
      sessionId,
      createdAt: now,
      lastUsed: now,
      path: realPath,
      revision,
      sheets: parsed.sheets,
      rowsBySheet: parsed.rowsBySheet,
      truncated: parsed.truncated,
      cellsTruncated: parsed.cellsTruncated,
    });
    const chunk = this.buildChunk(parsed.rowsBySheet, 0, 0);
    return clean({
      kind: 'xlsx' as const,
      revision,
      docId,
      sheets: parsed.sheets,
      chunk,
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
    return { kind: 'corrupt' };
  }

  async previewPage(sessionId: string, docId: string, page: number): Promise<PdfPageResult> {
    this.pruneDocs();
    const handle = this.docs.get(docId);
    if (!handle || handle.kind !== 'pdf' || (handle.sessionId !== undefined && handle.sessionId !== sessionId))
      throw new Error('preview/expired');
    if (!Number.isInteger(page) || page < 1 || page > handle.pageCount) throw new Error('preview/invalid-page');
    try {
      const stat = fs.statSync(handle.path);
      if (!stat.isFile() || revisionOf(stat) !== handle.revision) {
        this.removeDoc(docId);
        throw new Error('preview/expired');
      }
    } catch (err) {
      if ((err as Error).message === 'preview/expired') throw err;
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
        [docId, handle.path, page],
        { signal: this.lifecycle.signal },
      );
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'invalid-page') throw new Error('preview/invalid-page');
      if (code === 'encrypted') return { ok: false, problem: { kind: 'encrypted' } };
      if ((err as Error).message === 'preview/expired') throw err;
      return { ok: false, problem: { kind: 'corrupt' } };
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
    this.touchDoc(handle);
    return { ok: true, chunk: this.buildChunk(handle.rowsBySheet, sheet, startRow) };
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

  private buildChunk(rowsBySheet: XlsxCell[][][], sheet: number, startRow: number): XlsxChunk {
    const rows = rowsBySheet[sheet] ?? [];
    const total = rows.length;
    if (startRow >= total) {
      return { sheet, startRow, nextRow: startRow, rows: [], done: true };
    }
    const budget = PREVIEW_XLSX_CHUNK_MAX_BYTES - PREVIEW_XLSX_CHUNK_META_HEADROOM_BYTES;
    let bytes = 256;
    const out: XlsxCell[][] = [];
    for (let i = startRow; i < total; i++) {
      const row = rows[i] ?? [];
      const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
      if (out.length > 0 && bytes + rowBytes > budget) break;
      out.push(row);
      bytes += rowBytes;
      if (bytes >= budget) break;
    }
    const nextRow = startRow + out.length;
    return { sheet, startRow, nextRow, rows: out, done: nextRow >= total };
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
