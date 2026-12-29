import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PREVIEW_DOCX_MAX_HTML_BYTES,
  PREVIEW_IMAGE_MAX_PIXELS,
  PREVIEW_INLINE_MAX_BYTES,
  PREVIEW_PDF_MAX_BYTES,
  PREVIEW_RESPONSE_MAX_BYTES,
  PREVIEW_XLSX_CHUNK_MAX_BYTES,
  PREVIEW_XLSX_MAX_CELLS,
  type PreviewProblem,
  type PreviewUnchanged,
  type XlsxCell,
  type XlsxChunk,
  type XlsxSheetMeta,
} from '../src/shared/preview';
import { buildXlsxChunk } from '../src/agent/previews/xlsx';
import { readVerifiedBuffer } from '../src/agent/previews/identity';
import { PreviewService } from '../src/agent/previews/service';
import type {
  PreviewWorker,
  PreviewWorkerMethod,
  PreviewWorkerRequestOptions,
} from '../src/agent/previews/worker-client';

let temp: string;
beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-preview-service-'));
});
afterAll(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

const PNG_1X1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');

function pngWithSize(width: number, height: number): Buffer {
  const base = Buffer.from(PNG_1X1.subarray(0, 24));
  base.writeUInt32BE(width, 16);
  base.writeUInt32BE(height, 20);
  return base;
}

class FakeWorker implements PreviewWorker {
  readonly calls: { method: PreviewWorkerMethod; args: unknown[] }[] = [];
  disposed = false;
  handlers: Partial<Record<PreviewWorkerMethod, (args: unknown[], options?: PreviewWorkerRequestOptions) => unknown>> =
    {};

  async request<T>(method: PreviewWorkerMethod, args: unknown[], options?: PreviewWorkerRequestOptions): Promise<T> {
    this.calls.push({ method, args });
    if (options?.signal?.aborted) throw new Error('preview/cancelled');
    const handler = this.handlers[method];
    if (!handler) throw new Error(`no fake handler for ${method}`);
    return (await handler(args, options)) as T;
  }

  dispose() {
    this.disposed = true;
  }
}

function limitOf(problem: PreviewProblem | undefined) {
  return problem && 'limit' in problem ? problem.limit : undefined;
}

function problemOf(result: { problem?: PreviewProblem } | PreviewUnchanged | null | undefined) {
  return result && 'problem' in result ? result.problem : undefined;
}

const sheetMeta = (name: string, rows: number, cols: number): XlsxSheetMeta => ({
  name,
  rows,
  cols,
  rowsTruncated: false,
  colsTruncated: false,
  sheetsTruncated: false,
});

const xlsxRows = (count: number, cols: number, text: string): XlsxCell[][] =>
  Array.from({ length: count }, () => Array.from({ length: cols }, () => ({ t: 's' as const, v: text })));

/** Fake worker that mimics worker-side xlsx chunking and doc storage. */
function xlsxFixture() {
  const sheetRows = xlsxRows(900, 200, 'x'.repeat(40));
  const rowsBySheet = [sheetRows];
  const open = (args: unknown[]) => {
    const maxBytes = typeof args[2] === 'number' ? args[2] : PREVIEW_XLSX_CHUNK_MAX_BYTES;
    const built = buildXlsxChunk(rowsBySheet, 0, 0, maxBytes);
    if (built.overflow)
      return { ok: false, problem: { kind: 'outputTooLarge', limit: { limit: maxBytes, unit: 'bytes' } } };
    return {
      ok: true,
      sheets: [sheetMeta('S1', 900, 200)],
      sheetsTruncated: false,
      chunk: built.chunk,
      truncated: false,
      cellsTruncated: false,
    };
  };
  const sheet = (args: unknown[]) => {
    const sheetIndex = Number(args[1]);
    const startRow = Number(args[2]);
    const maxBytes = typeof args[3] === 'number' ? args[3] : PREVIEW_XLSX_CHUNK_MAX_BYTES;
    const built = buildXlsxChunk(rowsBySheet, sheetIndex, startRow, maxBytes);
    if (built.overflow)
      return { ok: false, problem: { kind: 'outputTooLarge', limit: { limit: maxBytes, unit: 'bytes' } } };
    return { ok: true, chunk: built.chunk };
  };
  return { open, sheet };
}

function isUnchanged(result: unknown): result is PreviewUnchanged {
  return !!result && typeof result === 'object' && (result as PreviewUnchanged).kind === 'unchanged';
}

describe('PreviewService text/image/media', () => {
  it('returns text, rejects binaries and maps unsupported extensions', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      fs.writeFileSync(path.join(temp, 'note.md'), '# Hello\n');
      const text = await service.openSessionFile(temp, 'note.md');
      expect(text).toMatchObject({ kind: 'text', text: '# Hello\n' });
      if (isUnchanged(text)) throw new Error('unexpected unchanged');
      expect(text.revision.length).toBeGreaterThan(0);
      fs.writeFileSync(path.join(temp, 'binary.txt'), Buffer.from([97, 0, 98]));
      fs.writeFileSync(path.join(temp, 'invalid.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
      expect(await service.openSessionFile(temp, 'binary.txt')).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'corrupt' },
      });
      expect(await service.openSessionFile(temp, 'invalid.txt')).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'corrupt' },
      });
      fs.writeFileSync(path.join(temp, 'old.doc'), 'legacy');
      expect(await service.openSessionFile(temp, 'old.doc')).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'unsupported', ext: 'doc' },
      });
    } finally {
      service.dispose();
    }
  });

  it('checks image magic, header dimensions and inline vs stream decisions', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      fs.writeFileSync(path.join(temp, 'tiny.png'), PNG_1X1);
      const local = await service.openSessionFile(temp, 'tiny.png');
      expect(local).toMatchObject({ kind: 'image', mimeType: 'image/png' });
      if (local.kind !== 'image') throw new Error('expected image');
      expect('sizeBytes' in local).toBe(false);
      expect(local.inlineSrc?.startsWith('data:image/png;base64,')).toBe(true);

      const remote = await service.openSessionFile(temp, 'tiny.png', [], { maxInlineBytes: 10 });
      expect(remote).toMatchObject({
        kind: 'image',
        inlineSrc: null,
        problem: { kind: 'tooLarge', limit: { limit: 10, unit: 'bytes' } },
      });
      const remoteLimit = limitOf(problemOf(remote));
      expect(remoteLimit && 'actual' in remoteLimit).toBeFalsy();

      const remoteOk = await service.openSessionFile(temp, 'tiny.png', [], { maxInlineBytes: 1024 });
      if (remoteOk.kind !== 'image') throw new Error('expected image');
      expect(remoteOk.inlineSrc).toContain('data:image/png;base64,');

      fs.writeFileSync(path.join(temp, 'fake.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      expect(await service.openSessionFile(temp, 'fake.png')).toMatchObject({
        kind: 'image',
        inlineSrc: null,
        problem: { kind: 'unsupported', ext: 'png' },
      });

      fs.writeFileSync(path.join(temp, 'huge.png'), pngWithSize(100_000, 100_000));
      const huge = await service.openSessionFile(temp, 'huge.png');
      expect(huge).toMatchObject({
        kind: 'image',
        inlineSrc: null,
        problem: { kind: 'tooManyPixels', limit: { limit: PREVIEW_IMAGE_MAX_PIXELS, unit: 'pixels' } },
      });
      const hugeLimit = limitOf(problemOf(huge));
      expect(hugeLimit && 'actual' in hugeLimit).toBeFalsy();

      // Above the inline cap local images are left for the stream protocol instead of erroring.
      fs.writeFileSync(path.join(temp, 'large.png'), PNG_1X1);
      fs.truncateSync(path.join(temp, 'large.png'), PREVIEW_INLINE_MAX_BYTES + 1);
      const large = await service.openSessionFile(temp, 'large.png');
      expect(large).toMatchObject({ kind: 'image', inlineSrc: null, mimeType: 'image/png' });
      expect(problemOf(large)).toBeUndefined();

      // maxInlineBytes is clamped to PREVIEW_INLINE_MAX_BYTES even when the caller asks for more.
      const clamped = await service.openSessionFile(temp, 'large.png', [], { maxInlineBytes: 1024 ** 3 });
      expect(clamped).toMatchObject({
        kind: 'image',
        inlineSrc: null,
        problem: { kind: 'tooLarge', limit: { limit: PREVIEW_INLINE_MAX_BYTES, unit: 'bytes' } },
      });
    } finally {
      service.dispose();
    }
  });

  it('never inlines local media but returns a small data URL in remote inline mode', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      fs.writeFileSync(path.join(temp, 'clip.mp4'), Buffer.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]));
      const local = await service.openSessionFile(temp, 'clip.mp4');
      expect(local).toMatchObject({
        kind: 'media',
        mediaKind: 'video',
        mimeType: 'video/mp4',
        inlineSrc: null,
      });
      if (local.kind !== 'media') throw new Error('expected media');
      expect('sizeBytes' in local).toBe(false);
      const remoteFail = await service.openSessionFile(temp, 'clip.mp4', [], { maxInlineBytes: 4 });
      expect(remoteFail).toMatchObject({
        kind: 'media',
        inlineSrc: null,
        problem: { kind: 'tooLarge', limit: { limit: 4, unit: 'bytes' } },
      });
      const remoteOk = await service.openSessionFile(temp, 'clip.mp4', [], { maxInlineBytes: 12 });
      if (remoteOk.kind !== 'media') throw new Error('expected media');
      expect(remoteOk.inlineSrc?.startsWith('data:video/mp4;base64,')).toBe(true);
      fs.writeFileSync(path.join(temp, 'fake.mp4'), 'not a video');
      expect(await service.openSessionFile(temp, 'fake.mp4')).toMatchObject({
        kind: 'media',
        inlineSrc: null,
        problem: { kind: 'unsupported', ext: 'mp4' },
      });
    } finally {
      service.dispose();
    }
  });

  it('rejects text whose JSON escaping exceeds the response or remote inline cap', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      const file = path.join(temp, 'quotes.txt');
      fs.writeFileSync(file, Buffer.alloc(13 * 1024 * 1024, 0x22));
      expect(await service.openLocalFile(file)).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'outputTooLarge', limit: { limit: PREVIEW_RESPONSE_MAX_BYTES, unit: 'bytes' } },
      });
      fs.writeFileSync(path.join(temp, 'remote-quotes.txt'), Buffer.alloc(8 * 1024 * 1024, 0x22));
      expect(
        await service.openSessionFile(temp, 'remote-quotes.txt', [], { maxInlineBytes: PREVIEW_INLINE_MAX_BYTES }),
      ).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'outputTooLarge', limit: { limit: PREVIEW_INLINE_MAX_BYTES, unit: 'bytes' } },
      });
    } finally {
      service.dispose();
    }
  });

  it('passes clamped maxInlineBytes budgets to docx and xlsx workers', async () => {
    const worker = new FakeWorker();
    worker.handlers.docxOpen = () => ({ ok: true, html: '<p>x</p>', truncated: false, imagesSkipped: false });
    worker.handlers.xlsxOpen = () => {
      const fixture = xlsxFixture();
      return fixture.open([undefined, undefined, PREVIEW_XLSX_CHUNK_MAX_BYTES]);
    };
    const service = new PreviewService({ worker });
    try {
      fs.writeFileSync(path.join(temp, 'cap.docx'), 'fake');
      await service.openSessionFile(temp, 'cap.docx', [], { maxInlineBytes: 2 * 1024 * 1024 });
      expect(worker.calls.find((c) => c.method === 'docxOpen')?.args[1]).toBe(2 * 1024 * 1024);
      await service.openSessionFile(temp, 'cap.docx', [], { maxInlineBytes: 1024 ** 3 });
      expect(worker.calls.filter((c) => c.method === 'docxOpen').at(-1)?.args[1]).toBe(PREVIEW_DOCX_MAX_HTML_BYTES);

      fs.writeFileSync(path.join(temp, 'cap.xlsx'), 'fake');
      await service.openSessionFile(temp, 'cap.xlsx', [], { maxInlineBytes: 2 * 1024 * 1024 });
      expect(worker.calls.find((c) => c.method === 'xlsxOpen')?.args[2]).toBe(2 * 1024 * 1024);
      await service.openSessionFile(temp, 'cap.xlsx', [], { maxInlineBytes: 1024 ** 3 });
      expect(worker.calls.filter((c) => c.method === 'xlsxOpen').at(-1)?.args[2]).toBe(PREVIEW_XLSX_CHUNK_MAX_BYTES);
    } finally {
      service.dispose();
    }
  });
});

