// PDF preview worker side: open documents with pdf.js and rasterize one page at a time,
// preferring PNG under 2 MiB and falling back to JPEG under the 4 MiB page cap.
import {
  PREVIEW_DOC_MAX_HANDLES,
  PREVIEW_DOC_TTL_MS,
  PREVIEW_PDF_MAX_BYTES,
  PREVIEW_PDF_MAX_PAGES,
  PREVIEW_PDF_PAGE_JPEG_FALLBACK_QUALITY,
  PREVIEW_PDF_PAGE_JPEG_QUALITY,
  PREVIEW_PDF_PAGE_MAX_BYTES,
  PREVIEW_PDF_PAGE_MAX_EDGE,
  PREVIEW_PDF_PAGE_PNG_MAX_BYTES,
  type PreviewFileIdentity,
} from '@shared/preview';
import {
  SafeCMapReaderFactory,
  SafeStandardFontDataFactory,
  ensurePdfjsGlobals,
  pdfjsAssetUrls,
  pdfjsWorkerUrl,
  quietPdfjs,
} from '../pdfjs-env';
import { PreviewOperationError } from './errors';
import { readVerifiedBuffer, verifyFileIdentity } from './identity';

interface LoadedPdf {
  doc: any;
  loadingTask: any;
  pageCount: number;
  truncated: boolean;
  identity: PreviewFileIdentity;
  lastUsed: number;
}

const JPEG_QUALITIES = [PREVIEW_PDF_PAGE_JPEG_QUALITY, PREVIEW_PDF_PAGE_JPEG_FALLBACK_QUALITY, 60, 45, 30, 20];

function isPasswordError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; code?: number } | null;
  return !!e && (e.name === 'PasswordException' || /password/i.test(String(e.message ?? '')));
}

export class PdfDocuments {
  private readonly docs = new Map<string, LoadedPdf>();
  private activeRender: { cancel(): void } | null = null;
  private readonly now: () => number;
  private readonly maxHandles: number;
  private readonly ttlMs: number;

  constructor(options: { now?: () => number; maxHandles?: number; ttlMs?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxHandles = options.maxHandles ?? PREVIEW_DOC_MAX_HANDLES;
    this.ttlMs = options.ttlMs ?? PREVIEW_DOC_TTL_MS;
  }

  private touch(key: string) {
    const loaded = this.docs.get(key);
    if (!loaded) return;
    loaded.lastUsed = this.now();
    this.docs.delete(key);
    this.docs.set(key, loaded);
  }

  private async evictExpired() {
    const now = this.now();
    for (const [key, doc] of this.docs) {
      if (now - doc.lastUsed > this.ttlMs) await this.close(key);
    }
    while (this.docs.size > this.maxHandles) {
      const oldest = this.docs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      await this.close(oldest);
    }
  }

  async open(docKey: string, identity: PreviewFileIdentity): Promise<{ pageCount: number; truncated: boolean }> {
    const existing = this.docs.get(docKey);
    if (existing) {
      if (
        existing.identity.realPath !== identity.realPath ||
        existing.identity.dev !== identity.dev ||
        existing.identity.ino !== identity.ino ||
        existing.identity.size !== identity.size
      ) {
        throw new PreviewOperationError('corrupt', 'PDF identity changed');
      }
      // Re-check on every page render: after a worker restart or file swap the path must still
      // be the same regular file with the same dev/ino/size.
      await verifyFileIdentity(identity);
      this.touch(docKey);
      return { pageCount: existing.pageCount, truncated: existing.truncated };
    }
    let buffer: Buffer;
    try {
      buffer = await readVerifiedBuffer(identity, PREVIEW_PDF_MAX_BYTES);
    } catch (err) {
      if (err instanceof PreviewOperationError) throw err;
      throw new PreviewOperationError('corrupt', 'Cannot read PDF');
    }
    await ensurePdfjsGlobals();
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const workerUrl = pdfjsWorkerUrl();
    if (workerUrl) pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    // Byte view over the already-read Buffer: pdf.js accepts Uint8Array, so avoid another copy.
    const data = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const assets = pdfjsAssetUrls();
    let loadingTask: any;
    try {
      loadingTask = pdfjs.getDocument({
        data,
        cMapUrl: assets.cMapUrl,
        cMapPacked: true,
        standardFontDataUrl: assets.standardFontDataUrl,
        wasmUrl: assets.wasmUrl,
        CMapReaderFactory: SafeCMapReaderFactory,
        StandardFontDataFactory: SafeStandardFontDataFactory,
        isEvalSupported: false,
        useSystemFonts: false,
      });
    } catch (err) {
      if (isPasswordError(err)) throw new PreviewOperationError('encrypted', 'Password protected PDF');
      throw new PreviewOperationError('corrupt', 'Cannot parse PDF');
    }
    try {
      const doc = (await quietPdfjs(() => loadingTask.promise)) as any;
      const actualPages = Number(doc.numPages);
      const pageCount = Math.min(Number.isFinite(actualPages) ? actualPages : 0, PREVIEW_PDF_MAX_PAGES);
      const truncated = actualPages > PREVIEW_PDF_MAX_PAGES;
      const loaded: LoadedPdf = {
        doc,
        loadingTask,
        pageCount,
        truncated,
        identity: { ...identity },
        lastUsed: this.now(),
      };
      this.docs.set(docKey, loaded);
      await this.evictExpired();
      return { pageCount, truncated };
    } catch (err) {
      await loadingTask?.destroy?.().catch(() => {});
      if (isPasswordError(err)) throw new PreviewOperationError('encrypted', 'Password protected PDF');
      throw new PreviewOperationError('corrupt', 'Cannot parse PDF');
    }
  }

  async renderPage(
    docKey: string,
    identity: PreviewFileIdentity,
    pageNumber: number,
  ): Promise<{
    page: number;
    width: number;
    height: number;
    image: string;
  }> {
    await this.open(docKey, identity);
    const loaded = this.docs.get(docKey)!;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > loaded.pageCount)
      throw new PreviewOperationError('invalid-page', 'Page out of range');
    let page: any;
    try {
      page = await loaded.doc.getPage(pageNumber);
    } catch {
      throw new PreviewOperationError('corrupt', 'Cannot load PDF page');
    }
    const baseViewport = page.getViewport({ scale: 1 });
    const baseEdge = Math.max(baseViewport.width, baseViewport.height);
    let scale = Math.min(2, PREVIEW_PDF_PAGE_MAX_EDGE / baseEdge);
    if (!Number.isFinite(scale) || scale <= 0) scale = 1;
    let viewport = page.getViewport({ scale });
    let width = Math.max(1, Math.round(viewport.width));
    let height = Math.max(1, Math.round(viewport.height));
    if (Math.max(width, height) > PREVIEW_PDF_PAGE_MAX_EDGE) {
      const fit = PREVIEW_PDF_PAGE_MAX_EDGE / Math.max(width, height);
      scale *= fit;
      viewport = page.getViewport({ scale });
      width = Math.max(1, Math.round(viewport.width));
      height = Math.max(1, Math.round(viewport.height));
    }
    const { createCanvas } = await import('@napi-rs/canvas');
    const canvas = createCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    const task = page.render({
      canvas: canvas as unknown as HTMLCanvasElement,
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport,
      background: 'rgb(255,255,255)',
    });
    this.activeRender = task;
    try {
      await task.promise;
    } catch (err) {
      const name = (err as { name?: string } | null)?.name;
      if (name === 'RenderingCancelledException') throw new PreviewOperationError('cancelled', 'Render cancelled');
      throw new PreviewOperationError('corrupt', 'Cannot render PDF page');
    } finally {
      this.activeRender = null;
      try {
        page.cleanup?.();
      } catch {
        /* page cleanup is best effort */
      }
    }
    const { image, outWidth, outHeight } = encodePage(canvas, width, height, createCanvas);
    return { page: pageNumber, width: outWidth, height: outHeight, image };
  }

