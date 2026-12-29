// PDF preview worker side: open documents with pdf.js and rasterize one page at a time,
// preferring PNG under 2 MiB and falling back to JPEG under the 4 MiB page cap.
import fs from 'node:fs';
import {
  PREVIEW_PDF_MAX_BYTES,
  PREVIEW_PDF_MAX_PAGES,
  PREVIEW_PDF_PAGE_JPEG_FALLBACK_QUALITY,
  PREVIEW_PDF_PAGE_JPEG_QUALITY,
  PREVIEW_PDF_PAGE_MAX_BYTES,
  PREVIEW_PDF_PAGE_MAX_EDGE,
  PREVIEW_PDF_PAGE_PNG_MAX_BYTES,
} from '@shared/preview';
import { ensurePdfjsGlobals, pdfjsAssetUrls, pdfjsWorkerUrl, quietPdfjs } from '../pdfjs-env';
import { PreviewOperationError } from './errors';

interface LoadedPdf {
  doc: any;
  loadingTask: any;
  pageCount: number;
  truncated: boolean;
  path: string;
}

const JPEG_QUALITIES = [PREVIEW_PDF_PAGE_JPEG_QUALITY, PREVIEW_PDF_PAGE_JPEG_FALLBACK_QUALITY, 60, 45, 30, 20];
const MAX_DOCUMENTS = 8;

function isPasswordError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; code?: number } | null;
  return !!e && (e.name === 'PasswordException' || /password/i.test(String(e.message ?? '')));
}

export class PdfDocuments {
  private readonly docs = new Map<string, LoadedPdf>();
  private activeRender: { cancel(): void } | null = null;

  private touch(key: string) {
    const loaded = this.docs.get(key);
    if (!loaded) return;
    this.docs.delete(key);
    this.docs.set(key, loaded);
  }

  private async evictIfNeeded() {
    while (this.docs.size > MAX_DOCUMENTS) {
      const oldest = this.docs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      await this.close(oldest);
    }
  }

  async open(docKey: string, filePath: string): Promise<{ pageCount: number; truncated: boolean }> {
    const existing = this.docs.get(docKey);
    if (existing) {
      this.touch(docKey);
      return { pageCount: existing.pageCount, truncated: existing.truncated };
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      throw new PreviewOperationError('corrupt', 'PDF file is missing');
    }
    if (!stat.isFile()) throw new PreviewOperationError('corrupt', 'Not a file');
    if (stat.size > PREVIEW_PDF_MAX_BYTES) throw new PreviewOperationError('tooLarge', 'PDF is too large');
    await ensurePdfjsGlobals();
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const workerUrl = pdfjsWorkerUrl();
    if (workerUrl) pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    let data: Uint8Array;
    try {
      data = new Uint8Array(await fs.promises.readFile(filePath));
    } catch {
      throw new PreviewOperationError('corrupt', 'Cannot read PDF');
    }
    if (data.byteLength > PREVIEW_PDF_MAX_BYTES) throw new PreviewOperationError('tooLarge', 'PDF is too large');
    const assets = pdfjsAssetUrls();
    let loadingTask: any;
    try {
      loadingTask = pdfjs.getDocument({
        data,
        cMapUrl: assets.cMapUrl,
        cMapPacked: true,
        standardFontDataUrl: assets.standardFontDataUrl,
        wasmUrl: assets.wasmUrl,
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
      const loaded: LoadedPdf = { doc, loadingTask, pageCount, truncated, path: filePath };
      this.docs.set(docKey, loaded);
      await this.evictIfNeeded();
      return { pageCount, truncated };
    } catch (err) {
      await loadingTask?.destroy?.().catch(() => {});
      if (isPasswordError(err)) throw new PreviewOperationError('encrypted', 'Password protected PDF');
      throw new PreviewOperationError('corrupt', 'Cannot parse PDF');
    }
  }

  async renderPage(
    docKey: string,
    filePath: string,
    pageNumber: number,
  ): Promise<{
    page: number;
    width: number;
    height: number;
    image: string;
  }> {
    await this.open(docKey, filePath);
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
