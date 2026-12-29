// Short-lived `pidesk-preview:` stream tokens for local image/audio/video previews (Range supported),
// plus the bounded LRU of local files the user has confirmed in main's dialog.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import {
  PREVIEW_IMAGE_MAX_BYTES,
  PREVIEW_LOCAL_CONFIRM_MAX,
  PREVIEW_LOCAL_CONFIRM_TTL_MS,
  PREVIEW_MEDIA_MAX_BYTES,
  PREVIEW_SCHEME,
  PREVIEW_STREAM_TOKEN_BYTES,
  PREVIEW_STREAM_TOKEN_MAX,
  PREVIEW_STREAM_TOKEN_TTL_MS,
  previewStreamUrl,
  type PreviewLocalInfo,
  type PreviewStreamInfo,
} from '@shared/preview';
import { serveFileRange } from './stream-range';

const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);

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
        if (
          !stat.isFile() ||
          stat.dev !== entry.dev ||
          stat.ino !== entry.ino ||
          stat.size !== entry.size ||
          stat.size > entry.maxBytes
        )
          return new Response(null, { status: 404 });
        // serveFileRange takes ownership of fd on every path (including 416/HEAD/errors).
        owned = false;
        return serveFileRange(request, entry.path, {
          fd,
          size: entry.size,
          contentType: entry.mimeType,
          headers: { 'x-content-type-options': 'nosniff' },
        });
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

export interface ConfirmedLocalFile extends PreviewLocalInfo {
  expiresAt: number;
}

export interface ConfirmedLocalFilesOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

/** LRU of realpaths the user explicitly allowed in the local-file confirmation dialog. */
export class ConfirmedLocalFiles {
  private readonly entries = new Map<string, ConfirmedLocalFile>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: ConfirmedLocalFilesOptions = {}) {
    this.maxEntries = options.maxEntries ?? PREVIEW_LOCAL_CONFIRM_MAX;
    this.ttlMs = options.ttlMs ?? PREVIEW_LOCAL_CONFIRM_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private prune() {
    const now = this.now();
    for (const [realPath, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(realPath);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get(realPath: string): ConfirmedLocalFile | null {
    this.prune();
    const entry = this.entries.get(realPath);
    if (!entry) return null;
    this.entries.delete(realPath);
    this.entries.set(realPath, entry);
    return entry;
  }

  remember(info: PreviewLocalInfo): ConfirmedLocalFile {
    this.prune();
    this.entries.delete(info.realPath);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const entry: ConfirmedLocalFile = { ...info, expiresAt: this.now() + this.ttlMs };
    this.entries.set(info.realPath, entry);
    return entry;
  }

  /** Update identity fields for an existing confirmation without extending its fixed TTL. */
  refresh(info: PreviewLocalInfo): ConfirmedLocalFile | null {
    this.prune();
    const existing = this.entries.get(info.realPath);
    if (!existing) return null;
    const entry: ConfirmedLocalFile = { ...info, expiresAt: existing.expiresAt };
    this.entries.delete(info.realPath);
    this.entries.set(info.realPath, entry);
    return entry;
  }

  get size(): number {
    this.prune();
    return this.entries.size;
  }

  clear() {
    this.entries.clear();
  }
}

/**
 * Mint a stream token from an agent-validated identity. Main re-opens with O_NOFOLLOW and
 * re-checks dev/ino/size and the canonical realpath against the agent's values, so a swapped
 * file cannot be granted a token after validation.
 */
export function issuePreviewStream(
  registry: PreviewStreamRegistry,
  info: PreviewStreamInfo,
): { url: string; mimeType: string; sizeBytes: number } {
  if (info.kind !== 'image' && info.kind !== 'media') throw new Error('Not a streamable preview file');
  const maxBytes = info.kind === 'image' ? PREVIEW_IMAGE_MAX_BYTES : PREVIEW_MEDIA_MAX_BYTES;
  if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > maxBytes) throw new Error('File too large');
  if (!info.realPath || fs.realpathSync(info.realPath) !== info.realPath) throw new Error('File path changed');
  const fd = fs.openSync(info.realPath, OPEN_FLAGS);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size)
      throw new Error('File changed since it was validated');
    const token = registry.mint({
      path: info.realPath,
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mimeType: info.mimeType,
      kind: info.kind,
      maxBytes,
    });
    return { url: previewStreamUrl(token), mimeType: info.mimeType, sizeBytes: info.size };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* already closed */
    }
  }
}