  cancelActive() {
    try {
      this.activeRender?.cancel();
    } catch {
      /* already finished */
    }
  }

  async close(docKey: string): Promise<void> {
    const loaded = this.docs.get(docKey);
    if (!loaded) return;
    this.docs.delete(docKey);
    try {
      await loaded.doc?.destroy?.();
    } catch {
      /* already destroyed */
    }
    try {
      await loaded.loadingTask?.destroy?.();
    } catch {
      /* already destroyed */
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.docs.keys()].map((key) => this.close(key)));
  }
}

function toJpeg(canvas: any, quality: number): Buffer {
  return canvas.toBuffer('image/jpeg', quality);
}

function shrinkCanvas(createCanvas: (w: number, h: number) => any, source: any, width: number, height: number) {
  const nextWidth = Math.max(1, Math.floor(width * 0.75));
  const nextHeight = Math.max(1, Math.floor(height * 0.75));
  const next = createCanvas(nextWidth, nextHeight);
  const ctx = next.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, nextWidth, nextHeight);
  ctx.drawImage(source, 0, 0, nextWidth, nextHeight);
  return { canvas: next, width: nextWidth, height: nextHeight };
}

function encodePage(
  canvas: any,
  width: number,
  height: number,
  createCanvas: (w: number, h: number) => any,
): { image: string; outWidth: number; outHeight: number } {
  const png = canvas.toBuffer('image/png') as Buffer;
  if (png.length <= PREVIEW_PDF_PAGE_PNG_MAX_BYTES && png.length <= PREVIEW_PDF_PAGE_MAX_BYTES) {
    return { image: `data:image/png;base64,${png.toString('base64')}`, outWidth: width, outHeight: height };
  }
  let currentCanvas = canvas;
  let currentWidth = width;
  let currentHeight = height;
  for (let round = 0; round < 6; round++) {
    for (const quality of JPEG_QUALITIES) {
      const jpeg = toJpeg(currentCanvas, quality);
      if (jpeg.length <= PREVIEW_PDF_PAGE_MAX_BYTES) {
        return {
          image: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
          outWidth: currentWidth,
          outHeight: currentHeight,
        };
      }
    }
    if (currentWidth <= 1 && currentHeight <= 1) break;
    // Guarantee the cap even for an extremely noisy page: shrink and re-encode.
    const next = shrinkCanvas(createCanvas, currentCanvas, currentWidth, currentHeight);
    currentCanvas = next.canvas;
    currentWidth = next.width;
    currentHeight = next.height;
  }
  const jpeg = toJpeg(currentCanvas, JPEG_QUALITIES[JPEG_QUALITIES.length - 1]);
  return {
    image: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    outWidth: currentWidth,
    outHeight: currentHeight,
  };
}
