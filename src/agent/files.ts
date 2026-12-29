// Read-only, bounded text access for the session's actual cwd (including worktrees).
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type { WorkspaceFileContent } from '../shared/protocol';
import {
  PREVIEW_IMAGE_EXTENSIONS,
  PREVIEW_IMAGE_MAX_PIXELS,
  PREVIEW_INLINE_MAX_BYTES,
  PREVIEW_MEDIA_TYPES,
  PREVIEW_TEXT_MAX_BYTES,
  imageDimensions,
  previewExtension,
  sniffImageMime,
} from '../shared/preview';
import { findInText, SEARCH_MAX_MATCHES, type SearchResult } from '../shared/text-search';

/** Header probe budget for image dimension checks before reading full content. */
export const IMAGE_HEADER_MAX_BYTES = 1024 * 1024;

export function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

/** Path equality that follows the platform's filesystem semantics (notably Windows casing). */
function samePath(left: string, right: string) {
  return inside(path.resolve(left), path.resolve(right)) && inside(path.resolve(right), path.resolve(left));
}

/** Resolve a path inside `root`, optionally allowing exact files the session has operated on. */
export function resolveSessionPath(root: string, rel: string, allowedFiles: readonly string[] = []) {
  const base = path.resolve(root),
    abs = path.resolve(base, rel || '.');
  if (inside(base, abs) || allowedFiles.some((file) => samePath(file, abs))) return abs;
  throw new Error('Path outside the session');
}

/** Resolve `rel` inside `root`, refusing anything that escapes it. */
export function resolveInside(root: string, rel: string) {
  return resolveSessionPath(root, rel);
}

/**
 * A path the model wrote in chat is often relative to some subfolder rather than the session root.
 * When `rel` is not a file under `root`, pick the listed file it names as a path suffix (shortest wins).
 */
export async function locateSessionFile(root: string, rel: string, list: () => Promise<string[]>): Promise<string> {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return rel;
  try {
    if (fs.statSync(resolveInside(root, rel)).isFile()) return rel;
  } catch {
    /* look for it below */
  }
  const tail = '/' + rel.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  const match = (await list())
    .filter((p) => ('/' + p.replace(/\\/g, '/')).endsWith(tail))
    .sort((a, b) => a.length - b.length)[0];
  return match ?? rel;
}

export interface OpenedSessionFile {
  fd: number;
  stat: fs.Stats;
  realFile: string;
}

const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);

/**
 * Open a session file without following a swapped leaf symlink and confirm its realpath stays
 * inside the session (or names an exact session output). The caller owns the returned descriptor.
 */