describe('PreviewService revisions, identities and stream probes', () => {
  it('returns unchanged for a matching ifRevision without parsing or allocating handles', async () => {
    const worker = new FakeWorker();
    worker.handlers.pdfOpen = () => ({ pageCount: 1, truncated: false });
    worker.handlers.pdfPage = () => ({ page: 1, width: 1, height: 1, image: 'data:image/png;base64,AAAA' });
    const service = new PreviewService({ worker });
    try {
      const file = path.join(temp, 'rev.pdf');
      fs.writeFileSync(file, Buffer.alloc(123_456, 97));
      const first = await service.openSessionFile(temp, 'rev.pdf');
      expect(first.kind).toBe('pdf');
      if (first.kind !== 'pdf') return;
      expect(first.revision).toMatch(/^[0-9a-f]{32}$/);
      expect(first.revision).not.toContain(':');
      const size = fs.statSync(file).size;
      expect(first.revision).not.toContain(String(size));
      const callsBefore = worker.calls.length;
      const unchanged = await service.openSessionFile(temp, 'rev.pdf', [], { ifRevision: first.revision });
      expect(unchanged).toEqual({ kind: 'unchanged', revision: first.revision });
      expect(worker.calls.length).toBe(callsBefore);
      // The unchanged response did not create a new handle: old id still resolves, a fresh id never existed.
      await expect(service.previewPage('s1', first.docId, 1)).resolves.toMatchObject({ ok: true });

      fs.writeFileSync(file, Buffer.alloc(123_457, 98));
      const changed = await service.openSessionFile(temp, 'rev.pdf', [], { ifRevision: first.revision });
      expect(changed.kind).toBe('pdf');
      if (changed.kind !== 'pdf') return;
      expect(changed.revision).not.toBe(first.revision);
    } finally {
      service.dispose();
    }
  });

  it('maps missing or escaping files to a generic problem without leaking paths', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      const missing = await service.openSessionFile(temp, 'does-not-exist.txt');
      expect(missing).toMatchObject({ kind: 'text', text: null, problem: { kind: 'corrupt' } });
      expect(JSON.stringify(missing)).not.toContain(temp);
      const outside = await service.openSessionFile(temp, '../outside-preview.txt');
      expect(outside).toMatchObject({ kind: 'text', text: null, problem: { kind: 'corrupt' } });
      expect(JSON.stringify(outside)).not.toContain(temp);
    } finally {
      service.dispose();
    }
  });

  it('validates local stream identity and keeps impossible stream probes out', () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      fs.writeFileSync(path.join(temp, 'probe.png'), PNG_1X1);
      const image = service.localFileInfo(path.join(temp, 'probe.png'));
      expect(image).toMatchObject({ kind: 'image', mimeType: 'image/png', streamable: true });
      const fake = service.localFileInfo(path.join(temp, 'fake.png'));
      expect(fake).toMatchObject({ kind: 'image', streamable: false });
      const huge = service.localFileInfo(path.join(temp, 'huge.png'));
      expect(huge).toMatchObject({ kind: 'image', streamable: false });
      fs.writeFileSync(path.join(temp, 'too-big.png'), PNG_1X1);
      fs.truncateSync(path.join(temp, 'too-big.png'), 100 * 1024 * 1024 + 1);
      expect(service.localFileInfo(path.join(temp, 'too-big.png'))?.streamable).toBe(false);
      expect(service.localFileInfo(path.join(temp, 'note.md'))).toMatchObject({ kind: 'text', streamable: false });
      expect(service.localFileInfo(path.join(temp, 'clip.mp4'))).toMatchObject({ kind: 'media', streamable: true });
      expect(service.localFileInfo(path.join(temp, 'fake.mp4'))?.streamable).toBe(false);
      expect(service.localFileInfo(path.join(temp, 'missing.png'))).toBeNull();

      const stream = service.sessionStreamInfo(temp, 'probe.png');
      expect(stream).toMatchObject({ kind: 'image', mimeType: 'image/png' });
      expect(stream.realPath).toBe(fs.realpathSync(path.join(temp, 'probe.png')));
      expect(() => service.sessionStreamInfo(temp, 'fake.png')).toThrow('Not a streamable preview file');
      expect(() => service.sessionStreamInfo(temp, '../outside.png')).toThrow('Not a streamable preview file');
      expect(() => service.sessionStreamInfo(temp, 'note.md')).toThrow('Not a streamable preview file');
    } finally {
      service.dispose();
    }
  });

  it('worker identity rechecks reject changed dev/ino/size and swapped symlinks', async () => {
    const file = path.join(temp, 'identity.txt');
    const other = path.join(temp, 'identity-other.txt');
    fs.writeFileSync(file, 'abcd');
    fs.writeFileSync(other, 'abcd');
    const stat = fs.statSync(file);
    const identity = {
      realPath: fs.realpathSync(file),
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
    };
    expect((await readVerifiedBuffer(identity, 1024)).toString()).toBe('abcd');
    await expect(readVerifiedBuffer({ ...identity, size: 5 }, 1024)).rejects.toMatchObject({ code: 'corrupt' });
    await expect(readVerifiedBuffer({ ...identity, ino: stat.ino + 1 }, 1024)).rejects.toMatchObject({
      code: 'corrupt',
    });
    await expect(readVerifiedBuffer({ ...identity, dev: stat.dev + 1 }, 1024)).rejects.toMatchObject({
      code: 'corrupt',
    });
    await expect(readVerifiedBuffer(identity, 2)).rejects.toMatchObject({ code: 'tooLarge' });
    const link = path.join(temp, 'identity-link.txt');
    fs.symlinkSync(other, link);
    await expect(readVerifiedBuffer({ ...identity, realPath: link }, 1024)).rejects.toMatchObject({
      code: 'corrupt',
    });
    // Replacing the validated leaf itself with a symlink is rejected by O_NOFOLLOW.
    const victim = path.join(temp, 'identity-victim.txt');
    fs.writeFileSync(victim, 'abcd');
    const victimStat = fs.statSync(victim);
    const victimIdentity = {
      realPath: fs.realpathSync(victim),
      dev: victimStat.dev,
      ino: victimStat.ino,
      size: victimStat.size,
    };
    fs.rmSync(victim);
    fs.symlinkSync(other, victim);
    await expect(readVerifiedBuffer(victimIdentity, 1024)).rejects.toMatchObject({ code: 'corrupt' });
    // A file modified in place after its identity was captured is rejected too.
    const mutable = path.join(temp, 'identity-mutable.txt');
    fs.writeFileSync(mutable, 'abcd');
    const mutableStat = fs.statSync(mutable);
    const mutableIdentity = {
      realPath: fs.realpathSync(mutable),
      dev: mutableStat.dev,
      ino: mutableStat.ino,
      size: mutableStat.size,
    };
    fs.appendFileSync(mutable, 'e');
    await expect(readVerifiedBuffer(mutableIdentity, 1024)).rejects.toMatchObject({ code: 'corrupt' });
  });
});

