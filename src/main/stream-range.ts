// Shared Range-capable streaming for local custom protocols (minutes audio and preview streams).
import { createReadStream, closeSync } from 'node:fs';
import { Readable } from 'node:stream';

export interface StreamFileOptions {
  size: number;
  contentType: string;
  headers?: Record<string, string>;
  /** An already-validated descriptor; the response takes ownership and closes it. */
  fd?: number;
}

function closeFd(fd: number | undefined) {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    /* already closed */
  }
}

type RangeParse =
  | { kind: 'ok'; start: number; end: number }
  | { kind: 'unsatisfiable'; contentRange: boolean }
  | { kind: 'invalid' };

export function parseRangeHeader(header: string, size: number): RangeParse {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { kind: 'invalid' };
  let start = match[1] ? Number(match[1]) : NaN;
  let end = match[2] ? Number(match[2]) : NaN;
  if (Number.isNaN(start) && Number.isNaN(end)) return { kind: 'invalid' };
  if (!Number.isSafeInteger(start) && !Number.isNaN(start)) return { kind: 'invalid' };
  if (!Number.isSafeInteger(end) && !Number.isNaN(end)) return { kind: 'invalid' };
  if (Number.isNaN(start)) {
    start = Math.max(0, size - end);
    end = size - 1;
  } else if (Number.isNaN(end)) {
    end = size - 1;
  }
  if (start < 0 || end < 0 || start > end || start >= size) return { kind: 'unsatisfiable', contentRange: true };
  end = Math.min(end, size - 1);
  return { kind: 'ok', start, end };
}

export function serveFileRange(request: Request, filePath: string, options: StreamFileOptions): Response {
  const headers = new Headers({
    'content-type': options.contentType,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...options.headers,
  });
  const range = request.headers.get('range');
  if (range) {
    const parsed = parseRangeHeader(range, options.size);
    if (parsed.kind === 'invalid') {
      closeFd(options.fd);
      return new Response(null, { status: 416, headers });
    }
    if (parsed.kind === 'unsatisfiable') {
      if (parsed.contentRange) headers.set('content-range', `bytes */${options.size}`);
      closeFd(options.fd);
      return new Response(null, { status: 416, headers });
    }
    headers.set('content-range', `bytes ${parsed.start}-${parsed.end}/${options.size}`);
    headers.set('content-length', String(parsed.end - parsed.start + 1));
    if (request.method === 'HEAD') {
      closeFd(options.fd);
      return new Response(null, { status: 206, headers });
    }
    const fileStream = createReadStream(filePath, {
      fd: options.fd,
      autoClose: true,
      start: parsed.start,
      end: parsed.end,
    });
    try {
      const stream = Readable.toWeb(fileStream) as ReadableStream;
      return new Response(stream, { status: 206, headers });
    } catch (err) {
      fileStream.destroy();
      closeFd(options.fd);
      throw err;
    }
  }
  headers.set('content-length', String(options.size));
  if (request.method === 'HEAD' || options.size <= 0) {
    closeFd(options.fd);
    return new Response(null, { status: 200, headers });
  }
  // Bind the full-file stream to the validated size so a growing file cannot stream past it.
  const fileStream = createReadStream(filePath, {
    fd: options.fd,
    autoClose: true,
    start: 0,
    end: options.size - 1,
  });
  try {
    const stream = Readable.toWeb(fileStream) as ReadableStream;
    return new Response(stream, { status: 200, headers });
  } catch (err) {
    fileStream.destroy();
    closeFd(options.fd);
    throw err;
  }
}