export function openSessionFile(root: string, rel: string, allowedFiles: readonly string[] = []): OpenedSessionFile {
  if (typeof root !== 'string' || typeof rel !== 'string' || !rel || rel.includes('\0'))
    throw new Error('Invalid session file path');
  const absolute = resolveSessionPath(root, rel, allowedFiles);
  const realRoot = fs.realpathSync(path.resolve(root)),
    realFile = fs.realpathSync(absolute);
  const allowedRealFiles = allowedFiles.flatMap((file) => {
    try {
      return [fs.realpathSync(file)];
    } catch {
      return [];
    }
  });
  const allowed = inside(realRoot, realFile) || allowedRealFiles.some((file) => samePath(file, realFile));
  if (!allowed) throw new Error('Path outside the session');
  // NONBLOCK prevents special files (e.g. named pipes) from hanging before fstat.
  const fd = fs.openSync(realFile, OPEN_FLAGS);
  try {
    const stat = fs.fstatSync(fd);
    // Recheck after opening, so a swapped symlink cannot supply an outside file.
    const current = fs.realpathSync(absolute);
    const currentAllowed = inside(realRoot, current) || allowedRealFiles.some((file) => samePath(file, current));
    if (!currentAllowed || current !== realFile) throw new Error('Path outside the session');
    const currentStat = fs.statSync(current);
    if (currentStat.dev !== stat.dev || currentStat.ino !== stat.ino) throw new Error('File changed while opening');
    return { fd, stat, realFile };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

/** Read an opened regular file from offset 0, sized to the file instead of the limit. */
export function readOpenedFile(fd: number, stat: fs.Stats, max: number): Buffer | null {
  if (!stat.isFile() || stat.size > max) return null;
  const buffer = Buffer.alloc(stat.size + 1);
  let length = 0;
  while (length < buffer.length) {
    const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
    if (!count) break;
    length += count;
  }
  // The extra byte detects a file that grew while it was being read.
  if (length > stat.size || length > max) return null;
  return buffer.subarray(0, length);
}

/** Bytes of a regular file in the session or an exact session output, or null when not a file or larger than `max`. */
function readSessionBytes(root: string, rel: string, max: number, allowedFiles: readonly string[] = []): Buffer | null {
  const { fd, stat } = openSessionFile(root, rel, allowedFiles);
  try {
    return readOpenedFile(fd, stat, max);
  } finally {
    fs.closeSync(fd);
  }
}

export function readSessionFile(
  root: string,
  rel: string,
  allowedFiles: readonly string[] = [],
  maxBytes = PREVIEW_TEXT_MAX_BYTES,
): string | null {
  const content = readSessionBytes(root, rel, maxBytes, allowedFiles);
  if (!content || content.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    return null;
  }
}

/** Files read between breaks that let the host answer other calls. */
const SEARCH_BATCH_FILES = 40;

/** Every line of the given session files that contains `query`; unreadable, binary and oversized files are skipped. */
export async function searchSessionFiles(
  root: string,
  paths: string[],
  query: string,
  caseSensitive: boolean,
): Promise<SearchResult> {
  const matches: SearchResult['matches'] = [];
  if (!query) return { matches, truncated: false };
  for (let i = 0; i < paths.length; i++) {
    if (i % SEARCH_BATCH_FILES === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    let text: string | null = null;
    try {
      text = readSessionFile(root, paths[i]);
    } catch {
      /* moved or unreadable since the listing */
    }
    if (text === null) continue;
    for (const hit of findInText(text, query, caseSensitive, SEARCH_MAX_MATCHES + 1 - matches.length)) {
      if (matches.length >= SEARCH_MAX_MATCHES) return { matches, truncated: true };
      matches.push({ path: paths[i], ...hit });
    }
  }
  return { matches, truncated: false };
}

export const isImagePath = (rel: string) => PREVIEW_IMAGE_EXTENSIONS.has(previewExtension(rel));

/** An audio or video file inside `root` as a data URL, for the preview player; the extension decides the type. */
export function readSessionMedia(
  root: string,
  rel: string,
  allowedFiles: readonly string[] = [],
): { kind: 'audio' | 'video'; mimeType: string; src: string } | null {
  const type = PREVIEW_MEDIA_TYPES[previewExtension(rel)];
  if (!type) return null;
  const content = readSessionBytes(root, rel, PREVIEW_INLINE_MAX_BYTES, allowedFiles);
  return content ? { ...type, src: `data:${type.mimeType};base64,${content.toString('base64')}` } : null;
}

/** Read an exact user-entered path, without the fallback used for file mentions in chat. */
export function readWorkspaceFile(root: string, file: string): WorkspaceFileContent {
  const target = resolveInside(root, file);
  if (!inside(fs.realpathSync(root), fs.realpathSync(target))) throw new Error('Path outside the session');
  if (!fs.statSync(target).isFile()) throw new Error('Not a file');
  if (isImagePath(file)) return { image: readSessionImage(root, file)?.src ?? null };
  if (PREVIEW_MEDIA_TYPES[previewExtension(file)]) return { media: readSessionMedia(root, file) };
  return { text: readSessionFile(root, file) };
}

/**
 * A raster image inside `root` as a data URL; the bytes, not the extension, decide the type.
 * SVG is never served. This inline chat path is capped at PREVIEW_INLINE_MAX_BYTES and checks
 * the header dimensions before reading the content into memory.
 */
export function readSessionImage(
  root: string,
  rel: string,
  allowedFiles: readonly string[] = [],
): { mimeType: string; src: string } | null {
  if (!isImagePath(rel)) return null;
  const { fd, stat } = openSessionFile(root, rel, allowedFiles);
  try {
    if (!stat.isFile() || stat.size > PREVIEW_INLINE_MAX_BYTES) return null;
    const header = Buffer.alloc(Math.min(stat.size, IMAGE_HEADER_MAX_BYTES));
    let headerLength = 0;
    while (headerLength < header.length) {
      const count = fs.readSync(fd, header, headerLength, header.length - headerLength, headerLength);
      if (!count) break;
      headerLength += count;
    }
    const prefix = header.subarray(0, headerLength);
    const mimeType = sniffImageMime(prefix);
    if (!mimeType) return null;
    const dimensions = imageDimensions(prefix);
    if (!dimensions || dimensions.width * dimensions.height > PREVIEW_IMAGE_MAX_PIXELS) return null;
    const content = readOpenedFile(fd, stat, PREVIEW_INLINE_MAX_BYTES);
    if (!content) return null;
    return { mimeType, src: `data:${mimeType};base64,${content.toString('base64')}` };
  } finally {
    fs.closeSync(fd);
  }
}