describe('PreviewService document handles', () => {
  it('chunks large sheets in the worker below 6 MiB and validates sheet/row handles', async () => {
    const worker = new FakeWorker();
    const fixture = xlsxFixture();
    worker.handlers.xlsxOpen = (args) => fixture.open(args);
    worker.handlers.xlsxSheet = (args) => fixture.sheet(args);
    worker.handlers.xlsxClose = () => null;
    const service = new PreviewService({ worker });
    try {
      const file = path.join(temp, 'big.xlsx');
      fs.writeFileSync(file, Buffer.from('fake xlsx'));
      const opened = await service.openSessionFile(temp, 'big.xlsx', [], { sessionId: 's1' });
      expect(opened.kind).toBe('xlsx');
      if (opened.kind !== 'xlsx') return;
      expect(opened.sheetsTruncated).toBe(false);
      expect(opened.chunk.startRow).toBe(0);
      expect(Buffer.byteLength(JSON.stringify(opened.chunk), 'utf8')).toBeLessThanOrEqual(PREVIEW_XLSX_CHUNK_MAX_BYTES);
      expect(opened.chunk.done).toBe(false);
      // Only metadata + first chunk reach the host; the parsed workbook stays in the worker.
      expect(JSON.stringify(opened)).not.toContain('rowsBySheet');
      const seen: number[] = [];
      let chunk: XlsxChunk = opened.chunk;
      let guard = 0;
      while (!chunk.done && guard++ < 50) {
        const next = await service.previewSheet('s1', opened.docId, 0, chunk.nextRow);
        expect(next.ok).toBe(true);
        if (!next.ok) break;
        chunk = next.chunk;
        expect(Buffer.byteLength(JSON.stringify(chunk), 'utf8')).toBeLessThanOrEqual(PREVIEW_XLSX_CHUNK_MAX_BYTES);
        seen.push(chunk.rows.length);
      }
      expect(chunk.done).toBe(true);
      expect(opened.chunk.rows.length + seen.reduce((a, b) => a + b, 0)).toBe(900);
      expect(seen.length).toBeGreaterThan(0);
      expect(worker.calls.some((call) => call.method === 'xlsxSheet')).toBe(true);
      expect(worker.calls.filter((call) => call.method === 'xlsxSheet').at(-1)?.args[3]).toBe(
        PREVIEW_XLSX_CHUNK_MAX_BYTES,
      );

      await expect(service.previewSheet('s2', opened.docId, 0, 0)).rejects.toThrow('preview/expired');
      await expect(service.previewSheet('s1', opened.docId, 2, 0)).rejects.toThrow('preview/invalid-sheet');
      await expect(service.previewSheet('s1', opened.docId, 0, -1)).rejects.toThrow('preview/invalid-row');
      await expect(service.previewSheet('s1', opened.docId, 0, 1.5)).rejects.toThrow('preview/invalid-row');

      service.previewClose('s1', opened.docId);
      service.previewClose('s1', opened.docId);
      expect(worker.calls.some((call) => call.method === 'xlsxClose' && call.args[0] === opened.docId)).toBe(true);
      await expect(service.previewSheet('s1', opened.docId, 0, 0)).rejects.toThrow('preview/expired');
      expect(PREVIEW_XLSX_MAX_CELLS).toBe(200_000);
    } finally {
      service.dispose();
    }
  });

  it('expires an xlsx handle when the worker lost the document and closes it', async () => {
    const worker = new FakeWorker();
    worker.handlers.xlsxOpen = (args) => xlsxFixture().open(args);
    worker.handlers.xlsxClose = () => null;
    worker.handlers.xlsxSheet = () => {
      throw Object.assign(new Error('Preview document expired'), { code: 'expired' });
    };
    const service = new PreviewService({ worker });
    try {
      const file = path.join(temp, 'restarted.xlsx');
      fs.writeFileSync(file, 'fake');
      const opened = await service.openSessionFile(temp, 'restarted.xlsx');
      if (opened.kind !== 'xlsx') throw new Error('expected xlsx');
      await expect(service.previewSheet('local', opened.docId, 0, opened.chunk.nextRow)).rejects.toThrow(
        'preview/expired',
      );
      expect(worker.calls.some((call) => call.method === 'xlsxClose' && call.args[0] === opened.docId)).toBe(true);
      await expect(service.previewSheet('local', opened.docId, 0, 0)).rejects.toThrow('preview/expired');
    } finally {
      service.dispose();
    }
  });

  it('evicts document handles by LRU and TTL and closes worker documents', async () => {
    let now = 1000;
    const worker = new FakeWorker();
    worker.handlers.pdfOpen = () => ({ pageCount: 2, truncated: false });
    worker.handlers.pdfPage = () => ({ page: 1, width: 1, height: 1, image: 'data:image/png;base64,AAAA' });
    worker.handlers.xlsxOpen = (args) => xlsxFixture().open(args);
    worker.handlers.pdfClose = () => null;
    worker.handlers.xlsxClose = () => null;
    const service = new PreviewService({ worker, now: () => now, docMaxHandles: 2, docTtlMs: 500 });
    try {
      for (const name of ['a.pdf', 'b.pdf', 'c.pdf']) fs.writeFileSync(path.join(temp, name), 'fake pdf');
      const a = await service.openSessionFile(temp, 'a.pdf');
      const b = await service.openSessionFile(temp, 'b.pdf');
      if (a.kind !== 'pdf' || b.kind !== 'pdf') return;
      // Touch a so b is least recently used.
      await service.previewPage('local', a.docId, 1);
      now += 10;
      const c = await service.openSessionFile(temp, 'c.pdf');
      if (c.kind !== 'pdf') return;
      await expect(service.previewPage('local', b.docId, 1)).rejects.toThrow('preview/expired');
      expect(worker.calls.some((call) => call.method === 'pdfClose' && call.args[0] === b.docId)).toBe(true);
      now += 1000;
      await expect(service.previewPage('local', c.docId, 1)).rejects.toThrow('preview/expired');
      service.previewClose('local', a.docId);
      expect(worker.calls.some((call) => call.method === 'pdfClose' && call.args[0] === a.docId)).toBe(true);

      const x = await service.openSessionFile(temp, 'big.xlsx');
      if (x.kind !== 'xlsx') return;
      service.previewClose('local', x.docId);
      expect(worker.calls.some((call) => call.method === 'xlsxClose' && call.args[0] === x.docId)).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it('caches PDF pages under the page cache byte cap', async () => {
    let pageCalls = 0;
    const worker = new FakeWorker();
    worker.handlers.pdfOpen = () => ({ pageCount: 3, truncated: false });
    worker.handlers.pdfPage = (args) => {
      pageCalls++;
      return {
        page: args[2],
        width: 1,
        height: 1,
        image: `data:image/png;base64,${String(args[2]).repeat(20)}`,
      };
    };
    const file = path.join(temp, 'cache.pdf');
    fs.writeFileSync(file, 'fake pdf');
    // Each data URL is 42 bytes; 90 bytes fits two pages.
    const service = new PreviewService({ worker, pageCacheMaxBytes: 90, docTtlMs: 60_000 });
    try {
      const opened = await service.openLocalFile(file);
      if (!opened || opened.kind !== 'pdf') throw new Error('expected pdf preview');
      await service.previewPage('s1', opened.docId, 1);
      await service.previewPage('s1', opened.docId, 2);
      expect(pageCalls).toBe(2);
      await service.previewPage('s1', opened.docId, 1);
      expect(pageCalls).toBe(2);
      await service.previewPage('s1', opened.docId, 3);
      expect(pageCalls).toBe(3);
      // Page 2 was least recently used and was evicted by page 3.
      await service.previewPage('s1', opened.docId, 2);
      expect(pageCalls).toBe(4);
      service.previewClose('s1', opened.docId);
    } finally {
      service.dispose();
    }
  });

  it('maps worker open errors to problems and returns docx output', async () => {
    const worker = new FakeWorker();
    const encrypted = Object.assign(new Error('locked'), { code: 'encrypted' });
    worker.handlers.pdfOpen = () => {
      throw encrypted;
    };
    const service = new PreviewService({ worker, docTtlMs: 60_000 });
    try {
      fs.writeFileSync(path.join(temp, 'locked.pdf'), 'fake');
      const pdf = await service.openSessionFile(temp, 'locked.pdf');
      expect(pdf).toMatchObject({ kind: 'pdf', docId: '', pageCount: 0, problem: { kind: 'encrypted' } });

      worker.handlers.pdfOpen = () => {
        throw new Error('preview/worker-timeout');
      };
      const timedOut = await service.openSessionFile(temp, 'locked.pdf');
      expect(timedOut).toMatchObject({
        kind: 'pdf',
        docId: '',
        problem: { kind: 'outputTooLarge', limit: { limit: PREVIEW_PDF_MAX_BYTES, unit: 'bytes' } },
      });

      worker.handlers.docxOpen = () => ({
        ok: true,
        html: '<p>hi</p>',
        truncated: true,
        imagesSkipped: false,
      });
      fs.writeFileSync(path.join(temp, 'doc.docx'), 'fake docx');
      const docx = await service.openSessionFile(temp, 'doc.docx');
      expect(docx).toMatchObject({
        kind: 'docx',
        html: '<p>hi</p>',
        truncated: true,
        imagesSkipped: false,
      });

      worker.handlers.xlsxOpen = () => ({
        ok: false,
        problem: { kind: 'outputTooLarge', limit: { limit: 1, unit: 'bytes', actual: 9 } },
      });
      fs.writeFileSync(path.join(temp, 'bad.xlsx'), 'fake xlsx');
      const xlsx = await service.openSessionFile(temp, 'bad.xlsx');
      expect(xlsx).toMatchObject({
        kind: 'xlsx',
        docId: '',
        sheetsTruncated: false,
        problem: { kind: 'outputTooLarge', limit: { limit: 1, unit: 'bytes' } },
      });
      expect(xlsx.kind).toBe('xlsx');
      const badLimit = limitOf(problemOf(xlsx));
      expect(badLimit && 'actual' in badLimit).toBeFalsy();
    } finally {
      service.dispose();
    }
  });
});
