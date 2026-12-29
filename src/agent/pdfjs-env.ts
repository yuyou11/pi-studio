// Shared pdf.js environment helpers: worker module URL, bundled cmaps/fonts and Node canvas globals.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** pdf.js and friends can be loud about fonts; keep those warnings out of the host log. */
const PDFJS_LOG = /^(Warning|Info|Deprecated API usage):/;
const pdfjsRequire = createRequire(import.meta.url);

export async function quietPdfjs<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.log;
  console.log = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && PDFJS_LOG.test(args[0])) return;
    original(...args);
  };
  try {
    return await fn();
  } finally {
    console.log = original;
  }
}

/** Absolute file URL of pdf.js's worker module. */
export function pdfjsWorkerUrl(): string | null {
  try {
    return pathToFileURL(pdfjsRequire.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href;
  } catch {
    return null;
  }
}

/**
 * pdf.js decides it is in a browser when `process.versions.electron` is set and
 * `process.type` is not "browser" — which is exactly the utilityProcess. Give it
 * the matrix type and a worker module it can import instead of a DOM Worker.
 */
export function pdfjsWorkerSrc(): string | null {
  if (!process.versions.electron || !process.type || process.type === 'browser') return null;
  return pdfjsWorkerUrl();
}

export interface PdfjsAssetUrls {
  cMapUrl: string;
  standardFontDataUrl: string;
  wasmUrl: string;
}

/** Filesystem paths for pdf.js's bundled CMap and standard font resources (read by Node fs). */
export function pdfjsAssetUrls(): PdfjsAssetUrls {
  const root = path.dirname(pdfjsRequire.resolve('pdfjs-dist/package.json'));
  const dir = (name: string) => path.join(root, name) + path.sep;
  return {
    cMapUrl: dir('cmaps'),
    standardFontDataUrl: dir('standard_fonts'),
    wasmUrl: dir('wasm'),
  };
}

/** @napi-rs/canvas supplies the DOM geometry classes pdf.js expects in a Node process. */
export async function ensurePdfjsGlobals(): Promise<void> {
  const globalScope = globalThis as {
    DOMMatrix?: unknown;
    Path2D?: unknown;
    ImageData?: unknown;
    navigator?: unknown;
  };
  try {
    const canvas = (await import('@napi-rs/canvas')) as {
      DOMMatrix?: unknown;
      Path2D?: unknown;
      ImageData?: unknown;
    };
    if (!globalScope.DOMMatrix && canvas.DOMMatrix) globalScope.DOMMatrix = canvas.DOMMatrix;
    if (!globalScope.Path2D && canvas.Path2D) globalScope.Path2D = canvas.Path2D;
    if (!globalScope.ImageData && canvas.ImageData) globalScope.ImageData = canvas.ImageData;
  } catch {
    // pdf.js falls back to its own implementation when it can.
  }
  if (!globalScope.navigator) {
    globalScope.navigator = { language: 'en-US', platform: '', userAgent: '' };
  }
}
