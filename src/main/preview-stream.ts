// Short-lived `pidesk-preview:` stream tokens for local image/audio/video previews (Range supported).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import {
  PREVIEW_IMAGE_EXTENSIONS,
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_IMAGE_MAX_PIXELS,
  PREVIEW_MEDIA_MAX_BYTES,
  PREVIEW_MEDIA_TYPES,
  PREVIEW_STREAM_MIME,
  PREVIEW_STREAM_TOKEN_BYTES,
  PREVIEW_STREAM_TOKEN_MAX,
  PREVIEW_STREAM_TOKEN_TTL_MS,
  PREVIEW_SCHEME,
  imageDimensions,
  previewExtension,
  previewStreamUrl,
  sniffImageMime,
} from '@shared/preview';
import { serveFileRange } from './stream-range';

const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
const IMAGE_HEADER_MAX_BYTES = 1024 * 1024;

export interface PreviewStreamEntry {
  path: string;
  dev: number;
  ino: number;
  size: number;
  mimeType: string;
  kind: 'image' | 'media';
  maxBytes: number;
  expiresAt: number;
}

export interface PreviewStreamRegistryOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

/** In-memory LRU of opaque stream tokens; a token names one validated real file for a short time. */
export class PreviewStreamRegistry {
  private readonly entries = new Map<string, PreviewStreamEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: PreviewStreamRegistryOptions = {}) {
    this.maxEntries = options.maxEntries ?? PREVIEW_STREAM_TOKEN_MAX;
    this.ttlMs = options.ttlMs ?? PREVIEW_STREAM_TOKEN_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private prune() {
    const now = this.now();
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(token);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  mint(entry: Omit<PreviewStreamEntry, 'expiresAt'>): string {
    this.prune();
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const token = randomBytes(PREVIEW_STREAM_TOKEN_BYTES).toString('hex');
    this.entries.set(token, { ...entry, expiresAt: this.now() + this.ttlMs });
    return token;
  }

  get(token: string): PreviewStreamEntry | null {
    const entry = this.entries.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(token);
      return null;
    }
    this.entries.delete(token);
    this.entries.set(token, entry);
    return entry;
  }

  /** Serve a `pidesk-preview://stream/<token>` request. Takes ownership of its descriptors. */
  async handle(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response(null, { status: 404 });
    }
    if (url.protocol !== `${PREVIEW_SCHEME}:` || url.hostname !== 'stream') return new Response(null, { status: 404 });
    const token = url.pathname.startsWith('/') ? url.pathname.slice(1) : '';
    if (!/^[0-9a-f]+$/.test(token)) return new Response(null, { status: 404 });
    const entry = this.get(token);
    if (!entry) return new Response(null, { status: 404 });
    try {
      // The stored path is already a realpath; any replacement symlink changes it.
      const currentReal = fs.realpathSync(entry.path);
      if (currentReal !== entry.path) return new Response(null, { status: 404 });
      const fd = fs.openSync(entry.path, OPEN_FLAGS);
      let owned = true;
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino)
          return new Response(null, { status: 404 });
        if (stat.size > entry.maxBytes) return new Response(null, { status: 404 });
        const response = serveFileRange(request, entry.path, {
          fd,
          size: stat.size,
          contentType: entry.mimeType,
          headers: { 'x-content-type-options': 'nosniff' },
        });
        owned = false;
        return response;
      } finally {
        if (owned) {
          try {
            fs.closeSync(fd);
          } catch {
            /* already closed */
          }
        }
      }
    } catch {
      return new Response(null, { status: 404 });
    }
  }
}

/** Validate a session file and mint a stream token for it. */
export async function issuePreviewStream(
  registry: PreviewStreamRegistry,
  resolvePath: (sid: string, rel: string) => Promise<string>,
  sid: string,
  rel: string,
): Promise<{ url: string; mimeType: string; sizeBytes: number }> {
  const abs = await resolvePath(sid, rel);
  const ext = previewExtension(abs);
  const streamMime = PREVIEW_STREAM_MIME[ext];
  if (!streamMime) throw new Error('Not a streamable preview file');
  let kind: 'image' | 'media';
  if (PREVIEW_IMAGE_EXTENSIONS.has(ext)) kind = 'image';
  else if (PREVIEW_MEDIA_TYPES[ext]) kind = 'media';
  else throw new Error('Not a streamable preview file');
  const real = fs.realpathSync(abs);
  const fd = fs.openSync(real, OPEN_FLAGS);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Not a file');
    const maxBytes = kind === 'image' ? PREVIEW_IMAGE_MAX_BYTES : PREVIEW_MEDIA_MAX_BYTES;
    if (stat.size > maxBytes) throw new Error('File too large');
    let mimeType = streamMime;
    if (kind === 'image') {
      const headerLength = Math.min(stat.size, IMAGE_HEADER_MAX_BYTES);
      const header = Buffer.alloc(headerLength);
      let read = 0;
      while (read < headerLength) {
        const count = fs.readSync(fd, header, read, headerLength - read, read);
        if (!count) break;
        read += count;
      }
      const prefix = header.subarray(0, read);
      const sniffed = sniffImageMime(prefix);
      if (!sniffed) throw new Error('Unsupported image');
      const dimensions = imageDimensions(prefix);
      if (!dimensions) throw new Error('Invalid image');
      if (dimensions.width * dimensions.height > PREVIEW_IMAGE_MAX_PIXELS) throw new Error('Image has too many pixels');
      mimeType = sniffed;
    } else {
      const headerLength = Math.min(stat.size, 64);
      const header = Buffer.alloc(headerLength);
      let read = 0;
      while (read < headerLength) {
        const count = fs.readSync(fd, header, read, headerLength - read, read);
        if (!count) break;
        read += count;
      }
      if (!looksLikeMedia(header.subarray(0, read), ext)) throw new Error('Unsupported media file');
    }
    const token = registry.mint({
      path: real,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mimeType,
      kind,
      maxBytes,
    });
    return { url: previewStreamUrl(token), mimeType, sizeBytes: stat.size };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
}

function ascii(bytes: Buffer, offset: number, length: number): string {
  if (offset + length > bytes.length) return '';
  return bytes.subarray(offset, offset + length).toString('latin1');
}

/** Light magic check so a renamed text file is not streamed as media. */
function looksLikeMedia(header: Buffer, ext: string): boolean {
  if (!header.length) return false;
  if (ext === 'wav') return ascii(header, 0, 4) === 'RIFF' && ascii(header, 8, 4) === 'WAVE';
  if (ext === 'ogg' || ext === 'opus') return ascii(header, 0, 4) === 'OggS';
  if (ext === 'flac') return ascii(header, 0, 4) === 'fLaC';
  if (ext === 'mp4' || ext === 'm4a' || ext === 'm4v' || ext === 'mov') return ascii(header, 4, 4) === 'ftyp';
  if (ext === 'webm')
    return header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
  if (ext === 'mp3') {
    if (ascii(header, 0, 3) === 'ID3') return true;
    return header.length >= 2 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0;
  }
  if (ext === 'aac') {
    return header.length >= 2 && header[0] === 0xff && (header[1] & 0xf6) === 0xf0;
  }
  return false;
}
