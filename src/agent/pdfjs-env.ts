// Shared pdf.js environment helpers: worker module URL, bundled cmaps/fonts and Node canvas globals.
import fs from 'node:fs/promises';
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

/**
 * pdf.js's default Node factories concatenate a PDF-supplied CMap name / standard font filename
 * onto the bundled asset URL without checking it, so a hostile PDF could request `../../…`.
 * These factories serve only files directly inside the pre-resolved bundled directories and
 * reject names outside a conservative filename charset. (Standard font files include an
 * extension such as `.ttf`/`.pfb`, so that factory allows one safe `.suffix` segment.)
 */
const CMAP_NAME = /^[A-Za-z0-9_-]+$/;
const STANDARD_FONT_NAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/;

async function readBundledAsset(baseUrl: string | null, file: string): Promise<Uint8Array> {
  if (!baseUrl) throw new Error('Ensure that the asset base URL is provided.');
  const buffer = await fs.readFile(path.join(baseUrl, file));
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

export class SafeCMapReaderFactory {
  readonly baseUrl: string | null;
  readonly isCompressed: boolean;

  constructor({ baseUrl = null, isCompressed = true }: { baseUrl?: string | null; isCompressed?: boolean } = {}) {
    this.baseUrl = baseUrl;
    this.isCompressed = isCompressed;
  }

  async fetch({ name }: { name: string }): Promise<{ cMapData: Uint8Array; isCompressed: boolean }> {
    if (!name || !CMAP_NAME.test(name)) throw new Error('Invalid CMap name.');
    const file = `${name}${this.isCompressed ? '.bcmap' : ''}`;
    const cMapData = await readBundledAsset(this.baseUrl, file);
    return { cMapData, isCompressed: this.isCompressed };
  }
}

export class SafeStandardFontDataFactory {
  readonly baseUrl: string | null;

  constructor({ baseUrl = null }: { baseUrl?: string | null } = {}) {
    this.baseUrl = baseUrl;
  }

  async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
    if (!filename || !STANDARD_FONT_NAME.test(filename)) throw new Error('Invalid standard font filename.');
    return readBundledAsset(this.baseUrl, filename);
  }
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
